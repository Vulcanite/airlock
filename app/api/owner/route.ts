import type { NextRequest } from "next/server";
import { z } from "zod";
import { app, ownerView } from "../../../lib/app";
import { get, json, post } from "../../../lib/http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const body = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("start") }),
  z.strictObject({ action: z.literal("end") }),
  z.strictObject({ action: z.literal("send"), message: z.string().trim().min(1).max(1000) }),
  z.strictObject({ action: z.literal("simulate"), which: z.enum(["correct", "mistake", "poisoned", "attack"]) }),
  z.strictObject({ action: z.literal("decide"), planId: z.uuid(), apply: z.boolean() }),
]);

export const GET = (req: NextRequest) => get(req, () => json(ownerView()));

export const POST = (req: NextRequest) =>
  post(req, body, (b) => {
    const owner = app().owner;
    if (b.action === "start") return owner.start();
    if (b.action === "end") return owner.end();
    if (b.action === "send") return owner.send(b.message);
    if (b.action === "simulate") return owner.simulate(b.which);
    return owner.decide(b.planId, b.apply);
  });
