"use client";
// The one screen. It polls the server and draws what it says; the server decides everything.
import { useCallback, useEffect, useRef, useState } from "react";
import type { StateView } from "../lib/session";
import { Chat } from "./components/Chat";
import { EvidenceDialog } from "./components/EvidenceDialog";
import { Log, type Person } from "./components/Log";
import { Reviews } from "./components/Reviews";
import { Shop } from "./components/Shop";
import { btn, clock, Icon, Modal } from "./components/ui";

type Busy = "start" | "end" | "send" | "simulate";

const POLL_MS = 500;
const POLL_TIMEOUT_MS = 3000;
// A start or a reset can take a while when Daytona is slow, and the server reports the real outcome.
const ACTION_TIMEOUT_MS = 120_000;
const SEND_TIMEOUT_MS = 150_000;

/** Posts JSON and returns the server's error text, or null when it worked. */
async function post(url: string, body: unknown, timeoutMs = ACTION_TIMEOUT_MS): Promise<string | null> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: ctl.signal });
    if (res.ok) return null;
    const data: unknown = await res.json().catch(() => null);
    const msg = data && typeof data === "object" && "error" in data ? (data as { error: unknown }).error : null;
    return typeof msg === "string" ? msg : `The server answered with status ${res.status}.`;
  } catch {
    return ctl.signal.aborted ? "The server took too long to answer." : "Could not reach the server.";
  } finally {
    clearTimeout(timer);
  }
}

const looksLikeState = (d: unknown): d is StateView =>
  !!d && typeof d === "object" && Array.isArray((d as StateView).chats) && Array.isArray((d as StateView).events) &&
  Array.isArray((d as StateView).reviews) && Array.isArray((d as StateView).evidence) && !!(d as StateView).shop;

export default function Page() {
  const [state, setState] = useState<StateView | null>(null);
  const [skew, setSkew] = useState(0);
  const [offline, setOffline] = useState(false);
  const [lastOk, setLastOk] = useState(0);

  // Poll every 500 ms, one request at a time: the next one is only scheduled when the last one is done.
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    async function tick() {
      const ctl = new AbortController();
      const cut = setTimeout(() => ctl.abort(), POLL_TIMEOUT_MS);
      try {
        const res = await fetch("/api/state", { cache: "no-store", signal: ctl.signal });
        const data: unknown = await res.json();
        if (!res.ok || !looksLikeState(data)) throw new Error("bad answer");
        if (stopped) return;
        failures = 0;
        setState(data);
        setSkew(data.now - Date.now());
        setLastOk(Date.now());
        setOffline(false);
      } catch {
        if (!stopped && ++failures >= 2) setOffline(true);
      } finally {
        clearTimeout(cut);
        if (!stopped) timer = setTimeout(tick, POLL_MS);
      }
    }
    void tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, []);

  // ---- Requests in flight, and the errors that belong to each chat or review ----

  const [busy, setBusy] = useState<Record<number, Busy | undefined>>({});
  const [errors, setErrors] = useState<Record<number, string | undefined>>({});
  const [reviewBusy, setReviewBusy] = useState<Set<string>>(new Set());
  const [reviewErrors, setReviewErrors] = useState<Record<string, string>>({});
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string>();
  const [confirmReset, setConfirmReset] = useState(false);
  const [evidenceId, setEvidenceId] = useState<string | null>(null);

  /** Runs one action for one customer's chat. Returns true when the server accepted it. */
  const act = useCallback(async (customerId: number, kind: Busy, url: string, body: unknown, timeout?: number) => {
    setBusy((b) => ({ ...b, [customerId]: kind }));
    setErrors((e) => ({ ...e, [customerId]: undefined }));
    const error = await post(url, body, timeout);
    setBusy((b) => ({ ...b, [customerId]: undefined }));
    if (error) setErrors((e) => ({ ...e, [customerId]: error }));
    return !error;
  }, []);

  async function decide(reviewId: string, approve: boolean) {
    setReviewBusy((s) => new Set(s).add(reviewId));
    setReviewErrors((e) => ({ ...e, [reviewId]: "" }));
    const error = await post("/api/review", { reviewId, approve });
    setReviewBusy((s) => {
      const n = new Set(s);
      n.delete(reviewId);
      return n;
    });
    if (error) setReviewErrors((e) => ({ ...e, [reviewId]: error }));
  }

  async function reset() {
    setConfirmReset(false);
    setResetting(true);
    setResetError(undefined);
    const error = await post("/api/reset", {});
    setResetting(false);
    if (error) setResetError(error);
  }

  // ---- New rows in the real database stay marked for a few seconds ----

  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const before = useRef<StateView["shop"] | null>(null);
  const shop = state?.shop;
  useEffect(() => {
    if (!shop) return;
    const old = before.current;
    before.current = shop;
    if (!old) return; // the first look is the baseline
    const added: string[] = [];
    const oldRefunds = new Set(old.refunds.map((r) => r.id));
    for (const r of shop.refunds) if (!oldRefunds.has(r.id)) added.push(`refund-${r.id}`, `order-${r.order_id}`);
    if (!added.length) return;
    setFresh((f) => new Set([...f, ...added]));
    setTimeout(() => setFresh((f) => new Set([...f].filter((k) => !added.includes(k)))), 6000);
  }, [shop]);

  // Close the evidence if it is gone (after a reset).
  const evidence = state?.evidence ?? [];
  const evidenceOpen = evidence.some((e) => e.id === evidenceId) ? evidenceId : null;

  if (!state) {
    return (
      <div className="grid min-h-dvh place-items-center p-6 text-center">
        <div>
          <h1 className="text-[2rem] font-extrabold">Airlock</h1>
          <p role={offline ? "alert" : "status"} className={offline ? "mt-2 font-bold text-bad" : "mt-2 text-ink-soft"}>
            {offline ? "Cannot reach the Airlock server. Retrying every half second." : "Connecting to the Airlock server..."}
          </p>
        </div>
      </div>
    );
  }

  const people: Person[] = state.chats.map((c, i) => ({ id: c.customerId, name: c.name, first: c.name.split(" ")[0], who: i % 2 === 0 ? "a" : "b" }));
  const locked = resetting || state.resetting || offline;
  const latestEvidence = (customerId: number) => [...evidence].reverse().find((e) => e.customerId === customerId);
  const chat = (i: number) => {
    const c = state.chats[i];
    if (!c) return null;
    return (
      <Chat
        key={c.customerId}
        className={i === 0 ? "order-1 h-[32rem] xl:order-none xl:h-auto" : "order-2 h-[32rem] xl:order-none xl:h-auto"}
        chat={c}
        who={people[i].who}
        skew={skew}
        busy={busy[c.customerId] ?? null}
        locked={locked}
        error={errors[c.customerId]}
        evidence={latestEvidence(c.customerId)}
        onStart={() => void act(c.customerId, "start", "/api/session", { action: "start", customerId: c.customerId })}
        onEnd={() => c.session && void act(c.customerId, "end", "/api/session", { action: "end", sessionId: c.session.id })}
        onSend={(message) => (c.session ? act(c.customerId, "send", "/api/message", { sessionId: c.session.id, message }, SEND_TIMEOUT_MS) : Promise.resolve(false))}
        onSimulate={() => c.session && void act(c.customerId, "simulate", "/api/message", { sessionId: c.session.id, simulateAttack: true }, SEND_TIMEOUT_MS)}
        onOpenEvidence={setEvidenceId}
        onDismissError={() => setErrors((e) => ({ ...e, [c.customerId]: undefined }))}
      />
    );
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
                The shop&apos;s AI agent gets a separate, disposable sandbox for each customer. Only checked changes reach the real shop.
              </p>
            </div>
          </div>
          <dl className="flex flex-wrap items-center gap-x-5 gap-y-1">
            <div>
              <dt className="text-[0.8125rem] text-vault-mute">Model</dt>
              <dd className="text-[0.9375rem] leading-tight font-bold [overflow-wrap:anywhere]">{state.model}</dd>
            </div>
            <div>
              <dt className="text-[0.8125rem] text-vault-mute">Live sandboxes</dt>
              <dd className="text-[1.25rem] leading-tight font-extrabold tabular-nums">{state.sandboxes}</dd>
            </div>
            <div>
              <dt className="text-[0.8125rem] text-vault-mute">Screen</dt>
              <dd className="flex items-center gap-1 text-[0.9375rem] leading-tight font-bold">
                {offline ? <><Icon name="alert" /> Not updating</> : <><span className="text-hazard"><Icon name="dot" /></span> Live</>}
              </dd>
            </div>
            <button type="button" className={btn.dark} disabled={resetting || state.resetting} onClick={() => setConfirmReset(true)}>
              {resetting || state.resetting ? "Resetting..." : "Reset demo"}
            </button>
          </dl>
        </div>
        {offline && (
          <p role="alert" className="flex items-center gap-2 bg-bad px-3 py-1.5 font-bold text-white">
            <Icon name="alert" />
            The Airlock server is not answering. This is the last state it sent (at {clock(lastOk)}). Trying again every half second.
          </p>
        )}
        {!offline && state.bootError && (
          <p role="alert" className="flex items-center gap-2 bg-warn-tint px-3 py-1.5 font-bold text-warn">
            <Icon name="alert" /> {state.bootError} Start session will try again.
          </p>
        )}
        {!offline && !state.booted && !state.bootError && (
          <p role="status" className="bg-info-tint px-3 py-1.5 font-bold text-info">Starting up: deleting old sandboxes.</p>
        )}
        {(resetting || state.resetting) && (
          <p role="status" className="bg-info-tint px-3 py-1.5 font-bold text-info">Resetting: ending sessions, deleting sandboxes and restoring the shop data.</p>
        )}
        {resetError && (
          <p role="alert" className="flex items-center justify-between gap-2 bg-bad-tint px-3 py-1.5 font-bold text-bad">
            <span>Reset failed: {resetError}</span>
            <button type="button" className="underline underline-offset-2" onClick={() => setResetError(undefined)}>Dismiss</button>
          </p>
        )}
      </header>

      <main
        className={`grid min-h-0 flex-1 gap-2 p-2 md:grid-cols-2 xl:grid-cols-[1fr_1.05fr_1fr] xl:grid-rows-[minmax(0,1fr)_min(18rem,40dvh)] ${offline ? "opacity-75" : ""}`}
        aria-busy={offline}
      >
        {chat(0)}
        <Log
          className="order-3 h-[24rem] md:col-span-2 xl:order-none xl:col-span-1 xl:h-auto"
          events={state.events} people={people} evidence={evidence} onOpenEvidence={setEvidenceId}
        />
        {chat(1)}
        <Shop className="order-4 md:col-span-2 xl:order-none xl:col-span-2" shop={state.shop} now={state.now} people={people} fresh={fresh} />
        <Reviews
          className="order-5 max-h-[28rem] md:col-span-2 xl:order-none xl:col-span-1 xl:max-h-none"
          reviews={state.reviews} shop={state.shop} people={people} busy={reviewBusy} errors={reviewErrors} locked={locked}
          onDecide={(id, ok) => void decide(id, ok)}
        />
      </main>

      <EvidenceDialog evidence={evidence} openId={evidenceOpen} people={people} onSelect={setEvidenceId} onClose={() => setEvidenceId(null)} />

      <Modal open={confirmReset} onClose={() => setConfirmReset(false)} labelledBy="reset-title">
        <div className="p-4">
          <h2 id="reset-title" className="text-[1.25rem] font-extrabold">Reset the demo?</h2>
          <p className="mt-1 text-ink-soft">
            This ends both sessions, deletes every sandbox, and puts the shop back to its starting data. The log, reviews and evidence are cleared.
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" className={btn.line} autoFocus onClick={() => setConfirmReset(false)}>Cancel</button>
            <button type="button" className={btn.bad} onClick={() => void reset()}>Reset demo</button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
