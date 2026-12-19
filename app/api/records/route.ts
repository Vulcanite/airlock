import type { NextRequest } from "next/server";
import { z } from "zod";
import { app } from "../../../lib/app";
import { get, json } from "../../../lib/http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The list of saved sessions, or one of them with ?id=. */
export const GET = (req: NextRequest) => get(req, () => {
  const id = req.nextUrl.searchParams.get("id");
  if (id === null) return json({ records: app().records.list() });
  const record = z.uuid().safeParse(id).success ? app().records.read(id.toLowerCase()) : null;
  return record ? json(record) : json({ error: "There is no such record." }, 404);
});
