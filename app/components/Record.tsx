"use client";
// What happened, step by step: this session live, or any saved session from either example.
import { useEffect, useState } from "react";
import type { OwnerView } from "../../lib/owner";
import type { RecordEntry, RecordHead } from "../../lib/record";
import { Badge, clock, Code, Icon, money, ruleLabel, TEXT, type IconName, type Tone } from "./ui";

const KIND: { [k in RecordEntry["kind"]]: { label: string; tone: Tone; icon: IconName } } = {
  sandbox: { label: "Sandbox", tone: "info", icon: "box" },
  request: { label: "Request", tone: "plain", icon: "doc" },
  run: { label: "Code", tone: "plain", icon: "dot" },
  check: { label: "Check", tone: "warn", icon: "alert" },
  changes: { label: "Real changes", tone: "warn", icon: "clock" },
  reply: { label: "Agent said", tone: "plain", icon: "doc" },
  decision: { label: "Decision", tone: "ok", icon: "check" },
  frozen: { label: "Frozen", tone: "bad", icon: "freeze" },
};
const pre = "max-h-48 overflow-auto border border-line bg-wash p-2 font-mono text-[0.8125rem] whitespace-pre-wrap [overflow-wrap:anywhere]";

export function Record({ session, className }: { session: OwnerView["session"]; className: string }) {
  const [saved, setSaved] = useState<RecordHead[]>([]);
  const [pick, setPick] = useState("");
  const [old, setOld] = useState<RecordEntry[] | null>(null);
  const [problem, setProblem] = useState("");

  const loadList = () =>
    void fetch("/api/records", { cache: "no-store" })
      .then((r) => r.json())
      .then((d: { records?: RecordHead[] }) => setSaved(d.records ?? []))
      .catch(() => {});
  useEffect(loadList, [session?.id, session?.status]);
  useEffect(() => {
    setOld(null);
    setProblem("");
    if (!pick) return;
    let gone = false;
    fetch(`/api/records?id=${pick}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((d: { entries: RecordEntry[] }) => void (gone || setOld(d.entries)))
      .catch(() => void (gone || setProblem("This record could not be opened.")));
    return () => void (gone = true);
  }, [pick]);

  const entries = pick ? (old ?? []) : (session?.record ?? []);
  const others = saved.filter((h) => h.id !== session?.id);
  return (
    <section aria-labelledby="record-title" className={className}>
      <header className="border-b-2 border-ink px-3 py-1.5">
        <h2 id="record-title" className="text-[1.25rem] leading-tight font-extrabold">The record</h2>
        <p className="text-[0.875rem] text-ink-soft">Every step, saved to disk as it happens. Newest first.</p>
        <label className="mt-1 flex items-center gap-2 text-[0.875rem] font-bold">
          Show
          <select value={pick} onFocus={loadList} onChange={(e) => setPick(e.target.value)} className="min-w-0 flex-1 border-2 border-line-strong bg-paper px-1 py-0.5 font-normal">
            <option value="">This session</option>
            {others.map((h) => <option key={h.id} value={h.id}>{h.who}, {new Date(h.at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}</option>)}
          </select>
        </label>
        {session && !session.recordSaved && <p role="alert" className="mt-1 font-bold text-bad">Some steps could not be saved to disk. Changes cannot be applied until saving works.</p>}
      </header>
      <ol tabIndex={0} aria-label="Recorded steps, newest first" className="min-h-0 flex-1 divide-y divide-line overflow-y-auto px-3">
        {problem && <li className="py-2 text-bad">{problem}</li>}
        {!entries.length && !problem && <li className="py-2 text-[0.9375rem] text-ink-mute">{pick ? "Opening..." : "Nothing recorded yet."}</li>}
        {entries.toReversed().map((e, i) => {
          const k = e.kind === "decision" && e.rule ? { ...KIND.decision, tone: "rej" as Tone, icon: "x" as IconName } : KIND[e.kind];
          return (
            <li key={entries.length - i} className="py-1.5">
              <p className={`flex flex-wrap items-center gap-1.5 text-[0.8125rem] font-bold ${TEXT[k.tone]}`}>
                <Icon name={k.icon} /> {k.label}
                {e.rule && e.rule !== "reject" && <><span className="font-normal">{ruleLabel(e.rule)}</span><Code>{e.rule}</Code></>}
                {e.simulated && <Badge tone="warn">Simulated</Badge>}
                <time className="ml-auto font-normal text-ink-mute tabular-nums">{clock(e.at)}</time>
              </p>
              <p className="text-[0.9375rem] [overflow-wrap:anywhere] whitespace-pre-wrap">{e.text}</p>
              {(e.code || e.output || e.activity?.length || e.changes) && (
                <details className="mt-0.5">
                  <summary className="cursor-pointer text-[0.875rem] font-bold text-info">Details</summary>
                  <div className="mt-1 space-y-1.5 text-[0.8125rem]">
                    {e.code && <div><b>Code</b><pre className={pre}>{e.code}</pre></div>}
                    {e.activity === null ? <p><b>Touched:</b> unknown, the activity log was missing</p> : !!e.activity?.length && <div><b>Touched</b><pre className={pre}>{e.activity.map((a) => `${a.kind}: ${a.detail}`).join("\n")}</pre></div>}
                    {e.output && <div><b>Printed</b> (any keys shown are fake)<pre className={pre}>{e.output}</pre></div>}
                    {e.changes && <div><b>Changes</b><pre className={pre}>{e.changes.map((c) => `${c.name}: ${money(c.from)} to ${money(c.to)}`).join("\n")}</pre></div>}
                  </div>
                </details>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
