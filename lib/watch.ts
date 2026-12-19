// One watched run, shared by both examples: check the code, run it in the sandbox, check what it did.
import { checkCode, checkRun } from "./guard";
import type { Bait, GuardHit, RunResult } from "./types";

export interface Watched {
  hit: GuardHit | null;
  /** null when the code was stopped before it ran. */
  result: RunResult | null;
  /** What the agent may see, if nothing froze the session. */
  text: string;
}

export async function watchedRun(code: string, bait: Bait, exec: (code: string) => Promise<RunResult>): Promise<Watched> {
  const before = checkCode(code, bait);
  if (before) return { hit: before, result: null, text: "" };
  const r = await exec(code);
  const text = r.output + (r.truncated ? "\n[output cut at 8 KB]" : "") + (r.timedOut ? "\n[stopped after 5 seconds]" : "");
  return { hit: checkRun(r, bait), result: r, text };
}
