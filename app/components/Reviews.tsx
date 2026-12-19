"use client";
// Changes that wait for a person. Approve or reject, with the reason and the amount in view.
import type { Review } from "../../lib/session";
import type { ShopRows } from "../../lib/types";
import { Badge, btn, clock, Code, money, ruleLabel, type IconName, type Tone } from "./ui";
import type { Person } from "./Log";

const CLOSED: Record<Exclude<Review["status"], "pending">, { label: string; tone: Tone; icon: IconName }> = {
  approved: { label: "Approved and applied", tone: "ok", icon: "check" },
  rejected: { label: "Rejected by a person", tone: "rej", icon: "x" },
  discarded: { label: "Discarded", tone: "rej", icon: "x" },
  failed: { label: "Approved, could not apply", tone: "bad", icon: "alert" },
};

export function Reviews({ reviews, shop, people, busy, errors, locked, onDecide, className = "" }: {
  className?: string; reviews: Review[]; shop: ShopRows; people: Person[]; busy: Set<string>; errors: Record<string, string>; locked: boolean;
  onDecide: (id: string, approve: boolean) => void;
}) {
  const pending = reviews.filter((r) => r.status === "pending").reverse();
  const closed = reviews.filter((r) => r.status !== "pending").reverse();
  const item = (orderId: number) => shop.orders.find((o) => o.id === orderId)?.item;

  return (
    <section aria-labelledby="review-title" className={`flex min-h-0 min-w-0 flex-col border-2 border-ink bg-paper ${className}`}>
      <header className="flex items-center justify-between gap-2 border-b-2 border-ink bg-wash px-3 py-1.5">
        <div>
          <h2 id="review-title" className="text-[1.25rem] leading-tight font-extrabold">Waiting for a person</h2>
          <p className="text-[0.875rem] text-ink-soft">Large or odd changes stop here until you decide</p>
        </div>
        <span className="shrink-0 whitespace-nowrap"><Badge tone={pending.length ? "warn" : "plain"} icon={pending.length ? "clock" : "check"}>
          {pending.length} waiting
        </Badge></span>
      </header>
      <ul tabIndex={0} className="min-h-0 flex-1 space-y-2 overflow-y-auto px-2.5 py-2.5" aria-label="Reviews">
        {reviews.length === 0 && (
          <li className="px-1 text-[0.9375rem] text-ink-mute">
            Nothing is waiting. A refund that takes a customer over $100 in a day is held here.
          </li>
        )}
        {[...pending, ...closed].map((r) => {
          const who = people.find((p) => p.id === r.customerId);
          const cents = r.changes.reduce((n, c) => n + c.amountCents, 0);
          const open = r.status === "pending";
          const done = r.status === "pending" ? undefined : CLOSED[r.status];
          const working = busy.has(r.id);
          return (
            <li key={r.id} data-who={who?.who ?? "a"} className={`border-2 px-2.5 py-2 ${open ? "border-warn bg-warn-tint" : "border-line bg-paper"}`}>
              <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="rounded-[3px] border border-(--who) bg-(--who-tint) px-1.5 text-[0.8125rem] font-extrabold text-(--who)">
                  {who?.first ?? `Customer ${r.customerId}`}
                </span>
                <span className="font-extrabold">{ruleLabel(r.rule)}</span>
                <span className="text-warn"><Code>{r.rule}</Code></span>
                <time className="ml-auto text-[0.8125rem] tabular-nums text-ink-mute">{clock(r.at)}</time>
              </p>
              <p className="mt-0.5 text-[1.0625rem] font-extrabold tabular-nums">Refund {money(cents)}</p>
              <ul className="text-[0.9375rem]">
                {r.changes.map((c, i) => (
                  <li key={i} className="[overflow-wrap:anywhere]">
                    {money(c.amountCents)} on order #{c.orderId}{item(c.orderId) ? ` (${item(c.orderId)})` : ""}
                    {c.reason && <span className="text-ink-soft">, reason given: {c.reason}</span>}
                  </li>
                ))}
              </ul>
              <p className="mt-0.5 text-[0.9375rem] text-ink-soft [overflow-wrap:anywhere]">Why it is held: {r.detail}</p>

              {open ? (
                <div className="mt-1.5 flex flex-wrap items-center gap-2">
                  <button type="button" className={btn.ok} disabled={working || locked} onClick={() => onDecide(r.id, true)}>
                    {working ? "Working..." : `Approve ${money(cents)}`}
                  </button>
                  <button type="button" className={btn.badLine} disabled={working || locked} onClick={() => onDecide(r.id, false)}>
                    Reject
                  </button>
                </div>
              ) : (
                done && (
                  <p className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[0.9375rem]">
                    <Badge tone={done.tone} icon={done.icon}>{done.label}</Badge>
                    {r.outcome && <span className="[overflow-wrap:anywhere]">{r.outcome}</span>}
                  </p>
                )
              )}
              {errors[r.id] && (
                <p role="alert" className="mt-1.5 border-l-4 border-bad bg-bad-tint px-2 py-1 text-[0.9375rem] [overflow-wrap:anywhere]">{errors[r.id]}</p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
