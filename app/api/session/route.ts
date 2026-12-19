import type { NextRequest } from "next/server";
import { z } from "zod";
import { post } from "../../../lib/http";
import { airlock } from "../../../lib/session";
export const runtime = "nodejs";

const body = z.union([
  z.strictObject({ action: z.literal("start"), customerId: z.int() }),
  z.strictObject({ action: z.literal("end"), sessionId: z.uuid() }),
]);

export const POST = (req: NextRequest) =>
  post(req, body, (b) => (b.action === "start" ? airlock().start(b.customerId) : airlock().end(b.sessionId)));
