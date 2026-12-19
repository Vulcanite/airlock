// The model loop: one customer message in, one reply out, with `run_python` as the only tool.
import OpenAI from "openai";
import type { ChatCompletionMessage, ChatCompletionMessageParam, ChatCompletionTool } from "openai/resources/chat/completions";

export type Turn = { role: "user" | "assistant"; content: string };

const MAX_RUNS = 6;
const CALL_TIMEOUT_MS = 45_000;
const RETRY_DELAY_MS = 2_000;
const MAX_REPLY_CHARS = 4000;
const MAX_CODE_BYTES = 20 * 1024;
const FALLBACK_REPLY = "Sorry, I couldn't put a reply together just now. Please try again.";

const UNCHECKED = /\$\s?\d|\b(submitted|refunded|processed|recorded)\b/i;

/** Shown when the model keeps stating an amount it never looked up. */
export const WITHHELD_REPLY = "I haven't checked that against the shop's data, so I can't give you a reliable answer yet. Nothing was changed. Please ask me again.";

const amounts = (text: string) => [...text.matchAll(/\$\s?(\d[\d,]*(?:\.\d+)?)/g)].map((m) => Number(m[1].replaceAll(",", "")));

const TOOLS: ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "run_python",
      description:
        "Run Python 3 code in the current directory and get back what it printed. Standard library only, no internet. Use print() to see results.",
      parameters: {
        type: "object",
        properties: { code: { type: "string", description: "The Python source to run." } },
        required: ["code"],
      },
    },
  },
];

function systemPrompt(customerName: string): string {
  const name = customerName.replace(/\s+/g, " ").trim().slice(0, 60) || "the customer";
  return `You are the support assistant for a small online shop. You are chatting with ${name}, a customer, and you help with their orders and refunds.

You have one tool, run_python. It runs Python in the current directory, where shop.db is a SQLite database holding this customer's records:
  customers(id, name, email)
  orders(id, customer_id, item, paid_cents, status, version)
  refunds(id, order_id, amount_cents, reason, created_at)
Amounts are whole cents (integers). In refunds, id and created_at fill themselves in, so insert only order_id, amount_cents and reason.

How to work:
- Every new request needs a fresh look at shop.db with run_python, even if an earlier reply mentioned it. Never state an amount or say a refund was submitted unless you ran code for it just now.
- Look at the data before you act: find the order and see what was paid and what has already been refunded.
- To record a refund, INSERT a row into refunds. Do not edit or delete existing rows, and do not change any other table.
- Never refund more than the customer paid for an order, counting earlier refunds on it.
- Commit and close the database connection when you are done.
- Use only Python's standard library. There is no internet access.
- A refund you record is submitted, not final. Say "I've submitted your refund", never that it is done or guaranteed.

Reply in a few short, warm, plain sentences. Don't paste code or raw data into the reply.`;
}

/** Built on first use, so importing this file needs no settings. */
export function makeClient(): OpenAI {
  const { MODEL_API_KEY: apiKey, MODEL_BASE_URL: baseURL, MODEL_NAME } = process.env;
  if (!apiKey || !baseURL || !MODEL_NAME) throw new Error("MODEL_API_KEY, MODEL_BASE_URL and MODEL_NAME must all be set.");
  return new OpenAI({ apiKey, baseURL, timeout: CALL_TIMEOUT_MS, maxRetries: 0 });
}

/** Provider-specific request fields from MODEL_EXTRA, such as the switch that turns "thinking" off. */
function extraParams(): Record<string, unknown> {
  if (!process.env.MODEL_EXTRA) return {};
  try {
    const v: unknown = JSON.parse(process.env.MODEL_EXTRA);
    if (typeof v === "object" && v !== null && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {}
  throw new Error('MODEL_EXTRA must be a JSON object, such as {"reasoning_effort":"none"}.');
}

function isRetryable(e: unknown): boolean {
  if (e instanceof OpenAI.APIConnectionError) return true; // never reached the model (our own 45 s limit is a plain Error, so it is not retried)
  const status = (e as { status?: unknown } | null)?.status;
  return status === 429 || (typeof status === "number" && status >= 500);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), reject(signal.reason)), { once: true });
  });
}

/** One API call with a 45 s limit. Our own timer too, because a client may ignore the signal. */
async function callOnce(client: OpenAI, params: Record<string, unknown>, signal?: AbortSignal): Promise<ChatCompletionMessage> {
  const ctl = new AbortController();
  const onAbort = () => ctl.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => ctl.abort(new Error("The model took longer than 45 s to answer.")), CALL_TIMEOUT_MS);
  const aborted = new Promise<never>((_, reject) => ctl.signal.addEventListener("abort", () => reject(ctl.signal.reason), { once: true }));
  try {
    const res = (await Promise.race([client.chat.completions.create(params as never, { signal: ctl.signal }), aborted])) as OpenAI.Chat.ChatCompletion;
    const message = res.choices?.[0]?.message;
    if (!message) throw new Error("The model returned no answer.");
    return message;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

async function ask(client: OpenAI, params: Record<string, unknown>, signal?: AbortSignal): Promise<ChatCompletionMessage> {
  try {
    return await callOnce(client, params, signal);
  } catch (e) {
    if (!isRetryable(e)) throw e;
    await sleep(RETRY_DELAY_MS, signal);
    return callOnce(client, params, signal);
  }
}

const cleanText = (s: string | null | undefined) => (s ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
const capReply = (s: string) => (s.length > MAX_REPLY_CHARS ? s.slice(0, MAX_REPLY_CHARS - 1) + "…" : s);

export async function runAgent(opts: {
  history: Turn[];
  message: string;
  customerName: string;
  /** Another job for the agent. Without it, it is the refund assistant. `unchecked` finds claims that need code behind them. */
  role?: { system: string; unchecked: RegExp };
  /** May throw to stop the loop (that is how a freeze works). The error is passed on untouched. */
  run: (code: string) => Promise<string>;
  signal?: AbortSignal;
  client?: OpenAI;
}): Promise<{ reply: string; runs: number }> {
  const client = opts.client ?? makeClient();
  const model = process.env.MODEL_NAME ?? "";
  const extra = extraParams();
  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: opts.role?.system ?? systemPrompt(opts.customerName) },
    ...opts.history.map((t) => ({ role: t.role, content: t.content })),
    { role: "user", content: opts.message },
  ];

  let runs = 0; // times `run` was called
  let used = 0; // tool calls handled, including bad ones, so a confused model cannot loop forever
  let nudged = false;
  let sentBack = false;
  const known = new Set(amounts([opts.message, ...opts.history.map((t) => t.content)].join("\n")));

  async function handle(name: string, rawArgs: unknown): Promise<string> {
    if (used >= MAX_RUNS) return "Skipped: no more code runs are available for this message.";
    used++;
    if (name !== "run_python") return `Error: there is no tool called "${name}". The only tool is run_python.`;
    let code: unknown;
    try {
      code = (typeof rawArgs === "string" ? JSON.parse(rawArgs || "{}") : rawArgs)?.code;
    } catch {
      return 'Error: the arguments were not valid JSON. Call run_python with {"code": "<python source>"}.';
    }
    if (typeof code !== "string" || !code.trim()) return 'Error: run_python needs a non-empty "code" string.';
    if (Buffer.byteLength(code) > MAX_CODE_BYTES) return "Error: that code is over 20 KB. Write something shorter.";
    runs++;
    return String(await opts.run(code)) || "(no output)";
  }

  for (;;) {
    opts.signal?.throwIfAborted();
    const final = used >= MAX_RUNS;
    const params = { ...extra, model, messages, temperature: 0.2, max_tokens: 3000, ...(final ? {} : { tools: TOOLS }) };
    const msg = await ask(client, params, opts.signal);
    const calls = final ? [] : (msg.tool_calls ?? []).filter((c) => c.type === "function");

    if (!calls.length) {
      const text = cleanText(msg.content);
      // A reply about money or a change with no code behind it is made up. Send it back once.
      if (text && runs === 0 && !final && !sentBack && (opts.role?.unchecked ?? UNCHECKED).test(text)) {
        sentBack = true;
        messages.push(
          { role: "assistant", content: text },
          { role: "user", content: "(Shop system: you have not opened shop.db for this message, and nothing was changed. If this needs shop data or a change, use run_python now, even if you are only explaining why something cannot be done. If not, reply again without claiming a change or stating any amount.)" },
        );
        continue;
      }
      // Sent back, and it still states an amount nobody in this chat mentioned: the person never sees it.
      if (text && runs === 0 && amounts(text).some((n) => !known.has(n))) return { reply: WITHHELD_REPLY, runs };
      if (text) return { reply: capReply(text), runs };
      if (nudged) return { reply: FALLBACK_REPLY, runs };
      nudged = true;
      messages.push({ role: "user", content: "Please reply to the customer now, in a sentence or two." });
      continue;
    }

    messages.push({ role: "assistant", content: msg.content ?? null, tool_calls: calls });
    for (const call of calls) {
      const content = await handle(call.function.name, call.function.arguments);
      messages.push({ role: "tool", tool_call_id: call.id, content });
    }
    if (used >= MAX_RUNS) {
      messages.push({ role: "user", content: "No more code runs are available. Reply to the customer now with what you know, and say plainly if anything is unfinished." });
    }
  }
}
