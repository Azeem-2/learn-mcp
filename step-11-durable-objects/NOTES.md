https://learn-mcp-step-11.learn-mcp-azeem.workers.dev/mcp

# Step 11 — Per-user state with Durable Objects

**Status:** DEPLOYED on 4 December 2026. Tested in Claude and ChatGPT on 6 and 7 December 2026 (`claude.png`, `claude-rate-limit.png`, `claude-draft.png`, `chatgpt.png`).

## About this step

- **Personal explanation:** I used a Durable Object to keep each person's draft and write limit in one place. The final order is saved in Neon, and the draft clears after the save.
- **Done when:** A draft created in Claude showed up in ChatGPT. Submitting it saved order #1244 and left an empty draft. A separate burst of writes triggered the limit.
- **Learning goal:** I wanted to learn how to keep a draft across messages and make retries safe.

## How it works

Each person in each company has one `UserState` object. Its name is built from the verified company and user IDs. It holds two things:

- **A draft order.** `add_to_draft`, `view_draft` and `clear_draft` work over several messages. `submit_draft` saves the order in Neon first and clears the draft afterwards.
- **The last minute of write calls.** The 21st within 60 seconds is refused. One wrapper in `src/server.ts` covers every tool that isn't read-only.

Orders stay in Neon, the source of truth. Each draft has an ID that Neon accepts once per company, so submitting it twice creates one order. A draft untouched for 24 hours is cleared.

## Set it up

As in step 10, with the new step's names. Run the new migration, `0009_order_requests.sql`. Wrangler creates the Durable Object on deploy.

## Test results (3 December 2026, local)

| Check | Result |
| --- | --- |
| Typecheck | PASSED |
| `npm test` | PASSED, 107 tests |
| Planted bugs: an object shared between companies, orders without a draft ID, editing during a submit, and 21 writes a minute | PASSED, 4 of 4 caught |
| `npm audit` and `wrangler deploy --dry-run` | PASSED |
| Two test people signed in to the deployed server, from two companies. Each saw only their own draft order | PASSED, 4 December 2026 |
| Claude | PASSED on 6 December 2026: Test A's company has no "Al-Noor Traders", and Claude said so instead of guessing. A draft for Harbor Foods with 3 Basmati rice 5 kg (43.50) was then started and shown. It was not submitted |
| Claude, a draft over several messages | PASSED on 7 December 2026: "start a draft order for Harbor Foods with 2 units of Basmati rice", then "also add 1 unit of saffron" (total 35.90), then "submit the draft now", which saved order #1245 and cleared the draft (`claude-draft.png`) |
| ChatGPT | PASSED on 6 December 2026: "What's in my draft order?" returned the same Harbor Foods draft that was built in Claude, so the per-user draft carried across clients. The first `view_draft` call was reported as unavailable; the retry worked |
| ChatGPT, submitting the draft | PASSED on 6 December 2026: `view_draft` showed the Harbor Foods draft (3 Basmati rice 5 kg, 43.50), `submit_draft` saved it as order #1244, and a second `view_draft` showed the draft empty (`chatgpt-submitted.png`). The rate-limit error was tried separately, see the next row |
| ChatGPT, the rate limit | NOT REACHED on 6 December 2026: ChatGPT was asked to call `add_to_draft` 22 times as fast as it could. Its batch hit ChatGPT's own limit ("Code Mode exceeded the maximum number of tool calls"), and the 22 calls took 1 minute 29 seconds in all, so 21 writes never fell inside one minute and no refusal appeared. The draft (22 units) was then cleared with `clear_draft`. The limit is covered by the automated test only |
| Claude, the rate limit | PASSED on 7 December 2026: as the same signed-in user (Test A), 20 write calls (`clear_draft` and `add_to_draft`) were sent within a few seconds through the Claude Code connector. The last of them was already refused. Claude.ai was then asked to call `add_to_draft` once and got the server's refusal "Rate limit reached: at most 20 write calls per minute. Try again in 14 seconds." Nothing was added, and the draft was cleared afterwards (`claude-rate-limit.png`). An earlier try the same day was accepted: loading the browser tools took more than a minute, so the first 20 writes had left the sliding one-minute window, as the limit is designed to work |

## Known limits

- If the database connection drops during a submit, the draft stays locked. Submitting it again finishes the order.
- The record of recent write calls (20 rows at most) stays in the object of someone who has no draft.

## Test in Claude and ChatGPT after deploying

| Ask | Expect |
| --- | --- |
| "Start a draft order for Al-Noor Traders." then "Add 3 Basmati rice." | One draft that grows |
| "What's in my draft?" in a new chat | The same draft, with today's prices |
| The same question as a colleague | An empty draft |
| "Submit my draft." | One order, and an empty draft |

Screenshots: `claude.png` and `chatgpt.png`, showing a draft built over several messages.

## Cost

As in step 10. Durable Objects with SQLite storage are on the Workers free plan.

## Reflection

What I learned: I learned that a draft belongs to the signed-in user and company, so it can follow that person across chat clients.  
What was hard and how I got past it: The tricky part was seeing the sliding rate limit in action. Sending writes close together kept them inside the same minute and showed the refusal.  
What I will learn next on my own: I want to test what the user sees if the database connection drops just as a draft is submitted.
