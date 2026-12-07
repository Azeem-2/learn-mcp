https://learn-mcp-step-17.learn-mcp-azeem-2.workers.dev/mcp

# Step 17 — Testing and observability

**Status:** DEPLOYED on 4 December 2026. Two manual-pass prompts tested in Claude and ChatGPT on 6 December 2026 (`claude.png`, `chatgpt.png`).

## About this step

- **Personal explanation:** I added automated checks, prompts that test which tool the model chooses, and structured logs. The architecture check also catches code that bypasses the normal database access path.
- **Done when:** The 196 local tests passed, deliberate failures were caught, and the connector-based eval passed. GitHub CI passed on 7 December 2026 (`ci-passing.png`). A real trace was found in Cloudflare on 8 December 2026 (`trace.png`). The evals passed through Claude Code on 8 December 2026, 35 of 35.
- **Learning goal:** I wanted to learn how to tell apart a code bug, a bad tool choice, and a problem that only appears in a live request.

## Where things are

| File | What it's for |
| --- | --- |
| [`TESTING.md`](TESTING.md) | What is tested, and where |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | Ten rules for the code's boundaries, enforced in CI by `scripts/check-architecture.sh` |
| [`OBSERVABILITY.md`](OBSERVABILITY.md) | Where to look when something breaks |
| [`evals/prompts.json`](evals/prompts.json) | 30 prompts with the expected tool |
| [`evals/manual-pass.md`](evals/manual-pass.md) | The same prompts with a column per client, and the results so far |
| [`evals/tool-review.md`](evals/tool-review.md) | Tools a model could confuse, with suggested wording changes |
| `.github/workflows/step-17.yml` | Tests and the architecture check, on every push that changes this step |

Every tool call writes one log line: tool, company, user ID, request ID, duration, result and error type. It never includes what the user typed.

## The architecture check fails when it should

With `import { Client } from "pg";` added to `src/tools/orders.ts` on purpose, `bash scripts/check-architecture.sh` printed this. The import was then removed:

```text
FAIL [Rule 1]: Only src/database.ts may import the 'pg' database driver.
src/tools/orders.ts:1:import { Client } from "pg";
Architecture check FAILED.
```

## Set it up

As in step 16, with the new step's names. No new migrations.

To run the evals after deploying, add these to `.dev.vars` and run `npm run evals` (through the Claude API, which costs a little), or `npm run evals -- --via=claude-code` (through Claude Code on a Claude plan, with no API key, so `ANTHROPIC_API_KEY` isn't needed):

- `ANTHROPIC_API_KEY`
- `STAGING_MCP_URL`: this step's `/mcp` URL
- `STAGING_TOKEN`: an access token. The [MCP Inspector](https://platform.claude.com/docs/en/agents-and-tools/mcp-connector#obtaining-an-access-token-for-testing) can get one

## Test results (3 December 2026, local)

| Check | Result |
| --- | --- |
| Typecheck and architecture check | PASSED |
| `npm test` | PASSED, 196 tests |
| Planted bugs: an extra field in the log, different request IDs in the log and the audit row, refused calls not logged, the eval accepts the wrong tool, the eval can run write tools | PASSED, 5 of 5 caught (one only after a test was strengthened) |
| `npm audit` and `wrangler deploy --dry-run` | PASSED |
| Two test people from two companies on the deployed server: an import (9 rows saved, 3 refused with reasons), a report with approval, and events. The other company couldn't see the import, approve the report or reuse a confirmation | PASSED, 4 December 2026 |
| Sign-in on the Workers Free plan | PASSED, but it can fail. Cloudflare allows about 10 ms of CPU per request, and this server's sign-in needs over 100 ms, so it sometimes refuses with error 1102 |
| Manual pass, prompts 01 and 27 only, on 6 December 2026 | PASSED in claude.ai and ChatGPT: `get_sales_summary` drew the revenue chart widget (January to June 2026, 9,127.89, 119 orders), and `list_my_companies` showed one company, Test A's company, as admin. ChatGPT's first try guessed snake_case parameter names and failed; the retry worked |
| The eval set (30 prompts), through Claude Code | PASSED on 8 December 2026, 35 of 35 (choice 30 of 30, read-only calls 5 of 5, no tool errors), against the deployed server; run with `npm run evals -- --via=claude-code` (`evals/claude-code.ts`): one fresh Claude Code session (`claude -p`, `claude-opus-5-5`, effort low) per prompt on the Claude plan, with no API key, signed in to the server as Test A and seeing only its tools. Only read-only tools could run, so any other tool the model chose was refused before it reached the server; the audit log afterwards showed only read-only calls (`evals/results.md`). An earlier run on 7 December by Claude Code subagents, all prompts in one context, also scored 35 of 35 |
| CI on GitHub (`.github/workflows/step-17.yml`) | PASSED on 7 December 2026, after the push of commit 7a312dd (`ci-passing.png`) |
| A real trace in Cloudflare (Workers & Pages → learn-mcp-step-17 → Observability → Traces) | PASSED on 8 December 2026: a `list_orders` call through the Step 17 connector showed up as trace `8f97bea0…` (2.82 s, 16 spans): the sign-in lookups in D1, the company's Postgres transaction through Hyperdrive, the rate-limit check in the user's Durable Object, then the `mcp.tool` span (273 ms) with `mcp.tool = "list_orders"`, `mcp.result = "ok"`, `tenant.org_id` and `request.id` (`trace.png`) |
| The other 28 manual-pass prompts, Claude Desktop, and `npm run evals` through the Claude API (needs an API key) | NOT RUN |

One logging test (`test/observability.test.ts`) failed once in a full run, and the cause wasn't found. It passed in every full run after that. If it fails in CI, read its message before running it again.

## Test in Claude and ChatGPT after deploying

Work through `evals/manual-pass.md` in claude.ai, Claude Desktop and ChatGPT. Then open **Workers & Pages → learn-mcp-step-17 → Observability** in Cloudflare and find one of those calls.

Screenshots: `claude.png` and `chatgpt.png`, showing passing CI, the eval results and the trace of a tool call.

## Cost

As in step 16, plus the Claude API for each eval run.

## Reflection

What I learned: I learned that checking the code and checking which tool the model picks answer different questions.  
What was hard and how I got past it: The hard part was making sure the checks could actually fail. Deliberately introducing a wrong answer and invalid log behavior helped prove they could.  
What I will learn next on my own: I want to trace one real failed request from its request ID to the matching audit entry.
