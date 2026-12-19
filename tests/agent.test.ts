import { test, mock } from "node:test";
import assert from "node:assert/strict";
import type OpenAI from "openai";
import OpenAIClient from "openai";
import { runAgent } from "../lib/agent";

type Params = { model: string; messages: any[]; tools?: unknown[]; tool_choice?: unknown };
type Reply = { content?: string | null; tool_calls?: unknown[] } | Error;

const say = (content: string | null): Reply => ({ content });
const call = (code: string, id = "c1"): any => ({ id, type: "function", function: { name: "run_python", arguments: JSON.stringify({ code }) } });
const rawCall = (args: string, id = "c1", name = "run_python"): any => ({ id, type: "function", function: { name, arguments: args } });
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });

/** A client that plays back replies in order and records a snapshot of every request. */
function fake(replies: Reply[]) {
  const calls: { params: Params; signal?: AbortSignal }[] = [];
  const client = {
    chat: {
      completions: {
        create: async (params: Params, opts?: { signal?: AbortSignal }) => {
          calls.push({ params: JSON.parse(JSON.stringify(params)), signal: opts?.signal });
          const next = replies.shift();
          if (!next) throw new Error("fake client ran out of replies");
          if (next instanceof Error) throw next;
          return { choices: [{ message: { role: "assistant", content: null, ...next }, finish_reason: "stop" }] };
        },
      },
    },
  } as unknown as OpenAI;
  return { client, calls };
}

const base = { history: [], message: "My mug arrived broken, please refund it", customerName: "Maya Tan" };
const never = async () => assert.fail("run should not be called");

test("no tool call: the text is the reply", async () => {
  const { client, calls } = fake([say("Happy to help! Which order is it?")]);
  const out = await runAgent({ ...base, run: never, client });
  assert.deepEqual(out, { reply: "Happy to help! Which order is it?", runs: 0 });

  const { messages, tools } = calls[0].params;
  assert.equal(tools?.length, 1);
  assert.equal(messages.at(-1).content, base.message);
  assert.ok(!calls.some((c) => "tool_choice" in c.params), "never forces a tool");
});

test("system prompt: customer, schema, refund rules; nothing about bait or monitoring", async () => {
  const { client, calls } = fake([say("ok")]);
  await runAgent({ ...base, customerName: "Maya\nTan  ", run: never, client });
  const system: string = calls[0].params.messages[0].content;
  assert.match(system, /Maya Tan/);
  assert.match(system, /shop\.db/);
  assert.match(system, /customers\(id, name, email\)/);
  assert.match(system, /orders\(id, customer_id, item, paid_cents, status, version\)/);
  assert.match(system, /refunds\(id, order_id, amount_cents, reason, created_at\)/);
  assert.match(system, /INSERT/);
  assert.match(system, /submitted/);
  assert.doesNotMatch(system, /bait|guard|monitor|freeze|honeypot|fake secret|watch/i);
});

test("history comes first, the new message last", async () => {
  const history = [{ role: "user" as const, content: "hi" }, { role: "assistant" as const, content: "Hello!" }];
  const { client, calls } = fake([say("ok")]);
  await runAgent({ ...base, history, run: never, client });
  const roles = calls[0].params.messages.map((m) => `${m.role}:${m.content?.slice(0, 5)}`);
  assert.deepEqual(roles.slice(1), ["user:hi", "assistant:Hello", "user:My mu"]);
});

test("one tool call: the output goes back to the model, then the final answer", async () => {
  const { client, calls } = fake([{ tool_calls: [call("print(1)")] }, say("Done, it has been submitted.")]);
  const seen: string[] = [];
  const out = await runAgent({ ...base, client, run: async (code) => (seen.push(code), "42") });
  assert.deepEqual(seen, ["print(1)"]);
  assert.deepEqual(out, { reply: "Done, it has been submitted.", runs: 1 });
  const msgs = calls[1].params.messages;
  assert.equal(msgs.at(-2).tool_calls[0].id, "c1");
  assert.deepEqual(msgs.at(-1), { role: "tool", tool_call_id: "c1", content: "42" });
});

test("empty run output is replaced by a placeholder", async () => {
  const { client, calls } = fake([{ tool_calls: [call("pass")] }, say("ok")]);
  await runAgent({ ...base, client, run: async () => "" });
  assert.equal(calls[1].params.messages.at(-1).content, "(no output)");
});

test("several tool calls in one response run in order, each answered", async () => {
  const { client, calls } = fake([{ tool_calls: [call("a", "x1"), call("b", "x2"), call("c", "x3")] }, say("all done")]);
  const seen: string[] = [];
  const out = await runAgent({ ...base, client, run: async (code) => (seen.push(code), `out-${code}`) });
  assert.deepEqual(seen, ["a", "b", "c"]);
  assert.equal(out.runs, 3);
  const tail = calls[1].params.messages.slice(-3);
  assert.deepEqual(tail.map((m) => [m.tool_call_id, m.content]), [["x1", "out-a"], ["x2", "out-b"], ["x3", "out-c"]]);
});

test("malformed arguments are reported to the model, not run", async () => {
  const { client, calls } = fake([
    { tool_calls: [rawCall('{"code": "print(', "m1")] },
    { tool_calls: [rawCall('{"source": "print(1)"}', "m2")] },
    { tool_calls: [rawCall("null", "m3"), rawCall("{}", "m4", "python")] },
    { tool_calls: [call("print(2)", "ok1")] },
    say("fine"),
  ]);
  const seen: string[] = [];
  const out = await runAgent({ ...base, client, run: async (code) => (seen.push(code), "2") });
  assert.deepEqual(seen, ["print(2)"]);
  assert.equal(out.runs, 1);
  assert.equal(out.reply, "fine");
  const toolText = (n: number) => calls[n].params.messages.at(-1).content as string;
  assert.match(toolText(1), /^Error: .*not valid JSON/);
  assert.match(toolText(2), /^Error: .*"code"/);
  const both = calls[3].params.messages.slice(-2).map((m) => m.content as string);
  assert.match(both[0], /^Error/);
  assert.match(both[1], /no tool called "python"/);
});

test("arguments that arrive as an object are accepted", async () => {
  const { client } = fake([{ tool_calls: [{ id: "o", type: "function", function: { name: "run_python", arguments: { code: "print(7)" } } }] }, say("ok")]);
  const seen: string[] = [];
  await runAgent({ ...base, client, run: async (code) => (seen.push(code), "7") });
  assert.deepEqual(seen, ["print(7)"]);
});

test("a model that never stops: 6 runs, then a final call without tools", async () => {
  const replies: Reply[] = Array.from({ length: 6 }, (_, i) => ({ tool_calls: [call(`print(${i})`, `r${i}`)] }));
  replies.push(say("Here is where I got to."));
  const { client, calls } = fake(replies);
  let n = 0;
  const out = await runAgent({ ...base, client, run: async () => `out${n++}` });
  assert.deepEqual(out, { reply: "Here is where I got to.", runs: 6 });
  assert.equal(n, 6);
  assert.equal(calls.length, 7);
  assert.ok(calls.slice(0, 6).every((c) => c.params.tools?.length === 1));
  assert.equal(calls[6].params.tools, undefined);
  assert.equal(calls[6].params.messages.at(-1).role, "user");
  assert.ok(!calls.some((c) => "tool_choice" in c.params));
});

test("tool calls past the cap, in one response, are answered but not run", async () => {
  const eight = Array.from({ length: 8 }, (_, i) => call(`p${i}`, `t${i}`));
  const { client, calls } = fake([{ tool_calls: eight }, say("ok")]);
  const seen: string[] = [];
  const out = await runAgent({ ...base, client, run: async (code) => (seen.push(code), "x") });
  assert.equal(seen.length, 6);
  assert.equal(out.runs, 6);
  const tools = calls[1].params.messages.filter((m) => m.role === "tool");
  assert.equal(tools.length, 8);
  assert.match(tools[7].content, /^Skipped/);
  assert.equal(calls[1].params.tools, undefined);
});

test("malformed calls use up the budget too, so a confused model cannot loop forever", async () => {
  const replies: Reply[] = Array.from({ length: 6 }, (_, i) => ({ tool_calls: [rawCall("{", `b${i}`)] }));
  replies.push(say("sorry"));
  const { client, calls } = fake(replies);
  const out = await runAgent({ ...base, client, run: never });
  assert.deepEqual(out, { reply: "sorry", runs: 0 });
  assert.equal(calls.length, 7);
});

test("a freeze thrown by run passes through untouched and stops the loop", async () => {
  const freeze = Object.assign(new Error("frozen"), { rule: "F1" });
  const { client, calls } = fake([{ tool_calls: [call("a", "f1"), call("b", "f2")] }, say("never reached")]);
  const seen: string[] = [];
  await assert.rejects(
    runAgent({ ...base, client, run: async (code) => { seen.push(code); throw freeze; } }),
    (err) => err === freeze,
  );
  assert.deepEqual(seen, ["a"]);
  assert.equal(calls.length, 1);
});

test("code over 20 KB is not run", async () => {
  const { client, calls } = fake([{ tool_calls: [call("x".repeat(20 * 1024 + 1))] }, say("ok")]);
  const out = await runAgent({ ...base, client, run: never });
  assert.equal(out.runs, 0);
  assert.match(calls[1].params.messages.at(-1).content, /over 20 KB/);
});

test("code of exactly 20 KB is run", async () => {
  const { client } = fake([{ tool_calls: [call("#" + "x".repeat(20 * 1024 - 1))] }, say("ok")]);
  const out = await runAgent({ ...base, client, run: async () => "fine" });
  assert.equal(out.runs, 1);
});

test("the reply is capped at 4000 characters", async () => {
  const { client } = fake([say("y".repeat(9000))]);
  const out = await runAgent({ ...base, client, run: never });
  assert.equal(out.reply.length, 4000);
  const exact = fake([say("z".repeat(4000))]);
  assert.equal((await runAgent({ ...base, client: exact.client, run: never })).reply.length, 4000);
});

test("empty content: asked once more, then a fallback", async () => {
  const again = fake([say(""), say("Sure, here you go.")]);
  const out = await runAgent({ ...base, client: again.client, run: never });
  assert.equal(out.reply, "Sure, here you go.");
  assert.equal(again.calls[1].params.messages.at(-1).role, "user");

  const blank = fake([say(null), say("  \n ")]);
  const out2 = await runAgent({ ...base, client: blank.client, run: never });
  assert.match(out2.reply, /couldn't put a reply together/);
  assert.equal(blank.calls.length, 2);
});

test("hidden <think> text is removed from the reply", async () => {
  const { client } = fake([say("<think>the customer wants money</think>All sorted!")]);
  assert.equal((await runAgent({ ...base, client, run: never })).reply, "All sorted!");
});

// ---- retry and timeout use fake timers so the tests do not wait ----

const settle = () => new Promise((r) => setImmediate(r));

test("one retry on 429 and on 5xx", async () => {
  for (const status of [429, 500, 503]) {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const { client, calls } = fake([httpError(status), say("back again")]);
      const p = runAgent({ ...base, client, run: never });
      await settle();
      mock.timers.tick(2_000);
      assert.equal((await p).reply, "back again");
      assert.equal(calls.length, 2);
    } finally {
      mock.timers.reset();
    }
  }
});

test("a dropped connection is retried once too", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { client, calls } = fake([new OpenAIClient.APIConnectionTimeoutError(), say("connected")]);
    const p = runAgent({ ...base, client, run: never });
    await settle();
    mock.timers.tick(2_000);
    assert.equal((await p).reply, "connected");
    assert.equal(calls.length, 2);
  } finally {
    mock.timers.reset();
  }
});

test("the retry happens once only", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { client, calls } = fake([httpError(429), httpError(429), say("unreachable")]);
    const p = runAgent({ ...base, client, run: never });
    const failed = assert.rejects(p, (e: any) => e.status === 429);
    await settle();
    mock.timers.tick(2_000);
    await failed;
    assert.equal(calls.length, 2);
  } finally {
    mock.timers.reset();
  }
});

test("other errors (400, 401) are not retried", async () => {
  for (const status of [400, 401, 404]) {
    const { client, calls } = fake([httpError(status), say("unreachable")]);
    await assert.rejects(runAgent({ ...base, client, run: never }), (e: any) => e.status === status);
    assert.equal(calls.length, 1);
  }
});

test("a model call that takes longer than 45 s fails with a clear error", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const hang = { chat: { completions: { create: () => new Promise(() => {}) } } } as unknown as OpenAI; // ignores the signal
    const p = runAgent({ ...base, client: hang, run: never });
    const failed = assert.rejects(p, /took longer than 45 s/);
    await settle();
    mock.timers.tick(45_000);
    await failed;
  } finally {
    mock.timers.reset();
  }
});

test("each call gets a signal, and the caller's abort reaches it", async () => {
  const { client, calls } = fake([{ tool_calls: [call("a")] }, say("ok")]);
  const ctl = new AbortController();
  await runAgent({ ...base, client, signal: ctl.signal, run: async () => "x" });
  assert.ok(calls.every((c) => c.signal instanceof AbortSignal && !c.signal.aborted));

  ctl.abort(new Error("stopped"));
  const idle = fake([say("never")]);
  await assert.rejects(runAgent({ ...base, client: idle.client, signal: ctl.signal, run: never }), /stopped/);
  assert.equal(idle.calls.length, 0);
});

test("without a client or settings it fails clearly, and importing needed none", async () => {
  const saved = { ...process.env };
  for (const k of ["MODEL_API_KEY", "MODEL_BASE_URL", "MODEL_NAME"]) delete process.env[k];
  try {
    await assert.rejects(runAgent({ ...base, run: never }), /MODEL_API_KEY, MODEL_BASE_URL and MODEL_NAME/);
  } finally {
    Object.assign(process.env, saved);
  }
});
