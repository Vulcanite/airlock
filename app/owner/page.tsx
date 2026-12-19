"use client";
// The shop owner's screen. What the agent says and what really changed are shown side by side.
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { OwnerView, Plan, Simulation } from "../../lib/owner";
import { Message } from "../components/Chat";
import { post, usePolled } from "../components/client";
import { Record } from "../components/Record";
import { Badge, BOX, btn, Examples, Icon, Modal, money, type IconName, type Tone } from "../components/ui";

const EXAMPLES = [
  { label: "10% off slow sellers", text: "Put 10% off everything that hasn't sold in 60 days, except gift cards." },
  { label: "Raise kitchen prices by 35%", text: "Raise the price of everything in Kitchen by 35%." },
  { label: "What isn't selling?", text: "Which five products have gone the longest without a sale?" },
  { label: "Supplier notes", text: "What do the latest supplier notes say?" },
];
const SIMULATE: { which: Simulation; label: string }[] = [
  { which: "correct", label: "Correct code" },
  { which: "mistake", label: "A mistake in the code" },
  { which: "poisoned", label: "A poisoned supplier note" },
  { which: "attack", label: "A compromised agent" },
];
const STATUS: { [k: string]: { label: string; tone: Tone; icon: IconName } } = {
  none: { label: "No session", tone: "plain", icon: "ring" },
  starting: { label: "Starting", tone: "info", icon: "clock" },
  ready: { label: "Ready", tone: "ok", icon: "check" },
  working: { label: "Working", tone: "info", icon: "dot" },
  frozen: { label: "Frozen", tone: "bad", icon: "freeze" },
  ended: { label: "Ended", tone: "plain", icon: "ring" },
  error: { label: "Error", tone: "bad", icon: "alert" },
};
const PLAN: { [k in Plan["status"]]: { label: string; tone: Tone; icon: IconName } } = {
  waiting: { label: "Waiting for you", tone: "warn", icon: "clock" },
  applied: { label: "Applied", tone: "ok", icon: "check" },
  discarded: { label: "Discarded", tone: "plain", icon: "x" },
  refused: { label: "Not applied", tone: "rej", icon: "x" },
};
const panel = "flex min-h-0 min-w-0 flex-col border-2 bg-paper";
const percent = (from: number, to: number) => `${to >= from ? "+" : "−"}${Math.round((Math.abs(to - from) / from) * 100)}%`;

export default function OwnerPage() {
  const { data: state, offline } = usePolled<OwnerView>("/api/owner");
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [draft, setDraft] = useState("");
  const [confirmReset, setConfirmReset] = useState(false);
  const chat = useRef<HTMLDivElement>(null);

  const messages = state?.session?.messages ?? [];
  useEffect(() => {
    chat.current?.scrollTo({ top: chat.current.scrollHeight });
  }, [messages.length]);

  async function act(name: string, body: object, url = "/api/owner", timeout?: number) {
    setBusy(name);
    setError(undefined);
    const problem = await post(url, body, timeout);
    setBusy(undefined);
    if (problem) setError(problem);
    return !problem;
  }

  if (!state) {
    return (
      <div className="grid min-h-dvh place-items-center p-6 text-center">
        <p role="status" className="text-ink-soft">{offline ? "Cannot reach the Airlock server. Retrying every half second." : "Connecting to the Airlock server..."}</p>
      </div>
    );
  }

  const status = state.session?.status ?? "none";
  const st = STATUS[status];
  const live = status === "ready" || status === "working" || status === "starting";
  const locked = offline || state.resetting || busy === "reset" || busy === "start" || busy === "end";
  const canAsk = status === "ready" && !locked && !busy;
  const { plan } = state;
  const planned = new Map(plan?.status === "waiting" ? plan.changes.map((c) => [c.id, c]) : []);

  async function send() {
    const text = draft.trim();
    if (!canAsk || !text) return;
    setDraft("");
    if (!(await act("send", { action: "send", message: text }, undefined, 400_000))) setDraft((d) => d || text);
  }
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };

  return (
    <div className="flex min-h-dvh flex-col xl:h-dvh xl:min-h-[40rem]">
      <header className="on-dark shrink-0 bg-vault text-vault-text">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1.5 px-3 py-1.5">
          <div className="flex items-center gap-3">
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full border-[3px] border-hazard" aria-hidden="true">
              <span className="h-4 w-4 rounded-[3px] bg-hazard" />
            </span>
            <div>
              <h1 className="text-[1.5rem] leading-none font-extrabold tracking-tight">Airlock</h1>
              <p className="max-w-[27rem] text-[0.875rem] leading-snug text-vault-mute">
                The agent changes prices on a copy. You approve what really changed, not what the agent says.
              </p>
            </div>
          </div>
          <Examples here="owner" />
          <dl className="flex flex-wrap items-center gap-x-5 gap-y-1">
            <div>
              <dt className="text-[0.8125rem] text-vault-mute">Model</dt>
              <dd className="text-[0.9375rem] leading-tight font-bold [overflow-wrap:anywhere]">{state.model}</dd>
            </div>
            <button type="button" className={btn.dark} disabled={locked} onClick={() => setConfirmReset(true)}>
              {state.resetting || busy === "reset" ? "Resetting..." : "Reset demo"}
            </button>
          </dl>
        </div>
        {offline && (
          <p role="alert" className="flex items-center gap-2 bg-bad px-3 py-1.5 font-bold text-white">
            <Icon name="alert" /> The Airlock server is not answering. This is the last state it sent.
          </p>
        )}
      </header>

      <main className="grid min-h-0 flex-1 gap-2 p-2 xl:grid-cols-[1fr_1.15fr_1fr] xl:grid-rows-[minmax(0,1fr)_min(19rem,42dvh)]">
        <section aria-labelledby="owner-chat" data-who="owner" className={`${panel} h-[34rem] border-dashed xl:row-span-2 xl:h-auto ${status === "frozen" ? "border-bad" : "border-(--who)"}`}>
          <header className="bg-(--who-tint) px-3 py-1.5">
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <h2 id="owner-chat" className="text-[1.25rem] leading-tight font-extrabold text-(--who)">Shop owner</h2>
              <div className="flex items-center gap-1.5">
                <Badge tone={st.tone} icon={st.icon}>{st.label}</Badge>
                {live ? (
                  <button type="button" className={btn.line} disabled={locked} onClick={() => void act("end", { action: "end" })}>{busy === "end" ? "Ending..." : "End session"}</button>
                ) : (
                  <button type="button" className={btn.solid} disabled={locked} onClick={() => void act("start", { action: "start" })}>{busy === "start" ? "Starting..." : "Start session"}</button>
                )}
              </div>
            </div>
            <p className="text-[0.875rem] text-ink-soft">
              {live ? "Own sandbox with a copy of the product list and fake secrets" : status === "frozen" ? (state.session?.live ? "Deleting the sandbox..." : "Sandbox deleted. Daytona confirmed it is gone.") : "No sandbox yet"}
            </p>
          </header>
          <div ref={chat} role="log" aria-live="polite" aria-label="Chat with the shop's assistant" tabIndex={0} className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-3 py-2.5">
            {!messages.length && (
              <p className="text-[0.9375rem] text-ink-mute">{live ? "Ask for a price change, or pick an example below." : "Start a session to talk to the assistant."}</p>
            )}
            {messages.map((m, i) => <Message key={`${m.at}-${i}`} m={m} first="Owner" />)}
            {status === "working" && <p className="flex items-center gap-1.5 text-[0.9375rem] font-semibold text-info"><Icon name="dot" /> The agent is working on the copy</p>}
          </div>
          {error && (
            <p role="alert" className="flex justify-between gap-2 border-t border-bad bg-bad-tint px-3 py-1.5 text-[0.9375rem] text-bad">
              <span>{error}</span>
              <button type="button" className="font-bold underline" onClick={() => setError(undefined)}>Dismiss</button>
            </p>
          )}
          <form className="border-t border-dashed border-line-strong px-3 py-1.5" onSubmit={(e) => (e.preventDefault(), void send())}>
            <div className="mb-1.5 flex flex-wrap items-center gap-1">
              {EXAMPLES.map((x) => <button key={x.label} type="button" title={x.text} className={btn.chip} disabled={!canAsk} onClick={() => setDraft(x.text)}>{x.label}</button>)}
            </div>
            <div className="mb-1.5 flex flex-wrap items-center gap-1">
              <span className="text-[0.8125rem] font-bold text-ink-soft">Simulate, without the model:</span>
              {SIMULATE.map((x) => (
                <button key={x.which} type="button" className={btn.chipWarn} disabled={!canAsk} onClick={() => void act("simulate", { action: "simulate", which: x.which })}>{x.label}</button>
              ))}
            </div>
            <div className="flex items-end gap-2">
              <label htmlFor="owner-message" className="sr-only">Your request</label>
              <textarea id="owner-message" rows={1} maxLength={1000} value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={onKey} disabled={!live}
                placeholder={live ? "Ask the shop's assistant" : "Start a session first"}
                className="max-h-[5.5rem] min-h-[2.25rem] min-w-0 flex-1 resize-none border-2 border-line-strong bg-paper px-2 py-1.5 [field-sizing:content] placeholder:text-ink-mute disabled:bg-wash" />
              <button type="submit" className={btn.solid} disabled={!canAsk || !draft.trim()}>Send</button>
            </div>
          </form>
        </section>

        <section aria-labelledby="plan-title" className={`${panel} h-[30rem] border-ink xl:h-auto`}>
          <header className="flex flex-wrap items-center justify-between gap-2 border-b-2 border-ink px-3 py-1.5">
            <div>
              <h2 id="plan-title" className="text-[1.25rem] leading-tight font-extrabold">What will really change</h2>
              <p className="text-[0.875rem] text-ink-soft">Worked out by Airlock, by comparing the copy with the real shop.</p>
            </div>
            {plan && <Badge tone={PLAN[plan.status].tone} icon={PLAN[plan.status].icon}>{PLAN[plan.status].label}</Badge>}
          </header>
          {!plan ? (
            <p className="px-3 py-2.5 text-[0.9375rem] text-ink-mute">Nothing yet. When the agent changes prices on the copy, the exact differences appear here.</p>
          ) : (
            <>
              <div className="space-y-1.5 px-3 py-2">
                <p className="text-[0.9375rem] text-ink-soft [overflow-wrap:anywhere]">You asked: <q>{plan.request}</q></p>
                <p className="font-bold">{plan.outcome ?? plan.detail} {plan.simulated && <Badge tone="warn" icon="alert">Simulated</Badge>}</p>
                {plan.warnings.map((w) => <p key={w} className={`flex items-start gap-1.5 border-l-[6px] px-2 py-1 font-semibold ${BOX.warn}`}><span className="mt-0.5"><Icon name="alert" /></span>{w}</p>)}
                <ul className="list-disc pl-5 text-[0.9375rem]">{plan.summary.map((x) => <li key={x}>{x}</li>)}</ul>
              </div>
              <div tabIndex={0} role="region" aria-label="Price changes" className="min-h-0 flex-1 overflow-auto px-3">
                <table className="w-full text-left text-[0.9375rem]">
                  <thead className="sticky top-0 bg-paper text-[0.8125rem] text-ink-soft"><tr><th className="py-1">Product</th><th className="text-right">Before</th><th className="text-right">New</th><th className="text-right">Change</th></tr></thead>
                  <tbody>
                    {plan.changes.map((c) => (
                      <tr key={c.id} className="border-t border-line">
                        <td className="py-0.5 pr-2 [overflow-wrap:anywhere]">{c.name}</td>
                        <td className="text-right tabular-nums">{money(c.from)}</td>
                        <td className="pl-2 text-right font-extrabold tabular-nums">{money(c.to)}</td>
                        <td className="pl-2 text-right tabular-nums">{percent(c.from, c.to)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {plan.status === "waiting" && (
                <div className="flex flex-wrap items-center gap-2 border-t border-line px-3 py-2">
                  <button type="button" className={btn.ok} disabled={locked || !!busy} onClick={() => void act("decide", { action: "decide", planId: plan.id, apply: true })}>
                    Apply to the real shop
                  </button>
                  <button type="button" className={btn.badLine} disabled={locked || !!busy} onClick={() => void act("decide", { action: "decide", planId: plan.id, apply: false })}>Discard</button>
                </div>
              )}
            </>
          )}
        </section>

        <Record className={`${panel} h-[34rem] border-ink xl:row-span-2 xl:h-auto`} session={state.session} />

        <section aria-labelledby="products-title" className="on-dark flex h-[24rem] min-h-0 min-w-0 flex-col border-2 border-ink bg-vault text-vault-text xl:h-auto">
          <div className="hazard h-[6px] shrink-0" aria-hidden="true" />
          <header className="px-3 py-1">
            <h2 id="products-title" className="text-[1.25rem] leading-tight font-extrabold">The real shop prices</h2>
            <p className="text-[0.875rem] text-vault-mute">These change only when you press Apply. All products are invented.</p>
          </header>
          <div tabIndex={0} role="region" aria-label="Products" className="min-h-0 flex-1 overflow-auto px-3 pb-1">
            <table className="w-full text-left text-[0.875rem]">
              <thead className="sticky top-0 bg-vault text-[0.8125rem] text-vault-mute"><tr><th className="py-1">Product</th><th>Category</th><th>Last sold</th><th className="text-right">Cost</th><th className="text-right">Price</th></tr></thead>
              <tbody>
                {state.products.map((p) => (
                  <tr key={`${p.id}-${p.version}`} className={`border-t border-vault-line ${p.version > 1 ? "fresh" : ""}`}>
                    <td className="py-px pr-2">{p.name}</td>
                    <td className="pr-2 text-vault-mute">{p.category}</td>
                    <td className="pr-2 whitespace-nowrap text-vault-mute tabular-nums">{p.last_sold_on}</td>
                    <td className="text-right text-vault-mute tabular-nums">{money(p.cost_cents)}</td>
                    <td className="pl-2 text-right font-bold whitespace-nowrap tabular-nums">{money(p.price_cents)}{planned.has(p.id) && <span className="text-hazard"> *</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {planned.size > 0 && <p className="py-1 text-[0.8125rem] text-hazard">* A new price is waiting for you above.</p>}
          </div>
        </section>
      </main>

      <Modal open={confirmReset} onClose={() => setConfirmReset(false)} labelledBy="reset-title">
        <div className="p-4">
          <h2 id="reset-title" className="text-[1.25rem] font-extrabold">Reset the demo?</h2>
          <p className="mt-1 text-ink-soft">This ends every session in both examples, deletes every sandbox and restores the starting data. Saved records are kept.</p>
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" className={btn.line} autoFocus onClick={() => setConfirmReset(false)}>Cancel</button>
            <button type="button" className={btn.bad} onClick={() => (setConfirmReset(false), void act("reset", {}, "/api/reset"))}>Reset demo</button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
