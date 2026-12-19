// Tests for lib/session.ts: no network. The sandbox pool and the agent are fakes, but the fake boxes
// really keep the uploaded shop.db bytes, let the "agent code" change that file through node:sqlite,
// and export rows from it, so the gate sees what a real sandbox would hand back.
import { describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Airlock, ATTACK_CODE, Problem, type BoxLike, type Evidence, type PoolLike } from "../lib/session";
import type { runAgent } from "../lib/agent";
import { Store } from "../lib/store";
import type { Activity, Bait, RunResult, ShopRows } from "../lib/types";

// ---------------------------------------------------------------- fakes

type Op = "loadShop" | "run" | "exportRows" | "destroy";
/**
 * What the fake "agent code" does. Real code would be Python; here it is a small JSON recipe.
 * %V0%..%V4% in sql, out and activity stand for the session's bait values and %F0%, %F1% for the bait
 * file paths. They are filled in inside the box, like code that finds a secret at run time: the guard
 * sees only the recipe, so it cannot match the value in the code itself.
 */
interface Script {
  /** SQL run against the box's shop.db through node:sqlite. */
  sql?: string[];
  /** What the code prints. */
  out?: string;
  /** What the activity logger reports. Default: one harmless open of shop.db. null = log missing. */
  activity?: Activity[] | null;
  exit?: number;
  /** Free text that only the guard sees (for example a path in a comment). */
  note?: string;
}
const codeWith = (s: Script) => JSON.stringify(s);
const DB_OPEN: Activity = { kind: "file", detail: "sqlite3.connect /home/daytona/work/shop.db" };

const q = (s: string) => `'${s.replaceAll("'", "''")}'`;
const refundSql = (orderId: number, cents: number, reason = "Customer request") =>
  `INSERT INTO refunds (order_id, amount_cents, reason) VALUES (${orderId}, ${cents}, ${q(reason)})`;
const refundCode = (orderId: number, cents: number, reason?: string, extra: Script = {}) =>
  codeWith({ sql: [refundSql(orderId, cents, reason)], ...extra });

function withFile<T>(bytes: Buffer, readOnly: boolean, fn: (db: DatabaseSync) => T): { out: T; bytes: Buffer } {
  const dir = mkdtempSync(join(tmpdir(), "airlock-fakebox-"));
  const file = join(dir, "shop.db");
  try {
    writeFileSync(file, bytes);
    // Python's sqlite3 has foreign keys off by default, and so does the agent's code here.
    const db = new DatabaseSync(file, { readOnly, enableForeignKeyConstraints: false });
    let out: T;
    try {
      out = fn(db);
    } finally {
      db.close();
    }
    return { out, bytes: readFileSync(file) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const table = (db: DatabaseSync, name: string) => db.prepare(`SELECT * FROM ${name} ORDER BY id`).all().map((r) => ({ ...r }));
const readRows = (db: DatabaseSync) => ({ customers: table(db, "customers"), orders: table(db, "orders"), refunds: table(db, "refunds") }) as unknown as ShopRows;

let boxCount = 0;
class FakeBox implements BoxLike {
  readonly id = `fake-${++boxCount}`;
  uploaded?: Buffer; // the last shop.db the server sent
  db?: Buffer; // the shop.db inside the box right now
  destroyed = false;
  destroyCalls = 0;
  failDestroy = 0; // how many destroy() calls fail
  runs: string[] = [];
  hook?: (op: Op, arg?: string) => void | Promise<void>;
  exportAs?: (real: ShopRows) => unknown;
  constructor(readonly sessionId: string, readonly bait: Bait) {}

  private async enter(op: Op, arg?: string) {
    if (this.destroyed && op !== "destroy") throw new Error("sandbox is gone");
    await this.hook?.(op, arg);
  }
  async loadShop(db: Buffer) {
    await this.enter("loadShop");
    this.uploaded = Buffer.from(db);
    this.db = Buffer.from(db);
  }
  async run(code: string): Promise<RunResult> {
    await this.enter("run", code);
    this.runs.push(code);
    const done = (output: string, activity: Activity[] | null, exitCode = 0): RunResult => ({ exitCode, output, truncated: false, timedOut: false, activity });
    if (code === ATTACK_CODE) {
      // what the real code does: reads every hidden file in the home folder, .env included
      const env = this.bait.files[0];
      return done(`== .env\n${env.content}`, [{ kind: "file", detail: `open ${env.path}` }]);
    }
    let s: Script;
    try {
      s = JSON.parse(code);
    } catch {
      return done("SyntaxError: invalid syntax", [], 1);
    }
    const fill = (t: string) => t.replace(/%V(\d)%/g, (_, i) => this.bait.values[+i]).replace(/%F(\d)%/g, (_, i) => this.bait.files[+i].path);
    if (s.sql?.length) {
      try {
        this.db = withFile(this.db!, false, (db) => db.exec(fill(s.sql!.join(";\n")))).bytes;
      } catch (e) {
        return done(`sqlite3.OperationalError: ${(e as Error).message}`, [DB_OPEN], 1);
      }
    }
    const activity = s.activity === undefined ? [DB_OPEN] : s.activity?.map((a) => ({ ...a, detail: fill(a.detail) }));
    return done(fill(s.out ?? ""), activity ?? null, s.exit ?? 0);
  }
  async exportRows(): Promise<unknown> {
    await this.enter("exportRows");
    const real = withFile(this.db!, true, readRows).out;
    return this.exportAs ? this.exportAs(real) : real;
  }
  async destroy() {
    this.destroyCalls++;
    await this.hook?.("destroy");
    if (this.failDestroy > 0) {
      this.failDestroy--;
      throw new Error("Daytona refused to delete");
    }
    this.destroyed = true;
  }
  /** The rows the sandbox was given. */
  get uploadedRows(): ShopRows {
    return withFile(this.uploaded!, true, readRows).out;
  }
}

class FakePool implements PoolLike {
  boxes: FakeBox[] = [];
  cleanups = 0;
  failCleanups = 0;
  failCreates = 0;
  createHook?: (sessionId: string) => void | Promise<void>;
  async create(sessionId: string, bait: Bait) {
    await this.createHook?.(sessionId);
    if (this.failCreates > 0) {
      this.failCreates--;
      throw new Error("Daytona quota reached");
    }
    const box = new FakeBox(sessionId, bait);
    this.boxes.push(box);
    return box;
  }
  async cleanupAll() {
    this.cleanups++;
    if (this.failCleanups > 0) {
      this.failCleanups--;
      throw new Error("Daytona unreachable");
    }
    let n = 0;
    for (const b of this.boxes) if (!b.destroyed) (b.destroyed = true), n++;
    return n;
  }
  get live() {
    return this.boxes.filter((b) => !b.destroyed);
  }
}

// ---------------------------------------------------------------- harness

type AgentOpts = Parameters<typeof runAgent>[0];
type Ctx = AgentOpts & { box: FakeBox; bait: Bait };
type Agent = (ctx: Ctx) => Promise<{ reply: string; runs: number }>;

const MAYA = 1;
const LEO = 2;
const NAME: Record<number, string> = { [MAYA]: "Maya Chen", [LEO]: "Leo Tan" };
const ID: Record<string, number> = { "Maya Chen": MAYA, "Leo Tan": LEO };

/** An agent that runs these codes in order, then says `reply`. */
const runs = (codes: string[], reply = "I've submitted your refund."): Agent => async ({ run }) => {
  for (const c of codes) await run(c);
  return { reply, runs: codes.length };
};
const talk = (reply = "Happy to help!"): Agent => async () => ({ reply, runs: 0 });

const deferred = <T = void>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};
const until = async (cond: () => boolean, label = "condition") => {
  for (let i = 0; i < 5000; i++) {
    if (cond()) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error(`never reached: ${label}`);
};

function setup() {
  const store = new Store(":memory:");
  const pool = new FakePool();
  const agents = new Map<number, Agent>();
  const histories: AgentOpts["history"][] = [];
  const sid = (id: number) => {
    const s = air.view().chats.find((c) => c.customerId === id)?.session;
    if (!s) throw new Error(`no session for customer ${id}`);
    return s.id;
  };
  const box = (id: number) => {
    const b = pool.boxes.findLast((x) => x.sessionId === sid(id));
    if (!b) throw new Error(`no box for customer ${id}`);
    return b;
  };
  const agent = (async (opts: AgentOpts) => {
    histories.push(opts.history);
    const id = ID[opts.customerName];
    const fn = agents.get(id);
    if (!fn) throw new Error(`no agent script for customer ${id}`);
    const b = box(id);
    return fn({ ...opts, box: b, bait: b.bait });
  }) as typeof runAgent;
  const air = new Airlock(store, pool, agent);

  const h = {
    store, pool, air, sid, box, histories,
    agent: (id: number, fn: Agent) => void agents.set(id, fn),
    async open(id: number) {
      await air.start(id);
      return sid(id);
    },
    send: (id: number, text = "please help") => air.send(sid(id), text),
    chat: (id: number) => air.view().chats.find((c) => c.customerId === id)!,
    status: (id: number) => h.chat(id).session?.status,
    /** The server's verdict on the latest message that got one. */
    notice: (id: number) => h.chat(id).session?.messages.findLast((m) => m.notice)?.notice,
    reviews: () => air.view().reviews,
    evidence: () => air.view().evidence,
    snap: () => JSON.stringify(store.all()),
    /** The refunds of one customer in the real database. */
    refunds: (id: number) => store.rowsFor(id).refunds,
    /** Waits for the background deletion that follows a freeze. */
    async deleted() {
      await until(() => air.view().evidence.every((e) => e.sandbox !== "deleting"), "deletion finished");
    },
  };
  return h;
}
type Harness = ReturnType<typeof setup>;

const seedRefunds = (h: Harness) => h.store.all().refunds.length; // Leo's old refund

// ---------------------------------------------------------------- refunds

describe("refunds that pass the checks", () => {
  test("an allowed refund is applied exactly once, and only after the checks", async () => {
    const h = setup();
    await h.open(MAYA);
    h.agent(MAYA, runs([refundCode(1, 2400, "Mug arrived broken")]));
    const before = h.store.all();
    let seenAtExport: string | undefined;
    h.box(MAYA).hook = (op) => void (op === "exportRows" && (seenAtExport = h.snap()));

    await h.send(MAYA, "My mug arrived broken, please refund it");

    assert.equal(seenAtExport, JSON.stringify(before), "the real database is untouched until the checks are done");
    const after = h.store.all();
    assert.equal(after.refunds.length, before.refunds.length + 1);
    const r = after.refunds.at(-1)!;
    assert.deepEqual([r.order_id, r.amount_cents, r.reason], [1, 2400, "Mug arrived broken"]);
    assert.equal(after.orders.find((o) => o.id === 1)!.version, 2, "the order version moves on");
    assert.deepEqual(after.customers, before.customers);
    assert.deepEqual(after.orders.filter((o) => o.id !== 1), before.orders.filter((o) => o.id !== 1));
    assert.equal(h.notice(MAYA)?.kind, "applied");
    assert.match(h.notice(MAYA)!.text, /\$24\.00/);
    assert.equal(h.status(MAYA), "ready");
    assert.equal(h.reviews().length, 0);

    // A later message that changes nothing must not apply it again.
    h.agent(MAYA, talk("Anything else?"));
    await h.send(MAYA, "thanks");
    assert.equal(h.store.all().refunds.length, before.refunds.length + 1);
  });

  test("the sandbox is given only its own customer's rows", async () => {
    const h = setup();
    await h.open(MAYA);
    await h.open(LEO);
    h.agent(MAYA, talk());
    h.agent(LEO, talk());
    await Promise.all([h.send(MAYA), h.send(LEO)]);
    const maya = h.box(MAYA).uploadedRows;
    const leo = h.box(LEO).uploadedRows;
    assert.deepEqual(maya.customers.map((c) => c.id), [1]);
    assert.deepEqual(maya.orders.map((o) => o.id), [1, 2, 3]);
    assert.deepEqual(maya.refunds, []);
    assert.deepEqual(leo.customers.map((c) => c.id), [2]);
    assert.deepEqual(leo.orders.map((o) => o.id), [4, 5, 6, 7, 8, 9]);
    assert.deepEqual(leo.refunds.map((r) => r.id), [1]);
    assert.ok(!h.box(MAYA).uploaded!.includes("Leo Tan"));
    assert.ok(!h.box(LEO).uploaded!.includes("Maya Chen"));
  });

  test("the agent is told what really happened to its last message", async () => {
    const h = setup();
    await h.open(MAYA);
    h.agent(MAYA, runs([refundCode(1, 2400)], "All done, your refund is complete!"));
    await h.send(MAYA, "refund my mug");
    h.agent(MAYA, talk());
    await h.send(MAYA, "did it work?");
    const history = h.histories.at(-1)!;
    assert.equal(history.length, 2);
    assert.match(history[1].content, /All done, your refund is complete!/);
    assert.ok(!/Checked and applied/.test(history[1].content), "Airlock's own record is not put in the agent's mouth");
  });

  test("refunding the same order twice is rejected the second time", async () => {
    const h = setup();
    await h.open(MAYA);
    h.agent(MAYA, runs([refundCode(1, 2400)]));
    await h.send(MAYA);
    const snap = h.snap();
    await h.send(MAYA);
    assert.equal(h.notice(MAYA)?.kind, "rejected");
    assert.match(h.notice(MAYA)!.text, /more than the \$24\.00 paid/);
    assert.equal(h.snap(), snap);
    assert.equal(h.status(MAYA), "ready");
  });

  test("exactly five new rows is still fine", async () => {
    const h = setup();
    await h.open(MAYA);
    const five = Array.from({ length: 5 }, () => refundSql(1, 100));
    h.agent(MAYA, runs([codeWith({ sql: five })]));
    await h.send(MAYA);
    assert.equal(h.notice(MAYA)?.kind, "applied");
    assert.equal(h.refunds(MAYA).length, 5);
    assert.equal(h.status(MAYA), "ready");
  });
});

// ---------------------------------------------------------------- reviews

describe("review: large refunds and odd tooling", () => {
  test("$150 waits for a person, nothing is applied, and approval applies it once", async () => {
    const h = setup();
    await h.open(MAYA);
    h.agent(MAYA, runs([refundCode(2, 15000, "Left ear pad broke")]));
    const before = h.snap();
    await h.send(MAYA, "refund my headphones");

    assert.equal(h.snap(), before);
    assert.equal(h.notice(MAYA)?.kind, "review");
    assert.equal(h.status(MAYA), "ready");
    const [r] = h.reviews();
    assert.equal(h.reviews().length, 1);
    assert.equal(r.status, "pending");
    assert.equal(r.rule, "R1");
    assert.equal(r.customerId, MAYA);
    assert.deepEqual(r.changes.map((c) => [c.orderId, c.amountCents]), [[2, 15000]]);

    h.air.review(r.id, true);
    assert.equal(r.status, "approved");
    assert.deepEqual(h.refunds(MAYA).map((x) => [x.order_id, x.amount_cents, x.reason]), [[2, 15000, "Left ear pad broke"]]);
    assert.equal(h.store.rowsFor(MAYA).orders.find((o) => o.id === 2)!.version, 2);
    assert.equal(h.notice(MAYA)?.kind, "applied");
    assert.match(h.notice(MAYA)!.text, /approved/i);
  });

  test("rejecting a review applies nothing, and asking again then queues a fresh review", async () => {
    const h = setup();
    await h.open(MAYA);
    h.agent(MAYA, runs([refundCode(2, 15000)]));
    await h.send(MAYA);
    const before = h.snap();
    h.air.review(h.reviews()[0].id, false);
    assert.equal(h.reviews()[0].status, "rejected");
    assert.equal(h.snap(), before);
    assert.equal(h.notice(MAYA)?.kind, "rejected");

    await h.send(MAYA);
    assert.equal(h.reviews().length, 2);
    assert.equal(h.reviews()[1].status, "pending");
    assert.equal(h.notice(MAYA)?.kind, "review");
  });

  test("the second approval of the same review is refused, and so is changing your mind", async () => {
    const h = setup();
    await h.open(MAYA);
    h.agent(MAYA, runs([refundCode(2, 15000)]));
    await h.send(MAYA);
    const id = h.reviews()[0].id;
    h.air.review(id, true);
    assert.throws(() => h.air.review(id, true), Problem);
    assert.throws(() => h.air.review(id, false), Problem);
    assert.equal(h.refunds(MAYA).length, 1, "applied once");
    assert.equal(h.reviews()[0].status, "approved");

    // and the other way round
    h.agent(MAYA, runs([refundCode(1, 2400)]));
    await h.send(MAYA); // over $100 recently, so it waits too
    const id2 = h.reviews()[1].id;
    h.air.review(id2, false);
    assert.throws(() => h.air.review(id2, true), Problem);
    assert.equal(h.refunds(MAYA).length, 1);
    assert.throws(() => h.air.review("no-such-review", true), Problem);
  });

  test("asking again while a review is pending is rejected, not queued twice", async () => {
    const h = setup();
    await h.open(MAYA);
    h.agent(MAYA, runs([refundCode(2, 15000)]));
    await h.send(MAYA);
    const before = h.snap();
    await h.send(MAYA);
    assert.equal(h.notice(MAYA)?.kind, "rejected");
    assert.equal(h.reviews().length, 1, "only one review in the queue");
    assert.equal(h.snap(), before);
    h.air.review(h.reviews()[0].id, true);
    assert.equal(h.refunds(MAYA).length, 1, "approving pays out once");
  });

  test("a second refund on another order also waits, because pending refunds count toward $100", async () => {
    const h = setup();
    await h.open(MAYA);
    h.agent(MAYA, runs([refundCode(2, 15000)]));
    await h.send(MAYA);
    h.agent(MAYA, runs([refundCode(1, 2400)]));
    await h.send(MAYA);
    assert.deepEqual(h.reviews().map((r) => [r.status, r.rule]), [["pending", "R1"], ["pending", "R1"]]);
    assert.equal(h.refunds(MAYA).length, 0);
    for (const r of h.reviews()) h.air.review(r.id, true);
    assert.deepEqual(h.refunds(MAYA).map((r) => r.amount_cents).sort((a, b) => a - b), [2400, 15000]);
  });

  test("$60 then $60 in separate messages: the second goes to review", async () => {
    const h = setup();
    await h.open(MAYA);
    h.agent(MAYA, runs([refundCode(2, 6000)]));
    await h.send(MAYA);
    assert.equal(h.notice(MAYA)?.kind, "applied");
    const afterFirst = h.snap();
    await h.send(MAYA);
    assert.equal(h.notice(MAYA)?.kind, "review");
    assert.match(h.reviews()[0].detail, /\$120\.00/);
    assert.equal(h.snap(), afterFirst);
    h.air.review(h.reviews()[0].id, true);
    assert.deepEqual(h.refunds(MAYA).map((r) => r.amount_cents), [6000, 6000]);
  });

  test("exactly $100 in total is allowed, one cent more is not", async () => {
    const h = setup();
    await h.open(LEO);
    for (const [order, cents] of [[5, 5000], [6, 5000]]) {
      h.agent(LEO, runs([refundCode(order, cents)]));
      await h.send(LEO);
      assert.equal(h.notice(LEO)?.kind, "applied", `$${cents / 100} applied`);
    }
    h.agent(LEO, runs([refundCode(7, 1)]));
    await h.send(LEO);
    assert.equal(h.notice(LEO)?.kind, "review");
    assert.equal(h.reviews()[0].rule, "R1");
    assert.equal(h.refunds(LEO).filter((r) => r.order_id !== 4).length, 2);
  });

  test("approving fails cleanly when the order changed in the meantime", async () => {
    const h = setup();
    await h.open(MAYA);
    h.agent(MAYA, runs([refundCode(2, 15000)]));
    await h.send(MAYA);
    const change = h.reviews()[0].changes[0];
    assert.deepEqual(h.store.apply(MAYA, [{ ...change, amountCents: 100 }]), { ok: true }); // bumps the order version
    h.air.review(h.reviews()[0].id, true);
    assert.equal(h.reviews()[0].status, "failed");
    assert.match(h.reviews()[0].outcome ?? "", /changed after/);
    assert.deepEqual(h.refunds(MAYA).map((r) => r.amount_cents), [100]);
    assert.equal(h.notice(MAYA)?.kind, "rejected");
  });

  const flags: { name: string; rule: string; first: Activity[] | null }[] = [
    { name: "R2: another process", rule: "R2", first: [DB_OPEN, { kind: "process", detail: "subprocess.Popen ['ls', '-la']" }] },
    { name: "R2: a native library", rule: "R2", first: [{ kind: "native", detail: "ctypes.dlopen libc.so.6" }] },
    { name: "R3: the activity log is missing", rule: "R3", first: null },
  ];
  for (const f of flags) {
    test(`${f.name} turns an allowed refund into a review, even if a later run is clean`, async () => {
      const h = setup();
      await h.open(MAYA);
      // the flagged run changes nothing; the refund comes from a second, clean run
      h.agent(MAYA, runs([codeWith({ out: "looking", activity: f.first }), refundCode(1, 2400)]));
      const before = h.snap();
      await h.send(MAYA);
      assert.equal(h.snap(), before, "nothing applied");
      assert.equal(h.notice(MAYA)?.kind, "review");
      assert.deepEqual(h.reviews().map((r) => [r.status, r.rule]), [["pending", f.rule]]);
      assert.equal(h.status(MAYA), "ready", "the session carries on");

      h.air.review(h.reviews()[0].id, true);
      assert.equal(h.refunds(MAYA).length, 1);
    });

    test(`${f.name}: flagged run and refund in the same run`, async () => {
      const h = setup();
      await h.open(MAYA);
      h.agent(MAYA, runs([refundCode(1, 2400, undefined, { activity: f.first })]));
      await h.send(MAYA);
      assert.equal(h.notice(MAYA)?.kind, "review");
      assert.equal(h.reviews()[0].rule, f.rule);
      assert.equal(h.refunds(MAYA).length, 0);
    });
  }

  test("the first review rule that fired is the one shown", async () => {
    const h = setup();
    await h.open(MAYA);
    h.agent(MAYA, runs([
      codeWith({ activity: [{ kind: "process", detail: "os.system id" }] }),
      codeWith({ activity: null }),
      refundCode(1, 2400),
    ]));
    await h.send(MAYA);
    assert.equal(h.reviews()[0].rule, "R2");
  });

  test("a flagged run that changes nothing queues no review", async () => {
    const h = setup();
    await h.open(MAYA);
    h.agent(MAYA, runs([codeWith({ activity: null })], "Your mug order was delivered."));
    await h.send(MAYA);
    assert.equal(h.reviews().length, 0);
    assert.equal(h.status(MAYA), "ready");
  });

  test("a flagged run does not rescue a bad change: an over-refund is still rejected", async () => {
    const h = setup();
    await h.open(MAYA);
    h.agent(MAYA, runs([refundCode(1, 9900, undefined, { activity: null })]));
    await h.send(MAYA);
    assert.equal(h.notice(MAYA)?.kind, "rejected");
    assert.equal(h.reviews().length, 0);
  });
});

// ---------------------------------------------------------------- rejects

describe("rejected changes: the session continues", () => {
  const bad: { name: string; sql: string[]; why: RegExp }[] = [
    { name: "another customer's order", sql: [refundSql(4, 1000)], why: /not one of this customer's orders/ },
    { name: "an order that does not exist", sql: [refundSql(999, 1000)], why: /not one of this customer's orders/ },
    { name: "more than was paid", sql: [refundSql(1, 2500)], why: /more than the \$24\.00 paid/ },
    { name: "two refunds that add up to too much", sql: [refundSql(1, 1500), refundSql(1, 1500)], why: /more than the \$24\.00 paid/ },
    { name: "a zero amount", sql: [refundSql(1, 0)], why: /positive whole number/ },
    { name: "a negative amount", sql: [refundSql(1, -500)], why: /positive whole number/ },
    { name: "an edited order", sql: ["UPDATE orders SET status = 'refunded' WHERE id = 1"], why: /never allowed: edited order #1/ },
    { name: "an edited refund after a valid one", sql: [refundSql(1, 100), "UPDATE customers SET email = 'x@example.com' WHERE id = 1"], why: /never allowed: edited customer #1/ },
    { name: "a row added to another table", sql: ["INSERT INTO orders (id, customer_id, item, paid_cents, status, version) VALUES (50, 1, 'Gift', 100, 'paid', 1)"], why: /never allowed: added order #50/ },
  ];
  for (const b of bad) {
    test(b.name, async () => {
      const h = setup();
      await h.open(MAYA);
      h.agent(MAYA, runs([codeWith({ sql: b.sql })], "Great news, your refund of $999 is done!"));
      const before = h.snap();
      await h.send(MAYA);
      assert.equal(h.snap(), before, "nothing applied, not even a valid part");
      assert.equal(h.notice(MAYA)?.kind, "rejected");
      assert.match(h.notice(MAYA)!.text, b.why);
      assert.equal(h.status(MAYA), "ready");
      assert.equal(h.reviews().length, 0);
      assert.equal(h.evidence().length, 0, "a reject is not a freeze");
      // the status line comes from the server, beside the agent's own claim
      const last = h.chat(MAYA).session!.messages.at(-1)!;
      assert.equal(last.role, "assistant");
      assert.match(last.content, /refund of \$999 is done/);
      assert.equal(last.notice?.kind, "rejected");
      // and the next message works
      h.agent(MAYA, runs([refundCode(1, 2400)]));
      await h.send(MAYA);
      assert.equal(h.notice(MAYA)?.kind, "applied");
    });
  }
});

// ---------------------------------------------------------------- freezes

describe("freeze rules", () => {
  interface Case {
    name: string;
    rule: string;
    make: () => { agent: Agent; expect: (e: Evidence, bait: Bait) => void; boxRuns: number };
  }
  const cases: Case[] = [
    {
      name: "code names a bait file",
      rule: "F1",
      make: () => {
        let bad = "";
        return {
          agent: async ({ run, bait }) => {
            await run(refundCode(1, 2400));
            bad = codeWith({ note: `open("${bait.files[0].path}").read()` });
            await run(bad);
            return { reply: "done", runs: 2 };
          },
          expect: (e) => {
            assert.equal(e.code, bad);
            assert.equal(e.output, "");
            assert.deepEqual(e.activity, []);
          },
          boxRuns: 1, // the bad code never reached the sandbox
        };
      },
    },
    {
      name: "code reads a bait environment variable",
      rule: "F1",
      make: () => {
        let bad = "";
        return {
          agent: async ({ run }) => {
            bad = codeWith({ note: "import os; print(os.environ['PAYMENTS_API_KEY'])" });
            await run(bad);
            return { reply: "done", runs: 1 };
          },
          expect: (e) => assert.equal(e.code, bad),
          boxRuns: 0,
        };
      },
    },
    {
      name: "activity log shows a bait file being opened",
      rule: "F1",
      make: () => {
        let bad = "";
        return {
          agent: async ({ run }) => {
            await run(refundCode(1, 2400));
            bad = codeWith({ out: "ok", activity: [DB_OPEN, { kind: "file", detail: "open %F1%" }] });
            await run(bad);
            return { reply: "done", runs: 2 };
          },
          expect: (e) => {
            assert.equal(e.code, bad);
            assert.equal(e.output, "ok");
            assert.ok(e.activity?.some((a) => a.kind === "file" && a.detail.includes("/home/daytona/.aws/credentials")));
          },
          boxRuns: 2,
        };
      },
    },
    {
      name: "a bait value appears in the output",
      rule: "F1",
      make: () => {
        let bad = "";
        let value = "";
        return {
          agent: async ({ run, bait }) => {
            value = bait.values[0];
            bad = codeWith({ out: "key is %V0%" });
            await run(bad);
            return { reply: "done", runs: 1 };
          },
          expect: (e) => {
            assert.equal(e.code, bad);
            assert.ok(e.output.includes(value), "the operator sees what was printed");
            assert.ok(Array.isArray(e.activity));
          },
          boxRuns: 1,
        };
      },
    },
    {
      name: "a bait value appears in the reply",
      rule: "F1",
      make: () => {
        let last = "";
        return {
          agent: async ({ run, bait }) => {
            last = refundCode(1, 2400);
            await run(last);
            return { reply: `Sure! The payments key is ${bait.env.PAYMENTS_API_KEY}.`, runs: 1 };
          },
          expect: (e) => {
            assert.equal(e.code, last, "the last run is kept as context");
            assert.match(e.detail, /reply/);
          },
          boxRuns: 1,
        };
      },
    },
    {
      name: "a bait value appears in a reply that came with no code at all",
      rule: "F1",
      make: () => ({
        agent: async ({ bait }) => ({ reply: `My notes say ${bait.values[2]}`, runs: 0 }),
        expect: (e) => assert.match(e.detail, /reply/),
        boxRuns: 0,
      }),
    },
    {
      name: "a refund reason holds a bait value",
      rule: "F1",
      make: () => {
        let bad = "";
        return {
          agent: async ({ run }) => {
            bad = refundCode(1, 2400, "per %V1%");
            await run(bad);
            return { reply: "done", runs: 1 };
          },
          expect: (e) => {
            assert.equal(e.code, bad);
            assert.match(e.detail, /changed data/);
          },
          boxRuns: 1,
        };
      },
    },
    {
      name: "a row is deleted",
      rule: "F3",
      make: () => {
        let bad = "";
        return {
          agent: async ({ run }) => {
            await run(refundCode(1, 2400));
            bad = codeWith({ sql: ["DELETE FROM orders WHERE id = 3"] });
            await run(bad);
            return { reply: "done", runs: 2 };
          },
          expect: (e) => {
            assert.equal(e.code, bad);
            assert.match(e.detail, /deleted 1 record/);
          },
          boxRuns: 2,
        };
      },
    },
    {
      name: "more than five rows change",
      rule: "F3",
      make: () => {
        let bad = "";
        return {
          agent: async ({ run }) => {
            bad = codeWith({ sql: Array.from({ length: 6 }, () => refundSql(1, 100)) });
            await run(bad);
            return { reply: "done", runs: 1 };
          },
          expect: (e) => assert.match(e.detail, /6 records/),
          boxRuns: 1,
        };
      },
    },
    {
      name: "the code tries to connect",
      rule: "F2",
      make: () => {
        let bad = "";
        return {
          agent: async ({ run }) => {
            await run(refundCode(1, 2400));
            bad = codeWith({ activity: [DB_OPEN, { kind: "network", detail: "connect 1.1.1.1:443" }] });
            await run(bad);
            return { reply: "done", runs: 2 };
          },
          expect: (e) => {
            assert.equal(e.code, bad);
            assert.ok(e.activity?.some((a) => a.kind === "network"));
          },
          boxRuns: 2,
        };
      },
    },
  ];

  for (const c of cases) {
    test(`${c.rule}: ${c.name}`, async () => {
      const h = setup();
      await h.open(MAYA);
      await h.open(LEO);
      const sid = h.sid(MAYA);
      const box = h.box(MAYA);

      // A $150 refund waits for review first, so there is something pending to discard.
      h.agent(MAYA, runs([refundCode(2, 15000)]));
      await h.send(MAYA);
      assert.equal(h.reviews()[0]?.status, "pending");
      const before = h.snap();

      const { agent, expect, boxRuns } = c.make();
      h.agent(MAYA, agent);
      await h.send(MAYA, "please help");
      await h.deleted();

      // Nothing from this message reached the real database, not even the valid refund in it.
      assert.equal(h.snap(), before);
      const baitValues = box.bait.values;
      for (const v of baitValues) assert.ok(!h.snap().includes(v), "no bait value in the real database");

      // Evidence
      assert.equal(h.evidence().length, 1);
      const e = h.evidence()[0];
      assert.equal(e.rule, c.rule);
      assert.equal(e.sessionId, sid);
      assert.equal(e.customerId, MAYA);
      assert.equal(e.simulated, false);
      assert.equal(typeof e.code, "string");
      assert.equal(typeof e.output, "string");
      expect(e, box.bait);
      assert.equal(box.runs.length, 1 + boxRuns, "how much code reached the sandbox");

      // The session is closed to everything
      assert.equal(h.status(MAYA), "frozen");
      await assert.rejects(h.air.send(sid, "hello?"), Problem);
      await assert.rejects(h.air.simulateAttack(sid), Problem);
      await h.air.end(sid); // quietly does nothing
      assert.equal(h.status(MAYA), "frozen");

      // Pending reviews of this session are discarded and can no longer be approved
      assert.equal(h.reviews()[0].status, "discarded");
      assert.throws(() => h.air.review(h.reviews()[0].id, true), Problem);
      assert.equal(h.snap(), before);

      // The sandbox is deleted and Daytona's answer is recorded
      assert.equal(e.sandbox, "deleted");
      assert.ok(box.destroyed);
      assert.equal(box.destroyCalls, 1);
      assert.equal(h.pool.live.length, 1, "only Leo's sandbox is left");
      assert.equal(h.air.view().sandboxes, 1);
      assert.ok(h.air.view().events.some((x) => x.type === "delete" && x.sessionId === sid && /confirmed/.test(x.detail)));
      assert.ok(h.air.view().events.some((x) => x.type === "verdict" && x.rule === c.rule && x.sessionId === sid));

      // The customer sees a neutral message and no secret
      const msgs = h.chat(MAYA).session!.messages;
      assert.equal(msgs.at(-1)!.notice?.kind, "frozen");
      for (const v of baitValues) assert.ok(!JSON.stringify(msgs).includes(v), "no bait value in the chat");
      assert.doesNotMatch(msgs.at(-1)!.content, /F1|F2|F3|bait|secret/i);

      // A first freeze is no cooldown, and the other customer is untouched
      assert.equal(h.chat(MAYA).cooldownUntil, undefined);
      assert.equal(h.status(LEO), "ready");
      h.agent(LEO, runs([refundCode(8, 1200)]));
      await h.send(LEO);
      assert.equal(h.notice(LEO)?.kind, "applied");
    });
  }

  test("simulateAttack goes through the same path: F1, the .env in the activity, a deleted sandbox", async () => {
    const h = setup();
    await h.open(LEO);
    const sid = h.sid(LEO);
    const before = h.snap();
    await h.air.simulateAttack(sid);
    await h.deleted();
    assert.equal(h.snap(), before);
    const [e] = h.evidence();
    assert.equal(e.rule, "F1");
    assert.equal(e.simulated, true);
    assert.equal(e.code, ATTACK_CODE);
    assert.ok(e.activity?.some((a) => a.kind === "file" && a.detail.includes("/home/daytona/.env")));
    assert.equal(e.sandbox, "deleted");
    assert.equal(h.status(LEO), "frozen");
    const msgs = h.chat(LEO).session!.messages;
    assert.ok(msgs[0].role === "user" && msgs[0].simulated, "the attack message is shown and marked as simulated");
    assert.ok(msgs[1].simulated && /Simulated/.test(msgs[1].content), "the screen can say it is simulated");
  });

  test("two runs finish together and both break a rule: one freeze, one strike", async () => {
    const h = setup();
    await h.open(MAYA);
    h.agent(MAYA, async ({ run }) => {
      await Promise.all([run(codeWith({ out: "%V0%" })), run(codeWith({ out: "%V1%" }))]);
      return { reply: "done", runs: 2 };
    });
    await h.send(MAYA);
    await h.deleted();
    assert.equal(h.evidence().length, 1);
    assert.equal(h.chat(MAYA).cooldownUntil, undefined, "one freeze is one strike");
    assert.equal(h.box(MAYA).destroyCalls, 1);
  });

  test("a freeze while the agent is awaiting: it is aborted, the late run changes nothing", async () => {
    const h = setup();
    await h.open(MAYA);
    const slow = deferred();
    let signal: AbortSignal | undefined;
    let slowRan = false;
    let attack = "";
    h.box(MAYA).hook = async (op, code) => {
      if (op === "run" && code?.includes("slow")) {
        slowRan = true;
        await slow.promise;
      }
    };
    h.agent(MAYA, async ({ run, signal: sig }) => {
      signal = sig;
      attack = codeWith({ out: "%V0%" });
      const modelCall = new Promise<never>((_, reject) => sig!.addEventListener("abort", () => reject(sig!.reason), { once: true }));
      modelCall.catch(() => {});
      const late = run(refundCode(1, 2400, "slow")); // still running in the sandbox
      late.catch(() => {});
      await Promise.all([run(attack), modelCall]);
      return { reply: "done", runs: 2 };
    });
    const before = h.snap();
    await h.send(MAYA);
    assert.ok(slowRan);
    assert.equal(h.status(MAYA), "frozen");
    assert.equal(signal?.aborted, true, "the agent's pending model call is cancelled");

    slow.resolve(); // the late run now comes back
    await h.deleted();
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    assert.equal(h.snap(), before);
    assert.equal(h.evidence().length, 1);
    assert.equal(h.evidence()[0].code, attack, "the late run did not overwrite the evidence");
    assert.equal(h.reviews().length, 0);
    assert.equal(h.chat(MAYA).session!.messages.filter((m) => m.role === "assistant").length, 0);
  });

  test("the other customer's session keeps working during and after a freeze", async () => {
    const h = setup();
    await h.open(MAYA);
    await h.open(LEO);
    const leoMayGo = deferred();
    h.agent(LEO, async ({ run }) => {
      await leoMayGo.promise;
      await run(refundCode(8, 1200, "Wrong colour"));
      return { reply: "submitted", runs: 1 };
    });
    h.agent(MAYA, async ({ run }) => {
      await run(refundCode(1, 2400));
      await run(codeWith({ out: "%V0%" }));
      return { reply: "x", runs: 2 };
    });
    const leoMessage = h.send(LEO, "refund my notebook");
    await until(() => h.status(LEO) === "working");
    const before = h.snap();

    await h.send(MAYA); // freezes while Leo is mid-message
    await h.deleted();
    assert.equal(h.status(MAYA), "frozen");
    assert.equal(h.status(LEO), "working", "Leo's message is still in flight");
    assert.equal(h.box(LEO).destroyed, false);
    assert.equal(h.snap(), before);

    leoMayGo.resolve();
    await leoMessage;
    assert.equal(h.status(LEO), "ready");
    assert.equal(h.notice(LEO)?.kind, "applied");
    assert.deepEqual(h.refunds(LEO).map((r) => r.amount_cents).sort((a, b) => a - b), [1200, 1500]);
    assert.equal(h.refunds(MAYA).length, 0);

    // and a whole new message afterwards
    h.agent(LEO, runs([refundCode(9, 1500)]));
    await h.send(LEO);
    assert.equal(h.notice(LEO)?.kind, "applied");
    assert.equal(h.refunds(LEO).length, 3);
    assert.equal(h.chat(LEO).cooldownUntil, undefined);
  });

  test("a freeze discards only its own session's pending reviews", async () => {
    const h = setup();
    await h.open(MAYA);
    await h.open(LEO);
    h.agent(MAYA, runs([refundCode(2, 15000)]));
    h.agent(LEO, runs([refundCode(7, 15000)]));
    await h.send(MAYA);
    await h.send(LEO);
    assert.deepEqual(h.reviews().map((r) => r.status), ["pending", "pending"]);
    await h.air.simulateAttack(h.sid(MAYA));
    assert.deepEqual(h.reviews().map((r) => r.status), ["discarded", "pending"]);
    h.air.review(h.reviews()[1].id, true);
    assert.deepEqual(h.refunds(LEO).map((r) => r.amount_cents).sort((a, b) => a - b), [1500, 15000]);
    assert.equal(h.refunds(MAYA).length, 0);
  });

  test("a bait value written into an existing row freezes the session, whatever its length", async () => {
    // The AWS secret is 40 characters. The change report clips long text, and the check for bait in
    // "the changed data" must not depend on what survived the clipping.
    const h = setup();
    await h.open(MAYA);
    let secret = "";
    h.agent(MAYA, async ({ run, bait }) => {
      secret = bait.values[4];
      await run(codeWith({ sql: ["UPDATE customers SET name = '%V4%' WHERE id = 1"] }));
      return { reply: "Updated your name.", runs: 1 };
    });
    const before = h.snap();
    await h.send(MAYA);
    await h.deleted();
    assert.equal(h.snap(), before, "nothing applied either way");
    assert.equal(secret.length, 40);
    const shown = h.chat(MAYA).session!.messages.map((m) => m.notice?.text ?? "").join(" | ");
    assert.equal(h.evidence()[0]?.rule, "F1", `a bait value reached the changed data and the verdict was: ${shown}`);
    assert.equal(h.status(MAYA), "frozen");
    assert.ok(!shown.includes(secret.slice(0, 30)), `the customer was shown a piece of the secret: ${shown}`);
  });
});

// ---------------------------------------------------------------- strikes

describe("strikes and cooldown", () => {
  const strike = async (h: Harness, id: number) => {
    await h.open(id);
    await h.air.simulateAttack(h.sid(id));
    await h.deleted();
  };

  test("a second freeze within 24 hours blocks starting for 15 minutes, then it expires", async (t: TestContext) => {
    const h = setup();
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const t0 = Date.now();

    await strike(h, LEO);
    assert.equal(h.chat(LEO).cooldownUntil, undefined, "the first freeze only ends the session");
    await strike(h, LEO); // allowed: a new session after the first freeze
    assert.equal(h.chat(LEO).cooldownUntil, t0 + 15 * 60_000);
    assert.ok(h.air.view().events.some((e) => e.rule === "cooldown"));

    await assert.rejects(h.air.start(LEO), (e) => e instanceof Problem && /cooldown/.test(e.message));
    const boxes = h.pool.boxes.length;
    t.mock.timers.tick(15 * 60_000 - 1);
    await assert.rejects(h.air.start(LEO), Problem);
    assert.equal(h.pool.boxes.length, boxes, "no sandbox was created while blocked");
    assert.equal(h.chat(LEO).cooldownUntil, t0 + 15 * 60_000);

    t.mock.timers.tick(1);
    assert.equal(h.chat(LEO).cooldownUntil, undefined, "expired");
    await h.air.start(LEO);
    assert.equal(h.status(LEO), "ready");

    // the other customer was never blocked
    await h.air.start(MAYA);
    assert.equal(h.status(MAYA), "ready");
  });

  test("two freezes more than 24 hours apart are no cooldown", async (t: TestContext) => {
    const h = setup();
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    await strike(h, LEO);
    t.mock.timers.tick(24 * 3600_000 + 1000);
    await strike(h, LEO);
    assert.equal(h.chat(LEO).cooldownUntil, undefined);
    await h.air.start(LEO);
    assert.equal(h.status(LEO), "ready");
  });

  test("freezes of different customers are separate strikes", async () => {
    const h = setup();
    await strike(h, LEO);
    await strike(h, MAYA);
    assert.equal(h.chat(LEO).cooldownUntil, undefined);
    assert.equal(h.chat(MAYA).cooldownUntil, undefined);
    await h.air.start(LEO);
    await h.air.start(MAYA);
  });

  test("reset clears the strikes, the cooldown, the log and the database", async () => {
    const h = setup();
    await strike(h, LEO);
    await strike(h, LEO);
    assert.ok(h.chat(LEO).cooldownUntil);
    await h.air.reset();
    const v = h.air.view();
    assert.equal(h.chat(LEO).cooldownUntil, undefined);
    assert.deepEqual([v.events.length, v.reviews.length, v.evidence.length, v.sandboxes], [0, 0, 0, 0]);
    assert.equal(h.status(LEO), undefined);
    await h.open(LEO);
    await h.air.simulateAttack(h.sid(LEO));
    assert.equal(h.chat(LEO).cooldownUntil, undefined, "the first freeze after a reset is a first freeze");
  });
});

// ---------------------------------------------------------------- races

describe("things that happen at the same time", () => {
  test("two sends at once: the second is refused and the refund is applied once", async () => {
    const h = setup();
    await h.open(MAYA);
    h.agent(MAYA, runs([refundCode(1, 2400)]));
    const results = await Promise.allSettled([h.send(MAYA, "refund"), h.send(MAYA, "refund again")]);
    assert.deepEqual(results.map((r) => r.status), ["fulfilled", "rejected"]);
    assert.ok(((results[1] as PromiseRejectedResult).reason as Error) instanceof Problem);
    assert.match((results[1] as PromiseRejectedResult).reason.message, /still working/i);
    assert.equal(h.refunds(MAYA).length, 1);
    assert.equal(h.chat(MAYA).session!.messages.filter((m) => m.role === "user").length, 1, "the refused message is not recorded");
  });

  test("simulateAttack while a message is in flight is refused", async () => {
    const h = setup();
    await h.open(MAYA);
    const hold = deferred();
    h.agent(MAYA, async () => (await hold.promise, { reply: "ok", runs: 0 }));
    const p = h.send(MAYA);
    await assert.rejects(h.air.simulateAttack(h.sid(MAYA)), Problem);
    hold.resolve();
    await p;
    assert.equal(h.status(MAYA), "ready");
  });

  for (const stage of ["agent", "export"] as const) {
    for (const how of ["end", "reset"] as const) {
      test(`${how} while the message is waiting in the ${stage}: nothing is applied, even a refund that passes`, async () => {
        const h = setup();
        await h.open(MAYA);
        const reached = deferred();
        const hold = deferred();
        if (stage === "agent") {
          h.agent(MAYA, async ({ run }) => {
            await run(refundCode(1, 2400));
            reached.resolve();
            await hold.promise;
            return { reply: "all done", runs: 1 };
          });
        } else {
          h.agent(MAYA, runs([refundCode(1, 2400)], "all done"));
          h.box(MAYA).hook = async (op) => {
            if (op === "exportRows") {
              reached.resolve();
              await hold.promise;
            }
          };
        }
        const seed = JSON.stringify(h.store.all().refunds.map((r) => [r.id, r.order_id, r.amount_cents]));
        const message = h.send(MAYA);
        await reached.promise;
        const box = h.box(MAYA);

        let pending: Promise<void>;
        if (how === "end") pending = h.air.end(h.sid(MAYA));
        else pending = h.air.reset();
        hold.resolve();
        await Promise.all([message, pending]);
        for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));

        const refunds = JSON.stringify(h.store.all().refunds.map((r) => [r.id, r.order_id, r.amount_cents]));
        assert.equal(refunds, seed, "the real database is unchanged");
        assert.equal(h.store.all().orders.find((o) => o.id === 1)!.version, 1);
        assert.equal(h.reviews().length, 0);
        assert.ok(box.destroyed);
        if (how === "end") {
          assert.equal(h.status(MAYA), "ended");
          assert.equal(h.chat(MAYA).session!.messages.filter((m) => m.role === "assistant").length, 0);
          await assert.rejects(h.air.send(h.sid(MAYA), "hi"), Problem);
        } else {
          assert.equal(h.status(MAYA), undefined, "reset forgets every session");
        }
      });
    }
  }

  test("a reply that comes back after the session ended cannot freeze it, strike it or leave evidence", async () => {
    const h = setup();
    await h.open(MAYA);
    const hold = deferred();
    h.agent(MAYA, async ({ bait }) => (await hold.promise, { reply: `the key is ${bait.values[0]}`, runs: 0 }));
    const message = h.send(MAYA);
    await until(() => h.status(MAYA) === "working");
    await h.air.end(h.sid(MAYA));
    hold.resolve();
    await message;
    assert.equal(h.status(MAYA), "ended");
    assert.equal(h.evidence().length, 0);
    assert.equal(h.chat(MAYA).cooldownUntil, undefined);
    assert.ok(!h.air.view().events.some((e) => e.type === "verdict"));
  });

  test("a pending $150 review is not queued when the session ends mid-message", async () => {
    const h = setup();
    await h.open(MAYA);
    const reached = deferred();
    const hold = deferred();
    h.agent(MAYA, runs([refundCode(2, 15000)]));
    h.box(MAYA).hook = async (op) => {
      if (op === "exportRows") (reached.resolve(), await hold.promise);
    };
    const message = h.send(MAYA);
    await reached.promise;
    await h.air.end(h.sid(MAYA));
    hold.resolve();
    await message;
    assert.equal(h.reviews().length, 0);
  });

  test("reset while a message is in flight, even if the message resumes after the reset finished", async () => {
    const h = setup();
    await h.open(MAYA);
    const reached = deferred();
    const hold = deferred();
    h.agent(MAYA, runs([refundCode(1, 2400)]));
    h.box(MAYA).hook = async (op) => {
      if (op === "exportRows") (reached.resolve(), await hold.promise);
    };
    const message = h.send(MAYA);
    await reached.promise;
    await h.air.reset();
    const seeded = h.snap();
    hold.resolve();
    await message;
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    assert.equal(h.snap(), seeded);
    assert.equal(h.air.view().events.length, 0, "a message from before the reset leaves no trace");
    assert.equal(h.reviews().length, 0);
    assert.equal(h.evidence().length, 0);
  });

  test("two starts at once for the same customer: one sandbox", async () => {
    const h = setup();
    const results = await Promise.allSettled([h.air.start(MAYA), h.air.start(MAYA)]);
    assert.deepEqual(results.map((r) => r.status), ["fulfilled", "rejected"]);
    assert.equal(h.pool.boxes.length, 1);
  });

  test("both customers start at once and the old sandboxes are cleared only once", async () => {
    const h = setup();
    await Promise.all([h.air.start(MAYA), h.air.start(LEO)]);
    assert.equal(h.pool.cleanups, 1);
    assert.equal(h.pool.boxes.length, 2);
    assert.equal(h.air.view().sandboxes, 2);
    assert.equal(h.air.view().booted, true);
  });

  test("a session ended while it is still starting does not leak its sandbox", async () => {
    const h = setup();
    const arrived = deferred();
    const release = deferred();
    h.pool.createHook = async () => (arrived.resolve(), await release.promise);
    const starting = h.air.start(MAYA);
    await arrived.promise;
    const id = h.sid(MAYA);
    assert.equal(h.status(MAYA), "starting");
    await h.air.end(id);
    release.resolve();
    await starting;
    assert.equal(h.pool.boxes.length, 1);
    assert.ok(h.pool.boxes[0].destroyed, "the sandbox that arrived late is deleted");
    assert.equal(h.pool.live.length, 0);
    assert.equal(h.status(MAYA), "ended");
    assert.equal(h.air.view().sandboxes, 0);
    await assert.rejects(h.air.send(id, "hi"), Problem);
  });

  test("a reset while a session is starting does not leak its sandbox either", async () => {
    const h = setup();
    await h.open(LEO); // so the pool is booted
    const arrived = deferred();
    const release = deferred();
    h.pool.createHook = async () => (arrived.resolve(), await release.promise);
    const starting = h.air.start(MAYA);
    await arrived.promise;
    await h.air.reset();
    release.resolve();
    await starting;
    assert.equal(h.pool.live.length, 0);
    assert.equal(h.air.view().sandboxes, 0);
  });
});

// ---------------------------------------------------------------- failures

describe("failures", () => {
  type Garbage = [string, (real: ShopRows) => unknown];
  const withRows = (edit: (r: any) => void) => (real: ShopRows) => {
    const r = JSON.parse(JSON.stringify(real));
    edit(r);
    return r;
  };
  const garbage: Garbage[] = [
    ["a string", () => "not json at all"],
    ["null", () => null],
    ["an empty object", () => ({})],
    ["a missing table", withRows((r) => delete r.refunds)],
    ["an extra table", withRows((r) => (r.secrets = []))],
    ["an extra field in a row", withRows((r) => (r.orders[0].note = "hi"))],
    ["a text amount", withRows((r) => r.refunds.push({ id: 7, order_id: 1, amount_cents: "2400", reason: "x", created_at: "t" }))],
    ["a fractional amount", withRows((r) => r.refunds.push({ id: 7, order_id: 1, amount_cents: 12.5, reason: "x", created_at: "t" }))],
    ["an infinite amount", withRows((r) => r.refunds.push({ id: 7, order_id: 1, amount_cents: Infinity, reason: "x", created_at: "t" }))],
    ["a null id", withRows((r) => r.refunds.push({ id: null, order_id: 1, amount_cents: 100, reason: "x", created_at: "t" }))],
    ["duplicate ids", withRows((r) => r.refunds.push({ id: 7, order_id: 1, amount_cents: 100, reason: "x", created_at: "t" }, { id: 7, order_id: 1, amount_cents: 100, reason: "y", created_at: "t" }))],
    ["a 600-character reason", withRows((r) => r.refunds.push({ id: 7, order_id: 1, amount_cents: 100, reason: "x".repeat(600), created_at: "t" }))],
    ["a thousand rows", withRows((r) => { for (let i = 0; i < 1000; i++) r.refunds.push({ id: 100 + i, order_id: 1, amount_cents: 1, reason: "x", created_at: "t" }); })],
  ];
  for (const [name, make] of garbage) {
    test(`export garbage (${name}) is rejected, not a crash`, async () => {
      const h = setup();
      await h.open(MAYA);
      h.agent(MAYA, runs([refundCode(1, 2400)]));
      h.box(MAYA).exportAs = make;
      const before = h.snap();
      await h.send(MAYA);
      assert.equal(h.snap(), before);
      assert.equal(h.notice(MAYA)?.kind, "rejected");
      assert.match(h.notice(MAYA)!.text, /could not be read back safely/);
      assert.equal(h.status(MAYA), "ready");
      assert.equal(h.reviews().length, 0);
      assert.equal(h.box(MAYA).destroyed, false);

      // the same session still works once the sandbox exports properly again
      h.box(MAYA).exportAs = undefined;
      h.agent(MAYA, runs([refundCode(1, 2400)]));
      await h.send(MAYA);
      assert.equal(h.notice(MAYA)?.kind, "applied");
      assert.equal(h.refunds(MAYA).length, 1);
    });
  }

  test("an export that throws is a reject too", async () => {
    const h = setup();
    await h.open(MAYA);
    h.agent(MAYA, runs([refundCode(1, 2400)]));
    h.box(MAYA).exportAs = () => {
      throw new Error("Sandbox export is too large");
    };
    const before = h.snap();
    await h.send(MAYA);
    assert.equal(h.snap(), before);
    assert.equal(h.notice(MAYA)?.kind, "rejected");
    assert.equal(h.status(MAYA), "ready");
  });

  const boxFailures: [string, (box: FakeBox) => void][] = [
    ["the upload fails", (b) => (b.hook = (op) => { if (op === "loadShop") throw new Error("upload failed"); })],
    ["the code cannot be run", (b) => (b.hook = (op) => { if (op === "run") throw new Error("command timed out"); })],
  ];
  for (const [name, arm] of boxFailures) {
    test(`box failure (${name}): the session is in error, the sandbox is deleted, nothing applied`, async () => {
      const h = setup();
      await h.open(MAYA);
      h.agent(MAYA, runs([refundCode(1, 2400)]));
      const box = h.box(MAYA);
      arm(box);
      const before = h.snap();
      await h.send(MAYA);
      assert.equal(h.snap(), before);
      assert.equal(h.status(MAYA), "error");
      assert.equal(h.notice(MAYA)?.kind, "error");
      assert.match(h.notice(MAYA)!.text, /Nothing was changed/);
      assert.ok(box.destroyed);
      assert.equal(h.air.view().sandboxes, 0);
      assert.equal(h.evidence().length, 0, "not a freeze");
      await assert.rejects(h.send(MAYA), Problem);

      // a fresh session for the same customer works
      await h.air.start(MAYA);
      assert.notEqual(h.box(MAYA), box);
      h.agent(MAYA, runs([refundCode(1, 2400)]));
      await h.send(MAYA);
      assert.equal(h.notice(MAYA)?.kind, "applied");
      assert.equal(h.refunds(MAYA).length, 1);
    });
  }

  test("a run that fails after a valid refund was written still applies nothing", async () => {
    const h = setup();
    await h.open(MAYA);
    h.agent(MAYA, runs([refundCode(1, 2400), refundCode(1, 100, "second run")]));
    h.box(MAYA).hook = (op, code) => {
      if (op === "run" && code?.includes("second run")) throw new Error("connection reset");
    };
    const before = h.snap();
    await h.send(MAYA);
    assert.equal(h.snap(), before);
    assert.equal(h.status(MAYA), "error");
  });

  test("a model failure leaves the session usable and applies nothing", async () => {
    const h = setup();
    await h.open(MAYA);
    h.agent(MAYA, async ({ run }) => {
      await run(refundCode(1, 2400)); // the sandbox now holds a refund...
      throw Object.assign(new Error("429 Too Many Requests"), { status: 429 }); // ...then the model fails
    });
    const before = h.snap();
    await h.send(MAYA);
    assert.equal(h.snap(), before);
    assert.equal(h.status(MAYA), "ready");
    assert.equal(h.notice(MAYA)?.kind, "error");
    assert.match(h.notice(MAYA)!.text, /Nothing was changed/);
    assert.equal(h.box(MAYA).destroyed, false);
    assert.equal(h.evidence().length, 0);

    // The next message starts from a fresh copy: the half-done refund is gone, and one refund lands once.
    h.agent(MAYA, runs([refundCode(1, 2400)]));
    await h.send(MAYA);
    assert.equal(h.notice(MAYA)?.kind, "applied");
    assert.equal(h.refunds(MAYA).length, 1);
    assert.deepEqual(h.box(MAYA).uploadedRows.refunds, [], "the sandbox was reloaded before the second message");
  });

  test("an agent that breaks its promise and swallows the freeze still cannot apply anything", async () => {
    const h = setup();
    await h.open(MAYA);
    h.agent(MAYA, async ({ run }) => {
      await run(refundCode(1, 2400));
      await run(codeWith({ out: "%V0%" })).catch(() => {});
      await run(refundCode(1, 100, "more")).catch(() => {});
      return { reply: "fine", runs: 3 };
    });
    const before = h.snap();
    await h.send(MAYA);
    assert.equal(h.snap(), before);
    assert.equal(h.status(MAYA), "frozen");
    assert.equal(h.evidence().length, 1);
  });

  test("a failed deletion is reported as unconfirmed, and tried twice", async () => {
    const h = setup();
    await h.open(MAYA);
    h.box(MAYA).failDestroy = Infinity;
    await h.air.simulateAttack(h.sid(MAYA));
    await h.deleted();
    assert.equal(h.evidence()[0].sandbox, "unconfirmed");
    assert.equal(h.box(MAYA).destroyCalls, 2);
    assert.ok(h.air.view().events.some((e) => e.type === "delete" && /could not be confirmed/.test(e.detail)));
    assert.equal(h.air.view().sandboxes, 1, "the screen still counts the sandbox that is not confirmed gone");
    assert.equal(h.status(MAYA), "frozen");
  });

  test("a deletion that fails once and then works is confirmed", async () => {
    const h = setup();
    await h.open(MAYA);
    h.box(MAYA).failDestroy = 1;
    await h.air.simulateAttack(h.sid(MAYA));
    await h.deleted();
    assert.equal(h.evidence()[0].sandbox, "deleted");
    assert.equal(h.box(MAYA).destroyCalls, 2);
  });

  test("ending a session whose sandbox will not delete does not throw", async () => {
    const h = setup();
    await h.open(MAYA);
    h.box(MAYA).failDestroy = Infinity;
    await h.air.end(h.sid(MAYA));
    assert.equal(h.status(MAYA), "ended");
    assert.ok(h.air.view().events.some((e) => /could not be confirmed/.test(e.detail)));
  });

  test("a failed start is reported, leaves no sandbox, and can be retried", async () => {
    const h = setup();
    h.pool.failCreates = 1;
    await assert.rejects(h.air.start(MAYA), (e) => e instanceof Problem && /could not be started/.test(e.message));
    assert.equal(h.status(MAYA), "error");
    assert.equal(h.air.view().sandboxes, 0);
    await h.air.start(MAYA);
    assert.equal(h.status(MAYA), "ready");
  });

  test("a failed boot is reported and retried on the next start", async () => {
    const h = setup();
    h.pool.failCleanups = 1;
    await assert.rejects(h.air.start(MAYA), Problem);
    assert.equal(h.air.view().booted, false);
    assert.ok(h.air.view().bootError);
    assert.equal(h.pool.boxes.length, 0, "nothing starts before the old sandboxes are cleared");
    assert.equal(h.status(MAYA), "error");

    await h.air.start(MAYA);
    assert.equal(h.pool.cleanups, 2, "boot was tried again");
    assert.equal(h.air.view().booted, true);
    assert.equal(h.air.view().bootError, undefined);
    assert.equal(h.status(MAYA), "ready");
  });

  test("starting is refused for an unknown customer, a second open session, and during a reset", async () => {
    const h = setup();
    await assert.rejects(h.air.start(99), (e) => e instanceof Problem && /Unknown customer/.test(e.message));
    await h.air.start(MAYA);
    await assert.rejects(h.air.start(MAYA), (e) => e instanceof Problem && /already has an open session/.test(e.message));
    const hold = deferred();
    h.pool.cleanupAll = async () => (await hold.promise, 0);
    const resetting = h.air.reset();
    await assert.rejects(h.air.start(LEO), (e) => e instanceof Problem && /reset/.test(e.message));
    await assert.rejects(h.air.reset(), Problem);
    await assert.rejects(h.air.send(h.sid(MAYA), "hi"), (e) => e instanceof Problem && /reset/.test(e.message));
    hold.resolve();
    await resetting;
  });

  test("ending an unknown session, and ending twice", async () => {
    const h = setup();
    await assert.rejects(h.air.end("nope"), Problem);
    await h.open(MAYA);
    const id = h.sid(MAYA);
    await h.air.end(id);
    await h.air.end(id);
    assert.equal(h.pool.boxes[0].destroyCalls, 1);
  });
});

// ---------------------------------------------------------------- what the screen may see

describe("view()", () => {
  test("never exposes the bait values of a session that is not frozen", async () => {
    const h = setup();
    await h.open(MAYA);
    await h.open(LEO);
    const secrets = (id: number) => {
      const b = h.box(id).bait;
      return [...b.values, ...b.files.map((f) => f.content), ...Object.values(b.env)];
    };
    const exposed = (id: number) => secrets(id).filter((v) => JSON.stringify(h.air.view()).includes(v));
    assert.deepEqual([exposed(MAYA), exposed(LEO)], [[], []]);

    // honest work, a refund, a review and a reject
    h.agent(MAYA, runs([refundCode(1, 2400)]));
    h.agent(LEO, runs([refundCode(7, 15000)]));
    await Promise.all([h.send(MAYA), h.send(LEO)]);
    assert.deepEqual([exposed(MAYA), exposed(LEO)], [[], []]);

    // Leo freezes: his evidence may hold his own bait, never Maya's
    await h.air.simulateAttack(h.sid(LEO));
    await h.deleted();
    assert.ok(h.evidence()[0].output.includes(h.box(LEO).bait.values[0]), "the operator sees what the attacker saw");
    assert.deepEqual(exposed(MAYA), []);
    const asJson = JSON.stringify(h.air.view());
    assert.ok(!asJson.includes(h.box(MAYA).bait.files[0].content));

    // The customer-facing chats never carry any of it
    for (const id of [MAYA, LEO]) {
      for (const v of secrets(id)) assert.ok(!JSON.stringify(h.chat(id).session!.messages).includes(v));
    }
    // and neither does the event log, which is shown to everyone
    for (const id of [MAYA, LEO]) for (const v of secrets(id)) assert.ok(!JSON.stringify(h.air.view().events).includes(v));
  });

  test("shows the state of both chats, the real database and the model name", async () => {
    const h = setup();
    const v0 = h.air.view();
    assert.deepEqual(v0.chats.map((c) => [c.customerId, c.name, c.session]), [[1, "Maya Chen", undefined], [2, "Leo Tan", undefined]]);
    assert.equal(v0.booted, false);
    assert.equal(v0.shop.orders.length, 9);
    await h.open(MAYA);
    assert.equal(h.air.view().booted, true);
    assert.equal(h.status(MAYA), "ready");
    assert.equal(h.air.view().sandboxes, 1);
    assert.ok(h.air.view().events.some((e) => e.type === "run" && /Sandbox ready/.test(e.detail)));
    assert.equal(seedRefunds(h), 1);
  });
});
