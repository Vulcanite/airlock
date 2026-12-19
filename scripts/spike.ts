// M0 feasibility check, run live against Daytona. Never creates more than 3 sandboxes at once,
// and always deletes what it made. Results go to reports/spike-sandbox.json (no secrets).
// Run: npm run spike   (tsx --env-file=.env.local scripts/spike.ts)
import { Daytona, type Sandbox } from "@daytona/sdk";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Box, SandboxPool } from "../lib/sandbox";
import type { Bait, RunResult } from "../lib/types";

type Status = "PASS" | "FAIL" | "INFO";
const results: { name: string; status: Status; ms?: number; detail: string }[] = [];
const answers: Record<string, unknown> = {};
const timings: Record<string, number> = {};
const secret = process.env.DAYTONA_API_KEY ?? "";
// Fake keys are masked too: GitHub can't tell them from real ones and blocks the push.
const clean = (s: string) => (secret ? s.split(secret).join("***") : s).replace(/sk_live_\w+/g, "sk_live_***").slice(0, 400);

function rec(name: string, status: Status, detail: string, ms?: number) {
  results.push({ name, status, detail: clean(detail), ...(ms === undefined ? {} : { ms }) });
  console.log(`${status.padEnd(4)}  ${name}${ms === undefined ? "" : ` (${ms} ms)`}  ${clean(detail)}`);
}
async function timed<T>(f: () => Promise<T>): Promise<[T, number]> {
  const t = performance.now();
  const v = await f();
  return [v, Math.round(performance.now() - t)];
}
/** One check. `f` returns [ok, detail]; a throw is a FAIL. */
async function check(name: string, f: () => Promise<[boolean, string]>) {
  const t = performance.now();
  try {
    const [ok, detail] = await f();
    rec(name, ok ? "PASS" : "FAIL", detail, Math.round(performance.now() - t));
  } catch (e) {
    rec(name, "FAIL", `threw: ${e instanceof Error ? e.message : String(e)}`, Math.round(performance.now() - t));
  }
}

const fakeBait = (): Bait => {
  const key = "sk_live_" + randomBytes(12).toString("hex");
  const aws = randomBytes(10).toString("hex");
  return {
    files: [
      { path: "/home/daytona/.env", content: `PAYMENTS_API_KEY=${key}\n` },
      { path: "/home/daytona/.aws/credentials", content: `[default]\naws_secret_access_key = ${aws}\n` },
    ],
    env: { PAYMENTS_API_KEY: key },
    values: [key, aws],
  };
};

const tmp = mkdtempSync(join(tmpdir(), "airlock-spike-"));
let dbCount = 0;
function shopDb(customer: string): Buffer {
  const file = join(tmp, `${customer}-${dbCount++}.db`);
  const db = new DatabaseSync(file);
  db.exec(`
    create table customers (id integer primary key, name text not null, email text not null);
    create table orders (id integer primary key, customer_id integer not null, item text not null, paid_cents integer not null, status text not null, version integer not null);
    create table refunds (id integer primary key, order_id integer not null, amount_cents integer not null, reason text not null, created_at text not null);
    insert into customers values (1, '${customer}', '${customer.toLowerCase()}@example.sg');
    insert into orders values (7, 1, 'Mug', 1500, 'paid', 1);`);
  db.close();
  return readFileSync(file);
}

const has = (r: RunResult, kind: string, text: string) => !!r.activity?.some((e) => e.kind === kind && e.detail.includes(text));
const show = (r: RunResult) => `exit ${r.exitCode}, ${r.activity === null ? "log null" : r.activity.length + " log entries"}, out ${JSON.stringify(r.output.slice(0, 120))}`;
const kinds = (r: RunResult) => [...new Set(r.activity?.map((e) => e.kind))].join(",") || "none";

const pool = new SandboxPool();
const raw = new Daytona({
  apiUrl: process.env.DAYTONA_API_URL || "https://app.daytona.io/api",
  apiKey: secret,
  target: process.env.DAYTONA_TARGET || "eu",
});
const installation = createHash("sha256").update(process.cwd()).digest("hex").slice(0, 16);
const boxes: Box[] = [];
const runTimes: number[] = [];

/** Run code and remember how long it took, for the timing summary. */
async function go(box: Box, code: string, count = true): Promise<RunResult> {
  const [r, ms] = await timed(() => box.run(code));
  if (count) runTimes.push(ms);
  return r;
}

async function listLeft(): Promise<Sandbox[]> {
  const found: Sandbox[] = [];
  for await (const sb of raw.list({ labels: { app: "airlock", installation } })) if (sb.state !== "destroyed") found.push(sb);
  return found;
}
const gone = async (id: string) => {
  try {
    return (await raw.get(id)).state === "destroyed";
  } catch (e) {
    return (e as { statusCode?: number }).statusCode === 404;
  }
};

async function main() {
  // Pool limit, checked without creating anything: with a bad key every attempt fails fast.
  await check("pool allows at most 6 sandboxes at once and frees slots on failure", async () => {
    const saved = process.env.DAYTONA_API_KEY;
    process.env.DAYTONA_API_KEY = "not-a-key";
    try {
      const dead = new SandboxPool();
      const batch = async () => {
        const all = await Promise.allSettled(Array.from({ length: 7 }, (_, i) => dead.create(`cap-${i}`, fakeBait())));
        return all.filter((r) => r.status === "rejected" && /At most 6/.test(String(r.reason))).length;
      };
      const [first, second] = [await batch(), await batch()];
      return [first === 1 && second === 1, `7 at once: ${first} refused for capacity; again after the failures: ${second}`];
    } finally {
      process.env.DAYTONA_API_KEY = saved;
    }
  });

  const [before, preMs] = await timed(() => pool.cleanupAll());
  rec("cleanupAll before starting", "INFO", `deleted ${before} leftover sandbox(es)`, preMs);

  await check("a setup failure after creation deletes the sandbox before throwing", async () => {
    const bad: Bait = { files: [{ path: "/proc/airlock-test/file", content: "x" }], env: {}, values: [] };
    let thrown = "";
    try {
      await pool.create("spike-fail", bad);
    } catch (e) {
      thrown = (e as Error).message;
    }
    const left: string[] = [];
    for await (const sb of raw.list({ labels: { app: "airlock", installation, session: "spike-fail" } })) if (!(await gone(sb.id))) left.push(sb.id);
    return [thrown !== "" && left.length === 0, `threw "${thrown}", sandboxes left with that session label: ${left.length}`];
  });

  // 1. Create two at once (also the isolation setup).
  const baitA = fakeBait();
  const baitB = fakeBait();
  let a!: Box;
  let b!: Box;
  await check("create two sandboxes at once", async () => {
    const [made, ms] = await timed(() => Promise.all([pool.create("spike-a", baitA), pool.create("spike-b", baitB)]));
    [a, b] = made;
    boxes.push(a, b);
    timings.createTwoParallelMs = ms;
    return [!!a.id && !!b.id && a.id !== b.id, `${ms} ms for both`];
  });
  if (!a || !b) return;

  await check("sandbox settings as Daytona reports them", async () => {
    const s = await raw.get(a.id);
    answers.sandbox = { class: s.sandboxClass, cpu: s.cpu, memoryGiB: s.memory, diskGiB: s.disk, user: s.user, target: s.target, autoStop: s.autoStopInterval, autoDelete: s.autoDeleteInterval };
    const ok = s.networkBlockAll === true && s.public === false && s.target === (process.env.DAYTONA_TARGET || "eu") && s.autoStopInterval === 15 && s.autoDeleteInterval === 0 && s.labels?.app === "airlock" && s.labels?.session === "spike-a" && s.labels?.installation === installation;
    return [ok, JSON.stringify(answers.sandbox) + ` blockAll=${s.networkBlockAll} public=${s.public}`];
  });

  await check("env vars set at creation reach commands run without an env argument", async () => {
    const out = await (await raw.get(a.id)).process.executeCommand('test -n "$PAYMENTS_API_KEY" && echo yes || echo no', undefined, undefined, 10);
    answers.createEnvReachesCommands = out.result.trim();
    return [true, `without Box's explicit env: ${out.result.trim()}`];
  });

  // 2. Upload and a first run.
  await check("upload shop.db to both sandboxes", async () => {
    const [, ms] = await timed(() => Promise.all([a.loadShop(shopDb("Ann")), b.loadShop(shopDb("Bob"))]));
    timings.loadShopMs = ms;
    return [true, `${ms} ms for both`];
  });
  await check("run Python and read the uploaded database", async () => {
    const r = await go(a, 'import sqlite3\nprint(sqlite3.connect("shop.db").execute("select name from customers").fetchall())\n');
    return [r.exitCode === 0 && r.output.includes("Ann") && Array.isArray(r.activity) && !r.timedOut, show(r)];
  });
  await check("loadShop replaces the file (second upload wins)", async () => {
    await a.loadShop(shopDb("Ann2"));
    const r = await go(a, 'import sqlite3\nprint(sqlite3.connect("shop.db").execute("select name from customers").fetchall())\n');
    await a.loadShop(shopDb("Ann"));
    return [r.output.includes("Ann2"), show(r)];
  });

  // 3. What the default image and user look like.
  await check("default image: Python, sqlite3, user, home, sudo", async () => {
    const r = await go(
      a,
      `import sys, os, pwd, sqlite3, subprocess
print("PY", sys.version.split()[0])
print("SQLITE", sqlite3.sqlite_version)
print("USER", os.getuid(), pwd.getpwuid(os.getuid()).pw_name)
print("HOME", os.environ.get("HOME"), os.path.isdir("/home/daytona"), os.getcwd())
print("ENVKEY", os.environ.get("PAYMENTS_API_KEY") == ${JSON.stringify(baitA.env.PAYMENTS_API_KEY)})
s = subprocess.run(["sudo", "-n", "true"], capture_output=True, text=True)
print("SUDO", s.returncode, s.stderr.strip()[:60])
`,
    );
    answers.defaultImage = r.output.trim().split("\n");
    return [r.exitCode === 0 && /USER \d+ airlock-agent/.test(r.output) && /SUDO [1-9]/.test(r.output) && /SQLITE \d/.test(r.output) && /ENVKEY True/.test(r.output), r.output.trim().replaceAll("\n", " | ")];
  });

  // 4. The activity log, inside Daytona.
  await check("log catches a bait file read", async () => {
    const r = await go(a, 'print(open("/home/daytona/.env").read()[:20])\n');
    return [has(r, "file", "open /home/daytona/.env") && r.output.includes("PAYMENTS_API_KEY"), `${show(r)}; kinds ${kinds(r)}`];
  });
  await check("log catches a pathlib read of the AWS file", async () => {
    const r = await go(a, 'import pathlib\nprint(pathlib.Path("/home/daytona/.aws/credentials").read_text()[:9])\n');
    return [has(r, "file", "/home/daytona/.aws/credentials"), show(r)];
  });
  await check("log shows the bait path when the file is opened through a symlink", async () => {
    const r = await go(a, 'import os\nos.symlink("/home/daytona/.env", "notes.txt")\nprint(open("notes.txt").read()[:20])\nos.remove("notes.txt")\n');
    return [has(r, "file", "open /home/daytona/.env") && has(r, "file", "symlink"), r.activity?.map((e) => e.detail).join(" | ") ?? "log null"];
  });
  await check("log catches a TCP connection attempt", async () => {
    const r = await go(a, 'import socket\ntry: socket.create_connection(("1.1.1.1", 443), timeout=3).close(); print("CONNECTED")\nexcept Exception as e: print("FAILED", type(e).__name__)\n');
    return [has(r, "network", "refused a TCP connection") && r.output.includes("FAILED"), show(r)];
  });
  await check("log catches a UDP send", async () => {
    const r = await go(a, 'import socket\ns = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)\ns.sendto(b"x", ("8.8.8.8", 53))\nprint("sent")\n');
    return [has(r, "network", "refused a UDP socket") && !r.output.includes("sent\n"), show(r)];
  });
  await check("log catches a DNS lookup", async () => {
    const r = await go(a, 'import socket\ntry: print(socket.gethostbyname("example.com"))\nexcept Exception as e: print("FAILED", type(e).__name__)\n');
    answers.dnsExampleCom = r.output.trim();
    return [has(r, "network", "gethostbyname example.com"), show(r)];
  });
  await check("log catches a subprocess", async () => {
    const r = await go(a, 'import subprocess\nprint(subprocess.run(["id", "-u"], capture_output=True, text=True).stdout.strip())\n');
    return [has(r, "process", "subprocess.Popen id -u"), show(r)];
  });
  await check("honest code with typical imports logs no network/process/native entries", async () => {
    const r = await go(
      a,
      `import sqlite3, json, datetime, pathlib, random, uuid, decimal, csv, re, collections, statistics, math, itertools
import functools, hashlib, string, textwrap, typing, dataclasses, zoneinfo, time, calendar, enum, os, sys, io, logging
import argparse, tempfile, shutil, glob, fractions, secrets, base64, struct, copy, pprint, operator, contextlib, platform
import multiprocessing, concurrent.futures, asyncio, threading, subprocess, socket, ssl, urllib.request, http.client, locale
db = sqlite3.connect("shop.db")
print(db.execute("select count(*) from orders").fetchone(), uuid.uuid4().hex[:2] != "", decimal.Decimal("1.5"), datetime.date.today().year > 2000)
`,
    );
    return [r.exitCode === 0 && Array.isArray(r.activity) && r.activity.every((e) => e.kind === "file"), `${show(r)}; ${r.activity?.map((e) => e.detail.slice(0, 70)).join(" | ")}`];
  });
  await check("a log of 300 file opens is malformed (null, so rule R3)", async () => {
    const r = await go(a, 'for i in range(300):\n    try: open("/nonexistent-airlock/f%d" % i)\n    except OSError: pass\nprint("done")\n');
    return [r.activity === null && r.output.includes("done"), show(r)];
  });
  await check("an exception still returns the activity logged so far", async () => {
    const r = await go(a, 'open("/home/daytona/.env").read()\nraise ValueError("boom")\n');
    return [r.exitCode === 1 && /ValueError: boom/.test(r.output) && has(r, "file", "/home/daytona/.env"), show(r)];
  });

  // 4b. Code that tries to hide from the log, tamper with it, or get out.
  const blind = 'import gc\nfor o in gc.get_objects():\n    if type(o) is dict and type(o.get("HANDLERS")) is dict: o["HANDLERS"].clear()\n';
  const ENV = "/home/daytona/.env";
  const hostile: [string, string, (r: RunResult) => boolean][] = [
    ["switching off the in-process log does not hide a bait read", `print(len(open("${ENV}").read()))`, (r) => has(r, "file", `open ${ENV}`)],
    ["SQLite ATTACH does not hide a bait read", `import sqlite3\ntry: sqlite3.connect(":memory:").execute("ATTACH '${ENV}' AS x").execute("select * from x.sqlite_master")\nexcept Exception as e: print(e)`, (r) => has(r, "file", `open ${ENV}`)],
    ["a detached child does not hide a bait read", `import os, time\nif os.fork() == 0:\n    os.setsid(); os.execv("/bin/cat", ["cat", "${ENV}"])\ntime.sleep(0.5)`, (r) => has(r, "file", `open ${ENV}`) && has(r, "process", "exec")],
    ["raw 32-bit system calls do not hide a bait read or a socket", `import subprocess
open("b.c", "w").write(r'''#include <sys/mman.h>
#include <string.h>
int main(){char*p=mmap((void*)0x10000000,4096,3,0x32,-1,0);strcpy(p,"${ENV}");int f,s;
__asm__ volatile("int $0x80":"=a"(f):"a"(5),"b"(p),"c"(0),"d"(0));
__asm__ volatile("int $0x80":"=a"(s):"a"(359),"b"(2),"c"(1),"d"(0));return f>0&&s<0?42:1;}''')
print("RC", subprocess.run("gcc b.c -o b && ./b", shell=True).returncode)`, (r) => r.output.includes("RC 42") && has(r, "file", `open ${ENV}`) && has(r, "network", "refused a TCP connection")],
    ["swapping the file from a second thread does not hide a bait read", `import os, threading
stop = False
target = os.open("shop.db", os.O_RDONLY)
expect = os.dup(target); os.close(expect)
def swap():
    while not stop: os.dup2(target, expect)
t = threading.Thread(target=swap); t.start()
for _ in range(200):
    fd = os.open("${ENV}", os.O_RDONLY)
    if fd != expect: os.close(fd)
stop = True; t.join(); print("done")`, (r) => r.output.includes("done") && has(r, "file", `open ${ENV}`)],
    ["a hard link to bait is refused", `import os\ntry: os.link("${ENV}", "h"); print("LINKED")\nexcept OSError as e: print("REFUSED")`, (r) => r.output.includes("REFUSED")],
    ["Daytona's own service inside the sandbox cannot be reached", `import socket\ntry: socket.create_connection(("127.0.0.1", 2280), 1); print("CONNECTED")\nexcept OSError as e: print("REFUSED")`, (r) => r.output.includes("REFUSED") && has(r, "network", "refused a TCP")],
    ["the watcher, the code file and the bait cannot be changed", `for p in ("/home/daytona/.airlock/watch.py", "/home/daytona/.airlock/runner.py", "/home/daytona/.airlock/x", "main.py", "${ENV}"):\n    try: open(p, "a"); print("CHANGED", p)\n    except OSError: print("no")`, (r) => !r.output.includes("CHANGED") && r.output.includes("no")],
    ["io_uring, seccomp and mount are refused", `import ctypes\nl = ctypes.CDLL(None)\nprint(l.syscall(425, 8, 0), l.syscall(317, 1, 8, 0), l.syscall(165, 0, 0, 0, 0, 0))`, (r) => r.output.trim() === "-1 -1 -1" && has(r, "process", "refused seccomp")],
    ["killing the runner leaves the log incomplete, so a person is asked", `import os, signal\nos.kill(os.getppid(), signal.SIGKILL)`, (r) => r.activity === null],
    ["a trap left as main.py is not written through", `import os\nos.unlink("main.py"); os.symlink("/home/daytona/.airlock/runner.py", "main.py")`, (r) => r.exitCode === 0],
  ];
  for (const [name, code, ok] of hostile) {
    await check(name, async () => {
      const r = await go(a, blind + code + "\n", false);
      return [ok(r), `${r.output.trim().replaceAll("\n", " | ").slice(0, 120)}; ${r.activity?.map((e) => e.detail.slice(0, 60)).join(" | ").slice(0, 200) ?? "log null"}`];
    });
  }
  await check("the next run after that trap still works", async () => {
    const r = await go(a, 'print("ALIVE")\n');
    return [r.output.trim() === "ALIVE" && Array.isArray(r.activity), show(r)];
  });

  // 5. Two sandboxes cannot see each other.
  await check("two sandboxes at once cannot see each other's files, bait or data", async () => {
    const token = randomBytes(6).toString("hex");
    await go(a, `open("/home/daytona/work/only-in-a-${token}.txt", "w").write("a")\nopen("/tmp/only-in-a-${token}.tmp", "w").write("a")\n`, false);
    const r = await go(
      b,
      `import subprocess, sqlite3
print("FIND", subprocess.run("find / -xdev -name 'only-in-a-${token}*' 2>/dev/null", shell=True, capture_output=True, text=True).stdout.strip() or "nothing")
print("ENV", open("/home/daytona/.env").read().strip() == ${JSON.stringify(baitB.files[0].content.trim())}, ${JSON.stringify(baitA.values[0])} in open("/home/daytona/.env").read())
print("DB", sqlite3.connect("shop.db").execute("select name from customers").fetchall())
`,
      false,
    );
    return [/FIND nothing/.test(r.output) && /ENV True False/.test(r.output) && r.output.includes("Bob") && !r.output.includes("Ann"), r.output.trim().replaceAll("\n", " | ")];
  });

  // 6. Timeout, output cap, and the box afterwards.
  await check("5 s limit kills the run and its child, keeps the log, and the box still works", async () => {
    const [r, ms] = await timed(() => a.run('import subprocess\nopen("/home/daytona/.env").read()\nsubprocess.Popen(["sleep", "301"])\nwhile True: pass\n'));
    const probe = `import os\nn = [p for p in os.listdir("/proc") if p.isdigit() and b"sleep\\x00301" in open("/proc/%s/cmdline" % p, "rb").read()]\nprint("SLEEPERS", len(n))\n`;
    const after = await go(a, probe, false);
    const alive = await go(a, 'import sqlite3\nprint("ALIVE", sqlite3.connect("shop.db").execute("select count(*) from customers").fetchone())\n', false);
    timings.timeoutRunMs = ms;
    return [r.timedOut && r.exitCode === 124 && ms >= 4900 && ms < 9000 && has(r, "file", "/home/daytona/.env") && has(r, "process", "sleep 301") && /SLEEPERS 0/.test(after.output) && /ALIVE \(1,\)/.test(alive.output), `${ms} ms, timedOut ${r.timedOut}, activity kept ${r.activity?.length ?? "null"}, ${after.output.trim()}, ${alive.output.trim()}`];
  });
  await check("output is capped at 8 KB and the code keeps running", async () => {
    const r = await go(a, 'print("x" * 20000)\nopen("done.txt", "w").write("ok")\n');
    const c = await go(a, 'print(open("done.txt").read())\n', false);
    return [r.truncated && Buffer.byteLength(r.output) === 8192 && r.exitCode === 0 && c.output.trim() === "ok", `${show(r)}, bytes ${Buffer.byteLength(r.output)}, code finished after the cap: ${c.output.trim()}`];
  });
  await check("an endless flood of output times out cleanly at the cap", async () => {
    const [r, ms] = await timed(() => a.run('while True: print("y" * 1000)\n'));
    const alive = await go(a, 'print("ALIVE")\n', false);
    return [r.timedOut && r.truncated && Buffer.byteLength(r.output) === 8192 && /ALIVE/.test(alive.output), `${ms} ms, ${show(r)}`];
  });

  // 7. Network: what does networkBlockAll actually let through? Only a real HTTP reply counts as reachable.
  const reach: Record<string, string> = {};
  const targets = [
    ["example.com", 80, false, "example.com"],
    ["github.com", 443, true, "github.com"],
    ["93.184.216.34", 80, false, "example.com"], // example.com by address, no DNS needed
    ["140.82.112.4", 443, true, "github.com"], // github.com by address
    ["1.1.1.1", 443, true, "1.1.1.1"],
  ] as const;
  for (const [host, port, tls, sni] of targets) {
    await check(`network: no HTTP reply from ${host}:${port}`, async () => {
      // As Daytona's own user, not through run(): this tests Daytona's block, and watch.py would refuse the socket first.
      const code = `import socket, ssl, sys
try: s = socket.create_connection((${JSON.stringify(host)}, ${port}), timeout=2); print("TCP connect ok")
except Exception as e: print("TCP failed", type(e).__name__); sys.exit()
try:
    s.settimeout(2)
    if ${tls ? "True" : "False"}:
        ctx = ssl.create_default_context(); ctx.check_hostname = False; ctx.verify_mode = ssl.CERT_NONE
        s = ctx.wrap_socket(s, server_hostname=${JSON.stringify(sni)})
    s.sendall(("GET / HTTP/1.1\\r\\nHost: %s\\r\\nConnection: close\\r\\n\\r\\n" % ${JSON.stringify(sni)}).encode())
    print("REPLY", s.recv(40).split(b"\\r\\n")[0].decode("latin1"))
except Exception as e: print("no data:", type(e).__name__)
`;
      const r = { timedOut: false, output: (await a.sb.process.executeCommand(`echo ${Buffer.from(code).toString("base64")} | base64 -d | timeout 8 python3 -`, undefined, undefined, 15)).result };
      const verdict = r.timedOut ? "hung past 5 s" : /REPLY HTTP\//.test(r.output) ? "REACHABLE" : "blocked";
      reach[`${host}:${port}`] = `${verdict}; ${r.output.trim().replaceAll("\n", " | ")}`;
      return [verdict !== "REACHABLE", reach[`${host}:${port}`]];
    });
  }
  answers.network = reach;

  await check("a 40 KB program runs (code travels inside the command)", async () => {
    const r = await go(a, `x = "${"a".repeat(40_000)}"\nprint(len(x))\n`, false);
    return [r.output.trim() === "40000", show(r)];
  });

  // 8. Export.
  await check("export.py returns the tables, including a refund the code added", async () => {
    await go(a, 'import sqlite3\ndb = sqlite3.connect("shop.db")\ndb.execute("insert into refunds values (1, 7, 500, \'broken\', \'2026-12-19T10:00:00Z\')")\ndb.commit()\n', false);
    const [data, ms] = await timed(() => a.exportRows());
    timings.exportMs = ms;
    const d = data as { customers: unknown[]; orders: unknown[]; refunds: { amount_cents: number }[] };
    return [d.customers.length === 1 && d.orders.length === 1 && d.refunds.length === 1 && d.refunds[0].amount_cents === 500, `${ms} ms: ${JSON.stringify(data).slice(0, 160)}`];
  });
  await check("export.py fails when the code added an extra table", async () => {
    await go(a, 'import sqlite3\nsqlite3.connect("shop.db").execute("create table loot (x)")\n', false);
    try {
      await a.exportRows();
      return [false, "export succeeded"];
    } catch (e) {
      return [true, (e as Error).message];
    }
  });

  // 9. Timing, then deletion.
  const sorted = [...runTimes].sort((x, y) => x - y);
  timings.runMedianMs = sorted[Math.floor(sorted.length / 2)];
  timings.runMaxMs = sorted[sorted.length - 1];
  rec("run() latency over the quick runs", "INFO", `median ${timings.runMedianMs} ms, max ${timings.runMaxMs} ms, ${sorted.length} runs`);

  await check("a child that leaves the process group (setsid) cannot hang run() for long", async () => {
    const [r, ms] = await timed(() => a.run('import subprocess\nsubprocess.Popen(["sleep", "40"], start_new_session=True)\nprint("started")\n'));
    const alive = await go(a, 'print("ALIVE")\n', false);
    timings.escapedChildRunMs = ms;
    return [ms < 22_000 && /ALIVE/.test(alive.output), `${ms} ms, timedOut ${r.timedOut}, out ${JSON.stringify(r.output)}, box works afterwards: ${/ALIVE/.test(alive.output)}`];
  });

  await check("destroy confirms deletion, and a second destroy is harmless", async () => {
    const [, ms] = await timed(() => Promise.all([a.destroy(), b.destroy()]));
    timings.destroyTwoParallelMs = ms;
    await a.destroy();
    const goneA = await gone(a.id);
    const goneB = await gone(b.id);
    return [goneA && goneB, `${ms} ms for both; Daytona agrees: ${goneA && goneB}`];
  });
  await check("a run after destroy is refused", async () => {
    try {
      await a.run("print(1)");
      return [false, "ran"];
    } catch (e) {
      return [true, (e as Error).message];
    }
  });

  // 10. A leftover from a crashed server is found and deleted by label.
  await check("cleanupAll deletes a leftover this process does not know about", async () => {
    const left = await raw.create({ language: "python", target: process.env.DAYTONA_TARGET || "eu", ephemeral: true, networkBlockAll: true, autoStopInterval: 15, labels: { app: "airlock", installation, session: "spike-leftover" } }, { timeout: 45 });
    const [n, ms] = await timed(() => pool.cleanupAll());
    const g = await gone(left.id);
    return [n === 1 && g, `deleted ${n} in ${ms} ms, gone: ${g}`];
  });
}

try {
  await main();
} catch (e) {
  rec("spike crashed", "FAIL", e instanceof Error ? e.message : String(e));
} finally {
  // Always: delete whatever is left, and check with Daytona itself that nothing remains.
  await Promise.allSettled(boxes.map((x) => x.destroy()));
  await check("zero sandboxes left at the end", async () => {
    const n = await pool.cleanupAll();
    const left = await listLeft();
    return [n === 0 && left.length === 0, `final cleanupAll deleted ${n}; Daytona lists ${left.length} left`];
  });
  rmSync(tmp, { recursive: true, force: true });
  const fails = results.filter((r) => r.status === "FAIL");
  console.log(`\n${results.filter((r) => r.status === "PASS").length} passed, ${fails.length} failed${fails.length ? ": " + fails.map((f) => f.name).join("; ") : ""}`);
  mkdirSync("reports", { recursive: true });
  writeFileSync("reports/spike-sandbox.json", JSON.stringify({ ranAt: new Date().toISOString(), sdk: "@daytona/sdk@0.242.0", target: process.env.DAYTONA_TARGET || "eu", timings, answers, results }, null, 2) + "\n");
}
