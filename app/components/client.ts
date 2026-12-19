"use client";
// How both screens talk to the server.
import { useEffect, useState } from "react";

// A start or a reset can take a while when Daytona is slow, and the server reports the real outcome.
const ACTION_TIMEOUT_MS = 120_000;

/** The two errors where the server may still have done the work. */
export const UNSURE = ["The server took too long to answer.", "Could not reach the server."];

/** Posts JSON and returns the server's error text, or null when it worked. */
export async function post(url: string, body: unknown, timeoutMs = ACTION_TIMEOUT_MS): Promise<string | null> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: ctl.signal });
    if (res.ok) return null;
    const data: unknown = await res.json().catch(() => null);
    const msg = data && typeof data === "object" && "error" in data ? (data as { error: unknown }).error : null;
    return typeof msg === "string" ? msg : `The server answered with status ${res.status}.`;
  } catch {
    return UNSURE[ctl.signal.aborted ? 0 : 1];
  } finally {
    clearTimeout(timer);
  }
}

/** Asks for `url` every half second, one request at a time. `offline` after two failures in a row. */
export function usePolled<T>(url: string): { data: T | null; offline: boolean } {
  const [data, setData] = useState<T | null>(null);
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    async function tick() {
      try {
        const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(3000) });
        if (!res.ok) throw new Error("bad answer");
        const next = (await res.json()) as T;
        if (stopped) return;
        failures = 0;
        setData(next);
        setOffline(false);
      } catch {
        if (!stopped && ++failures >= 2) setOffline(true);
      }
      if (!stopped) timer = setTimeout(tick, 500);
    }
    void tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [url]);
  return { data, offline };
}
