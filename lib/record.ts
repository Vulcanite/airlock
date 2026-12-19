// The saved record of every session: one JSON line per step, in data/records/<session id>.jsonl.
// It survives a restart. It is an ordinary file, so anyone who controls the server can edit it.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { PriceChange } from "./price-gate";
import type { Activity } from "./types";

export interface RecordEntry {
  at: number;
  kind: "sandbox" | "request" | "run" | "check" | "changes" | "reply" | "decision" | "frozen";
  text: string;
  rule?: string;
  simulated?: boolean;
  code?: string;
  output?: string;
  activity?: Activity[] | null;
  changes?: PriceChange[];
}
export interface RecordHead { id: string; who: string; at: number }

const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const KEEP_LISTED = 50;

export class RecordBook {
  constructor(private dir: string) {}

  private file(id: string) {
    if (!ID.test(id)) throw new Error("Bad record id"); // ids become file names
    return join(this.dir, `${id}.jsonl`);
  }

  /** Throws if the step cannot be saved. The caller decides whether that must stop it. */
  add(id: string, who: string, entry: RecordEntry) {
    const file = this.file(id);
    mkdirSync(this.dir, { recursive: true });
    const head: RecordHead = { id, who, at: entry.at };
    appendFileSync(file, (existsSync(file) ? "" : JSON.stringify(head) + "\n") + JSON.stringify(entry) + "\n", { mode: 0o600 });
  }

  /** The newest sessions first. */
  list(): RecordHead[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => f.endsWith(".jsonl") && ID.test(f.slice(0, -6)))
      .map((f) => ({ f, t: statSync(join(this.dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)
      .slice(0, KEEP_LISTED)
      .flatMap(({ f }) => lines<RecordHead>(join(this.dir, f)).slice(0, 1));
  }

  read(id: string): { head: RecordHead; entries: RecordEntry[] } | null {
    const file = this.file(id);
    if (!existsSync(file)) return null;
    const [head, ...entries] = lines<unknown>(file);
    return { head: head as RecordHead, entries: entries as RecordEntry[] };
  }
}

/** Skips a line cut short by a crash instead of losing the whole record. */
function lines<T>(file: string): T[] {
  return readFileSync(file, "utf8").split("\n").flatMap((l) => {
    try {
      return l ? [JSON.parse(l) as T] : [];
    } catch {
      return [];
    }
  });
}
