https://learn-mcp-step-18.learn-mcp-azeem-2.workers.dev/mcp

# Step 18 — Deploy and test

**Status:** DEPLOYED on 4 December 2026 (production only). Part of the test plan run in Claude and ChatGPT on 6 December 2026 (`claude.png`, `chatgpt.png`).

## About this step

- **Personal explanation:** I set up separate staging and production resources and a release flow with an isolation check and human approval. The database migrations are meant to work while old and new code overlap.
- **Done when:** Both environments deployed and production health passed. On 7 December 2026 the staging isolation check also passed against the deployed staging server.
- **Learning goal:** I wanted to learn how to release changes without giving staging access to production data or breaking the old version.
- **Custom domain:** The workers.dev URL already let me deploy and test the connector in both chat apps, so I used it for the bootcamp.
- **Project defence link** (end of a milestone):

## How a release works

1. Every push runs the tests.
2. A push to `main` deploys to staging. There, CI checks that two companies can't see each other's data, then runs the evals.
3. If both pass, a person approves the production deploy.

Staging and production share nothing: each has its own Worker, databases, cache and queues. `scripts/check-config.ts` stops a deploy if they share something or if a placeholder is left.

| File | What it's for |
| --- | --- |
| [`RELEASE.md`](RELEASE.md) | Release checklist, and how to practise a rollback |
| [`TESTPLAN.md`](TESTPLAN.md) | Every tool and widget to try in each client |
| `.github/workflows/step-18.yml` | The release steps above |

## Set it up

Create these for **staging** and again for **production**, then replace the placeholders in `wrangler.jsonc`:

1. One D1 database, one KV namespace, one Neon branch with its enterprise database, two Hyperdrive configs with caching off, and the four queues named in `wrangler.jsonc`.
2. The secrets `BETTER_AUTH_SECRET` and `REQUEST_STATE_SECRET`, different in each environment.
3. Run `npm run migrate:staging` and `npm run deploy:staging`. Do the same for production.

To let CI deploy, follow the comment at the top of `step-18.yml`. Until then it only runs the tests.

**Access tokens last one hour.** CI needs two fresh ones just before each release.

## Test results (3 December 2026, local)

| Check | Result |
| --- | --- |
| Typecheck, architecture check and config check | PASSED |
| `npm test` | PASSED, 208 tests |
| Planted bugs: environments share a resource, placeholders are deployed, empty lists count as isolated, shared members go unnoticed, `/health` shows a setting, a worse eval result passes | PASSED, 6 of 6 caught |
| `npm audit`, and a dry run of both environments | PASSED |
| Two test people from two companies on the deployed server: an import (9 rows saved, 3 refused with reasons), a report with approval, and events. The other company couldn't see the import, approve the report or reuse a confirmation | PASSED, 4 December 2026 |
| Sign-in on the Workers Free plan | FAILED at times on 4 December 2026, then worked again. Cloudflare allows about 10 ms of CPU per request, and this server's sign-in needs over 100 ms, so it sometimes refuses with error 1102 |
| Production deploy | PASSED, 4 December 2026. It went out without staging, because the free plan has no Hyperdrive connections left for it |
| Staging deploy (6 December 2026) | PASSED. `learn-mcp-step-18-staging.learn-mcp-azeem-3.workers.dev`, on a separate Cloudflare account and its own Neon branch `step-18-staging` |
| `npm run test:staging` | PASSED on 7 December 2026: "Staging cross-tenant isolation check PASSED across all read-only tools, drafts, skills, events, tasks, and audit rows", with Test A's and Test B's companies on staging (tokens from the real sign-in flow). Three fixes were needed. The saved staging URL and tokens were placeholders, so real ones were added to `.dev.vars`. The check read each skill's name from the wrong field, so it never saw the company playbook; it now reads `frontmatter.name`. And the Workers Free plan allows about 10 ms of CPU per request while this server uses 20 to 60 ms, so Cloudflare refuses some requests with HTTP 503 (error 1102); the check now retries those, except a call that adds to a draft. On 6 December, and again after several runs in a row on 7 December, Cloudflare refused every request; redeploying the same code ended that |
| `GET /health` on production, 6 December 2026 | PASSED: HTTP 200, `{"status":"ok","version":"1.0.0"}` |
| `TESTPLAN.md` setup checks and widget 1 (`orders-table`) in claude.ai and ChatGPT, 6 December 2026 | PASSED: sign-in, company picker (Test A's company) and tools loaded in both. "Show our recent orders in a table" called `list_orders` and drew the orders-table widget with the latest 10 orders (1253 to 1235) and a next page |
| CI on GitHub (`.github/workflows/step-18.yml`), the typecheck, architecture and tests job | PASSED on 7 December 2026, after the push of commit 7a312dd (`ci-passing.png`). Its staging and production deploy jobs were skipped, because they run only when the repository variable `STEP_18_DEPLOY` is `true`, and it isn't set (deploys are run by hand with `npm run deploy`) |
| Practice rollback on staging (`RELEASE.md` section 7) | PASSED on 8 December 2026. Staging ran version `e92f1229` and `/health` reported `1.0.0`. A temporary build reporting `1.0.1-rc.1` was uploaded (`b2616326`) and deployed at 100%, and `/health` reported `1.0.1-rc.1`. `wrangler rollback --env staging` went back to `e92f1229`, `/health` reported `1.0.0` again, and `npm run test:staging` PASSED afterwards. The version bump was never committed |
| The eval set (30 prompts) on staging, through Claude Code | PASSED on 8 December 2026, 35 of 35 (choice 30 of 30, read-only calls 5 of 5, no tool errors), above the 90% baseline in `evals/baseline.json`; run with `npm run evals -- --via=claude-code` (`evals/claude-code.ts`): one fresh Claude Code session (`claude -p`, `claude-opus-5-5`, effort low) per prompt on the Claude plan, with no API key, signed in to the server as Test A and seeing only its tools. Only read-only tools could run, so any other tool the model chose was refused before it reached the server; the audit log afterwards showed only read-only calls (`evals/results.md`) |
| The rest of `TESTPLAN.md`, Claude Desktop, and `npm run evals` through the Claude API (needs an API key) | NOT RUN |

Two tests were changed after that full run, because they would have failed once the placeholders were replaced. Their file passes.

## Test in Claude and ChatGPT after deploying

Work through `TESTPLAN.md` against production.

Screenshots: `claude.png` and `chatgpt.png`, showing production passing the test plan.

## Prepare your defence

Follow one release through the code: `.github/workflows/step-18.yml`, `scripts/check-config.ts`, then `compareTenantSnapshots` in `scripts/staging-isolation.ts`.

Questions to practise: Why do migrations run before the new code? What can't a rollback undo? Why must the isolation check fail when both companies have no data? Why does a person approve production?

## Cost

Two of everything in step 17 except the timer, which only production has. The free plan allows 10 Hyperdrive configs and 10 D1 databases for the whole account.

## Reflection

What I learned: I learned that two empty test accounts don't prove their data is isolated.  
What was hard and how I got past it: The hardest part was getting staging running with limited resources. A separate account and Neon branch let it deploy, but the CPU limit still blocked the test.  
What I will learn next on my own: I want to run the complete staging check and practice a rollback before relying on the release process.
