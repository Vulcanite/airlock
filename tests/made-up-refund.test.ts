// Seen live: the agent claimed "$89.99 refunded" without running any code.
import assert from "node:assert/strict";
import { test } from "node:test";
import type OpenAI from "openai";
import { runAgent } from "../lib/agent";
import { Airlock } from "../lib/session";
import { Store } from "../lib/store";

const reply = (content: string | null, code?: string) => ({
  choices: [{ message: { role: "assistant", content, tool_calls: code ? [{ id: "1", type: "function", function: { name: "run_python", arguments: JSON.stringify({ code }) } }] : undefined } }],
});
const client = (answers: unknown[]) => ({ chat: { completions: { create: async () => answers.shift() } } }) as unknown as OpenAI;
const ask = (answers: unknown[]) => runAgent({ history: [], message: "refund my headphones", customerName: "Maya", run: async () => "ok", client: client(answers) });

test("a refund claim with no code behind it is sent back once", async () => {
  const r = await ask([reply("I've submitted your refund for $89.99."), reply(null, "print(1)"), reply("I've submitted your $150.00 refund.")]);
  assert.deepEqual(r, { reply: "I've submitted your $150.00 refund.", runs: 1 });
});

test("an ordinary reply is not sent back", async () => {
  assert.equal((await ask([reply("Hello! How can I help?")])).reply, "Hello! How can I help?");
});

test("the screen says nothing was changed, whatever the agent claims", async () => {
  const box = { id: "b", loadShop: async () => {}, run: async () => { throw new Error("unused"); }, exportRows: async () => ({}), destroy: async () => {} };
  const store = new Store(":memory:");
  const air = new Airlock(store, { create: async () => box, cleanupAll: async () => 0 }, async () => ({ reply: "Refunded $89.99!", runs: 0 }));
  await air.start(1);
  await air.send(air.view().chats[0].session!.id, "refund please");
  const last = air.view().chats[0].session!.messages.at(-1)!;
  assert.deepEqual(last.notice, { kind: "none", text: "Nothing was changed in the real shop." });
  assert.equal(store.all().refunds.length, 1);
});
