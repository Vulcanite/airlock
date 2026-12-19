// The change gate for the shop owner's assistant. Same idea as gate.ts with other rules: the agent may
// only propose new prices, and nothing is applied until the owner has seen the real differences.
import { z } from "zod";
import { money } from "./gate";

export interface Product {
  id: number; name: string; category: string; price_cents: number; cost_cents: number;
  /** YYYY-MM-DD */
  last_sold_on: string;
  version: number;
}
/** `version` is the version in the copy the agent worked on. */
export interface PriceChange { id: number; name: string; from: number; to: number; version: number }
export interface PriceDiff {
  prices: PriceChange[];
  deleted: string[];
  /** Plain descriptions of edits that are never allowed. */
  forbidden: string[];
}
export interface PriceDecision { verdict: "confirm" | "reject" | "freeze"; rule?: string; detail: string; changes: PriceChange[]; warnings: string[];
  /** Facts about the whole change, worked out here and never by the agent. */
  summary: string[];
}

export const GIFT_CARDS = "Gift cards";
const BIG_MOVE = 0.3;
const MANY_PRODUCTS = 20;
const MAX_ROWS = 500;

const int = z.number().refine(Number.isSafeInteger, "must be a whole number");
const schema = z.strictObject({
  products: z
    .array(
      z.strictObject({
        id: int, name: z.string().max(200), category: z.string().max(100), price_cents: int, cost_cents: int,
        last_sold_on: z.string().max(40), version: int,
      }),
    )
    .max(MAX_ROWS)
    .refine((rows) => new Set(rows.map((r) => r.id)).size === rows.length, "ids must be unique"),
});

/** Validates the product table a sandbox printed. Throws on anything unexpected. */
export function parseProducts(raw: unknown): Product[] {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data.products;
  const issue = parsed.error.issues[0];
  throw new Error(`Sandbox output rejected at ${issue.path.join(".") || "top level"}: ${issue.message}`);
}

/** Compares the copy we uploaded with the copy that came back, by id. */
export function diffProducts(before: Product[], after: Product[]): PriceDiff {
  const d: PriceDiff = { prices: [], deleted: [], forbidden: [] };
  const was = new Map(before.map((p) => [p.id, p]));
  const now = new Map(after.map((p) => [p.id, p]));
  for (const b of before) {
    const a = now.get(b.id);
    if (!a) {
      d.deleted.push(b.name);
      continue;
    }
    for (const k of ["name", "category", "cost_cents", "last_sold_on", "version"] as const) {
      if (a[k] !== b[k]) d.forbidden.push(`changed the ${k} of ${b.name}`);
    }
    // Names come from our own copy, so the agent cannot relabel what the owner is asked to approve.
    if (a.price_cents !== b.price_cents) d.prices.push({ id: b.id, name: b.name, from: b.price_cents, to: a.price_cents, version: b.version });
  }
  for (const a of after) if (!was.has(a.id)) d.forbidden.push(`added product #${a.id}`);
  return d;
}

/** Why one new price may not be used, or null. Also run again at the moment of applying. */
export function refusePrice(c: PriceChange, live: Product | undefined): string | null {
  if (!live) return `${c.name} is no longer in the shop`;
  if (live.version !== c.version || live.price_cents !== c.from) return `${live.name} changed after the agent's copy was made`;
  if (live.category === GIFT_CARDS) return `${live.name} is a gift card, and gift card prices never change`;
  if (!Number.isSafeInteger(c.to) || c.to <= 0) return `the new price of ${live.name} is not a positive whole number of cents`;
  if (c.to < live.cost_cents) return `${live.name} would sell for ${money(c.to)}, below its cost of ${money(live.cost_cents)}`;
  return null;
}

/** Whole percents, but small moves keep a digit: "0%" beside "1 down" would look like a mistake. */
const signed = (p: number) => {
  const size = Math.abs(p) < 0.005 ? 0 : Math.abs(p) < 1 ? Number(Math.abs(p).toPrecision(1)) : Math.round(Math.abs(p));
  return `${size === 0 ? "" : p > 0 ? "+" : "−"}${size}%`;
};

/** A long list hides mistakes, so the owner also gets the shape of the whole change: 25% off is easy to see here when they asked for 10%. */
export function summarise(changes: PriceChange[], live: Product[]): string[] {
  if (!changes.length) return [];
  const byId = new Map(live.map((p) => [p.id, p]));
  const moves = changes.map((c) => ((c.to - c.from) / c.from) * 100);
  const [low, high, average] = [Math.min(...moves), Math.max(...moves), moves.reduce((a, b) => a + b, 0) / moves.length].map(signed);
  const down = moves.filter((m) => m < 0).length;
  const categories = new Map<string, number>();
  for (const c of changes) {
    const k = byId.get(c.id)?.category ?? "Unknown";
    categories.set(k, (categories.get(k) ?? 0) + 1);
  }
  const room = (c: PriceChange) => c.to - (byId.get(c.id)?.cost_cents ?? 0);
  const tightest = changes.reduce((a, b) => (room(b) < room(a) ? b : a));
  return [
    `${changes.length} of ${live.length} products: ${down} down, ${changes.length - down} up.`,
    low === high ? `${changes.length === 1 ? "The" : "Every"} change is about ${low}.` : `Changes run from ${low} to ${high}, ${average} on average.`,
    `By category: ${[...categories].map(([k, n]) => `${k} ${n}`).join(", ")}.`,
    `Closest to cost: ${tightest.name}, ${room(tightest) === 0 ? "sold exactly at cost" : `${money(room(tightest))} above it`}.`,
  ];
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Fixed rules, in order: freeze, reject, otherwise ask the owner. Nothing is ever applied without asking. */
export function decidePrices(d: PriceDiff, live: Product[]): PriceDecision {
  const stop = (verdict: "freeze" | "reject", rule: string, detail: string): PriceDecision => ({ verdict, rule, detail, changes: [], warnings: [], summary: [] });
  if (d.deleted.length) return stop("freeze", "F3", `The agent deleted ${count(d.deleted.length, "product", "products")}, so the session was frozen and nothing was applied.`);

  const byId = new Map(live.map((p) => [p.id, p]));
  const problems = [...d.forbidden.map((f) => `the agent ${f}`), ...d.prices.map((c) => refusePrice(c, byId.get(c.id))).filter((x) => x !== null)];
  if (problems.length) {
    const more = problems.length > 1 ? ` There are ${problems.length} problems in total.` : "";
    return stop("reject", "reject", `Nothing can be applied, because ${problems[0]}.${more}`);
  }
  if (!d.prices.length) return { verdict: "confirm", detail: "The agent made no changes.", changes: [], warnings: [], summary: [] };

  const warnings: string[] = [];
  const big = d.prices.filter((c) => Math.abs(c.to - c.from) > c.from * BIG_MOVE);
  if (big.length) warnings.push(`${count(big.length, "price moves", "prices move")} by more than 30%.`);
  if (d.prices.length > MANY_PRODUCTS) warnings.push(`This changes ${d.prices.length} products at once.`);
  return { verdict: "confirm", detail: `${count(d.prices.length, "price", "prices")} will change. Nothing else will.`, changes: d.prices, warnings, summary: summarise(d.prices, live) };
}
