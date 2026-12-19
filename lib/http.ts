// Shared request checks. There is no login (see docs/THREAT_MODEL.md), so only this page on this computer may post.
import { NextResponse, type NextRequest } from "next/server";
import type { z } from "zod";
import { Problem } from "./session";

const MAX_BODY = 8 * 1024;
const LOCAL = ["127.0.0.1", "localhost", "[::1]"];

export const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

/** The same for reading. The host check stops another website from pointing its own name at this computer. */
export function get(req: NextRequest, act: () => NextResponse) {
  const host = req.headers.get("host") ?? "";
  if (!LOCAL.includes(host.replace(/:\d+$/, ""))) return json({ error: "This request did not come from the Airlock page." }, 403);
  return act();
}

export async function post<T>(req: NextRequest, schema: z.ZodType<T>, act: (body: T) => Promise<void> | void) {
  const origin = req.headers.get("origin");
  if (
    !origin || !URL.canParse(origin) ||
    !LOCAL.includes(new URL(origin).hostname) ||
    new URL(origin).host !== req.headers.get("host") ||
    req.headers.get("content-type") !== "application/json"
  ) return json({ error: "This request did not come from the Airlock page." }, 403);
  const length = Number(req.headers.get("content-length"));
  if (!Number.isSafeInteger(length) || length < 1 || length > MAX_BODY) return json({ error: "The request is too large." }, 413);
  const body = schema.safeParse(await req.json().catch(() => null));
  if (!body.success) return json({ error: "The request was not understood." }, 400);
  try {
    await act(body.data);
    return json({ ok: true });
  } catch (e) {
    if (e instanceof Problem) return json({ error: e.message }, 409);
    console.error(e);
    return json({ error: "Something went wrong on the server." }, 500);
  }
}
