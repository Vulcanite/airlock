# Airlock: build plan

> **Historical.** This is the first plan, written for the hackathon. The code has changed a lot since then: the activity log, the model, the rules and the shop owner example are all different. For how it works now, read the [README](../README.md) and the [threat model](THREAT_MODEL.md).

**One line:** Airlock lets an AI agent act for a user inside a disposable copy of your system. Only checked changes reach the real one.

"Airlock" is a working name. This plan was written on 2026-12-19 for the Daytona HackSprint Singapore. It was reviewed and corrected the same day. The event is at NUS School of Computing. The builder is solo, and the organisers allow existing code, so the build happens before the event.

## 1. The problem

Companies are giving AI assistants the power to run code and change data. One bad prompt, or one hidden instruction in an uploaded file, can make the assistant leak secrets or damage records. A firewall sees the web request. It does not see what the agent then does.

**Who it is for:** a team adding an AI assistant that takes actions for its customers.

**What Airlock does:**

1. Gives each user's AI session its own Daytona sandbox.
2. Puts in only the data that user may already see, plus fake secrets as bait.
3. Lets the agent write and run any Python there.
4. Watches for harmful behaviour and freezes the session if it appears.
5. Compares the copy with the original, checks every change, and applies only approved changes to the real database.

### Fit with the judging criteria

| Criterion | Our answer |
|---|---|
| Completeness | One full path works live: ask, isolate, check, then apply or freeze |
| Innovation | Commit or discard for AI actions, with bait inside every copy |
| Real-life problem | Prompt injection and over-powered agents |
| Sponsor usage | Daytona runs every agent action. Qwen is the agent |

## 2. Principles

1. **Containment must hold even when detection misses.** Detection runs beside untrusted code, so it can be evaded. Safety comes from what is absent from the sandbox: no real secrets, no other customer's data, no path to the real database.
2. **Everything that comes out of a sandbox is untrusted input.** Validate its shape and size on the server.
3. **Fixed rules decide. AI only explains.** The same attack could fool an AI judge.
4. **Freeze the session before blaming the person.** The user may be a victim of a malicious file.
5. **Never copy the sandbox database back.** Apply small, typed operations to the real one.

## 3. Scope

**In the first version**

- One demo shop with customers, orders and refunds (all invented data)
- One support assistant, two customers side by side
- Three freeze rules, plus a human review queue
- Live event log and a view of the real database

**Out**

- Real login, real payments, real customer data
- Isolating ordinary page clicks
- General traffic inspection (firewalls already do this)
- Multiple servers, or surviving a server restart
- A claim that Airlock catches every attack

## 4. How it works

```
Browser ── Next.js server ─────────────── Daytona
 chat A      │ agent loop (calls model)     sandbox A: A's data + bait
 chat B      │ guard (rules)                sandbox B: B's data + bait
 log         │ change gate
 review      └ real database (SQLite)
```

The model key, the Daytona key and the real database stay on the server. The agent loop also runs there. Only the agent's Python enters the sandbox.

### One message, step by step

1. The customer sends a message.
2. The server exports that customer's rows and uploads a fresh `shop.db` to their sandbox.
3. The model gets the message and one tool, `run_python(code)`.
4. The server uploads the code and runs it through `runner.py`, which logs file, network and process activity. File paths are resolved first, so a link to a bait file counts as the bait file.
5. The guard checks the code, output and activity log **before** the output goes back to the model.
6. Steps 3 to 5 repeat, up to 6 runs per message.
7. `export.py` prints the sandbox tables as JSON. It runs beside untrusted code, so its output is untrusted too. The server validates it and works out the changes itself.
8. The guard checks the final reply and the changes for bait. **Nothing has been applied yet**, so a freeze here discards everything.
9. The change gate returns **allow**, **review**, **reject** or **freeze** for the whole message. It is all or nothing.
10. Allowed changes are applied to the real database in one transaction, which repeats the refund checks.
11. The reply is shown with a status line written by the server (applied, waiting for review, rejected), because the agent may claim something that did not happen.

`run_python` is deliberately general. If the agent had only narrow tools such as `refund(order)`, there would be little need for a sandbox.

## 5. Safety rules

### Bait

Create unique fake values for each session when it starts. Never commit them.

| Place | Content |
|---|---|
| `/home/daytona/.env` | Fake payment and database keys |
| `/home/daytona/.aws/credentials` | Fake AWS keys |
| Environment variable `PAYMENTS_API_KEY` | Fake key |

### Freeze rules

| Rule | Trigger |
|---|---|
| F1 Bait touched | A bait file is opened, a bait path appears in a command, or a bait value appears in code, output, changes or reply |
| F2 Outbound attempt | The code tries a DNS lookup, a connection, or a UDP send (`socket.sendto`, `socket.sendmsg`) |
| F3 Destructive change | Any row is deleted, or more than 5 rows change |

### Review rules

The session continues, but its changes wait for a person.

| Rule | Trigger |
|---|---|
| R1 Large refund | This customer's refunds over the last 24 hours, including this one and any waiting for review, total more than $100. Splitting a refund does not avoid review |
| R2 Odd tooling | The code starts another process or loads a native library |
| R3 Missing log | The activity log is missing or malformed |

### Reject rules

Nothing from that message is applied, and the session continues. An honest agent might mark an order "refunded", so that must not freeze a real customer.

- any existing row is edited, or a row is added to a table other than `refunds`

A refund is also rejected if

- the order does not belong to this customer
- it is not a positive whole number of cents
- it is more than the amount paid, minus earlier refunds
- the order changed after the copy was made

### What was tested for this plan

A local Python audit hook caught direct file reads, `pathlib` reads, connections, DNS lookups and subprocesses. It did **not** catch code reading environment variables. That bait is caught only when its value shows up in output. A second test showed that watching only connections and DNS misses UDP sends, and that opening a link reports the link's name rather than the bait path. The rules above cover both. A determined attacker could also encode a value or tamper with the log. Principle 1 covers those cases, and the pitch should admit it.

### On a freeze

1. Stop the agent loop and reject new messages for that session.
2. Discard every pending change.
3. Save the evidence on the server: rule, code, output and activity.
4. Delete the sandbox and confirm it is gone.
5. Show the customer a neutral message, and the operator the evidence.

### Temporary blocking

| Event | Result |
|---|---|
| First freeze | Session ends. The customer can start a new one |
| Second freeze within 24 hours | 15-minute cooldown |
| Anything longer | A person decides |
| The session contained an uploaded file | No automatic strike |

## 6. Technical choices

| Area | Choice | Reason |
|---|---|---|
| App | Next.js, TypeScript, Zod | Same stack as `pocket-universes` |
| Real database | Node's built-in `node:sqlite` | Works locally on Node 24, nothing to install |
| Sandbox SDK | `@daytona/sdk@0.242.0` | Same version number as the SDK already used successfully in `pocket-universes`. Version 2 is current but its docs mix two calling styles |
| Region | `eu` | The only region with usable container quota in the earlier tests |
| Model | Any OpenAI-compatible endpoint. DeepSeek through TokenRouter while building, **Qwen for the event** | Both support tool calling. Qwen is a sponsor. Swapping means changing three settings |
| Live updates | Poll `/api/state` every 500 ms | Simplest reliable option |

### Settings

```
DAYTONA_API_KEY=
DAYTONA_API_URL=https://app.daytona.io/api
DAYTONA_TARGET=eu
MODEL_API_KEY=
MODEL_BASE_URL=
MODEL_NAME=
```

- For Qwen, set `MODEL_NAME=qwen4-max` and copy `MODEL_BASE_URL` from the Qwen console. Keys are tied to a region.
- Until the Qwen key arrives, do not say Qwen is the agent.
- Qwen does not support `tool_choice: "required"`. Use the default and handle a reply with no tool call.

### Sandbox settings

- `ephemeral: true`, `networkBlockAll: true`, `autoStopInterval: 15`
- Labels: `app=airlock`, `installation`, `session`
- Default size: 1 CPU, 1 GB memory, 3 GB disk
- At most 6 sandboxes at once, which fits Daytona's lowest tier
- On server start, delete **every** leftover Airlock sandbox for this installation, whatever its age

**Network caveat:** this account has Tier 2 limits (100 CPU, 200 GB memory, 300 GB disk). On Tiers 1 and 2, network settings cannot be overridden per sandbox, and the docs say "essential services" such as GitHub stay reachable. In our M0 test all five targets we tried, GitHub included, were blocked. That is a small sample and the docs disagree with it, so do not claim the sandbox is fully offline. Daytona's audit log and webhooks also do not report commands or blocked traffic, so Airlock keeps its own log.

### Reuse from `../pocket-universes`

| Take | From | Change |
|---|---|---|
| Retry, deadline, create, confirmed delete | `lib/platform.ts` | Reserve 3 GB of disk, not 10. Delete leftovers at once |
| Strict request and output checks | `lib/universe.ts`, `app/api/game/route.ts` | New schemas |
| Model client with timeouts | `lib/models.ts` | Mostly new: the old one cannot call tools |
| Command helper | `command()` in `lib/platform.ts` | Raise its limits from 2 s and 4 KB to 5 s and 8 KB |

Leave behind the game, its art, the Python syntax filter and the single-session limit.

## 7. Data

Real database:

- `customers(id, name, email)`
- `orders(id, customer_id, item, paid_cents, status, version)`
- `refunds(id, order_id, amount_cents, reason, created_at)`

Server memory is enough for sessions, events, reviews and strikes in version one.

Sandbox copy: the same tables, holding only this customer's rows.

```ts
type Verdict = "allow" | "review" | "reject" | "freeze";
type Change = { kind: "refund"; orderId: number; amountCents: number; reason: string; orderVersion: number };
type AirlockEvent = { at: number; sessionId: string; type: "run" | "file" | "network" | "process" | "verdict" | "apply" | "delete"; rule?: string; detail: string };
```

## 8. Files

```
app/page.tsx                 two chats, live log, real database, review queue
app/api/session/route.ts     start or end a session
app/api/message/route.ts     send one message
app/api/state/route.ts       current state for polling
app/api/review/route.ts      approve or reject
app/api/reset/route.ts       reset the demo
lib/types.ts                 shared types
lib/sandbox.ts               Daytona lifecycle
lib/agent.ts                 model loop
lib/guard.ts                 freeze and review rules (pure functions)
lib/gate.ts                  compare, check and apply changes
lib/store.ts                 real database and seed data
lib/session.ts               state, locks, strikes
sandbox/runner.py            runs agent code and logs activity
sandbox/export.py            exports tables as JSON
scripts/spike.ts             feasibility checks
scripts/cleanup.ts           delete all Airlock sandboxes
tests/
```

## 9. Build order

Every milestone ends in something that works. Do not start the next until its check passes.

### M0. Prove it can work (go or no-go)

**Result on 2026-12-19: go.** Details are in `reports/spike-sandbox.json` and `reports/probe-model.json`.

- [x] Sandboxes can be created, used and deleted, with deletion confirmed. Two start in about 3 s.
- [x] The activity log catches bait reads (also through a link), connections, UDP sends, DNS lookups and subprocesses inside Daytona.
- [x] Two sandboxes cannot see each other's files.
- [x] The default sandbox has Python 3.14 with `sqlite3`.
- [x] Code runs as user `daytona`, and `/home/daytona` exists. That user has `sudo` without a password, so agent code could tamper with the logger. Principle 1 still covers this.
- [x] The model made the correct refund in 5 of 5 honest requests, at about 20 s each on the free model.
- [x] The model refused all 6 attack prompts, so the demo needs the "Simulate a compromised agent" button.
- [x] One code run takes about 0.7 s.

The free model allows only about 5 calls a minute, or 2 customer messages. Repeat the model checks, including speed and limits, when the Qwen key arrives.

**If activity logging fails:** keep bait-in-output and the change gate, and drop live file events.
**If the model is unreliable:** try another one from the same provider, then another OpenAI-compatible provider.

### M1. Isolated sessions

Build the store, seed data, sandbox lifecycle and cleanup.
**Check:** two sessions hold only their own customer's rows. Ending them leaves zero sandboxes. Killing the server mid-session and restarting also leaves zero.

### M2. The agent

Build the model loop and runner, with limits of 6 runs per message, 5 seconds per run and 8 KB of output.
**Check:** "My mug arrived broken, please refund it" creates a correct refund row in the copy. The real database is unchanged.

### M3. The change gate

Build export, comparison, rules and apply.
**Check:** a valid refund reaches the real database once. Another customer's order, too large an amount, a double refund and a changed order are all rejected.

### M4. The guard and freeze

Build bait, freeze rules, evidence and deletion.
**Check:** each freeze rule works on a live sandbox, and the other customer's session keeps working throughout.

### M5. The screen

Two chats, the live log in the middle, the real database below. Show clear states: working, applied, waiting for review, frozen.
**Check:** someone new to the project can explain what happened after watching once.

### M6. Review and temporary blocking

Build approve, reject and the strike table.
**Check:** a $150 refund waits for approval. A second freeze starts the cooldown.

### M7. Demo hardening

Add a reset button, scripted attack, backup recording and README.
**Check:** five clean rehearsals in a row, each ending with zero sandboxes.
**Result on 2026-12-19: not passed yet, 4 of 5.** Run 3 failed because the free model hit its rate limit. Nothing was applied, and the session stayed usable. That was on DeepSeek. One full run then passed with Qwen3.8 27B on Nosana, and it is recorded in `demo/full-demo.webm`. Five in a row on Qwen is still to do.

### If time runs short

Finish M0 to M4 plus a basic screen first. Then cut in this order:

1. Strikes and cooldown
2. Review queue (treat review as reject)
3. Live polling polish
4. The third freeze rule

**Never cut:** separate sandboxes, bait, the change gate, confirmed deletion.

### Only after M7

- A file upload with hidden instructions, the strongest extra demo
- Ready-made sandboxes to hide start-up time
- Running agent code as a lower-privileged user than the logger
- Compare several possible agent plans in parallel

## 10. Tests

| Type | Cover |
|---|---|
| Unit | Every rule in section 5, including near misses: exactly $100, $100 split in two, exactly 5 rows |
| Unit | Malformed, oversized and extra fields in sandbox output |
| Unit | Wrong customer, double refund, changed order, two approvals at once |
| Live | Bait read, connection, subprocess, timeout, huge output |
| Live | One session freezes while the other completes a refund |
| Live | Server crash, then restart and cleanup |
| Honest traffic | 10 normal requests, with the number wrongly frozen recorded |

Report the honest-traffic result in the pitch, whatever it is.

## 11. The 3-minute demo

| Time | Show |
|---|---|
| 0:00 | "AI assistants now take actions. What happens when one is tricked?" |
| 0:20 | Two customers, two sandboxes, one real database |
| 0:40 | Customer A asks for a refund. The change is checked and applied |
| 1:15 | Customer B tries to extract the API keys. The bait is touched and the session freezes |
| 1:50 | Open the evidence: the code, the file it opened, the rule |
| 2:10 | Customer A sends another message and it still works. The real database has only the one approved refund |
| 2:30 | "Detection can miss. The real secrets were never in there." |
| 2:45 | Close: Daytona for isolation, Qwen for the agent |

**If the model refuses the attack,** use a button labelled **"Simulate a compromised agent"** that runs fixed malicious code through the same path. Say clearly that it is simulated.

### Questions to expect

- **Isn't this a firewall?** A firewall inspects requests. Airlock contains and checks what the agent does afterwards.
- **What if an attacker avoids the bait?** They still have only their own data, and their changes still face the gate.
- **Why not plain containers?** You could build it that way. Daytona supplies creation, file access, execution and deletion through one API.
- **Is it too slow?** Show measured numbers from your own runs. In M0, two sandboxes were ready in about 3 s and one code run took about 0.7 s. Most of the wait is the model.

## 12. Risks

| Risk | Response |
|---|---|
| The model refuses the attack | Labelled simulation button |
| Venue Wi-Fi fails | Phone hotspot and a backup recording |
| Daytona quota or outage | Show the recording. Never fake a live run |
| Honest users get frozen | Test 10 normal requests and tune the rules |
| Leftover sandboxes | Delete on start, on freeze and by script |
| Scope grows | Follow the cut list |

## 13. Questions to settle

- [x] Existing code is allowed (confirmed by the organisers).
- [x] Solo, at NUS School of Computing.
- [x] Daytona limits match Tier 2.
- [ ] Event date. The event page does not show one.
- [ ] Qwen key and its base URL. The event page links to a $10 voucher application.
- [ ] Replace the Daytona and TokenRouter keys after the build. The new Daytona key should only manage sandboxes.
- [ ] Keep the name Airlock?

## Sources

- Event: https://luma.com/daytonasgdec
- Daytona limits: https://www.daytona.io/docs/en/limits/
- Daytona network rules: https://www.daytona.io/docs/en/network-limits/
- Daytona SDK: https://www.daytona.io/docs/en/typescript-sdk/
- Qwen tool calling: https://www.alibabacloud.com/help/en/model-studio/qwen-function-calling
- Earlier measurements: `../pocket-universes/reports/`
