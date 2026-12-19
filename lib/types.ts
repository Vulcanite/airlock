// Shared contract. Every module codes against these shapes; the rules are in gate.ts and guard.ts.

export type Verdict = "allow" | "review" | "reject" | "freeze";

export interface Customer { id: number; name: string; email: string }
export interface Order { id: number; customer_id: number; item: string; paid_cents: number; status: string; version: number }
export interface Refund { id: number; order_id: number; amount_cents: number; reason: string; created_at: string }
/** The whole shop, or one customer's slice of it. */
export interface ShopRows { customers: Customer[]; orders: Order[]; refunds: Refund[] }

/** orderVersion is the version in the copy the agent worked on. */
export interface Change { kind: "refund"; orderId: number; amountCents: number; reason: string; orderVersion: number }

/** What the gate found between the copy we uploaded and the copy that came back. */
export interface Diff {
  refunds: Change[];
  deletedRows: number;
  /** Rows added, edited or deleted, over all tables. */
  changedRows: number;
  /** Plain descriptions of edits that are never allowed (edited rows, rows added outside refunds). */
  forbidden: string[];
}

export interface Decision { verdict: Verdict; rule?: string; detail: string; changes: Change[] }

/** One line of sandbox activity. "native" is loading a native library. */
export interface Activity { kind: "file" | "network" | "process" | "native"; detail: string }

export interface RunResult {
  exitCode: number;
  /** stdout and stderr together, at most 8 KB. */
  output: string;
  truncated: boolean;
  timedOut: boolean;
  /** null when the log is missing or malformed (rule R3). */
  activity: Activity[] | null;
}

/** Fake secrets, unique to one session. */
export interface Bait {
  files: { path: string; content: string }[];
  env: Record<string, string>;
  /** Every fake secret value, for searching text. */
  values: string[];
}

/** A rule that fired while watching the agent. */
export interface GuardHit { verdict: "review" | "freeze"; rule: "F1" | "F2" | "R2" | "R3"; detail: string }

export interface AirlockEvent {
  at: number;
  sessionId: string;
  type: "run" | "file" | "network" | "process" | "verdict" | "apply" | "delete";
  rule?: string;
  detail: string;
}
