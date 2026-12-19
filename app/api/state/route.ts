import { json } from "../../../lib/http";
import { airlock } from "../../../lib/session";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = () => json(airlock().view());
