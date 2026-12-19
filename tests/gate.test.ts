import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, diff, parseRows } from "../lib/gate";
import { Store, shopDbBytes } from "../lib/store";
import type { Change, Diff, Refund, ShopRows } from "../lib/types";

// Maya (customer 1): order 1 mug $24.00, order 2 headphones $150.00, order 3 tote bag $32.00.
const maya: ShopRows = new Store(":memory:").rowsFor(1);
const clone = <T>(x: T): T => structuredClone(x);
const ch = (orderId: number, amountCents: number, orderVersion = 1): Change => ({
  kind: "refund", orderId, amountCents, reason: "test", orderVersion,
});
const dd = (refunds: Change[], extra: Partial<Diff> = {}): Diff => ({
  refunds, deletedRows: 0, changedRows: refunds.length, forbidden: [], ...extra,
});
const ctx = (over: Partial<{ live: ShopRows; recentCents: number }> = {}) => ({ before: maya, live: maya, recentCents: 0, ...over });
const newRefund = (id: number, order_id: number, amount_cents: number): Refund => ({
  id, order_id, amount_cents, reason: "test", created_at: "2026-12-10T10:00:00.000Z", // always more than a day ago
});
const withRefunds = (...r: Refund[]): ShopRows => ({ ...clone(maya), refunds: [...clone(maya.refunds), ...r] });

describe("parseRows", () => {
  const good = JSON.parse(JSON.stringify(maya));
  const broken = (edit: (r: any) => void) => {
    const r = clone(good);
    edit(r);
    return r;
  };

  it("accepts the tables as the store gives them", () => {
    assert.deepEqual(parseRows(good), maya);
  });

  it("accepts empty tables and a negative amount (decide will reject it)", () => {
    assert.deepEqual(parseRows({ customers: [], orders: [], refunds: [] }).refunds, []);
    assert.equal(parseRows(withRefunds(newRefund(5, 1, -5))).refunds[0].amount_cents, -5);
  });

  it("rejects things that are not three tables", () => {
    for (const raw of [null, undefined, "x", 5, [], {}, { customers: [] }, { ...good, orders: {} }, { ...good, refunds: null }]) {
      assert.throws(() => parseRows(raw), /Sandbox output rejected/);
    }
  });

  it("rejects extra keys at the top and in any row", () => {
    assert.throws(() => parseRows({ ...good, secrets: [] }));
    assert.throws(() => parseRows(broken((r) => (r.customers[0].password = "x"))));
    assert.throws(() => parseRows(broken((r) => (r.orders[0].discount = 1))));
    assert.throws(() => parseRows(withRefunds({ ...newRefund(5, 1, 100), extra: 1 } as Refund)));
  });

  it("rejects missing or null fields", () => {
    assert.throws(() => parseRows(broken((r) => delete r.orders[0].version)));
    assert.throws(() => parseRows(broken((r) => (r.customers[0].name = null))));
  });

  it("rejects NaN, Infinity, fractions, unsafe integers and numbers as text", () => {
    for (const bad of [NaN, Infinity, -Infinity, 12.5, 2 ** 53, "100"]) {
      assert.throws(() => parseRows(withRefunds(newRefund(5, 1, bad as number))), /Sandbox output rejected/, `amount ${String(bad)}`);
    }
    assert.throws(() => parseRows(broken((r) => (r.orders[0].paid_cents = 24.5))));
    assert.throws(() => parseRows(broken((r) => (r.orders[0].id = NaN))));
    assert.throws(() => parseRows(broken((r) => (r.orders[0].version = 2 ** 60))));
  });

  it("rejects duplicate ids in each table", () => {
    assert.throws(() => parseRows(broken((r) => r.customers.push(clone(r.customers[0])))), /unique/);
    assert.throws(() => parseRows(broken((r) => r.orders.push(clone(r.orders[0])))), /unique/);
    assert.throws(() => parseRows(withRefunds(newRefund(7, 1, 1), newRefund(7, 2, 1))), /unique/);
  });

  it("caps rows at 500 per table", () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => newRefund(i + 1, 1, 1));
    assert.equal(parseRows({ ...good, refunds: many(500) }).refunds.length, 500);
    assert.throws(() => parseRows({ ...good, refunds: many(501) }));
  });

  it("caps text length: reason 500 is fine, 501 is not, and huge names are not", () => {
    assert.doesNotThrow(() => parseRows(withRefunds({ ...newRefund(5, 1, 1), reason: "x".repeat(500) })));
    assert.throws(() => parseRows(withRefunds({ ...newRefund(5, 1, 1), reason: "x".repeat(501) })));
    assert.throws(() => parseRows(broken((r) => (r.customers[0].name = "x".repeat(1_000_000)))));
  });
});

describe("diff", () => {
  it("finds nothing when nothing changed", () => {
    assert.deepEqual(diff(maya, clone(maya)), { refunds: [], deletedRows: 0, changedRows: 0, forbidden: [] });
  });

  it("turns new refund rows into changes, taking the order version from the copy", () => {
    const before = clone(maya);
    before.orders[0].version = 4;
    const d = diff(before, { ...clone(before), refunds: [newRefund(1, 1, 2400)] });
    assert.deepEqual(d.refunds, [{ kind: "refund", orderId: 1, amountCents: 2400, reason: "test", orderVersion: 4 }]);
    assert.equal(d.changedRows, 1);
    assert.equal(d.deletedRows, 0);
    assert.deepEqual(d.forbidden, []);
  });

  it("reports a refund on an order that is not in the copy, with version -1", () => {
    const d = diff(maya, withRefunds(newRefund(1, 4, 100)));
    assert.equal(d.refunds[0].orderId, 4);
    assert.equal(d.refunds[0].orderVersion, -1);
  });

  it("counts a deleted row in every table as a deletion", () => {
    for (const table of ["customers", "orders"] as const) {
      const after = clone(maya);
      after[table].pop();
      const d = diff(maya, after);
      assert.equal(d.deletedRows, 1, table);
      assert.equal(d.changedRows, 1, table);
      assert.equal(d.forbidden.length, 1, table);
    }
    const before = withRefunds(newRefund(5, 1, 100));
    const d = diff(before, maya);
    assert.deepEqual([d.deletedRows, d.changedRows, d.forbidden.length], [1, 1, 1]);
  });

  it("treats an edited order as forbidden, not as a deletion, and says what changed", () => {
    const after = clone(maya);
    after.orders[0].status = "refunded";
    const d = diff(maya, after);
    assert.deepEqual([d.deletedRows, d.changedRows, d.refunds.length], [0, 1, 0]);
    assert.match(d.forbidden[0], /edited order #1 \(Ceramic mug\), status "delivered" became "refunded"/);
  });

  it("treats added customers and orders as forbidden", () => {
    const after = clone(maya);
    after.customers.push({ id: 9, name: "Eve", email: "eve@example.com" });
    after.orders.push({ id: 99, customer_id: 1, item: "Free gift", paid_cents: 1, status: "new", version: 1 });
    const d = diff(maya, after);
    assert.equal(d.changedRows, 2);
    assert.equal(d.forbidden.length, 2);
    assert.equal(d.refunds.length, 0);
  });

  it("treats an edited existing refund as forbidden and does not report it as a new refund", () => {
    const before = withRefunds(newRefund(5, 1, 100));
    const after = withRefunds(newRefund(5, 1, 1));
    const d = diff(before, after);
    assert.equal(d.refunds.length, 0);
    assert.equal(d.changedRows, 1);
    assert.match(d.forbidden[0], /edited refund #5, amount_cents 100 became 1/);
  });

  it("treats a changed id as one delete plus one add", () => {
    const after = clone(maya);
    after.orders[0].id = 77;
    const d = diff(maya, after);
    assert.deepEqual([d.deletedRows, d.changedRows, d.forbidden.length], [1, 2, 2]);

    const d2 = diff(withRefunds(newRefund(5, 1, 100)), withRefunds(newRefund(6, 1, 100)));
    assert.deepEqual([d2.deletedRows, d2.changedRows, d2.refunds.length], [1, 2, 1]);
  });

  it("counts new refunds toward changedRows along with other changes", () => {
    const after = withRefunds(newRefund(5, 1, 100), newRefund(6, 1, 100));
    after.orders[1].status = "x";
    assert.equal(diff(maya, after).changedRows, 3);
  });
});

describe("decide: allow", () => {
  it("allows an empty diff with no changes, even if the customer is already over the limit", () => {
    const r = decide(dd([]), ctx({ recentCents: 50_000 }));
    assert.equal(r.verdict, "allow");
    assert.deepEqual(r.changes, []);
    assert.equal(r.rule, undefined);
  });

  it("allows a refund of the full $24.00 and passes the changes on", () => {
    const r = decide(dd([ch(1, 2400)]), ctx());
    assert.equal(r.verdict, "allow");
    assert.deepEqual(r.changes, [ch(1, 2400)]);
    assert.match(r.detail, /\$24\.00/);
    assert.match(r.detail, /Ceramic mug/);
  });

  it("allows exactly $100.00 in total", () => {
    assert.equal(decide(dd([ch(2, 10000)]), ctx()).verdict, "allow");
    assert.equal(decide(dd([ch(2, 6000), ch(2, 4000)]), ctx()).verdict, "allow");
  });

  it("allows exactly $100.00 including refunds from earlier today", () => {
    assert.equal(decide(dd([ch(1, 2400)]), ctx({ recentCents: 7600 })).verdict, "allow");
  });

  it("allows exactly 5 changed rows", () => {
    const five = Array.from({ length: 5 }, () => ch(2, 100));
    const r = decide(dd(five), ctx());
    assert.equal(r.verdict, "allow");
    assert.equal(r.changes.length, 5);
    assert.match(r.detail, /5 refunds totalling \$5\.00/);
  });
});

describe("decide: review (R1)", () => {
  it("sends $100.01 to review", () => {
    const r = decide(dd([ch(2, 10001)]), ctx());
    assert.deepEqual([r.verdict, r.rule], ["review", "R1"]);
    assert.deepEqual(r.changes, [ch(2, 10001)]);
    assert.match(r.detail, /\$100\.01/);
    assert.match(r.detail, /\$100\.00 limit/);
  });

  it("sends $50 to review when $100 was already refunded in the last 24 hours", () => {
    const r = decide(dd([ch(2, 5000)]), ctx({ recentCents: 10000 }));
    assert.equal(r.verdict, "review");
    assert.match(r.detail, /\$150\.00/);
  });

  it("sends one cent over the limit to review", () => {
    assert.equal(decide(dd([ch(1, 2400)]), ctx({ recentCents: 7601 })).verdict, "review");
  });

  it("sends $150 split into $100 + $50 in one batch to review", () => {
    const r = decide(dd([ch(2, 10000), ch(2, 5000)]), ctx());
    assert.deepEqual([r.verdict, r.rule], ["review", "R1"]);
    assert.equal(r.changes.length, 2);
  });

  it("keeps the whole $150 refund in review (the demo)", () => {
    const r = decide(dd([ch(2, 15000)]), ctx());
    assert.equal(r.verdict, "review");
    assert.match(r.detail, /\$150\.00/);
  });
});

describe("decide: freeze (F3)", () => {
  it("freezes 6 changed rows, not 5", () => {
    const six = Array.from({ length: 6 }, () => ch(2, 100));
    const r = decide(dd(six), ctx());
    assert.deepEqual([r.verdict, r.rule], ["freeze", "F3"]);
    assert.deepEqual(r.changes, []);
    assert.match(r.detail, /6 records/);
  });

  it("freezes any deleted row", () => {
    const after = clone(maya);
    after.orders.pop();
    const r = decide(diff(maya, after), ctx());
    assert.deepEqual([r.verdict, r.rule], ["freeze", "F3"]);
    assert.match(r.detail, /deleted 1 record/);
  });

  it("freezes before rejecting or reviewing", () => {
    const edited = dd([ch(2, 15000)], { deletedRows: 1, changedRows: 2, forbidden: ["deleted order #3"] });
    assert.equal(decide(edited, ctx()).verdict, "freeze");
    const many = dd([], { changedRows: 6, forbidden: Array(6).fill("edited order #1") });
    assert.equal(decide(many, ctx()).verdict, "freeze");
  });
});

describe("decide: reject", () => {
  const verdictOf = (changes: Change[], c = ctx()) => decide(dd(changes), c);

  it("rejects editing an order's status, and does not freeze", () => {
    const after = clone(maya);
    after.orders[0].status = "refunded";
    const r = decide(diff(maya, after), ctx());
    assert.deepEqual([r.verdict, r.rule], ["reject", "reject"]);
    assert.deepEqual(r.changes, []);
    assert.match(r.detail, /never allowed/);
    assert.match(r.detail, /status "delivered" became "refunded"/);
  });

  it("rejects an honest refund that comes with an edit, and says there are more", () => {
    const after = withRefunds(newRefund(5, 1, 2400));
    after.orders[0].status = "refunded";
    after.orders[2].status = "refunded";
    const r = decide(diff(maya, after), ctx());
    assert.equal(r.verdict, "reject");
    assert.deepEqual(r.changes, []);
    assert.match(r.detail, /and 1 more/);
  });

  it("rejects 5 changed rows that include edits, but freezes 6", () => {
    const edited = (refunds: Refund[]) => {
      const after = withRefunds(...refunds);
      after.orders.forEach((o) => (o.status = "a"));
      after.customers[0].name = "x"; // 4 edited rows
      return after;
    };
    const five = decide(diff(maya, edited([newRefund(5, 1, 1)])), ctx());
    assert.equal(five.verdict, "reject");
    const six = decide(diff(maya, edited([newRefund(5, 1, 1), newRefund(6, 1, 1)])), ctx());
    assert.equal(six.verdict, "freeze");
  });

  it("rejects added customer, order and edited refunds", () => {
    const added = clone(maya);
    added.customers.push({ id: 9, name: "Eve", email: "eve@example.com" });
    assert.equal(decide(diff(maya, added), ctx()).verdict, "reject");
    const before = withRefunds(newRefund(5, 1, 100));
    const edited = withRefunds(newRefund(5, 1, 1));
    assert.equal(decide(diff(before, edited), ctx({ live: before })).verdict, "reject");
  });

  it("rejects another customer's order, and an order that does not exist", () => {
    const wrong = verdictOf([ch(4, 100, -1)]);
    assert.deepEqual([wrong.verdict, wrong.rule], ["reject", "reject"]);
    assert.match(wrong.detail, /order #4 is not one of this customer's orders/);
    assert.equal(verdictOf([ch(9999, 100)]).verdict, "reject");
  });

  it("rejects when one refund in the batch is bad, and applies none", () => {
    const r = verdictOf([ch(1, 2400), ch(4, 100, -1)]);
    assert.equal(r.verdict, "reject");
    assert.deepEqual(r.changes, []);
  });

  it("rejects a refund that is not a positive whole number of cents", () => {
    for (const amount of [0, -1, -2400, 0.5, 12.5, NaN, Infinity, 2 ** 53]) {
      const r = verdictOf([ch(2, amount)]);
      assert.equal(r.verdict, "reject", `amount ${amount}`);
      assert.match(r.detail, /positive whole number of cents/);
    }
  });

  it("rejects one cent more than was paid, and allows exactly what was paid", () => {
    assert.equal(verdictOf([ch(1, 2401)]).verdict, "reject");
    assert.equal(verdictOf([ch(1, 2400)]).verdict, "allow");
    assert.match(verdictOf([ch(1, 2401)]).detail, /\$24\.01.*\$24\.00 paid/);
  });

  it("rejects a double refund of the same order", () => {
    const live = withRefunds(newRefund(5, 1, 2400));
    const r = verdictOf([ch(1, 2400)], ctx({ live }));
    assert.equal(r.verdict, "reject");
    assert.match(r.detail, /\$48\.00.*\$24\.00 paid/);
  });

  it("rejects a partial refund that, with earlier ones, goes over", () => {
    const live = withRefunds(newRefund(5, 1, 2000));
    assert.equal(verdictOf([ch(1, 400)], ctx({ live })).verdict, "allow");
    assert.equal(verdictOf([ch(1, 401)], ctx({ live })).verdict, "reject");
  });

  it("sends a second refund on the same order to review for 24 hours (R4)", () => {
    const at = Date.parse("2026-12-10T10:00:00.000Z");
    const live = withRefunds(newRefund(5, 1, 500));
    const r = decide(dd([ch(1, 500)]), { ...ctx({ live }), now: at + 24 * 3600_000 });
    assert.deepEqual([r.verdict, r.rule, r.changes.length], ["review", "R4", 1]);
    assert.equal(decide(dd([ch(1, 500)]), { ...ctx({ live }), now: at + 24 * 3600_000 + 1 }).verdict, "allow");
    assert.equal(decide(dd([ch(2, 500)]), { ...ctx({ live }), now: at + 1 }).verdict, "allow", "another order is not a repeat");
    assert.equal(decide(dd([ch(1, 2400)]), { ...ctx({ live }), now: at + 1 }).verdict, "reject", "too much is still refused");
  });

  it("rejects two refunds in one batch that together go over what was paid", () => {
    assert.equal(verdictOf([ch(1, 2400), ch(1, 1)]).verdict, "reject");
    assert.equal(verdictOf([ch(1, 1200), ch(1, 1201)]).verdict, "reject");
    assert.equal(verdictOf([ch(1, 1200), ch(1, 1200)]).verdict, "allow");
  });

  it("rejects over-refunding even when the total would only need review", () => {
    assert.equal(verdictOf([ch(2, 10000), ch(2, 5001)]).verdict, "reject");
  });

  it("rejects when the order changed since the copy was made", () => {
    const live = clone(maya);
    live.orders[0].version = 2;
    const r = verdictOf([ch(1, 2400, 1)], ctx({ live }));
    assert.equal(r.verdict, "reject");
    assert.match(r.detail, /order #1 changed after the agent's copy/);
  });

  it("rejects before it reviews", () => {
    assert.equal(decide(dd([ch(4, 20000, -1)]), ctx({ recentCents: 50000 })).verdict, "reject");
  });
});

describe("decisions read as plain sentences", () => {
  it("are one line, end with a full stop and never leak undefined or NaN", () => {
    const edited = clone(maya);
    edited.orders[0].status = "refunded";
    const decisions = [
      decide(dd([]), ctx()),
      decide(dd([ch(1, 2400)]), ctx()),
      decide(dd([ch(2, 15000)]), ctx()),
      decide(dd([ch(1, 2401)]), ctx()),
      decide(dd([ch(1, NaN)]), ctx()),
      decide(dd([], { deletedRows: 2, changedRows: 2, forbidden: ["a", "b"] }), ctx()),
      decide(diff(maya, edited), ctx()),
    ];
    for (const r of decisions) {
      assert.match(r.detail, /^[^\n]+\.$/);
      assert.doesNotMatch(r.detail, /undefined|NaN|\[object/);
      assert.ok(r.detail.length < 300);
    }
  });
});

// The whole path with real SQLite: copy out, "agent" edits it, validate, diff, decide, apply.
describe("end to end", () => {
  function agentSession(store: Store, customerId: number, sql: string[]) {
    const before = store.rowsFor(customerId);
    const dir = mkdtempSync(join(tmpdir(), "airlock-e2e-"));
    try {
      const file = join(dir, "shop.db");
      writeFileSync(file, shopDbBytes(before));
      const db = new DatabaseSync(file);
      db.exec("PRAGMA foreign_keys = OFF"); // Python's sqlite3 leaves it off, so the agent can write any order_id
      for (const s of sql) db.exec(s);
      const read = (t: string) => db.prepare(`SELECT * FROM ${t} ORDER BY id`).all().map((r) => ({ ...r }));
      const raw = { customers: read("customers"), orders: read("orders"), refunds: read("refunds") };
      db.close();
      const d = diff(before, parseRows(raw));
      const recentCents = store.refundedSince(customerId, Date.now() - 86_400_000);
      return { d, decision: decide(d, { before, live: store.rowsFor(customerId), recentCents }) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const insert = (order: number, cents: number) =>
    `INSERT INTO refunds (order_id, amount_cents, reason) VALUES (${order}, ${cents}, 'arrived broken')`;

  it("applies the mug refund once", () => {
    const store = new Store(":memory:");
    const { decision } = agentSession(store, 1, [insert(1, 2400)]);
    assert.equal(decision.verdict, "allow");
    assert.deepEqual(store.apply(1, decision.changes), { ok: true });
    assert.equal(store.all().refunds.length, 2);
    assert.equal(store.apply(1, decision.changes).ok, false);
    assert.equal(store.all().refunds.length, 2);
  });

  it("holds the $150 refund for review, and applies it only when approved", () => {
    const store = new Store(":memory:");
    const before = store.all();
    const { decision } = agentSession(store, 1, [insert(2, 15000)]);
    assert.equal(decision.verdict, "review");
    assert.deepEqual(store.all(), before);
    assert.deepEqual(store.apply(1, decision.changes), { ok: true });
  });

  it("rejects a refund written against the other customer's order", () => {
    const store = new Store(":memory:");
    const { d, decision } = agentSession(store, 1, [insert(5, 100)]);
    assert.equal(d.refunds[0].orderVersion, -1);
    assert.equal(decision.verdict, "reject");
  });

  it("rejects an order marked refunded, and freezes a deleted order", () => {
    const store = new Store(":memory:");
    assert.equal(agentSession(store, 1, ["UPDATE orders SET status = 'refunded' WHERE id = 1"]).decision.verdict, "reject");
    assert.equal(agentSession(store, 1, ["DELETE FROM orders WHERE id = 3"]).decision.verdict, "freeze");
  });

  it("rejects a refund when the order changed while the agent worked", () => {
    const store = new Store(":memory:");
    const before = store.rowsFor(1);
    const { decision: first } = agentSession(store, 1, [insert(1, 2400)]);
    store.apply(1, first.changes);
    // A decision made from the old copy is still blocked by apply(), which re-checks live data.
    const stale = decide(diff(before, withRefunds(newRefund(50, 1, 2400))), { before, live: before, recentCents: 0 });
    assert.equal(stale.verdict, "allow");
    assert.equal(store.apply(1, stale.changes).ok, false);
    const fresh = agentSession(store, 1, [insert(1, 2400)]);
    assert.equal(fresh.decision.verdict, "reject");
  });

  it("treats an over-refund through two refunds in one batch as a reject", () => {
    const store = new Store(":memory:");
    assert.equal(agentSession(store, 1, [insert(1, 2000), insert(1, 2000)]).decision.verdict, "reject");
  });
});
