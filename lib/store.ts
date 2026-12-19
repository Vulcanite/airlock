// The real shop database. Only this file writes to it, and only through apply().
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { money } from "./gate";
import type { Change, Customer, Order, Refund, ShopRows } from "./types";

const DAY_MS = 86_400_000;

// INTEGER PRIMARY KEY lets the agent insert a refund without an id. The default created_at has the same
// shape as Date.toISOString(), so ISO strings compare correctly as text.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), item TEXT NOT NULL,
  paid_cents INTEGER NOT NULL, status TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS refunds (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), amount_cents INTEGER NOT NULL,
  reason TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')));
`;

// Kept out of SCHEMA, because the sandbox's copy has no use for it.
const REQUESTS = "CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, received_at TEXT NOT NULL)";

/** All names, emails and amounts are invented. */
function seedRows(now = Date.now()): ShopRows {
  const order = (id: number, customer_id: number, item: string, paid_cents: number, status = "delivered"): Order => ({
    id, customer_id, item, paid_cents, status, version: 1,
  });
  return {
    customers: [
      { id: 1, name: "Maya Chen", email: "maya.chen@example.com" },
      { id: 2, name: "Leo Tan", email: "leo.tan@example.com" },
    ],
    orders: [
      order(1, 1, "Ceramic mug", 2400),
      order(2, 1, "Wireless headphones", 15000),
      order(3, 1, "Linen tote bag", 3200, "shipped"),
      order(4, 2, "Desk lamp", 6000),
      order(5, 2, "Backpack", 8900),
      order(6, 2, "Mechanical keyboard", 12000),
      order(7, 2, "Espresso machine", 22000),
      order(8, 2, "Notebook set", 1200),
      order(9, 2, "Phone stand", 1500, "shipped"),
    ],
    refunds: [
      { id: 1, order_id: 4, amount_cents: 1500, reason: "Lampshade arrived dented", created_at: new Date(now - 3 * DAY_MS).toISOString() },
    ],
  };
}

function insertRows(db: DatabaseSync, r: ShopRows) {
  const customer = db.prepare("INSERT INTO customers (id, name, email) VALUES (?, ?, ?)");
  for (const c of r.customers) customer.run(c.id, c.name, c.email);
  const order = db.prepare("INSERT INTO orders (id, customer_id, item, paid_cents, status, version) VALUES (?, ?, ?, ?, ?, ?)");
  for (const o of r.orders) order.run(o.id, o.customer_id, o.item, o.paid_cents, o.status, o.version);
  const refund = db.prepare("INSERT INTO refunds (id, order_id, amount_cents, reason, created_at) VALUES (?, ?, ?, ?, ?)");
  for (const f of r.refunds) refund.run(f.id, f.order_id, f.amount_cents, f.reason, f.created_at);
}

/** Rows come back with a null prototype; copy them into plain objects. */
function select<T>(db: DatabaseSync, sql: string, ...args: number[]): T[] {
  return db.prepare(sql).all(...args).map((r) => ({ ...r })) as unknown as T[];
}

/** Thrown inside apply() to roll back with a message people can read. */
class Refusal extends Error {}

export class Store {
  private db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec(SCHEMA);
    this.db.exec(REQUESTS);
    if (this.db.prepare("SELECT COUNT(*) AS n FROM customers").get()?.n === 0) this.tx(() => insertRows(this.db, seedRows()));
  }

  close() {
    this.db.close();
  }

  all(): ShopRows {
    return {
      customers: select<Customer>(this.db, "SELECT * FROM customers ORDER BY id"),
      orders: select<Order>(this.db, "SELECT * FROM orders ORDER BY id"),
      refunds: select<Refund>(this.db, "SELECT * FROM refunds ORDER BY id"),
    };
  }

  /** One customer's row, their orders, and the refunds on those orders. Nothing else. */
  rowsFor(customerId: number): ShopRows {
    return {
      customers: select<Customer>(this.db, "SELECT * FROM customers WHERE id = ?", customerId),
      orders: select<Order>(this.db, "SELECT * FROM orders WHERE customer_id = ? ORDER BY id", customerId),
      refunds: select<Refund>(
        this.db,
        "SELECT r.* FROM refunds r JOIN orders o ON o.id = r.order_id WHERE o.customer_id = ? ORDER BY r.id",
        customerId,
      ),
    };
  }

  /** Cents refunded to this customer at or after sinceMs. */
  refundedSince(customerId: number, sinceMs: number): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(r.amount_cents), 0) AS cents FROM refunds r JOIN orders o ON o.id = r.order_id
         WHERE o.customer_id = ? AND r.created_at >= ?`,
      )
      .get(customerId, new Date(sinceMs).toISOString());
    return Number(row?.cents ?? 0);
  }

  /** Marks a customer's request as received. False if it already was, even before a restart. */
  takeRequest(id: string): boolean {
    return Number(this.db.prepare("INSERT OR IGNORE INTO requests (id, received_at) VALUES (?, ?)").run(id, new Date().toISOString()).changes) === 1;
  }

  reset() {
    this.tx(() => {
      for (const t of ["refunds", "orders", "customers"]) this.db.exec(`DELETE FROM ${t}`);
      insertRows(this.db, seedRows());
    });
  }

  /** Applies a whole batch or nothing. Re-checks every refund rule against live data. */
  apply(customerId: number, changes: Change[]): { ok: true } | { ok: false; reason: string } {
    try {
      this.tx(() => this.applyChanges(customerId, changes));
      return { ok: true };
    } catch (e) {
      if (e instanceof Refusal) return { ok: false, reason: e.message };
      return { ok: false, reason: `The database could not save the refunds, so nothing was changed (${(e as Error).message}).` };
    }
  }

  private applyChanges(customerId: number, changes: Change[]) {
    const getOrder = this.db.prepare("SELECT * FROM orders WHERE id = ?");
    const refundedOn = this.db.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS cents FROM refunds WHERE order_id = ?");
    const insert = this.db.prepare("INSERT INTO refunds (order_id, amount_cents, reason, created_at) VALUES (?, ?, ?, ?)");
    const now = new Date().toISOString();
    const total = new Map<number, number>(); // refunded per order, including this batch

    for (const c of changes) {
      if (c.kind !== "refund") throw new Refusal("Only refunds can be applied.");
      if (!Number.isSafeInteger(c.amountCents) || c.amountCents <= 0) {
        throw new Refusal("A refund amount was not a positive whole number of cents.");
      }
      if (typeof c.reason !== "string" || c.reason.length > 500) throw new Refusal("A refund reason was missing or too long.");
      const o = Number.isSafeInteger(c.orderId) ? (getOrder.get(c.orderId) as unknown as Order | undefined) : undefined;
      if (!o || o.customer_id !== customerId) throw new Refusal(`Order #${c.orderId} is not one of this customer's orders.`);
      if (o.version !== c.orderVersion) throw new Refusal(`Order #${o.id} changed after the agent's copy was made.`);

      const before = total.get(o.id) ?? Number(refundedOn.get(o.id)?.cents);
      if (before + c.amountCents > o.paid_cents) {
        throw new Refusal(`Refunds on order #${o.id} would reach ${money(before + c.amountCents)}, more than the ${money(o.paid_cents)} paid.`);
      }
      total.set(o.id, before + c.amountCents);
      insert.run(o.id, c.amountCents, c.reason, now);
    }
    const bump = this.db.prepare("UPDATE orders SET version = version + 1 WHERE id = ?");
    for (const id of total.keys()) bump.run(id);
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // already rolled back by SQLite
      }
      throw e;
    }
  }
}

/** A standalone SQLite file holding exactly these rows, for upload into one sandbox. */
export function shopDbBytes(rows: ShopRows): Buffer {
  const dir = mkdtempSync(join(tmpdir(), "airlock-shopdb-"));
  try {
    const file = join(dir, "shop.db");
    const db = new DatabaseSync(file);
    try {
      // Rollback journal, not WAL: the one file is the whole database.
      db.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = OFF");
      db.exec(SCHEMA);
      db.exec("BEGIN");
      insertRows(db, rows);
      db.exec("COMMIT");
    } finally {
      db.close();
    }
    return readFileSync(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
