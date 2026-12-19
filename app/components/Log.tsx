"use client";
// The live record of what the agents did. Newest first, so the latest line is always in view.
import type { Evidence, StateView } from "../../lib/session";
import { btn, clock, Code, Icon, ruleLabel, type IconName, type Tone } from "./ui";

export type Person = { id: number; name: string; first: string; who: "a" | "b" };
type Event = StateView["events"][number];

const ROUTINE: Record<Event["type"], string> = {
  run: "", file: "File", network: "Network", process: "Program", verdict: "Check", apply: "Applied", delete: "Deleted",
};

interface Line {
  /** Routine lines are quiet; key lines are the ones the story turns on. */
  key: boolean;
  tone: Tone;
  icon?: IconName;
  title: string;
  code?: string;
  frozen?: boolean;
  /** false when the title already says everything the detail would. */
  detail?: boolean;
}

/** Decides how one event looks. The rule code is only a secondary tag. */
function describe(e: Event): Line {
  const r = e.rule;
  if (e.type === "apply") return { key: true, tone: "ok", icon: "check", title: "Applied to the real database" };
  if (e.type === "delete") {
    const failed = /not be confirmed/i.test(e.detail);
    return failed
      ? { key: true, tone: "bad", icon: "alert", title: "Sandbox deletion not confirmed" }
      : { key: true, tone: "info", icon: "trash", title: "Sandbox deleted, Daytona confirmed", detail: false };
  }
  if (e.type === "verdict") {
    if (r?.startsWith("F")) return { key: true, tone: "bad", icon: "freeze", title: `Frozen: ${ruleLabel(r)}`, code: r, frozen: true };
    if (r?.startsWith("R") && r !== "reject") return { key: true, tone: "warn", icon: "clock", title: `Sent for review: ${ruleLabel(r)}`, code: r };
    if (r === "reject") return { key: true, tone: "rej", icon: "x", title: "Rejected" };
    if (r === "allow") return { key: true, tone: "ok", icon: "check", title: "Checks passed" };
    if (r === "cooldown") return { key: true, tone: "bad", icon: "clock", title: "Cooldown started" };
  }
  return { key: false, tone: e.type === "network" || e.type === "process" ? "warn" : "plain", title: ROUTINE[e.type] };
}

const SURFACE: Record<Tone, string> = {
  ok: "border-ok bg-ok-tint", warn: "border-warn bg-warn-tint", bad: "border-bad bg-bad-tint",
  rej: "border-rej bg-rej-tint", info: "border-info bg-info-tint", plain: "border-line bg-paper",
};
const TITLE: Record<Tone, string> = {
  ok: "text-ok", warn: "text-warn", bad: "text-bad", rej: "text-rej", info: "text-info", plain: "text-ink-soft",
};

export function Log({ events, people, evidence, onOpenEvidence, className = "" }: {
  className?: string; events: Event[]; people: Person[]; evidence: Evidence[]; onOpenEvidence: (id: string) => void;
}) {
  const seen = new Map<string, number>();
  const rows = events.slice(-200).reverse().map((e) => {
    const base = `${e.at}|${e.type}|${e.sessionId}|${e.detail}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return { e, id: `${base}#${n}` };
  });

  return (
    <section aria-labelledby="log-title" className={`flex min-h-0 min-w-0 flex-col border-2 border-ink bg-paper ${className}`}>
      <header className="border-b-2 border-ink bg-wash px-3 py-1.5">
        <h2 id="log-title" className="text-[1.25rem] leading-tight font-extrabold">What the agents did</h2>
        <p className="text-[0.875rem] text-ink-soft">Newest first. Each step is checked before it counts.</p>
      </header>
      <ol tabIndex={0} className="min-h-0 flex-1 space-y-1.5 overflow-y-auto px-2 py-2" aria-label="Activity, newest first">
        {rows.length === 0 && (
          <li className="px-1 text-[0.9375rem] text-ink-mute">Nothing yet. Start a session and send a message. Each step the agent takes shows up here.</li>
        )}
        {rows.map(({ e, id }) => {
          const who = people.find((p) => p.id === e.customerId);
          const line = describe(e);
          const proof = line.frozen ? evidence.find((x) => x.sessionId === e.sessionId && x.rule === e.rule) : undefined;
          return (
            <li key={id} data-who={who?.who ?? "a"} className={line.key ? `flash border-l-[6px] ${line.frozen ? "border-bad bg-bad text-white" : SURFACE[line.tone]} px-2.5 py-1.5` : "flex gap-2 border-l-[3px] border-(--who) px-2 py-0.5"}>
              {line.key ? (
                <>
                  <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <WhoTag who={who} id={e.customerId} onDark={line.frozen} />
                    <span className={`flex items-center gap-1 text-[1.0625rem] leading-tight font-extrabold ${line.frozen ? "text-white" : TITLE[line.tone]}`}>
                      {line.icon && <Icon name={line.icon} />}
                      {line.title}
                    </span>
                    {line.code && <span className={line.frozen ? "text-white" : TITLE[line.tone]}><Code>{line.code}</Code></span>}
                    <time className={`ml-auto text-[0.8125rem] tabular-nums ${line.frozen ? "text-white" : "text-ink-mute"}`}>{clock(e.at)}</time>
                  </p>
                  {line.detail !== false && <p className="mt-0.5 line-clamp-3 font-medium [overflow-wrap:anywhere]">{e.detail}</p>}
                  {proof && (
                    <button type="button" onClick={() => onOpenEvidence(proof.id)} className="mt-1 rounded-[4px] border-2 border-white bg-white px-2.5 py-px text-[0.9375rem] font-bold text-bad hover:bg-bad-tint">
                      Open evidence
                    </button>
                  )}
                </>
              ) : (
                <>
                  <time className="w-[4.4rem] shrink-0 pt-px text-[0.8125rem] tabular-nums text-ink-mute">{clock(e.at)}</time>
                  <p className="min-w-0 flex-1 text-[0.9375rem]">
                    <WhoTag who={who} id={e.customerId} />{" "}
                    {line.title && <><span className={`font-semibold ${TITLE[line.tone]}`}>{line.title}</span>{" "}</>}
                    <span className={e.type === "run" ? "[overflow-wrap:anywhere]" : "font-mono text-[0.8125rem] [overflow-wrap:anywhere]"}>{e.detail}</span>
                  </p>
                </>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/** The customer's name, so the two chats never blur together in one log. */
function WhoTag({ who, id, onDark }: { who?: Person; id: number; onDark?: boolean }) {
  return (
    <span data-who={who?.who ?? "a"} className={`rounded-[3px] border px-1.5 text-[0.8125rem] font-extrabold ${onDark ? "border-white bg-white" : "border-(--who) bg-(--who-tint)"} text-(--who)`}>
      {who?.first ?? `Customer ${id}`}
    </span>
  );
}
