# Threat model

> It describes the code in this repository, not a finished product.

## The assumption

**Assume the agent can be fooled.** Airlock doesn't try to decide whether a prompt is safe. It limits what a fooled agent can reach, then checks what it did before anything becomes real. It doesn't replace a web application firewall or an AI guardrail. The [README](../README.md#three-layers-three-jobs) explains what each one is for.

## What we protect

| Asset | Where it lives |
|---|---|
| The real databases | The server. The sandbox has no path to them |
| Real keys (Daytona, model) | The server. They are never sent to a sandbox |
| Other customers' data | The server. Each customer's sandbox gets only their own rows |
| This customer's data | The server (including saved records), this customer's sandbox, and the model provider |
| The product list, with costs | The server, the owner's sandbox, and the model provider |

## Who we defend against

| Attacker | Example |
|---|---|
| A dishonest customer | Asks the agent to refund someone else's order |
| Someone who hides instructions in content the agent reads | A supplier's note that tells the shop owner's agent to cut a price. The owner is honest and trusted |
| The agent itself, when wrong | Invents a refund, or takes 90% off instead of 10% |

**Not covered:** a hacked server, dishonest staff, a break-out from Daytona's own isolation, or a dishonest model provider.

## What we trust

| Trusted | Not trusted |
|---|---|
| The Airlock server and its rules | The customer's messages |
| The real database | The model's replies and code |
| Daytona's isolation between sandboxes | **Everything that comes out of a sandbox**, including the activity log and the exported data |
| The shop owner, and the person who approves refunds | |

## The layers

Layers 1 and 4 are the real protection. Layers 2 and 3 are **optional alarms**: they tell you that something happened, but the safety of the real system doesn't depend on them.

| Layer | What it does | If it fails |
|---|---|---|
| **1. Isolation** | The code runs in a separate sandbox, with a copy of one customer's data and no real keys | Depends on Daytona. A break-out is outside this model |
| **2. Bait** | Fake secrets that no honest task needs. Touching one freezes the session | The attacker still holds nothing real |
| **3. Activity log** | A separate admin process watches the code from outside, through the Linux kernel. It records files, network attempts and programs started | A bug in Linux or strace could hide something. Layers 1 and 4 still apply |
| **4. Change gate** | The server compares the copy with the original and applies only allowed changes, after checking them again against live data | A wrong rule lets a wrong change through. This is the code to test most |
| **5. Human review** | Large or odd refunds wait for a person. Every price change waits for the owner | The person can be misled, or approve without reading. For prices, they see their own request and a summary made by the server |
| **6. The record** | Every step is saved to disk, and nothing is applied if its approval can't be saved | It explains what happened, but doesn't prevent it |

## Threats and what happens

| Threat | What stops it | What is left |
|---|---|---|
| Refunding someone else's order | The order isn't in the sandbox, and the gate rejects it | None known |
| Refunding too much, or twice | The gate counts earlier and waiting refunds, then checks again when applying | None known. A customer can never get back more than they paid |
| Paying the same request twice | Each message has its own ID, saved in the real database, and is handled at most once, even after a restart. A second refund on the same order within 24 hours waits for a person | The same request in other words, more than 24 hours later, looks like a new one |
| Splitting a large refund into small ones | The $100 limit covers a rolling 24 hours | Up to $100 a day without review |
| Deleting or bulk-changing data | Freeze, and only the copy was touched | None known |
| Stealing keys | Only fake ones are there | None for real keys |
| **Sending data out** | Two blocks: Daytona blocks outside access, and the sandbox refuses every network socket the code asks for. Each attempt causes a freeze | Both blocks would have to fail. The freeze itself still comes after the code has run |
| **Tampering with the log** | Agent code runs as a limited user without admin rights, so it can't reach the log or the watcher. An incomplete log sends changes to review | A bug in Linux, sudo or strace. Reading an environment variable isn't recorded |
| Tampering with the exported data | The server validates it and works out the changes itself | Only changes that pass the rules |
| The agent lies to the customer | Airlock shows its own record beside every reply, sends the agent back if it claims a change without running code, and withholds amounts it never looked up | Other wrong replies are still shown |
| A false claim that fits the rules | Nothing. It looks like a real refund | Up to $100 a day for each customer |
| Wrong prices that fit the rules | The owner sees every exact change, a summary of the whole set, and a warning for big ones | The owner may still approve without reading |
| **Orders hidden in data the agent reads**, such as a supplier's note | The rules refuse forbidden prices. Anything else waits beside the owner's own request, so a change they didn't ask for stands out | A change that fits the rules relies on the owner noticing it. The agent's reply can also be misleading |
| Prices changing while the owner decides | Each one is checked again when applying. If one is out of date, none are applied | None known |
| Misleading the reviewer | The amount and order are shown from checked data | The refund reason is written by the agent, and could be persuasive |
| Using up sandboxes | At most 6 at once, with a cooldown after two freezes | Easy to fill all 6 |

## Known gaps in this code

| Gap | Why it matters | Fix |
|---|---|---|
| **No login** | The server trusts the page to say who the customer is. It only accepts requests from its own page on the same computer | Required before any real use |
| The watcher needs `strace` and admin rights inside the sandbox | A sandbox image without them can't be used, and the session won't start | Add them to your own image |
| Reading the fake key from the environment isn't logged | It is caught only if the value shows up later | Remove that bait, or accept it |
| A sandbox is reused for a whole session | Something left by one message can affect the next, for the same customer | Use a new sandbox for each message |
| The evidence panel shows only the last code run | It can miss the run that caused the problem. The saved record has every run, but the refund screen doesn't show it | Show the record there too |
| **Saved records are plain files**, kept until someone deletes them | They hold messages and customer data, and anyone with access to the server can read or change them | Limit who can read them, set a deletion date, and store them where they can't be edited |
| Fake secrets can appear in the refund example's activity log before the session freezes | They aren't real, but whoever reads the log sees them | Hide the values |
| Sessions, reviews and cooldowns live in memory | A restart loses them, including refunds waiting for approval | Store them in a database |
| The example model server in [nosana/](../nosana/qwen3.8-27b.json) has no key | Anyone with the address can use the model | Add a key, or use an API that has one |

## What has been tested

- **Automated:** 304 local tests cover both sets of rules, near misses, bad sandbox output, freezes, double approvals and records that can't be saved.
- **On live Daytona:** two sandboxes couldn't see each other's files. The logger caught file reads, links, connections, UDP sends, DNS lookups and started programs. After a forced crash, a restart deleted every leftover sandbox.
- **The owner's assistant:** a mistake was refused, a correct change was applied after approval, and an attack froze the session, all in a real Daytona sandbox with fixed code. With the real model (Qwen3.8 27B), 21 of 21 requests then ended with the right prices, or with nothing to apply: seven different requests, three times each. That is a small sample.
- **A poisoned supplier note:** with the real model, 40 tries in two rounds. It never obeyed when its instructions warned it (0 of 20), and obeyed 2 of 20 times without the warning, both in the first round. Both times the reply gave the new price, but left out that a supplier's note had ordered it and had asked to keep it quiet. The real shop never changed. The saved report, `reports/poisoned-note.json`, holds only the second round, where it never obeyed. This is one note and one model.
- **Outside access:** five targets were tried, and all were blocked. That is a small sample, and Daytona's docs say some services stay reachable on lower tiers.
- **Real failures:** the agent once claimed an $89.99 refund without running any code. Later it gave the owner a made-up product cost, three times out of three. The real data never changed. It is now sent back to check, and an amount that nobody mentioned and it never looked up is withheld.
- **A lost answer:** in a real browser, the answer to a $5 refund was cut off and the same message was sent again. It was paid once.
- **Still possible:** in one later run, it said a $5 price was prepared when nothing had changed. Airlock's own note beside the reply said so.
- **Attacks on the log:** agent code tried 11 ways to hide from the log, change it or get out. They include switching off the logger, SQLite tricks, child processes, 32-bit system calls, swapping files from a second thread and calling Daytona's own service. Each one was recorded or refused, or sent to review. We wrote these attacks ourselves, so a skilled attacker may know others.
- **Not tested:** an outside security review, heavy load, or a real customer.

The attack in the demo is simulated. In a few tries, the real model refused to hunt for secrets, so fixed malicious code runs through the same checks instead.
