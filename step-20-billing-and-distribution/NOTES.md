https://learn-mcp-step-20.learn-mcp-azeem-2.workers.dev/mcp

# Step 20 — Billing and distribution

**Status:** DEPLOYED on 4 December 2026 (production only). Tested in Claude and ChatGPT on 6 and 7 December 2026 (`claude.png`, `claude-limit.png`, `chatgpt.png`, `chatgpt-limit.png`, `chatgpt-limit-2.png`, `claude-upgrade.png`, `chatgpt-upgrade.png`). Stripe is connected in test mode.

## About this step

- **Personal explanation:** I added company plans with monthly usage limits. Admins can open Stripe checkout, and the app changes the plan after Stripe sends a verified payment event.
- **Done when:** A Stripe test payment moved the company to Team, and both clients showed the plan and usage. On 7 December 2026 the monthly limit was also reached live: Claude and ChatGPT both refused tool calls once the limit was used up, while `get_my_plan` still worked. An upgrade started from inside each chat opened Stripe's billing portal link.
- **Learning goal:** I wanted to learn how to limit usage and update a subscription safely when billing events arrive later.
- **Prices:** I'd keep Free at $0 for 500 calls, Team at $29 for 5,000, and Business at $99 for 25,000 as pilot prices. I'd measure actual usage and support time before locking them in. A dedicated database needs its own quote before I'd promise it at $99. See [PRICING.md](PRICING.md).

## How it works

- Each company has a plan (Free, Team or Business) with a monthly number of tool calls. Every call is counted per company. Large imports and reports say how many calls they use, and count that many.
- `upgrade_plan` gives an admin a link to Stripe. The plan changes only when Stripe confirms it through a signed webhook.
- A company that already pays goes to Stripe's billing portal, so it can't end up with two subscriptions.
- With `CHATGPT_LISTING` set to `"true"`, the server shows no prices and no upgrade tool, for a listing in ChatGPT's directory.

[`DISTRIBUTION.md`](DISTRIBUTION.md) has the directory checklists and the draft legal texts. A lawyer must check those before anyone publishes them.

## Set it up

As in step 19, with the new step's names. Also:

1. Run `0016_billing.sql`.
2. In a Stripe **test** account, copy the test key into `.dev.vars` and run `node --env-file=.dev.vars scripts/stripe-setup.ts`. Put the two price IDs it prints in `wrangler.jsonc`.
3. Switch on the customer portal in Stripe's test settings.
4. Add a webhook to `https://<your server>/stripe/webhook` with the six events listed in `DISTRIBUTION.md`, section 7.
5. Set the secrets `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`. The server refuses a live key.

## Test results (3 December 2026, local)

| Check | Result |
| --- | --- |
| Typecheck, architecture check and config check | PASSED |
| `npm test` | PASSED, 234 tests. Stripe's replies are simulated |
| Dashboard-wide customer and product filter, carried over from step 19 (8 December 2026) | `npm test` PASSED, 235 tests, and redeployed (version `db9a6a65`). The test config now blanks the Stripe settings, because one billing test failed locally when `.dev.vars` held Stripe test keys; CI has no `.dev.vars`, so it never saw this |
| Planted bugs: forged webhook, a member upgrades, an unpaid checkout gives a plan, a second checkout for a paying company, another subscription changes the plan, a late message undoes a plan, an unpaid subscription counts as cancelled, one call too many, companies share a counter, calls go through when the count fails | PASSED, 10 of 10 caught |
| `npm audit`, and a dry run of both environments | PASSED |
| Two test people from two companies on the deployed server: an import (9 rows saved, 3 refused with reasons), a report with approval, and events. The other company couldn't see the import, approve the report or reuse a confirmation | PASSED, 4 December 2026 |
| Sign-in on the Workers Free plan | FAILED at times, including the last check on 4 December 2026. Cloudflare allows about 10 ms of CPU per request, and this server's sign-in needs over 100 ms, so it sometimes refuses with error 1102 |
| A real Stripe test payment on the deployed server (6 December 2026) | PASSED. In a Stripe sandbox, `upgrade_plan` gave the admin a checkout link. Paying with test card 4242 made an active Team subscription, and the signed webhook moved the company to the Team plan. Stripe still listed one delivery of `checkout.session.completed` as pending, although the server had saved it; Stripe retries, and the server applies each event once |
| Claude, 6 December 2026 | PASSED: "show my plan and this month's usage" called `get_my_plan`, which drew the "Plan and Monthly Usage" widget: Team plan, active, 30 of 5,000 calls used (0.6%), 4,970 left, and the plan table. The widget was blank right after the answer and drew when the chat was reopened |
| ChatGPT, 6 December 2026 | PASSED: `get_my_plan` drew the "Plan and Monthly Usage" widget: Team plan, active, 30 of 5,000 calls used (0.6%), 4,970 left |
| Reaching the usage limit | PASSED on 7 December 2026: the company had used 30 calls on Team, so the Team limit was lowered to 32 in Neon's SQL Editor on the `step-20` branch (`UPDATE plans SET monthly_tool_calls = 32 WHERE plan_id = 'team'`). In Claude, two `list_orders` calls worked and the third was refused: "Monthly plan limit reached: your company has used 32 of 32 tool calls on the Team plan for 2026-12. Ask a company admin to run upgrade_plan (or check get_my_plan) to upgrade." (`claude-limit.png`). In ChatGPT, `list_orders` was refused with the same message, and `get_my_plan` still worked and showed 32 of 32 used (`chatgpt-limit.png`, `chatgpt-limit-2.png`). The limit was then set back to 5,000 and checked: Team 5,000, 32 used, 4,968 left |
| An upgrade started from inside Claude and ChatGPT | PASSED on 7 December 2026, after one fix. The first two `upgrade_plan` calls (to Business) failed with "Could not start the plan upgrade right now". Stripe's request log showed why: the company already has a live Team subscription, so the server opens Stripe's billing portal, and Stripe refused (400) because the portal's "subscription update" feature was off. I turned on Upgrades and downgrades → Let customers switch plans in Stripe's customer portal settings (test mode) and added the Team and Business prices. The next call worked: Claude showed the URL prompt with a `billing.stripe.com` portal link (`claude-upgrade.png`). I chose Decline, the tool returned "Upgrade cancelled. Your company's plan did not change.", and `get_my_plan` still showed Team. In ChatGPT the same call returned the plain-link fallback: status `portal_created` with a `billing.stripe.com` portal link, shown as an "Open Stripe Billing Portal" button (`chatgpt-upgrade.png`). I didn't open either link, so the plan stayed on Team |
| The eval sets (30 tool prompts and 20 dashboard prompts), through Claude Code | PASSED on 8 December 2026 against the deployed server: tools 38 of 38 and dashboard 27 of 27, no tool errors, both above the 90% baseline; run with `npm run evals -- --via=claude-code` (`evals/claude-code.ts`): one fresh Claude Code session (`claude -p`, `claude-opus-5-5`, effort low) per prompt on the Claude plan, with no API key, signed in to the server as Test A and seeing only its tools. Only read-only tools could run, so any other tool the model chose was refused before it reached the server; the audit log afterwards showed only read-only calls (`evals/results.md`, `evals/dashboard-results.md`). Not run through the Claude API, which needs an API key |

## Test in Claude and ChatGPT after deploying

To reach the limit quickly, run this in Neon's SQL editor with your company's ID:

```sql
UPDATE plans SET monthly_tool_calls = 3 WHERE plan_id = 'free';
INSERT INTO company_plans (org_id, plan_id) VALUES ('<your company ID>', 'free');
```

| Ask | Expect |
| --- | --- |
| "List our latest orders." until it stops | A message that the monthly limit is reached |
| "Show my plan." | Still works, and shows the usage |
| "Upgrade us to Team." as an admin | A Stripe link. Pay with test card 4242 4242 4242 4242 |
| "Show my plan." again | Team, shortly after paying |

Afterwards, set the limit back to 500.

Screenshots: `claude.png` and `chatgpt.png`, showing the limit being reached and `get_my_plan` after the upgrade.

## Cost

As in step 19. Stripe's test mode is free.

## Reflection

What I learned: I learned that checkout and plan activation are separate steps.  
What was hard and how I got past it: The tricky part was knowing whether the delayed Stripe event took effect. The saved Team plan and the usage widget gave me a way to check.  
What I will learn next on my own: I want to measure how much imports and reports cost before setting live prices or usage limits.
