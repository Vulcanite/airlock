# Using the pattern in a larger system

The two examples use a few rows in SQLite, so every step is easy to follow. Real systems are harder. This guide covers the parts the examples skip.

> This is design advice. Nothing on this page is built in this repository, unless it says so.

## 1. Making the copy

This is usually the hardest part. Copy as little as the task needs.

| Way to do it | Good for | Watch out for |
|---|---|---|
| **Copy a few rows.** Both examples do this | One customer's data, or a short list | Someone has to decide which rows each user may see |
| **Branch the database.** Some databases can make a quick, separate copy of everything | Large databases, and work across many tables | The branch holds everything, so hide private columns and other people's rows first |
| **Shadow tables.** The agent writes to separate tables in a database you already have | Teams that can't add new systems | Separation now depends on database permissions, which are easy to get wrong |
| **A stand-in API.** It answers reads, and records writes without doing them | Outside services and systems with no database access | It must behave like the real one, or the agent's code breaks |

**If the agent needs totals but not the details,** put only the totals in the copy. For example, give it sales per product, not every customer's orders. It can't leak what it never had.

However you make the copy, comparing it should produce a short, typed list of changes, such as "price of product 7: $24 to $20". The rules check that list. They should never need to understand the agent's code.

## 2. When live data changes in the meantime

The copy starts to age as soon as it's made, and a person may take an hour to approve a change.

Each row in the examples has a version number. If a row has changed, the whole set is refused and the agent starts again. That's safe and simple, but on busy data it can be refused again and again. Some ways to reduce that:

- **Compare only what matters.** A new stock count shouldn't block a price change.
- **Re-run the code, not the old result.** Make a fresh copy, run the same code and compare. If the changes are identical, the approval can still stand. If not, ask again.
- **Split the set,** but only if each change makes sense alone. Never split changes that belong together.
- **Make approvals expire,** so nobody applies a decision from last week.

Don't merge automatically unless your rules can check the merged result.

## 3. Emails, payments and other things you can't undo

Most useful actions are a mix: change a row, refund a card, send an email. You can't try an email on a copy, but you can try the **request** to send one.

1. Put an empty `outbox` table in the copy. The agent adds a row such as `send_email(order 12, template "refund_done")`.
2. The comparison picks up new outbox rows like any other change, and the same rules check them.
3. The approved rows are saved in the real database, in the same transaction as the other changes.
4. A separate worker on your server, which holds the real keys, does the work.

This is the well-known "transactional outbox" pattern, with the checks placed in front of it.

| Rule | Why |
|---|---|
| Give every outbox row its own ID, and pass it to the payment or email service if it accepts one | The worker may try twice, and nobody should be paid twice |
| Let the agent choose a template and an order, not the address or the wording | Fixed rules can't judge free text. If the text must be free, a person should read it |
| Let the server look up the amount and the recipient | The agent shouldn't be able to send money or data to a new place |
| Check the outside system too, just before acting | Your database may be behind. For example, someone may have already refunded the payment in the payment provider's own dashboard |
| Decide what happens when the second step fails | The row is already changed. You may need to retry, reverse it or tell a person |
| Teach the agent to say "requested", not "sent" | It finishes before the real action happens |

**It still fits badly** when the agent needs the real answer before it can continue, such as a live payment result. Split that into two requests.

## 4. Helping people review

A person can check 10 changes line by line. With 200, they will press Apply without reading.

- **Show a summary worked out by the server.** The shop owner example has one: how many products, how far prices move, which categories, and which price ends up closest to its cost. If the owner asked for 10% off and the summary says −25%, the mistake is easy to see. No rule would have caught it.
- **Show what the person asked for, next to what will change.** The example does this too. It's how the owner can spot a change that came from somewhere else.
- **Add the effect on the business,** such as the change in expected revenue. The example has no sales figures, so it can't do this.
- **Put the odd ones first:** the largest moves, and anything unlike the rest.
- **Make it easy to undo.** Save the old values with every change. The example's record has them, but there is no undo button.
- **Limit the size.** Above a certain number, ask for a second person or smaller batches.

**Treat anything the agent wrote as untrusted on the approval screen.** A reason such as "the manager already agreed" is an easy way to fool a reviewer. Label it clearly, keep it away from the checked facts, and never let it replace them.

## 5. Keeping facts apart from the agent's words

Checking changes protects your data. It doesn't stop the agent from saying something false. Ours told a customer that $89.99 had been refunded when nothing had happened.

| | Comes from | How to show it |
|---|---|---|
| **Facts** | Your server: the change list, the decision, the new balance | In its own box, built by your code from real data |
| **Words** | The agent | Clearly marked as the agent speaking |

In this repository, Airlock's own note beside each reply shows the facts. The agent's replies are also searched for amounts it never looked up. **Don't copy that search.** It looks for dollar signs and certain words, so it's only a patch for the failures we saw. In a real system, have the agent return structured fields, such as an order number and a template name, and let your server write every sentence that states an amount or a result.

## 6. What to leave out

Start with the core: isolate, compare, check, ask, re-check and apply. The activity log and the fake secrets are extras. They need admin rights inside the sandbox and the Linux tool `strace`, and they are the most complicated code here. Add them if you want to know when an agent misbehaves. If you leave them out, also drop the rules that use them (F1, F2, R2 and R3).

Don't leave these out: blocking the network from outside the sandbox, time and size limits, and treating everything that comes back as untrusted.
