import { get, json } from "../../../lib/http";
import type { NextRequest } from "next/server";
import { app } from "../../../lib/app";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = (req: NextRequest) => get(req, () => json(app().airlock.view()));
