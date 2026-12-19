import type { NextRequest } from "next/server";
import { z } from "zod";
import { post } from "../../../lib/http";
import { airlock } from "../../../lib/session";
export const runtime = "nodejs";

export const POST = (req: NextRequest) =>
  post(req, z.strictObject({ reviewId: z.uuid(), approve: z.boolean() }), (b) => airlock().review(b.reviewId, b.approve));
