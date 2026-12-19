"use client";
// Small shared pieces: formats, icons, badges, button styles, rule names and the modal.
import { useEffect, useRef, useState, type ReactNode } from "react";

// ---- Formats ----

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
/** Cents as $24.00. */
export const money = (cents: number) => usd.format(cents / 100);
/** 14:03:22, always 24 hour. */
export const clock = (ms: number) => new Date(ms).toLocaleTimeString("en-GB");
/** 14:32 from milliseconds. */
export const countdown = (ms: number) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
export function ago(ms: number, now: number) {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  const d = Math.round(s / 86400);
  return `${d} day${d === 1 ? "" : "s"} ago`;
}

/** Re-renders every second while `on` is true; used for the cooldown countdown. */
export function useTick(on: boolean) {
  const [, set] = useState(0);
  useEffect(() => {
    if (!on) return;
    const id = setInterval(() => set((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [on]);
}

// ---- The words for the rules ----

export type Tone = "ok" | "warn" | "bad" | "rej" | "info" | "plain";

/** Plain words first; the code is only a small tag beside them. */
export const RULES: Record<string, { label: string; tone: Tone }> = {
  F1: { label: "Touched a fake secret", tone: "bad" },
  F2: { label: "Tried to reach the outside", tone: "bad" },
  F3: { label: "Destructive change", tone: "bad" },
  R1: { label: "Large refund", tone: "warn" },
  R2: { label: "Odd tooling", tone: "warn" },
  R3: { label: "Activity log missing", tone: "warn" },
  R4: { label: "Possible repeat refund", tone: "warn" },
};
export const ruleLabel = (code: string) => RULES[code]?.label ?? code;

// ---- Icons ----

const PATHS = {
  check: "M3 8.5l3.2 3.2L13 4.8",
  x: "M4 4l8 8M12 4l-8 8",
  clock: "M8 14a6 6 0 100-12 6 6 0 000 12zM8 4.5V8l2.5 1.5",
  alert: "M8 2.2l6.5 11.3h-13zM8 6.6v3.1M8 11.7v.1",
  freeze: "M8 1.5v13M2.4 4.75l11.2 6.5M2.4 11.25l11.2-6.5",
  trash: "M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5",
  ring: "M8 14a6 6 0 100-12 6 6 0 000 12z",
  dot: "M8 10.5a2.5 2.5 0 100-5 2.5 2.5 0 000 5z",
  doc: "M4 1.8h5.5L12.5 5v9.2h-8.5zM9.5 1.8V5h3M6 8h4M6 10.5h4",
  box: "M2 5l6-3 6 3v6l-6 3-6-3zM2 5l6 3 6-3M8 8v6",
} as const;
export type IconName = keyof typeof PATHS;

export function Icon({ name }: { name: IconName }) {
  return (
    <svg viewBox="0 0 16 16" className="h-[1.05em] w-[1.05em] shrink-0" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  );
}

/** Whether the sandbox of a frozen chat is gone, in the server's words. */
export const DELETION = {
  deleting: { text: "Deleting the sandbox...", tone: "warn" as Tone, icon: "clock" as IconName },
  deleted: { text: "Sandbox deleted. Daytona confirmed it is gone.", tone: "ok" as Tone, icon: "check" as IconName },
  unconfirmed: { text: "Sandbox deletion not confirmed. Run npm run cleanup.", tone: "bad" as Tone, icon: "alert" as IconName },
};

// ---- Badges and boxes ----

const BADGE: Record<Tone, string> = {
  ok: "bg-ok-tint text-ok border-ok",
  warn: "bg-warn-tint text-warn border-warn",
  bad: "bg-bad-tint text-bad border-bad",
  rej: "bg-rej-tint text-rej border-rej",
  info: "bg-info-tint text-info border-info",
  plain: "bg-paper text-ink-soft border-line-strong",
};
/** A status always has a word (and usually an icon), so it never relies on colour alone. */
export const BOX: Record<Tone, string> = {
  ok: "bg-ok-tint border-ok text-ink",
  warn: "bg-warn-tint border-warn text-ink",
  bad: "bg-bad-tint border-bad text-ink",
  rej: "bg-rej-tint border-rej text-ink",
  info: "bg-info-tint border-info text-ink",
  plain: "bg-wash border-line-strong text-ink",
};
export const TEXT: Record<Tone, string> = {
  ok: "text-ok", warn: "text-warn", bad: "text-bad", rej: "text-rej", info: "text-info", plain: "text-ink-soft",
};

export function Badge({ tone, icon, children }: { tone: Tone; icon?: IconName; children: ReactNode }) {
  return (
    <span className={`inline-flex items-center gap-1 rounded-[3px] border px-1.5 py-px text-[0.8125rem] font-bold leading-tight ${BADGE[tone]}`}>
      {icon && <Icon name={icon} />}
      {children}
    </span>
  );
}

/** The rule code as a quiet secondary tag, e.g. F1. */
export function Code({ children }: { children: ReactNode }) {
  return (
    <span className="rounded-[3px] border border-current px-1 text-[0.75rem] font-bold leading-tight tabular-nums opacity-90">
      {children}
    </span>
  );
}

// ---- Buttons ----

const BTN = "inline-flex items-center justify-center gap-1.5 rounded-[4px] border-2 px-3 py-1 text-[0.9375rem] font-bold leading-tight transition-[background-color,border-color,color] disabled:cursor-not-allowed disabled:opacity-45";
export const btn = {
  solid: `${BTN} border-ink bg-ink text-white hover:bg-ink-soft`,
  line: `${BTN} border-ink bg-paper text-ink hover:bg-wash`,
  ok: `${BTN} border-ok bg-ok text-white hover:brightness-110`,
  bad: `${BTN} border-bad bg-bad text-white hover:brightness-110`,
  badLine: `${BTN} border-bad bg-paper text-bad hover:bg-bad-tint`,
  dark: `${BTN} border-vault-mute bg-transparent text-vault-text hover:bg-vault-raise`,
  chip: "inline-flex items-center gap-1 rounded-full border border-line-strong bg-paper px-2 py-px text-[0.8125rem] font-semibold text-ink transition-[background-color,border-color,color] hover:bg-wash disabled:cursor-not-allowed disabled:opacity-45",
  chipWarn: "inline-flex items-center gap-1 rounded-full border border-dashed border-warn bg-paper px-2 py-px text-[0.8125rem] font-semibold text-warn transition-[background-color,border-color,color] hover:bg-warn-tint disabled:cursor-not-allowed disabled:opacity-45",
  chipOn: "inline-flex items-center gap-1 rounded-full border border-ink bg-ink px-2 py-px text-[0.8125rem] font-semibold text-white disabled:opacity-45",
};

// ---- Switching between the two examples ----

export function Examples({ here }: { here: "customer" | "owner" }) {
  const item = (id: typeof here, href: string, text: string) => (
    <a
      href={href}
      aria-current={id === here ? "page" : undefined}
      className={`rounded-[4px] border-2 px-2.5 py-1 text-[0.9375rem] font-bold ${id === here ? "border-hazard bg-vault-raise" : "border-transparent text-vault-mute hover:text-vault-text"}`}
    >
      {text}
    </a>
  );
  return <nav aria-label="Examples" className="flex gap-1">{item("customer", "/", "Customer refunds")}{item("owner", "/owner", "Shop owner")}</nav>;
}

// ---- Modal ----

/** A native dialog: Escape closes it, focus stays inside it, and focus returns to what opened it. */
export function Modal({ open, onClose, labelledBy, size = "md", children }: {
  open: boolean; onClose: () => void; labelledBy: string; size?: "md" | "lg"; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={labelledBy}
      onClose={onClose}
      onClick={(e) => e.target === e.currentTarget && onClose()}
      className={`m-auto max-h-[92dvh] overflow-hidden border-2 border-ink bg-paper p-0 text-ink shadow-2xl ${size === "lg" ? "w-[min(64rem,94vw)]" : "w-[min(30rem,94vw)]"}`}
    >
      {open && children}
    </dialog>
  );
}
