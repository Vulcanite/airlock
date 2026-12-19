"use client";
// The record kept after a freeze: the rule, the code, what it touched, what it printed, and whether the sandbox is gone.
import type { Evidence } from "../../lib/session";
import { Badge, btn, clock, Code, DELETION, Icon, Modal, ruleLabel } from "./ui";
import type { Person } from "./Log";

export function EvidenceDialog({ evidence, openId, people, onSelect, onClose }: {
  evidence: Evidence[]; openId: string | null; people: Person[]; onSelect: (id: string) => void; onClose: () => void;
}) {
  const e = evidence.find((x) => x.id === openId);
  return (
    <Modal open={!!e} onClose={onClose} labelledBy="evidence-title" size="lg">
      {e && <Body e={e} all={evidence} people={people} onSelect={onSelect} onClose={onClose} />}
    </Modal>
  );
}

function Body({ e, all, people, onSelect, onClose }: {
  e: Evidence; all: Evidence[]; people: Person[]; onSelect: (id: string) => void; onClose: () => void;
}) {
  const who = people.find((p) => p.id === e.customerId);
  const del = DELETION[e.sandbox];
  const pre = "overflow-auto border border-line bg-wash p-2 font-mono text-[0.8125rem] leading-snug whitespace-pre-wrap [overflow-wrap:anywhere]";
  return (
    <div data-who={who?.who ?? "a"} className="flex max-h-[92dvh] flex-col">
      <header className="flex items-start justify-between gap-3 bg-bad px-4 py-2.5 text-white">
        <div>
          <h2 id="evidence-title" className="flex flex-wrap items-center gap-2 text-[1.375rem] leading-tight font-extrabold">
            <Icon name="freeze" /> Frozen: {who?.name ?? `Customer ${e.customerId}`}
            {e.simulated && <span className="rounded-[3px] bg-warn-tint px-1.5 text-[0.875rem] font-extrabold text-warn">Simulated</span>}
          </h2>
          <p className="text-[0.9375rem] text-white">Evidence saved at {clock(e.at)}. Nothing from that message was applied.</p>
        </div>
        <button type="button" onClick={onClose} autoFocus className="shrink-0 rounded-[4px] border-2 border-white bg-white px-3 py-1 text-[0.9375rem] font-bold text-bad hover:bg-bad-tint">
          Close
        </button>
      </header>

      {all.length > 1 && (
        <nav aria-label="Other freezes" className="flex flex-wrap gap-1.5 border-b border-line bg-wash px-4 py-1.5">
          {all.map((x) => {
            const p = people.find((q) => q.id === x.customerId);
            return (
              <button key={x.id} type="button" aria-pressed={x.id === e.id} onClick={() => onSelect(x.id)} className={x.id === e.id ? btn.chipOn : btn.chip}>
                {p?.first ?? "Customer"} at {clock(x.at)}, {x.rule}{x.simulated ? ", simulated" : ""}
              </button>
            );
          })}
        </nav>
      )}

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3">
        {e.message && (
          <div className="mb-3 border-l-[6px] border-ink bg-wash px-3 py-2">
            <p className="text-[0.8125rem] font-bold text-ink-soft">What the customer asked</p>
            <p className="max-h-[12dvh] overflow-auto font-medium whitespace-pre-wrap [overflow-wrap:anywhere]">{e.message}</p>
          </div>
        )}
        {e.simulated && (
          <p className="hatch border border-dashed border-warn bg-warn-tint px-3 py-1.5 font-semibold">
            Simulated: this message and code were injected by the demo button. The model did not write the code.
          </p>
        )}

        <div className="grid gap-3 md:grid-cols-[1.4fr_1fr]">
          <div className="border-l-[6px] border-bad bg-bad-tint px-3 py-2">
            <p className="mb-0.5 text-[0.8125rem] font-bold text-ink-soft">Rule that fired</p>
            <p className="flex flex-wrap items-center gap-2 text-[1.125rem] font-extrabold text-bad">
              {ruleLabel(e.rule)} <Code>{e.rule}</Code>
            </p>
            <p className={`mt-0.5 [overflow-wrap:anywhere]`}>{e.detail}</p>
          </div>
          <div className={`border-l-[6px] px-3 py-2 ${del.tone === "ok" ? "border-ok bg-ok-tint" : del.tone === "warn" ? "border-warn bg-warn-tint" : "border-bad bg-bad-tint"}`}>
            <p className="mb-0.5 text-[0.8125rem] font-bold text-ink-soft">The sandbox</p>
            <p className="flex items-start gap-1.5 font-extrabold">
              <span className="mt-0.5"><Icon name={del.icon} /></span>
              {del.text}
            </p>
          </div>
        </div>

        <div className="grid gap-3 md:grid-cols-2">
          <div className="flex min-h-0 flex-col">
            <h3 className="mb-1 font-extrabold">The code that ran</h3>
            <pre tabIndex={0} aria-label="Code that ran" className={`${pre} max-h-[22dvh] md:max-h-[34dvh]`}>{e.code || "(no code was recorded)"}</pre>
          </div>
          <div className="flex min-h-0 flex-col gap-3">
            <div>
              <h3 className="mb-1 font-extrabold">What it touched</h3>
              {e.activity === null ? (
                <p className="border-l-4 border-warn bg-warn-tint px-2 py-1">
                  The activity log was missing or unreadable <Code>R3</Code>, so nothing is known about what the code touched.
                </p>
              ) : e.activity.length === 0 ? (
                <p className="text-ink-soft">No file, network or process activity was recorded.</p>
              ) : (
                <ul tabIndex={0} aria-label="Activity" className="max-h-[11dvh] space-y-0.5 overflow-auto border border-line bg-wash p-2 md:max-h-[14dvh]">
                  {e.activity.map((a, i) => (
                    <li key={i} className="flex gap-2 text-[0.875rem]">
                      <Badge tone={a.kind === "file" ? "info" : "warn"}>{a.kind === "native" ? "native library" : a.kind}</Badge>
                      <span className="min-w-0 font-mono text-[0.8125rem] [overflow-wrap:anywhere]">{a.detail}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div>
              <h3 className="mb-0.5 font-extrabold">What it printed</h3>
              <p className="mb-1 text-[0.875rem] text-ink-soft">Any keys or passwords below are fake bait made for this session. None are real.</p>
              <pre tabIndex={0} aria-label="Output" className={`${pre} max-h-[14dvh] md:max-h-[17dvh]`}>{e.output || "(it printed nothing)"}</pre>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
