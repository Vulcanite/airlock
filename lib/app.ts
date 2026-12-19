// One instance of everything per server process, kept across hot reloads in development.
import { OwnerDesk, type OwnerView } from "./owner";
import { ProductStore } from "./products";
import { RecordBook } from "./record";
import { SandboxPool } from "./sandbox";
import { Airlock, Problem } from "./session";
import { Store } from "./store";

interface App { airlock: Airlock; owner: OwnerDesk; records: RecordBook; resetting: boolean }

function build(): App {
  const pool = new SandboxPool(); // shared, so both examples count towards the same limit
  const records = new RecordBook("data/records");
  const airlock = new Airlock(new Store("data/shop.db"), pool, undefined, records);
  return { airlock, records, resetting: false, owner: new OwnerDesk(new ProductStore("data/products.db"), pool, () => airlock.boot(), records) };
}

const g = globalThis as typeof globalThis & { airlockApp?: App };
export const app = () => (g.airlockApp ??= build());

/** Resets both examples together, because a reset deletes every sandbox. */
export async function resetAll() {
  const a = app();
  if (a.resetting) throw new Problem("The demo is already being reset.");
  a.resetting = true;
  try {
    await a.owner.reset(() => a.airlock.reset());
  } finally {
    a.resetting = false;
  }
}

export function ownerView(): OwnerView {
  return { ...app().owner.view(), model: process.env.MODEL_NAME || "not set", booted: app().airlock.view().booted };
}
