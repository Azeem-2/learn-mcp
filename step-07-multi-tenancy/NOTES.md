https://learn-mcp-step-07.translate-worker.workers.dev/mcp

# Step 07 — Multi-tenancy

**Status:** DEPLOYED on 4 December 2026. Tested in Claude and ChatGPT on 6 December 2026 (`claude.png`, `chatgpt.png`).

The design, the decision and the cross-tenant results are in [TENANCY.md](TENANCY.md).

## About this step

- **Personal explanation:** I moved company lookup and database routing into one place. Most companies use shared tables with row-level security, and an enterprise company can use its own database.
- **Done when:** The deployed checks used one company in each database setup. The company on the dedicated database got “Not found” when it tried to open the shared company's order.
- **Learning goal:** I wanted to learn how to serve different kinds of companies without putting database-routing logic in every tool.

## What changed from step 6

- `src/tenant.ts` resolves the company, user, role and tier once per request, and routes each company to its database.
- New tools: `list_my_companies`, `invite_member`, `remove_member`, `get_company_settings` and `update_company_settings`.
- `npm run db:migrate` now migrates every database listed in `.env`.

## Set it up

1. In Neon, create the branch `step-07` from `step-06` and a dev branch from it. Create a **separate** database for the enterprise company (a new Neon project is simplest). Deployed here, it is a second database, `stockroom_enterprise`, on the same branch, so the two share one Neon compute.
2. Copy `.dev.vars.example` to `.dev.vars` and `.env.example` to `.env`, and fill them in.
3. Run `npm run db:migrate`, then set the `stockroom_app` password in each database: `ALTER ROLE stockroom_app PASSWORD '<a long random password>';`

```bash
npx wrangler hyperdrive create learn-mcp-step-07 --connection-string="postgres://stockroom_app:...@<shared>/neondb" --caching-disabled
npx wrangler hyperdrive create learn-mcp-step-07-enterprise --connection-string="postgres://stockroom_app:...@<enterprise>/neondb" --caching-disabled
npx wrangler kv namespace create learn-mcp-step-07-cache
npx wrangler d1 create learn-mcp-step-07-auth
# Put the four ids in wrangler.jsonc.
npx wrangler d1 migrations apply AUTH_DB --remote
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
```

Sign in as two people, find their company IDs as in step 5, then:

```bash
npm run db:copy-demo -- <first company>
npm run db:set-tier -- <second company> HYPERDRIVE_ENTERPRISE
npm run db:copy-demo -- <second company> DATABASE_URL_ENTERPRISE
```

**Confirm which database a company used:** each Hyperdrive config shows its own queries in the Cloudflare dashboard.

## Test results (3 December 2026, local)

| Check | Result |
| --- | --- |
| Typecheck | PASSED |
| `npm test`: Workers runtime with two local Postgres databases (PGlite), one shared and one for the enterprise company | PASSED, 76 tests |
| Planted bugs: falling back to the shared database, a settings cache without the company, unverified invitees, removing the last admin, a spare invitation, a company setting that outlives its transaction, a demo copy without a company filter, and settings read without one | PASSED, 8 of 8 caught |
| `npm audit` and `wrangler deploy --dry-run` | PASSED |
| Two test people signed in to the deployed server and called its tools, one company in the shared database and one in its own. The second couldn't open the first's order | PASSED, 4 December 2026 |
| Claude | PASSED on 6 December 2026: signed in as Test A, it named Test A's company and the admin role, and listed only that company's latest five orders |
| ChatGPT | PASSED on 6 December 2026: the same answer through the Step 07 plugin (one company, admin, the same five orders) |
| Cross-company refusal in the chat apps | PASSED on 8 December 2026. Both companies number their orders from 1001, so every number Test A tries also exists in its own company. To test a real cross-company lookup, I added one order, 9001, to the other company (`demo`) only, with the owner connection. Signed in as Test A, Claude found no order 9001 (`claude-cross-company.png`), and ChatGPT called `get_order` with `orderId: 9001` and got "Order 9001 was not found" (`chatgpt-cross-company.png`). The server gave the same answer it gives for a number that doesn't exist, so it doesn't reveal that the order exists elsewhere |

An independent AI review found no way for a tool call to reach another company's business data. It did find eight defects, and all are fixed:

- a spare invitation let a removed admin back in
- the sign-in library's own member and role endpoints skipped the server's rules
- two operator scripts trusted row-level security, which Neon's owner role skips
- a failed company lookup wasn't handled
- settings depended on the KV cache
- moving a company to the enterprise tier could leave data behind
- very large totals failed
- some unusual dates and text gave a misleading error

## Known limits

- A settings change can take up to a minute to show everywhere, because KV may serve an old copy.
- Moving a company to the enterprise tier works only before it has orders in the shared database.
- PGlite runs one transaction at a time, so simultaneous transactions aren't tested.

## Test in Claude and ChatGPT after deploying

Use two people in different companies.

| Ask | Expect |
| --- | --- |
| "Show my latest orders." (both) | Each sees only their own company |
| "Open order <a number only the other company has>." | "Not found" |
| "Change our currency to PKR." | Works for an admin. A member gets "403 Forbidden" |
| "Which companies am I in?" | The list, and how to switch |
| As someone in two companies, reconnect and choose the other one | That company's data. Check that the company page doesn't repeat |

Screenshots: `claude.png` and `chatgpt.png`, showing each user's own data and a refused cross-company request.

## Cost

One Worker, one D1 database, one KV namespace, two Hyperdrive configs, one Neon branch and one extra Neon database, all on free plans.

## Reflection

What I learned: I learned that company isolation also applies to cache keys, invitations, and scripts.  
What was hard and how I got past it: The hard part was spotting places outside the normal tool path that could mix companies. The tests with deliberately broken versions helped pin them down.  
What I will learn next on my own: I want to learn how to move a company to a dedicated database and verify its data before switching over.
