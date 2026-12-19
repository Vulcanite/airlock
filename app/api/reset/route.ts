import type { NextRequest } from "next/server";
import { z } from "zod";
import { resetAll } from "../../../lib/app";
import { post } from "../../../lib/http";
export const runtime = "nodejs";

export const POST = (req: NextRequest) => post(req, z.strictObject({}), () => resetAll());
