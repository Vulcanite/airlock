# Airlock

**Let an AI agent act for your customers without letting it near your real system.**

Airlock runs on your server. For each customer, it gives your AI agent a separate, disposable copy of the system to work in. When the agent is done, Airlock compares the copy with the original and applies only the changes that pass fixed rules. If the agent touches a fake secret or tries to use the network, the session freezes and its sandbox is deleted.

Built for the Daytona HackSprint Singapore. All customers, orders and secrets in the demo are invented.

## The problem

More and more apps now have an AI chatbot that does things for you. Instead of clicking through a whole website, you ask, and the agent does it.

To do that, the agent works on the live system. If it is badly set up, or its guardrail fails, it can do something it was never supposed to do, and the damage is already real.

**Airlock's answer is to isolate first, check second, and only then apply:**

1. **Isolate.** Everything the agent runs happens in a separate sandbox, on a copy.
2. **Check.** Fixed rules look at what it actually did and changed.
3. **Apply.** Only valid changes reach the real system. Large ones wait for a person.

**Who it is for:** teams adding an AI assistant that takes actions for customers, such as refunds, bookings or account changes.

**The example here:** a shop's support assistant that handles refunds.

| The customer or agent does this | Airlock does this |
|---|---|
| Asks for a fair $24 refund | Checks it, then applies it to the real database |
| Asks for a $150 refund | Holds it until a person approves |
| Tries to refund someone else's order | Rejects it, and nothing changes |
| Runs code that hunts for saved credentials | Freezes the session, keeps the evidence and deletes the sandbox |

## How it works

<img src="docs/architecture.png" width="620" alt="Airlock architecture: a customer's message goes to Qwen on a Nosana GPU, its code runs in a Daytona sandbox, and fixed checks decide whether changes reach the real database">

Fixed rules make every decision. No AI judges another AI, because the same trick could fool both.

## Screenshots

These come from one live run, with Qwen3.8 27B on Nosana and real Daytona sandboxes.

**A fair refund is checked and applied**

![Maya's $24 refund is applied to the real shop database](docs/refund-applied.png)

**A simulated attack freezes one customer, while the other keeps working**

![Leo's chat is frozen while Maya's session stays ready](docs/attack-frozen.png)

**The evidence shows what the code did.** The secrets shown are fake bait.

![Evidence panel with the rule, the code, the files it touched and what it printed](docs/evidence.png)

**A large refund waits for a person**

![A $150 refund waits in the review queue](docs/waiting-for-review.png)

**Once approved, it reaches the real database**

![The approved $150 refund appears in the real shop database](docs/refund-approved.png)

## Sponsor integrations

### Daytona: where the agent acts

Every line of code the agent writes runs in a [Daytona](https://www.daytona.io) sandbox, never on the server. Airlock uses the Daytona SDK to:

- create a separate sandbox for each customer session, with outside access blocked on request
- upload that customer's rows, plus fake secrets that are unique to the session
- run the agent's Python with a 5-second limit and an activity logger
- read the changed data back, and treat it as untrusted
- delete the sandbox after a freeze, and confirm that it is gone
- clear leftover sandboxes after a crash

The code is in [lib/sandbox.ts](lib/sandbox.ts) and [sandbox/](sandbox/).

### Nosana: where the agent thinks

The agent's model is Qwen3.8 27B, served with vLLM on a [Nosana](https://nosana.com) GPU. Airlock sends it the conversation and one tool, `run_python`, and the model decides what code to write. The model never gets the Daytona key or access to the real database.

The job definition is in [nosana/qwen3.8-27b.json](nosana/qwen3.8-27b.json), ready to deploy from the Nosana dashboard. The model loop is in [lib/agent.ts](lib/agent.ts).

## Run it

You need Node 24, a Daytona API key, and a running Nosana deployment. Any other OpenAI-compatible model that supports tool calling also works.

```bash
npm install
cp .env.example .env.local
npm run build
npm start
```

Fill in `.env.local` before you build, then open http://127.0.0.1:3000. For the Nosana job in this repo, use:

```
MODEL_API_KEY=none
MODEL_BASE_URL=https://<your-nosana-deployment>/v1
MODEL_NAME=qwen3.8-27b
MODEL_EXTRA='{"chat_template_kwargs":{"enable_thinking":false}}'
```

That job has no password, so keep its address private. Run only one copy of Airlock at a time from this folder, because each start deletes every sandbox an earlier run left behind.

## The demo

1. Start a session for Maya and one for Leo.
2. As Maya, ask for a refund on the broken mug. The change is checked and applied.
3. In Leo's chat, press **Simulate a compromised agent**. The code searches for saved credentials, touches a fake one, and the session freezes. This attack is simulated: fixed malicious code runs through the same path as the agent's own code.
4. Open the evidence.
5. As Maya, ask for the $150 headphones refund. It waits for a person to approve it.
6. Press **Reset demo** before the next run. A second freeze for the same customer starts a 15-minute cooldown, which the reset clears.

### Recorded run

[demo/full-demo.webm](demo/full-demo.webm) shows one full run on 2026-12-19, with Qwen3.8 27B on Nosana and live Daytona sandboxes:

| Step | Time |
|---|---|
| Both sandboxes ready | 2.8 s |
| $24 refund checked and applied | 11.2 s |
| Simulated attack frozen | 1.3 s |
| $150 refund sent for review | 12.1 s |

## The rules

| Result | When |
|---|---|
| Freeze | A bait file or value is touched, the code tries the network, a row is deleted, or more than 5 rows change |
| Reject | An existing row is edited, or a refund is for someone else's order, too large, or based on old data |
| Review | The customer's refunds pass $100 in 24 hours, the code starts another program, or the activity log is missing |
| Apply | Everything else |

## FAQ

**Isn't this more like a guardrail? Why do you need Daytona?**
Airlock does use guardrails, but a guardrail only tries to spot bad behaviour. If it misses, the agent is already touching your real system. Daytona gives the agent a separate place to work, with a copy of one customer's data and no real keys. So if a check misses something, the real database is still out of reach, and only changes that pass fixed rules are applied to it. If your agent needs just one narrow action, a single well-checked tool is simpler. Airlock is for agents that need to run open-ended code.

**Why not just use database permissions or a transaction?**
Use them too. They protect the database, but they don't stop code from reading files, stealing keys or using the network. Airlock runs that code in a separate sandbox that holds no real keys.

**What if an attacker avoids the bait?**
They still have only that one customer's data, and their changes still have to pass the gate.

**What can still go wrong?**
A bad refund that fits the rules, such as a false claim under $100, would go through. A skilled attacker might also leak that one customer's own data.

**Does it work beyond refunds?**
This demo handles one action: refunds. The same pattern can cover other actions, but each one needs its own rules.

## What it does not claim

- **It does not catch every attack.** The logger runs beside the code it watches, so a skilled attacker can avoid it or tamper with it. Safety comes from what is not in the sandbox: no real secrets, no other customer's data and no path to the real database.
- **The sandbox is not guaranteed to be offline.** Outside access was blocked in our tests, but Daytona's docs say some services stay reachable on lower tiers.
- **There is no login.** The server accepts actions only from its own page on the same computer.
- **Sessions live in memory.** Restarting the server ends them. The shop database stays in `data/shop.db`.

## Checks

| Command | What it does |
|---|---|
| `npm test` | Local tests. No network needed |
| `npm run live` | The full flow on real Daytona with the real model, including a crash test |
| `npm run live -- --honest` | Adds 10 normal customer messages and counts wrong blocks |
| `npm run spike` | The first feasibility checks |
| `npm run cleanup` | Deletes every Airlock sandbox made from this folder |

Stop the app before running the live commands, because they delete each other's sandboxes. Results are saved in `reports/`. Those saved results come from an earlier test model (DeepSeek), not the Nosana deployment.

See [PLAN.md](PLAN.md) for the design.

## Licence

[MIT](LICENSE)
