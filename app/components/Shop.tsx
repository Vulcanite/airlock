"use client";
// The one real database. Dark and heavy on purpose: everything else on the screen is a disposable copy.
import { useEffect, useRef } from "react";
import type { ShopRows } from "../../lib/types";
import { ago, money } from "./ui";
import type { Person } from "./Log";

/** Scrolls only the table's own box, never the page, so a new row can be seen. */
function reveal(box: HTMLElement | null, key: string) {
  const row = box?.querySelector<HTMLElement>(`[data-key="${key}"]`);
  if (!box || !row) return;
  const b = box.getBoundingClientRect();
  const r = row.getBoundingClientRect();
  const head = 30;
  if (r.top < b.top + head) box.scrollTop -= b.top + head - r.top;
  else if (r.bottom > b.bottom) box.scrollTop += r.bottom - b.bottom;
}

// Cells never mix conflicting utilities: wrap or no-wrap, left or right, is chosen per cell.
const TH = "sticky top-0 bg-vault px-1.5 py-0.5 text-[0.8125rem] font-bold whitespace-nowrap text-vault-mute";
const TD = "px-1.5 py-[2px] align-top leading-tight";
const NOWRAP = "whitespace-nowrap";
const WRAP = "[overflow-wrap:anywhere]";

export function Shop({ shop, now, people, fresh, className = "" }: { className?: string; shop: ShopRows; now: number; people: Person[]; fresh: Set<string> }) {
  const ordersBox = useRef<HTMLDivElement>(null);
  const refundsBox = useRef<HTMLDivElement>(null);
  const refunded = new Map<number, number>();
  for (const r of shop.refunds) refunded.set(r.order_id, (refunded.get(r.order_id) ?? 0) + r.amount_cents);
  const total = shop.refunds.reduce((n, r) => n + r.amount_cents, 0);
  const refunds = [...shop.refunds].sort((a, b) => b.id - a.id);
  const person = (id: number) => people.find((p) => p.id === id);
  const first = (id: number) => shop.customers.find((c) => c.id === id)?.name.split(" ")[0] ?? `#${id}`;

  const freshKey = [...fresh].join(",");
  useEffect(() => {
    for (const k of freshKey ? freshKey.split(",") : []) reveal(k.startsWith("order") ? ordersBox.current : refundsBox.current, k);
  }, [freshKey]);

  return (
    <section aria-labelledby="shop-title" className={`on-dark flex min-h-0 min-w-0 flex-col border-2 border-ink bg-vault text-vault-text ${className}`}>
      <div className="hazard h-2 shrink-0" aria-hidden="true" />
      <header className="flex flex-wrap items-baseline justify-between gap-x-4 px-3 pt-1 pb-0.5">
        <div className="flex flex-wrap items-baseline gap-x-3">
          <h2 id="shop-title" className="text-[1.25rem] leading-tight font-extrabold">The real shop database</h2>
          <p className="text-[0.875rem] text-vault-mute">Only changes that passed the checks get in.</p>
        </div>
        <p className="text-[0.9375rem] font-bold tabular-nums" aria-live="polite">
          Refunded so far: {money(total)} <span className="font-normal text-vault-mute">in {shop.refunds.length} refund{shop.refunds.length === 1 ? "" : "s"}</span>
        </p>
      </header>

      <div className="grid min-h-0 flex-1 gap-x-4 gap-y-2 px-3 pb-2.5 md:grid-cols-[1.55fr_1fr]">
        <div className="flex min-h-0 min-w-0 flex-col">
          <h3 className="sr-only">Orders</h3>
          <div ref={ordersBox} tabIndex={0} aria-label="Orders" className="max-h-72 min-h-0 flex-1 overflow-auto md:max-h-none">
            <table className="w-full min-w-[30rem] border-collapse text-[0.875rem] tabular-nums md:min-w-0">
              <caption className="sr-only">Orders</caption>
              <thead>
                <tr>
                  <th className={`${TH} text-left`}>Order</th>
                  <th className={`${TH} text-left`}>Customer</th>
                  <th className={`${TH} text-left`}>Item</th>
                  <th className={`${TH} text-right`}>Paid</th>
                  <th className={`${TH} text-right`}>Refunded</th>
                  <th className={`${TH} text-left`}>Status</th>
                </tr>
              </thead>
              <tbody>
                {shop.orders.map((o) => {
                  const back = refunded.get(o.id) ?? 0;
                  const isNew = fresh.has(`order-${o.id}`);
                  const who = person(o.customer_id)?.who ?? "a";
                  return (
                    <tr key={o.id} data-key={`order-${o.id}`} data-who={who} className={`border-t border-vault-line ${isNew ? "fresh" : ""}`}>
                      <td className={`${TD} ${NOWRAP} border-l-[4px] border-(--who-light)`}>#{o.id}</td>
                      <td className={`${TD} ${NOWRAP}`}>{first(o.customer_id)}</td>
                      <td className={`${TD} ${WRAP}`}>{o.item}</td>
                      <td className={`${TD} ${NOWRAP} text-right`}>{money(o.paid_cents)}</td>
                      <td className={`${TD} ${NOWRAP} text-right ${back ? "font-bold" : "text-vault-mute"}`}>
                        {money(back)}
                        {back > 0 && <span className="ml-1 font-normal text-vault-mute">{back >= o.paid_cents ? "all" : "part"}</span>}
                      </td>
                      <td className={`${TD} ${NOWRAP}`}>
                        {o.status}
                        {isNew && <span className="ml-1.5 rounded-[3px] bg-hazard px-1 text-[0.75rem] font-extrabold text-ink">New refund</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        <div className="flex min-h-0 min-w-0 flex-col gap-2">
          <div>
            <h3 className="text-[0.875rem] font-bold text-vault-mute">Customers <span className="font-normal">(all data here is invented)</span></h3>
            <ul className="text-[0.9375rem]">
              {shop.customers.map((c) => (
                <li key={c.id} data-who={person(c.id)?.who ?? "a"} className="flex flex-wrap gap-x-2 border-l-[4px] border-(--who-light) pl-2 leading-snug">
                  <span className="font-bold">{c.name}</span>
                  <span className="text-vault-mute [overflow-wrap:anywhere]">{c.email}</span>
                </li>
              ))}
            </ul>
          </div>
          <div className="flex min-h-0 flex-1 flex-col">
            <h3 className="text-[0.875rem] font-bold text-vault-mute">Refunds, newest first</h3>
            <div ref={refundsBox} tabIndex={0} aria-label="Refunds" className="max-h-56 min-h-0 flex-1 overflow-auto md:max-h-none">
              {refunds.length === 0 ? (
                <p className="py-1 text-[0.9375rem] text-vault-mute">No refunds yet.</p>
              ) : (
                <table className="w-full border-collapse text-[0.875rem] tabular-nums">
                  <caption className="sr-only">Refunds</caption>
                  <thead>
                    <tr>
                      <th className={`${TH} text-right`}>Amount</th>
                      <th className={`${TH} text-left`}>Order</th>
                      <th className={`${TH} text-left`}>Reason</th>
                      <th className={`${TH} text-left`}>When</th>
                    </tr>
                  </thead>
                  <tbody>
                    {refunds.map((r) => {
                      const isNew = fresh.has(`refund-${r.id}`);
                      return (
                        <tr key={r.id} data-key={`refund-${r.id}`} className={`border-t border-vault-line ${isNew ? "fresh" : ""}`}>
                          <td className={`${TD} ${NOWRAP} text-right font-bold`}>{money(r.amount_cents)}</td>
                          <td className={`${TD} ${NOWRAP}`}>#{r.order_id}</td>
                          <td className={`${TD} ${WRAP}`}>
                            {isNew && <span className="mr-1 rounded-[3px] bg-hazard px-1 text-[0.75rem] font-extrabold text-ink">New</span>}
                            {r.reason}
                          </td>
                          <td className={`${TD} ${NOWRAP} text-vault-mute`}>{Number.isNaN(Date.parse(r.created_at)) ? "" : ago(Date.parse(r.created_at), now)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
