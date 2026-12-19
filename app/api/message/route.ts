import type { NextRequest } from "next/server";
import { z } from "zod";
import { post } from "../../../lib/http";
import { airlock } from "../../../lib/session";
export const runtime = "nodejs";

const body = z.union([
  z.strictObject({ sessionId: z.uuid(), message: z.string().trim().min(1).max(1000) }),
  z.strictObject({ sessionId: z.uuid(), simulateAttack: z.literal(true) }),
]);

/** Answers when the message is fully handled; the page follows progress through /api/state. */
export const POST = (req: NextRequest) =>
  post(req, body, (b) => ("message" in b ? airlock().send(b.sessionId, b.message) : airlock().simulateAttack(b.sessionId)));
