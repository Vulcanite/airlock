// Seen live: the agent claimed "$89.99 refunded" without running any code.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type OpenAI from "openai";
import { runAgent, WITHHELD_REPLY } from "../lib/agent";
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

describe("amounts the model never looked up", () => {
  const ask = async (replies: string[], message: string, history: { role: "user" | "assistant"; content: string }[] = []) => {
    const client = { chat: { completions: { create: async () => ({ choices: [{ message: { role: "assistant", content: replies.shift() }, finish_reason: "stop" }] }) } } };
    return (await runAgent({ history, message, customerName: "Maya", run: async () => "", client: client as never })).reply;
  };
  test("are withheld when the model repeats them after being sent back", async () => {
    assert.equal(await ask(["It costs $30.00.", "It costs $42.00."], "Sell the pen for $5"), WITHHELD_REPLY);
  });
  test("are fine when the person wrote them, or they came up earlier in the chat", async () => {
    const no = "I can't change the $50 gift card.";
    assert.equal(await ask([no, no], "20% off the $50.00 gift card"), no);
    const before = "Your $1,024.50 refund is submitted.";
    assert.equal(await ask([before, before], "thanks", [{ role: "assistant", content: "I've submitted your refund of $1024.50." }]), before);
  });
});
