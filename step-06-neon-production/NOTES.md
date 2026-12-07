https://learn-mcp-step-06.translate-worker.workers.dev/mcp

# Step 06 — Neon in production

**Status:** DEPLOYED on 4 December 2026. Tested in Claude and ChatGPT on 6 and 7 December 2026 (`claude.png`, `claude-create-order.png`, `chatgpt.png`, `chatgpt-create-order.png`, `chatgpt-paging.png`, `chatgpt-paging-2.png`).

## About this step

- **Personal explanation:** I put Hyperdrive in front of Neon and gave the Worker a limited database role. The app sets the company for one transaction, and Postgres applies row-level security to its reads and writes.
- **Done when:** Two companies couldn't open each other's orders. ChatGPT also created order #1245 and found it in the order list.
- **Learning goal:** I wanted to learn how to share database connections safely and save a whole order in one transaction.

## What changed from step 5

- **Two database roles.** The owner runs migrations. The server signs in as `stockroom_app`, which can read the sales tables and add orders, and nothing else. It is created in `db/migrations/0005_row_level_security.sql`, because a role made in the Neon console can skip row-level security.
- **Row-level security** on every business table. The database itself hides and refuses other companies' rows.
- **`forTenant`** in `src/database.ts` sets the company for one transaction. Every tool gets its database access only through it.
- **Hyperdrive** keeps connections to Neon open and shares them between requests. The company setting ends with each transaction, so the next user of a shared connection starts with none and sees nothing.
- **New tools:** `list_orders`, `get_order`, `list_catalog`, `get_sales_summary` and `create_order`.

**Why Hyperdrive's query cache must be off:** it recognises a query by its text and values. It doesn't know which company was set, so it could hand one company another's saved answer.

`create_order` saves the order and its lines in one transaction. A wrong product leaves nothing behind.

## Which check catches which bug

I planted each bug, ran `test/isolation.test.ts`, and removed it.

| Planted bug | Caught by |
| --- | --- |
| A policy with `WITH CHECK (true)` | The table check: a row could be written into another company |
| A query outside `forTenant` | The tool check: the tools returned nothing, because no company was set |
| `list_orders` without its `org_id` filter | **Not** by the normal tool check, because the policies still hid the other company's rows. The query check caught it: it runs the same tools as a role that skips the policies and compares the answers |

## Set it up

1. In Neon, create the branch `step-06` from `step-05`, then a dev branch from it.
2. Copy `.dev.vars.example` to `.dev.vars` and `.env.example` to `.env`, and fill them in.
3. Run `npm run db:migrate` (it uses `DATABASE_URL` from `.env`) on the dev branch, then on `step-06`.
4. On each branch, set the server role's password in Neon's SQL editor: `ALTER ROLE stockroom_app PASSWORD '<a long random password>';`

```bash
# Use the stockroom_app role and the direct (not pooled) host of the step-06 branch.
npx wrangler hyperdrive create learn-mcp-step-06 --connection-string="postgres://stockroom_app:...@..." --caching-disabled
npx wrangler d1 create learn-mcp-step-06-auth
# Put both ids in wrangler.jsonc.
npx wrangler d1 migrations apply AUTH_DB --remote
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
```

Sign in once, then copy the demo sales into your company as in step 5.

**Confirm that requests use Hyperdrive:** the Worker has no other connection string, and the config's Metrics tab in the Cloudflare dashboard shows its queries.

## Test results (3 December 2026, local)

| Check | Result |
| --- | --- |
| Typecheck | PASSED |
| `npm test`: Workers runtime with a real Postgres 19 (PGlite) | PASSED, 63 tests |
| The three planted bugs | PASSED, 3 of 3 caught |
| `npm audit` | PASSED, 0 vulnerabilities |
| `wrangler deploy --dry-run` | PASSED |
| Live run: `wrangler dev`, the local Hyperdrive binding, browser sign-in and the MCP Inspector | PASSED |
| Two test people signed in to the deployed server and called its tools, through Hyperdrive to Neon. One company couldn't open the other's order | PASSED, 4 December 2026 |
| Claude | PASSED on 6 December 2026: the latest five orders, then the next five (paging with a cursor), as Test A. Creating an order was tried later, see the next row |
| Claude, creating an order | PASSED on 7 December 2026: Claude created order #1246 for Harbor Foods (1 Basmati rice 5 kg, 14.50) with `create_order` (`claude-create-order.png`) |
| ChatGPT, paging | PASSED on 7 December 2026: `list_orders` with a limit of 5, then the next page with the cursor it returned (`2026-11-29:1240`), which gave the next five and a new cursor (`chatgpt-paging.png`, `chatgpt-paging-2.png`) |
| ChatGPT | PASSED on 6 December 2026: units and revenue per product for March to August 2026 (10 products, 10,146.97 in total), answered from the Step 06 server. Creating an order was tried later, see the next row |
| ChatGPT, creating an order | PASSED on 6 December 2026: "Create an order for Harbor Foods: 2 of Basmati rice 5 kg" called `create_order` after an "Allow once" prompt and saved order #1245 (29.00); `list_orders` then showed it at the top of the latest five (`chatgpt-create-order.png`) |

The Step 07 security review found defects in code this step shares. They are fixed here too: a spare invitation could let a removed person back in, the sign-in library's own member and role endpoints skipped the server's rules, and the demo-data script trusted row-level security, which Neon's owner role skips. Totals over 2 billion units no longer fail, and the server's database role has time limits.

## Known limits

- PGlite runs one transaction at a time. The lock that numbers simultaneous orders is therefore not proven under real concurrency.
- A repeated `create_order` call makes a second order. The tool tells the model to check `list_orders` first when a result is unclear.

## Test in Claude and ChatGPT after deploying

| Ask | Expect |
| --- | --- |
| "Show my latest five orders, then the next five." | Two different pages |
| "How much did we sell per product between March and August 2026?" | A summary with a total |
| "Order 3 olive oil for Bayview Mart." | The app looks up the IDs, asks to confirm, and creates the order |
| "Open order 999999." | "Not found" |

Screenshots: `claude.png` and `chatgpt.png`, showing paging and a created order.

## Cost

One Worker, one D1 database, one Hyperdrive config and one Neon branch, all on free plans.

## Reflection

What I learned: I learned that a normal tool test can pass because the database catches a missing filter.  
What was hard and how I got past it: The harder part was checking both layers of isolation. The separate query test exposed the missing filter even though the regular tool test passed.  
What I will learn next on my own: I want to practice checking what happens when a transaction fails halfway through saving an order.
