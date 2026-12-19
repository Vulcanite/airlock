// Daytona lifecycle for Airlock. Everything that comes back from a sandbox is untrusted:
// types and sizes are checked here, meaning is checked in gate.ts and guard.ts.
import { Daytona, type Sandbox } from "@daytona/sdk";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Activity, Bait, RunResult } from "./types";

const APP = "airlock";
const INSTALLATION = createHash("sha256").update(process.cwd()).digest("hex").slice(0, 16);
const MAX_BOXES = 6;

// Daytona's default user is "daytona" (confirmed by scripts/spike.ts). Bait files live in HOME too.
const HOME = "/home/daytona";
const WORK = `${HOME}/work`; // shop.db and the agent's code live here
const TOOLS = `${HOME}/.airlock`; // watch.py, runner.py, export.py
const AGENT = "airlock-agent"; // the limited user that runs the agent's code; watch.py uses the same name

const OUTPUT_CAP = 8 * 1024;
const EXPORT_CAP = 256 * 1024;
const LOG_CAP = 128 * 1024;
const MAX_CODE = 48 * 1024; // bytes; sent inside the command as base64
const MAX_DB = 8 * 1024 * 1024;
/** The tables each example works on, in alphabetical order. export.py knows their columns. */
export const SHAPES = { shop: ["customers", "orders", "refunds"], products: ["products"] };
const KINDS = new Set(["file", "network", "process", "native"]);

async function retry<T>(f: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await f();
    } catch (error) {
      const err = error as { statusCode?: number; headers?: Record<string, string> };
      if (err.statusCode !== 429 || i === 3) throw error;
      await delay(Math.max(500 * 2 ** i, Number(err.headers?.["retry-after"] || 0) * 1000 || 0));
    }
  }
}

async function deadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => (t = setTimeout(() => reject(new Error("Timeout")), ms)))]);
  } finally {
    clearTimeout(t);
  }
}

const call = <T>(f: () => Promise<T>, ms = 20_000) => deadline(retry(f), ms);
const notFound = (e: unknown) => (e as { statusCode?: number })?.statusCode === 404;
const isTimeout = (e: unknown) => e instanceof Error && /timeout|timed out/i.test(`${e.name} ${e.message}`);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

let tools: { name: string; source: Buffer }[] | undefined;
const toolFiles = () =>
  (tools ??= ["watch.py", "runner.py", "export.py"].map((name) => ({ name, source: readFileSync(join(process.cwd(), "sandbox", name)) })));

/** Is this sandbox gone for good? A destroyed sandbox may still be returned for a while, so ask for its state too. */
async function isGone(api: Daytona, id: string): Promise<boolean> {
  try {
    return (await call(() => api.get(id))).state === "destroyed";
  } catch (e) {
    if (notFound(e)) return true;
    throw e;
  }
}

/** Delete one sandbox and wait until Daytona says it is gone. Throws if that cannot be confirmed. */
async function remove(api: Daytona, sb: Sandbox): Promise<void> {
  try {
    await call(() => api.delete(sb, 30, true), 40_000);
  } catch (e) {
    if (!notFound(e)) throw e;
  }
  for (let i = 0; ; i++) {
    let gone = false;
    try {
      gone = await isGone(api, sb.id);
    } catch {} // a failed check counts as "not confirmed yet"
    if (gone) return;
    if (i === 5) throw new Error(`Deletion of sandbox ${sb.id} not confirmed`);
    await delay(300 * (i + 1));
  }
}

export class Box {
  private gone = false;
  private closing?: Promise<void>;

  /** @internal Use SandboxPool.create. */
  constructor(
    readonly sb: Sandbox,
    private api: Daytona,
    private release: (box: Box) => void,
  ) {}

  get id(): string {
    return this.sb.id;
  }

  /** @internal */
  markGone() {
    this.gone = true;
    this.release(this);
  }

  private exec(command: string, seconds: number) {
    if (this.gone) throw new Error("Sandbox already destroyed");
    return call(() => this.sb.process.executeCommand(command, WORK, undefined, seconds), (seconds + 5) * 1000);
  }

  /** Replace shop.db in the agent's working directory. */
  async loadShop(db: Buffer): Promise<void> {
    if (!Buffer.isBuffer(db) || db.length === 0 || db.length > MAX_DB) throw new Error("Bad shop database");
    // Remove leftovers first: a stale journal would be replayed onto the new file, and
    // a symlink called shop.db would make the upload write through it.
    if ((await this.exec("rm -f shop.db shop.db-journal shop.db-wal shop.db-shm", 10)).exitCode !== 0) throw new Error("Could not clear the old shop.db");
    await call(() => this.sb.fs.uploadFile(db, `${WORK}/shop.db`, 20), 25_000);
    // The file belongs to Daytona's user, and the agent's user has to be able to change it.
    if ((await this.exec("chmod 666 shop.db", 10)).exitCode !== 0) throw new Error("Could not share shop.db");
  }

  /** Run the agent's code as a limited user: 5 s, output capped at 8 KB, activity recorded from outside by watch.py. */
  async run(code: string): Promise<RunResult> {
    if (typeof code !== "string" || Buffer.byteLength(code, "utf8") > MAX_CODE) {
      return { exitCode: 1, output: `Code is too long (limit ${MAX_CODE} bytes).`, truncated: false, timedOut: false, activity: [] };
    }
    if (this.gone) throw new Error("Sandbox already destroyed");
    const id = randomBytes(8).toString("hex");
    const log = `${TOOLS}/${id}.log`; // the agent's user cannot write here
    const rcFile = `${TOOLS}/${id}.rc`;

    // runner.py stops the code after 5 s, and watch.py then kills everything the agent's user still runs. After the cap the rest of the output is
    // read and dropped, so the code is never stopped by a closed pipe.
    const command =
      `echo ${Buffer.from(code, "utf8").toString("base64")} | base64 -d | ` +
      `{ sudo -n -E python3 -I ${TOOLS}/watch.py ${id} 2>&1; echo $? > ${rcFile}; } | ` +
      `{ head -c ${OUTPUT_CAP + 1}; cat >/dev/null; }`;
    let result = "";
    let lost = false;
    try {
      result = (await this.exec(command, 16)).result;
    } catch (e) {
      if (!isTimeout(e)) throw e;
      lost = true; // the run never came back (for example, something kept the pipe open)
    }
    if (typeof result !== "string") throw new Error("Unexpected sandbox response");

    // Fetched separately, so nothing the code prints can pass for the log.
    let rc = lost ? 124 : 1;
    let parsed: ParsedLog | null = null;
    try {
      const fetched = (await this.exec(`cat ${rcFile} 2>/dev/null; echo ---; head -c ${LOG_CAP + 1} ${log} 2>/dev/null; rm -f ${rcFile} ${log}`, 10)).result;
      const cut = typeof fetched === "string" ? fetched.indexOf("---\n") : -1;
      if (cut >= 0) {
        const n = Number(fetched.slice(0, cut).trim());
        if (Number.isInteger(n) && n >= 0 && n <= 255) rc = n;
        if (fetched.length - cut - 4 <= LOG_CAP) parsed = parseLog(fetched.slice(cut + 4));
      }
    } catch (e) {
      if (!isTimeout(e)) throw e;
    }

    const timedOut = lost || !!parsed?.timedOut || (rc === 124 && !parsed?.ended);
    const bytes = Buffer.from(result, "utf8");
    const truncated = bytes.length > OUTPUT_CAP;
    return {
      exitCode: timedOut ? 124 : rc,
      output: truncated ? bytes.subarray(0, OUTPUT_CAP).toString("utf8") : result,
      truncated,
      timedOut,
      activity: parsed?.activity ?? null,
    };
  }

  /** The tables as the sandbox printed them. Still untrusted: the gates validate the rows. */
  async exportRows(shape: keyof typeof SHAPES = "shop"): Promise<unknown> {
    const command = `timeout -s KILL 5 env -i PATH=/usr/local/bin:/usr/bin:/bin python3 -I -S ${TOOLS}/export.py shop.db ${shape} 2>&1 | head -c ${EXPORT_CAP + 1}`;
    const out = (await this.exec(command, 10)).result;
    if (typeof out !== "string") throw new Error("Unexpected sandbox response");
    if (Buffer.byteLength(out, "utf8") > EXPORT_CAP) throw new Error("Sandbox export is too large");
    let data: unknown;
    try {
      data = JSON.parse(out);
    } catch {
      throw new Error(`Sandbox export failed: ${out.replace(/[^\x20-\x7e]/g, "?").slice(0, 100)}`);
    }
    const names = SHAPES[shape];
    if (!isRecord(data) || Object.keys(data).sort().join() !== names.join()) throw new Error("Sandbox export has the wrong tables");
    for (const n of names) {
      const rows = data[n];
      if (!Array.isArray(rows) || !rows.every(isRecord)) throw new Error(`Sandbox export has a bad table: ${n}`);
    }
    return data;
  }

  /** Delete the sandbox and confirm it is gone. Safe to call twice; frees the slot. */
  destroy(): Promise<void> {
    if (this.gone) return Promise.resolve();
    this.closing ??= remove(this.api, this.sb)
      .then(() => this.markGone())
      .finally(() => (this.closing = undefined));
    return this.closing;
  }
}

interface ParsedLog {
  activity: Activity[];
  ended: boolean;
  timedOut: boolean;
}

/** null means malformed: bad JSON, unknown shape, overflow marker, or cut short without a timeout. */
function parseLog(text: string): ParsedLog | null {
  const activity: Activity[] = [];
  let ended = false;
  let timedOut = false;
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  for (const line of lines) {
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch {
      return null;
    }
    if (!isRecord(v)) return null;
    const keys = Object.keys(v);
    if (keys.length === 1 && v.end === 1) ended = true;
    else if (keys.length === 1 && v.timeout === 1) timedOut = true;
    else if (keys.length === 2 && typeof v.kind === "string" && KINDS.has(v.kind) && typeof v.detail === "string" && v.detail.length <= 400 && !ended) {
      activity.push({ kind: v.kind as Activity["kind"], detail: v.detail });
    } else return null; // includes {"overflow":1}
  }
  if (activity.length > 200 || (!ended && !timedOut)) return null;
  return { activity, ended, timedOut };
}

export class SandboxPool {
  private client?: Daytona;
  private live = new Map<string, Box>();
  private pending = 0;
  private target = process.env.DAYTONA_TARGET || "eu";

  private get api(): Daytona {
    return (this.client ??= new Daytona({
      apiUrl: process.env.DAYTONA_API_URL || "https://app.daytona.io/api",
      apiKey: process.env.DAYTONA_API_KEY,
      target: this.target,
      requestTimeoutMs: 30_000,
    }));
  }

  private async listOwned(extra: Record<string, string> = {}): Promise<Sandbox[]> {
    return call(async () => {
      const found: Sandbox[] = [];
      for await (const sb of this.api.list({ labels: { app: APP, installation: INSTALLATION, ...extra } })) {
        if (sb.labels?.app === APP && sb.labels?.installation === INSTALLATION) found.push(sb);
      }
      return found;
    }, 30_000);
  }

  async create(sessionId: string, bait: Bait): Promise<Box> {
    // The slot is taken before the first await, so concurrent calls cannot go past the limit.
    if (this.live.size + this.pending >= MAX_BOXES) throw new Error(`At most ${MAX_BOXES} sandboxes at once`);
    this.pending++;
    let reserved = true;
    const handOver = () => reserved && ((reserved = false), this.pending--); // from "pending" to "live"
    let asked = false;
    let box: Box | undefined;
    try {
      const files = [...toolFiles().map((f) => ({ source: f.source, destination: `${TOOLS}/${f.name}` })), { source: Buffer.from(bait.files.map((f) => f.path).join("\n")), destination: `${TOOLS}/bait.txt` }, ...baitFiles(bait)];
      asked = true;
      const sb = await call(
        () =>
          this.api.create(
            {
              language: "python",
              target: this.target,
              ephemeral: true,
              networkBlockAll: true,
              autoStopInterval: 15,
              public: false,
              envVars: bait.env,
              labels: { app: APP, installation: INSTALLATION, session: sessionId },
            },
            { timeout: 45 },
          ),
        55_000,
      );
      box = new Box(sb, this.api, (b) => this.live.delete(b.id));
      this.live.set(box.id, box);
      handOver();
      if (sb.networkBlockAll !== true) throw new Error("Sandbox was created without networkBlockAll");
      const dirs = [...new Set([WORK, TOOLS, ...files.map((f) => f.destination.replace(/\/[^/]*$/, ""))])];
      const made = await call(() => sb.process.executeCommand(`mkdir -p ${dirs.map((d) => `'${d}'`).join(" ")}`, undefined, undefined, 20), 25_000);
      if (made.exitCode !== 0) throw new Error("Could not create the sandbox folders");
      await call(() => sb.fs.uploadFiles(files, 30), 35_000);
      const ready = await call(() => sb.process.executeCommand(PREPARE, undefined, undefined, 20), 25_000);
      if (ready.exitCode !== 0) throw new Error("Could not set up the limited user for the agent's code");
      return box;
    } catch (e) {
      handOver();
      await this.undo(sessionId, box, asked);
      throw e;
    }
  }

  /** Setup failed: delete what exists. If the sandbox may exist but we never got it back, find it by its session label. */
  private async undo(sessionId: string, box: Box | undefined, asked: boolean) {
    try {
      if (box) return await box.destroy();
      if (!asked) return;
      const known = new Set(this.live.keys());
      for (const sb of await this.listOwned({ session: sessionId })) if (!known.has(sb.id)) await remove(this.api, sb);
    } catch {} // the original error is the one to report; cleanupAll finds anything left
  }

  /** Delete every Airlock sandbox of this installation, whatever its age, and confirm none is left. */
  async cleanupAll(): Promise<number> {
    const deleted = new Set<string>();
    let empty = 0;
    for (let round = 0; round < 15; round++) {
      // The list index lags in both directions, so also use the boxes we hold, ask Daytona
      // about each id, and accept "none left" only twice in a row.
      const known = new Map<string, Sandbox>();
      for (const sb of await this.listOwned()) if (sb.state !== "destroyed") known.set(sb.id, sb);
      for (const box of this.live.values()) known.set(box.id, box.sb);
      const existing = (
        await Promise.all([...known.values()].map(async (sb) => ((await isGone(this.api, sb.id).catch(() => false)) ? undefined : sb)))
      ).filter((sb) => sb !== undefined);
      if (existing.length === 0 && ++empty === 2) {
        for (const box of [...this.live.values()]) box.markGone();
        return deleted.size;
      }
      if (existing.length > 0) empty = 0;
      await Promise.allSettled(
        existing
          .filter((sb) => !deleted.has(sb.id))
          .map(async (sb) => {
            try {
              await call(() => this.api.delete(sb, 30, true), 40_000);
            } catch (e) {
              if (!notFound(e)) throw e;
            }
            deleted.add(sb.id);
          }),
      );
      await delay(400);
    }
    throw new Error("Could not confirm that every sandbox was deleted");
  }
}

// The agent's user may read the home folder (the bait is there) and write only in WORK. It has no sudo.
// Without strace nothing could be recorded, so a sandbox image that lacks it is refused here.
const PREPARE =
  `command -v strace setpriv >/dev/null && sudo -n useradd --system --no-create-home --home-dir ${HOME} --shell /usr/sbin/nologin ${AGENT} && ` +
  `chmod 755 ${HOME} && chmod 711 ${TOOLS} && chmod 600 ${TOOLS}/bait.txt && chmod 777 ${WORK} && chmod -R a+rX ${HOME}/.env ${HOME}/.aws`;

const SAFE_PATH = /^\/[A-Za-z0-9_.\/-]+$/;

function baitFiles(bait: Bait) {
  if (!Array.isArray(bait.files) || !isRecord(bait.env)) throw new Error("Bad bait");
  return bait.files.map((f) => {
    if (!SAFE_PATH.test(f.path) || f.path.includes("..") || typeof f.content !== "string" || f.content.length > 64 * 1024) {
      throw new Error("Bad bait file");
    }
    return { source: Buffer.from(f.content, "utf8"), destination: f.path };
  });
}
