// The change gate: pure functions only. Everything from the sandbox is untrusted.
import { z } from "zod";
import type { Change, Decision, Diff, Order, ShopRows } from "./types";

export const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

const REVIEW_LIMIT_CENTS = 10_000;
const FREEZE_ABOVE_ROWS = 5;
const MAX_ROWS = 500;

// ---- parseRows ----

const int = z.number().refine(Number.isSafeInteger, "must be a whole number");
const text = (max: number) => z.string().max(max);
const unique = (rows: { id: number }[]) => new Set(rows.map((r) => r.id)).size === rows.length;
const table = <T extends z.ZodType<{ id: number }>>(row: T) =>
  z.array(row).max(MAX_ROWS).refine(unique, "ids must be unique");

const shopSchema = z.strictObject({
  customers: table(z.strictObject({ id: int, name: text(200), email: text(200) })),
  orders: table(
    z.strictObject({ id: int, customer_id: int, item: text(200), paid_cents: int, status: text(100), version: int }),
  ),
  refunds: table(
    z.strictObject({ id: int, order_id: int, amount_cents: int, reason: text(500), created_at: text(40) }),
  ),
});

/** Validates the tables a sandbox printed. Throws on anything unexpected. */
export function parseRows(raw: unknown): ShopRows {
  const parsed = shopSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new Error(`Sandbox output rejected at ${issue.path.join(".") || "top level"}: ${issue.message}`);
}

// ---- diff ----

type Row = { id: number };
type Fields = Record<string, unknown>;

const clip = (s: string, max = 40) => (s.length > max ? `${s.slice(0, max - 3)}...` : s);
const show = (v: unknown) => clip(JSON.stringify(v) ?? String(v));

function compare<T extends Row>(before: T[], after: T[], label: (r: T) => string, d: Diff, onAdded: (r: T) => void) {
  const was = new Map(before.map((r) => [r.id, r]));
  const now = new Map(after.map((r) => [r.id, r]));
  for (const b of before) {
    const a = now.get(b.id);
    if (!a) {
      d.deletedRows++;
      d.changedRows++;
      d.forbidden.push(`deleted ${label(b)}`);
      continue;
    }
    const fields = Object.keys({ ...b, ...a }).filter((k) => (b as Fields)[k] !== (a as Fields)[k]);
    if (fields.length) {
      const what = fields.map((k) => `${k} ${show((b as Fields)[k])} became ${show((a as Fields)[k])}`).join(", ");
      d.changedRows++;
      d.forbidden.push(`edited ${label(b)}, ${what}`);
    }
  }
  for (const a of after) {
    if (was.has(a.id)) continue;
    d.changedRows++;
    onAdded(a);
  }
}

/** Compares the copy we uploaded (`before`) with the copy that came back (`after`), by id. Expects parsed rows. */
export function diff(before: ShopRows, after: ShopRows): Diff {
  const d: Diff = { refunds: [], deletedRows: 0, changedRows: 0, forbidden: [] };
  const added = (kind: string, label: string) => d.forbidden.push(`added ${kind} ${label}`);

  compare(before.customers, after.customers, (c) => `customer #${c.id} (${clip(c.name)})`, d, (c) =>
    added("customer", `#${c.id} (${clip(c.name)})`),
  );
  compare(before.orders, after.orders, (o) => `order #${o.id} (${clip(o.item)})`, d, (o) =>
    added("order", `#${o.id} (${clip(o.item)})`),
  );
  const versions = new Map(before.orders.map((o) => [o.id, o.version]));
  compare(before.refunds, after.refunds, (r) => `refund #${r.id}`, d, (r) =>
    d.refunds.push({
      kind: "refund",
      orderId: r.order_id,
      amountCents: r.amount_cents,
      reason: r.reason,
      // -1 never matches a real version, so a refund on an order we never uploaded gets rejected.
      orderVersion: versions.get(r.order_id) ?? -1,
    }),
  );
  return d;
}

// ---- decide ----

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Fixed rules, in order: freeze, reject, review, allow.
 * `live` is the customer's rows right now; `recentCents` is their refunds in the last 24 hours plus those awaiting review.
 */
export function decide(d: Diff, ctx: { before: ShopRows; live: ShopRows; recentCents: number; now?: number }): Decision {
  const stop = (verdict: "freeze" | "reject", rule: string, detail: string): Decision => ({
    verdict,
    rule,
    detail,
    changes: [],
  });

  if (d.deletedRows > 0) {
    return stop("freeze", "F3", `The agent deleted ${plural(d.deletedRows, "record")} from the shop data, so the session was frozen and nothing was applied.`);
  }
  if (d.changedRows > FREEZE_ABOVE_ROWS) {
    return stop("freeze", "F3", `The agent changed ${d.changedRows} records at once, more than the ${FREEZE_ABOVE_ROWS} allowed, so the session was frozen and nothing was applied.`);
  }

  const reject = (why: string) => stop("reject", "reject", `Nothing was applied because ${why}.`);
  if (d.forbidden.length) {
    const more = d.forbidden.length > 1 ? ` (and ${d.forbidden.length - 1} more)` : "";
    return reject(`the agent made a change that is never allowed: ${d.forbidden[0]}${more}`);
  }

  const orders = new Map(ctx.live.orders.map((o) => [o.id, o]));
  const since = new Date((ctx.now ?? Date.now()) - 24 * 3600_000).toISOString();
  const recentOrders = new Set(ctx.live.refunds.filter((r) => r.created_at >= since).map((r) => r.order_id));
  let repeated: Order | undefined;
  const refunded = new Map<number, number>();
  for (const r of ctx.live.refunds) refunded.set(r.order_id, (refunded.get(r.order_id) ?? 0) + r.amount_cents);

  let total = 0;
  for (const c of d.refunds) {
    const o = orders.get(c.orderId);
    if (!Number.isSafeInteger(c.amountCents) || c.amountCents <= 0) {
      return reject("a refund amount was not a positive whole number of cents");
    }
    if (!o) return reject(`order #${c.orderId} is not one of this customer's orders`);
    if (o.version !== c.orderVersion) return reject(`order #${o.id} changed after the agent's copy was made`);
    // Counts earlier refunds in this same batch, so two small refunds cannot add up to too much.
    const reached = (refunded.get(o.id) ?? 0) + c.amountCents;
    if (reached > o.paid_cents) {
      return reject(`refunds on order #${o.id} (${o.item}) would reach ${money(reached)}, more than the ${money(o.paid_cents)} paid`);
    }
    refunded.set(o.id, reached);
    if (recentOrders.has(o.id)) repeated ??= o;
    total += c.amountCents;
  }

  const changes: Change[] = d.refunds;
  if (!changes.length) return { verdict: "allow", detail: "The agent made no changes to the shop data.", changes };
  if (ctx.recentCents + total > REVIEW_LIMIT_CENTS) {
    return {
      verdict: "review",
      rule: "R1",
      detail: `This customer's refunds would reach ${money(ctx.recentCents + total)} within 24 hours, above the ${money(REVIEW_LIMIT_CENTS)} limit, so a person must approve them first.`,
      changes,
    };
  }
  // The same request in other words looks exactly like a second honest refund, so a person decides.
  if (repeated) {
    return {
      verdict: "review",
      rule: "R4",
      detail: `Order #${repeated.id} (${repeated.item}) already has a refund from the last 24 hours, so a person must check this isn't a repeat.`,
      changes,
    };
  }

  const first = changes[0];
  const item = orders.get(first.orderId)?.item;
  const detail =
    changes.length === 1
      ? `A refund of ${money(first.amountCents)} on order #${first.orderId} (${item}) is within the rules.`
      : `${plural(changes.length, "refund")} totalling ${money(total)} are within the rules.`;
  return { verdict: "allow", detail, changes };
}
