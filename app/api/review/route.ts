import type { NextRequest } from "next/server";
import { z } from "zod";
import { post } from "../../../lib/http";
import { app } from "../../../lib/app";
export const runtime = "nodejs";

export const POST = (req: NextRequest) =>
  post(req, z.strictObject({ reviewId: z.uuid(), approve: z.boolean() }), (b) => app().airlock.review(b.reviewId, b.approve));
