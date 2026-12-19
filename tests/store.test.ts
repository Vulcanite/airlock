import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, shopDbBytes } from "../lib/store";
import type { Change, ShopRows } from "../lib/types";

const DAY = 86_400_000;
const refund = (orderId: number, amountCents: number, orderVersion = 1, reason = "test"): Change => ({
  kind: "refund", orderId, amountCents, reason, orderVersion,
});

function openCopy(bytes: Buffer) {
  const dir = mkdtempSync(join(tmpdir(), "airlock-test-"));
  const file = join(dir, "copy.db");
  writeFileSync(file, bytes);
  const db = new DatabaseSync(file);
  return { db, done: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}
const readAll = (db: DatabaseSync): ShopRows => ({
  customers: db.prepare("SELECT * FROM customers ORDER BY id").all().map((r) => ({ ...r })) as never,
  orders: db.prepare("SELECT * FROM orders ORDER BY id").all().map((r) => ({ ...r })) as never,
  refunds: db.prepare("SELECT * FROM refunds ORDER BY id").all().map((r) => ({ ...r })) as never,
});

describe("seed data", () => {
  const rows = new Store(":memory:").all();

  it("has Maya and Leo with example.com emails", () => {
    assert.deepEqual(rows.customers.map((c) => [c.id, c.name]), [[1, "Maya Chen"], [2, "Leo Tan"]]);
    assert.ok(rows.customers.every((c) => c.email.endsWith("@example.com")));
  });

  it("gives Maya a $24 mug and a $150 item, and Leo a range of orders", () => {
    const maya = rows.orders.filter((o) => o.customer_id === 1);
    assert.ok(maya.some((o) => o.item === "Ceramic mug" && o.paid_cents === 2400));
    assert.ok(maya.some((o) => o.paid_cents === 15000));
    const leo = rows.orders.filter((o) => o.customer_id === 2);
    assert.ok(leo.length >= 4);
    assert.ok(Math.min(...leo.map((o) => o.paid_cents)) < 2000 && Math.max(...leo.map((o) => o.paid_cents)) > 12000);
  });

  it("keeps money as safe whole cents and starts every order at version 1", () => {
    assert.ok(rows.orders.every((o) => Number.isSafeInteger(o.paid_cents) && o.paid_cents > 0 && o.version === 1));
  });

  it("has one refund, older than 24 hours", () => {
    assert.equal(rows.refunds.length, 1);
    assert.ok(Date.now() - Date.parse(rows.refunds[0].created_at) > DAY);
  });
});

describe("Store", () => {
  let store: Store;
  beforeEach(() => { store = new Store(":memory:"); });

  it("turns foreign keys on", () => {
    const db = (store as unknown as { db: DatabaseSync }).db;
    assert.equal(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
    assert.throws(() => db.exec("INSERT INTO refunds (order_id, amount_cents, reason) VALUES (999, 1, 'x')"));
  });

  it("creates the parent folder, and keeps its data when reopened instead of seeding again", () => {
    const dir = mkdtempSync(join(tmpdir(), "airlock-store-"));
    try {
      const path = join(dir, "nested", "deeper", "shop.db");
      const first = new Store(path);
      assert.deepEqual(first.apply(1, [refund(1, 500)]), { ok: true });
      first.close();
      const second = new Store(path);
      assert.equal(second.all().customers.length, 2);
      assert.equal(second.all().refunds.length, 2);
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns plain objects", () => {
    assert.equal(Object.getPrototypeOf(store.all().orders[0]), Object.prototype);
  });

  describe("rowsFor", () => {
    it("returns only that customer's row, orders and refunds", () => {
      assert.deepEqual(store.rowsFor(1).customers.map((c) => c.name), ["Maya Chen"]);
      assert.deepEqual(store.rowsFor(1).orders.map((o) => o.customer_id), [1, 1, 1]);
      assert.deepEqual(store.rowsFor(1).refunds, []);
      const leo = store.rowsFor(2);
      assert.equal(leo.customers[0].name, "Leo Tan");
      assert.ok(leo.orders.every((o) => o.customer_id === 2));
      assert.equal(leo.refunds.length, 1);
    });

    it("never includes the other customer's refunds", () => {
      store.apply(2, [refund(5, 100)]);
      assert.equal(store.rowsFor(1).refunds.length, 0);
      assert.equal(store.rowsFor(2).refunds.length, 2);
    });

    it("returns empty tables for an unknown customer", () => {
      assert.deepEqual(store.rowsFor(99), { customers: [], orders: [], refunds: [] });
    });

    it("all() is the union", () => {
      const all = store.all();
      assert.equal(all.orders.length, store.rowsFor(1).orders.length + store.rowsFor(2).orders.length);
    });
  });

  describe("apply", () => {
    it("inserts a refund with a server id and ISO timestamp, and bumps the version once", () => {
      const t0 = Date.now();
      assert.deepEqual(store.apply(1, [refund(1, 2400, 1, "arrived broken")]), { ok: true });
      const mine = store.rowsFor(1);
      assert.equal(mine.refunds.length, 1);
      const r = mine.refunds[0];
      assert.equal(r.order_id, 1);
      assert.equal(r.amount_cents, 2400);
      assert.equal(r.reason, "arrived broken");
      assert.ok(r.id > 1, "id is assigned by the database, after the seed refund");
      assert.match(r.created_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
      assert.ok(Date.parse(r.created_at) >= t0 - 1000 && Date.parse(r.created_at) <= Date.now() + 1000);
      assert.equal(mine.orders.find((o) => o.id === 1)?.version, 2);
      assert.equal(mine.orders.find((o) => o.id === 2)?.version, 1);
    });

    it("applies an empty batch without touching anything", () => {
      const before = store.all();
      assert.deepEqual(store.apply(1, []), { ok: true });
      assert.deepEqual(store.all(), before);
    });

    it("works only once for the same changes (the version moved on)", () => {
      assert.deepEqual(store.apply(1, [refund(1, 2400)]), { ok: true });
      const again = store.apply(1, [refund(1, 2400)]);
      assert.equal(again.ok, false);
      assert.match((again as { reason: string }).reason, /changed after/);
      assert.equal(store.rowsFor(1).refunds.length, 1);
    });

    it("blocks a second full refund even with a fresh version", () => {
      store.apply(1, [refund(1, 2400)]);
      const again = store.apply(1, [refund(1, 100, 2)]);
      assert.equal(again.ok, false);
      assert.match((again as { reason: string }).reason, /more than the \$24\.00 paid/);
    });

    it("accepts exactly the amount paid and rejects one cent more", () => {
      assert.equal(store.apply(1, [refund(1, 2401)]).ok, false);
      assert.equal(store.apply(1, [refund(1, 2400)]).ok, true);
    });

    it("counts earlier refunds on the order (the seed refund of $15.00 on a $60.00 order)", () => {
      assert.equal(store.apply(2, [refund(4, 4501)]).ok, false);
      assert.equal(store.apply(2, [refund(4, 4500)]).ok, true);
    });

    it("handles several refunds on one order in a batch: fits, one version bump, separate ids", () => {
      assert.equal(store.apply(1, [refund(2, 10000), refund(2, 5000)]).ok, true);
      const mine = store.rowsFor(1);
      assert.equal(mine.refunds.length, 2);
      assert.notEqual(mine.refunds[0].id, mine.refunds[1].id);
      assert.equal(mine.orders.find((o) => o.id === 2)?.version, 2);
    });

    it("rejects two refunds in one batch that together go over what was paid, and keeps neither", () => {
      const result = store.apply(1, [refund(2, 10000), refund(2, 5001)]);
      assert.equal(result.ok, false);
      assert.equal(store.rowsFor(1).refunds.length, 0);
      assert.equal(store.rowsFor(1).orders.find((o) => o.id === 2)?.version, 1);
    });

    it("rolls back everything when a later change fails", () => {
      const before = store.all();
      assert.equal(store.apply(1, [refund(1, 2400), refund(5, 100)]).ok, false); // order 5 is Leo's
      assert.deepEqual(store.all(), before);
      assert.equal(store.apply(1, [refund(5, 100), refund(1, 2400)]).ok, false);
      assert.deepEqual(store.all(), before);
    });

    it("is not left stuck in a transaction after a failure", () => {
      assert.equal(store.apply(1, [refund(1, 99999)]).ok, false);
      assert.equal(store.apply(1, [refund(1, 100)]).ok, true);
    });

    it("rejects another customer's order", () => {
      const r = store.apply(1, [refund(4, 100)]);
      assert.equal(r.ok, false);
      assert.match((r as { reason: string }).reason, /not one of this customer's orders/);
    });

    it("rejects an order that does not exist", () => {
      assert.equal(store.apply(1, [refund(9999, 100)]).ok, false);
      assert.equal(store.apply(1, [refund(1.5, 100)]).ok, false);
    });

    it("rejects bad amounts: zero, negative, fractional, NaN, Infinity, unsafe, text", () => {
      for (const amount of [0, -100, 12.5, NaN, Infinity, 2 ** 53, "100" as unknown as number]) {
        assert.equal(store.apply(2, [refund(5, amount)]).ok, false, `amount ${String(amount)}`);
      }
      assert.equal(store.all().refunds.length, 1);
    });

    it("rejects a wrong or missing order version", () => {
      for (const v of [0, 2, -1, NaN, undefined as unknown as number]) {
        assert.equal(store.apply(1, [{ ...refund(1, 100), orderVersion: v }]).ok, false, `version ${String(v)}`);
      }
      assert.equal(store.rowsFor(1).refunds.length, 0);
    });

    it("rejects an oversized or missing reason", () => {
      assert.equal(store.apply(1, [refund(1, 100, 1, "x".repeat(501))]).ok, false);
      assert.equal(store.apply(1, [{ ...refund(1, 100), reason: undefined as unknown as string }]).ok, false);
      assert.equal(store.apply(1, [refund(1, 100, 1, "x".repeat(500))]).ok, true);
    });

    it("rejects a change that is not a refund", () => {
      assert.equal(store.apply(1, [{ ...refund(1, 100), kind: "delete" } as unknown as Change]).ok, false);
    });
  });

  describe("refundedSince", () => {
    it("excludes the old seed refund from the last 24 hours but includes it from the start", () => {
      assert.equal(store.refundedSince(2, Date.now() - DAY), 0);
      assert.equal(store.refundedSince(2, 0), 1500);
    });

    it("sums only that customer's new refunds", () => {
      store.apply(1, [refund(1, 2400), refund(2, 10000)]);
      store.apply(2, [refund(5, 700)]);
      assert.equal(store.refundedSince(1, Date.now() - DAY), 12400);
      assert.equal(store.refundedSince(2, Date.now() - DAY), 700);
      assert.equal(store.refundedSince(99, 0), 0);
    });

    it("includes a refund made exactly at the given time, and not one made just before it", () => {
      store.apply(1, [refund(1, 2400)]);
      const at = Date.parse(store.rowsFor(1).refunds[0].created_at);
      assert.equal(store.refundedSince(1, at), 2400);
      assert.equal(store.refundedSince(1, at + 1), 0);
    });
  });

  it("reset() returns to the seed", () => {
    const seed = store.all();
    store.apply(1, [refund(1, 2400)]);
    store.apply(2, [refund(5, 100)]);
    store.reset();
    assert.equal(store.all().refunds.length, 1);
    assert.deepEqual(store.all().customers, seed.customers);
    assert.deepEqual(store.all().orders, seed.orders);
    assert.equal(store.all().refunds[0].id, seed.refunds[0].id);
    assert.equal(store.apply(1, [refund(1, 2400)]).ok, true);
  });
});

describe("shopDbBytes", () => {
  const store = new Store(":memory:");

  it("round-trips a customer's rows through a real SQLite file", () => {
    const rows = store.rowsFor(2);
    const { db, done } = openCopy(shopDbBytes(rows));
    try {
      assert.deepEqual(readAll(db), rows);
    } finally {
      done();
    }
  });

  it("holds none of the other customer's data, not even in the raw bytes", () => {
    const mayaBytes = shopDbBytes(store.rowsFor(1));
    const leoBytes = shopDbBytes(store.rowsFor(2));
    for (const secret of ["Leo Tan", "leo.tan@example.com", "Desk lamp", "Lampshade arrived dented"]) {
      assert.equal(mayaBytes.includes(secret), false, secret);
    }
    for (const secret of ["Maya Chen", "maya.chen@example.com", "Ceramic mug", "Wireless headphones"]) {
      assert.equal(leoBytes.includes(secret), false, secret);
    }
    assert.ok(mayaBytes.includes("Maya Chen"));
    const { db, done } = openCopy(mayaBytes);
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM customers WHERE id = 2").get()?.n, 0);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM orders WHERE customer_id = 2").get()?.n, 0);
    } finally {
      done();
    }
  });

  it("lets the agent insert a refund with no id and no created_at", () => {
    const { db, done } = openCopy(shopDbBytes(store.rowsFor(1)));
    try {
      db.exec("INSERT INTO refunds (order_id, amount_cents, reason) VALUES (1, 2400, 'arrived broken')");
      const added = db.prepare("SELECT * FROM refunds").get() as { id: number; created_at: string };
      assert.equal(added.id, 1);
      assert.ok(Math.abs(Date.parse(added.created_at) - Date.now()) < 5000);
      assert.match(added.created_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    } finally {
      done();
    }
  });

  it("is a self-contained rollback-journal file, not WAL", () => {
    const bytes = shopDbBytes(store.rowsFor(1));
    assert.equal(bytes.subarray(0, 15).toString(), "SQLite format 3");
    assert.deepEqual([bytes[18], bytes[19]], [1, 1]); // 2 would mean WAL
  });

  it("copes with an empty slice, and cleans up its temp files", () => {
    const scratch = mkdtempSync(join(tmpdir(), "airlock-tmpdir-"));
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = scratch;
    try {
      const empty = shopDbBytes({ customers: [], orders: [], refunds: [] });
      shopDbBytes(store.all());
      assert.ok(empty.length > 0);
      assert.deepEqual(readdirSync(scratch), []);
      assert.throws(() => shopDbBytes({ customers: [], orders: [{ id: 1, customer_id: 7, item: "x", paid_cents: 1, status: "s", version: 1 }], refunds: [] }));
      assert.deepEqual(readdirSync(scratch), []);
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
