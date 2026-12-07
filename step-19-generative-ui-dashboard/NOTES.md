https://learn-mcp-step-19.learn-mcp-azeem-2.workers.dev/mcp

# Step 19 — Generative UI dashboard

**Status:** DEPLOYED on 4 December 2026 (production only). Tested in Claude and ChatGPT on 6 and 7 December 2026 (`claude.png`, `claude-customer-intent.png`, `chatgpt.png`, `chatgpt-customer-intent.png`).

## About this step

- **Personal explanation:** I built a dashboard where the model picks sections based on the question. The server fills those sections with the signed-in company's data, and one failed section can show its own error.
- **Done when:** Claude and ChatGPT agreed on the Q3 figures. The Harbor Market request produced an empty matching-orders table and still showed the customer chart.
- **Learning goal:** I wanted to learn when building a screen around a question makes the result easier to use.
- **Where generative UI worked well, and where a fixed screen would be better**: The Harbor Market question worked well as a dashboard because it needed both a filtered orders table and a customer chart. For entering an order or paging through recent orders, I'd use a fixed screen so the controls stay in the same place.

## How it works

The user asks a question, and the model picks one to four sections for the screen: key figures, a chart, an orders table or a saved report. The `show_dashboard` tool fills them from the signed-in company's data.

- If one section fails, it shows its own error and the others still appear.
- Changing the dates or the chart's grouping calls the tool again and tells the model what changed.
- All five widgets share the parts in `widgets/lib/`.

[`INTENTS.md`](INTENTS.md) lists ten questions and the screen each should produce.

## Set it up

As in step 18, with the new step's names. No new migrations. You can deploy production only and leave staging out, to save free-plan resources.

## Test results (3 December 2026, local)

| Check | Result |
| --- | --- |
| Typecheck, architecture check and config check | PASSED |
| `npm test` | PASSED, 215 tests, plus one test added afterwards that also passes |
| All widgets in a test browser: light, dark, narrow, and the dashboard's controls | PASSED |
| Planted bugs: another company's report is shown, one failed query breaks every section, figures ignore the dates, the tool accepts a company ID, the widget loses a filter, the eval accepts the wrong sections | PASSED, 6 of 6 caught (one only after the added test) |
| `npm audit`, and a dry run of both environments | PASSED |
| Two test people from two companies on the deployed server: an import (9 rows saved, 3 refused with reasons), a report with approval, and events. The other company couldn't see the import, approve the report or reuse a confirmation | PASSED, 4 December 2026 |
| Sign-in on the Workers Free plan | PASSED, but it can fail. Cloudflare allows about 10 ms of CPU per request, and this server's sign-in needs over 100 ms, so it sometimes refuses with error 1102 |
| Claude, 6 December 2026 | PASSED: "How did we do last quarter?" called `show_dashboard` and drew the dashboard for Q3 2026 (July to September): key figures (5,090.39 revenue, 60 orders, 1,036 units, 84.84 average order), revenue by month and revenue by product |
| ChatGPT, 6 December 2026, first try | BLOCKED: the plugin "Stockroom Step 19 Azeem" was created, but its sign-in never started. Chats reported no tools for it, its settings page said "Couldn't load plugin settings", and after an uninstall, "Install plugin" said "Couldn't load connector". On a later visit its app page said "No tools available for this app". It is left uninstalled |
| ChatGPT, 6 December 2026, second try | PASSED: a new plugin, "Stockroom Step 19 Azeem v2", with the same server URL, signed in as Test A (Test A's company) at once. "How did we do in Q3 2026? Show me the dashboard" called `show_dashboard`, which drew the Q3 2026 dashboard: revenue 5,090.39, 60 orders, 1,036 units, average order 84.84, 7 active customers, and monthly revenue for July to September. The figures match Claude's. The server was not changed between the two tries, so the first failure was in the ChatGPT plugin record |
| ChatGPT, the Harbor Market prompt | PASSED on 6 December 2026: "Check Harbor Market's orders this year, with our customer breakdown" called `show_dashboard` with a filtered table and a by-customer chart. Test A's company has no Harbor Market, so the table said "No orders match." and the chart showed seven customers (19,022.49 in total); ChatGPT did not swap in Harbor Foods (`chatgpt-customer-intent.png`) |
| The eval sets (30 tool prompts and 20 dashboard prompts), through Claude Code | PASSED on 8 December 2026 against the deployed server: tools 35 of 35 (choice 30 of 30, read-only calls 5 of 5) and dashboard 25 of 25 (choice 20 of 20, read-only calls 5 of 5, no tool errors), both above the 90% baseline; run with `npm run evals -- --via=claude-code` (`evals/claude-code.ts`): one fresh Claude Code session (`claude -p`, `claude-opus-5-5`, effort low) per prompt on the Claude plan, with no API key, signed in to the server as Test A and seeing only its tools. Only read-only tools could run, so any other tool the model chose was refused before it reached the server; the audit log afterwards showed only read-only calls (`evals/results.md`, `evals/dashboard-results.md`). An earlier run on 7 December by Claude Code subagents, all prompts in one context, scored the same |
| What the dashboard eval found | For "a dashboard for customer Harbor" (prompt 04), only the orders table can be filtered by customer. The KPIs and the chart came back for the whole company (19,022.49 across 232 orders), so they look like Harbor's figures but aren't. A product (prompt 07, Saffron) has the same gap. The eval still passes, because it checks the sections chosen, not the figures. FIXED on 7 December 2026: `show_dashboard` now takes a dashboard-wide `customer` and `product`, which filter the KPIs, the chart and the table alike, and the widget says "Showing only customer …". A new test checks Harbor's KPIs, chart, table and text, and Saffron's KPIs. `npm test` PASSED (217 tests) and production was redeployed |
| Claude, a second intent | PASSED on 7 December 2026: a Harbor customer view drew a chart by customer and Harbor's orders table (`claude-customer-intent.png`). The claude.ai connector still had the tool list from before the fix, so it did not use the new filter |
| `npm run evals` and `npm run evals:dashboard` through the Claude API (needs an API key), the rest of the manual pass | NOT RUN |

## Test in Claude and ChatGPT after deploying

Work through `evals/dashboard-manual-pass.md` in both clients. Start with these:

| Ask | Expect |
| --- | --- |
| "How did we do last quarter?" | Key figures and charts |
| "Check Harbor Market's orders this year, with our customer breakdown." | A customer chart and a filtered table |

Screenshots: `claude.png` and `chatgpt.png`, showing these two different dashboards.

## Cost

As in step 18.

## Reflection

What I learned: I learned that one question can need a chart and a table with different filters.  
What was hard and how I got past it: The hardest part was working out whether a failed connector meant the dashboard was broken. Reconnecting through a new plugin record worked with the same server URL.  
What I will learn next on my own: I want to try a few more sales questions and see how often the model picks the clearest layout.
