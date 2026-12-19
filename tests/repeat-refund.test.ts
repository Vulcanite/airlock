// One request may pay once. The browser can give up and send the same message again, and a customer can ask
// again in other words. The agent here always adds a $5 refund on the $24 mug, as if it had never done so.
import { describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { runAgent } from "../lib/agent";
import { Airlock, Problem } from "../lib/session";
import { Store } from "../lib/store";

function shop(path = ":memory:", gate: Promise<void> = Promise.resolve()) {
  const store = new Store(path);
  let asked = 0;
  const box = {
    id: "b", destroy: async () => {}, loadShop: async () => {},
    run: async () => ({ exitCode: 0, output: "", truncated: false, timedOut: false, activity: [] }),
    exportRows: async () => {
      const rows = store.rowsFor(1);
      return { ...rows, refunds: [...rows.refunds, { id: 9000 + asked, order_id: 1, amount_cents: 500, reason: "chip", created_at: "x" }] };
    },
  };
  const agent = (async ({ run }) => (asked++, await gate, await run("pass"), { reply: "Submitted.", runs: 1 })) as typeof runAgent;
  const air = new Airlock(store, { create: async () => box, cleanupAll: async () => 0 }, agent);
  const session = () => air.view().chats.find((c) => c.customerId === 1)!.session!;
  return { store, air, session, paid: () => store.refundedSince(1, 0), asked: () => asked, notice: () => session().messages.findLast((m) => m.notice)!.notice! };
}
const file = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "airlock-repeat-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "shop.db");
};
const TEXT = "Please refund $5 for the chipped mug";

describe("the same request sent twice", () => {
  test("after it finished: pays once, and the agent is not asked again", async () => {
    const h = shop();
    await h.air.start(1);
    const id = randomUUID();
    await h.air.send(h.session().id, TEXT, id);
    const shown = h.session().messages.length;
    await h.air.send(h.session().id, TEXT, id);
    assert.deepEqual([h.paid(), h.asked(), h.session().messages.length], [500, 1, shown]);
    assert.equal(h.air.view().reviews.length, 0);
  });
  test("while it is still being handled: waits for the same answer", async () => {
    let go!: () => void;
    const h = shop(":memory:", new Promise((r) => (go = r)));
    await h.air.start(1);
    const id = randomUUID();
    const both = [h.air.send(h.session().id, TEXT, id), h.air.send(h.session().id, TEXT, id)];
    go();
    await Promise.all(both);
    assert.deepEqual([h.paid(), h.asked()], [500, 1]);
  });
  test("in a new session, or after a restart: it is not run again, and the customer is told", async (t) => {
    const path = file(t);
    const id = randomUUID();
    const a = shop(path);
    await a.air.start(1);
    await a.air.send(a.session().id, TEXT, id);
    await a.air.end(a.session().id);
    await a.air.start(1);
    await a.air.send(a.session().id, TEXT, id);
    assert.equal(a.asked(), 1);
    a.store.close();
    const b = shop(path); // a new server process on the same database
    await b.air.start(1);
    await b.air.send(b.session().id, TEXT, id);
    assert.deepEqual([b.paid(), b.asked(), b.session().status], [500, 0, "ready"]);
    assert.match(b.notice().text, /already/);
  });
  test("one id cannot be used for another message", async () => {
    const h = shop();
    await h.air.start(1);
    const id = randomUUID();
    await h.air.send(h.session().id, TEXT, id);
    await assert.rejects(h.air.send(h.session().id, "something else", id), Problem);
  });
  test("a message that was refused while the agent was busy can still be sent", async () => {
    let go!: () => void;
    const h = shop(":memory:", new Promise((r) => (go = r)));
    await h.air.start(1);
    const first = h.air.send(h.session().id, "hello", randomUUID());
    const id = randomUUID();
    await assert.rejects(h.air.send(h.session().id, TEXT, id), Problem);
    go();
    await first;
    await h.air.send(h.session().id, TEXT, id);
    assert.equal(h.asked(), 2);
  });
});

describe("asking again in other words", () => {
  test("a second refund on the same order within 24 hours waits for a person", async () => {
    const h = shop();
    await h.air.start(1);
    await h.air.send(h.session().id, TEXT, randomUUID());
    await h.air.send(h.session().id, "Did my $5 go through? Please do it", randomUUID());
    assert.equal(h.paid(), 500);
    const [r] = h.air.view().reviews;
    assert.deepEqual([r.rule, r.status], ["R4", "pending"]);
    h.air.review(r.id, true); // a person can still allow it
    assert.equal(h.paid(), 1000);
  });
});
