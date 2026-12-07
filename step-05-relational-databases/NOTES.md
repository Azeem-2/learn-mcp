https://learn-mcp-step-05.translate-worker.workers.dev/mcp

# Step 05 — Relational databases

**Status:** DEPLOYED on 4 December 2026. Tested in Claude and ChatGPT on 6 December 2026 (`claude.png`, `claude-revenue.png`, `chatgpt.png`, `chatgpt-quiet-customers.png`, `chatgpt-schema.png`, `chatgpt-schema-2.png`).

## About this step

- **Personal explanation:** I moved the sales spreadsheet into five related Postgres tables. The tools run predefined queries for the signed-in company, and order items keep the price from the day they were sold.
- **Done when:** The migrations ran on a fresh Neon branch, and the chat demos returned monthly revenue, top products, and customers who had gone quiet.
- **Learning goal:** I wanted to learn how to turn a messy spreadsheet into tables I could trust for reporting.

## From a spreadsheet to 3NF

The start is `staging.flat_sales` (`db/migrations/0001`): one row per order line, with the customer and product typed again on every row.

| Form | Rule | What broke it | Fix |
| --- | --- | --- | --- |
| 1NF (`0002`) | Each cell holds one value | `product_name`, `category`, `quantity` and `unit_price` held lists in two rows | One row per product |
| 2NF (`0003`) | Every column depends on the whole key (order and product) | The date and customer depend only on the order, the category and catalog price only on the product | `orders`, `products` and `order_items` |
| 3NF (`0004`) | No column depends on another non-key column | In `orders`, name and city depend on the customer's email. In `products`, the category repeats | `customers` and `categories` |

**A copy on purpose:** `order_items.unit_price` keeps the price at the time of sale. Oils rose 10% in June, and older orders still show the old price.

**Anomalies in the spreadsheet,** which `compare_designs` shows:

- **Update:** Harbor Foods moved, but only some rows were corrected, so it has two cities.
- **Insert:** a new product can't be recorded until someone buys it.
- **Delete:** deleting order 1243 also deletes the only record of "Saffron 1 g".

Where rows disagreed, the latest order won.

```mermaid
erDiagram
  customers ||--o{ orders : places
  orders ||--|{ order_items : contains
  products ||--o{ order_items : "is sold in"
  categories ||--o{ products : groups
  customers { text org_id PK
    int customer_id PK
    text name
    text email
    text city }
  orders { text org_id PK
    int order_id PK
    date order_date
    int customer_id FK }
  order_items { text org_id PK
    int order_id PK
    int product_id PK
    int quantity
    numeric unit_price }
  products { text org_id PK
    int product_id PK
    text name
    numeric price
    int category_id FK }
  categories { text org_id PK
    int category_id PK
    text name }
```

`org_id` is in every primary, unique and foreign key, so a row can't point at another company's row.

## The server

- `src/questions.ts` holds every query. The model picks a question by name and never sends SQL. `$1` is always the company from the verified token.
- `src/database.ts` opens one connection per tool call with `pg`, the driver Neon recommends with Hyperdrive (step 6).
- `scripts/migrate.ts` applies each file in `db/migrations` once, in order, and records it in `schema_migrations`.
- The notes tools, resources and prompt from steps 2 to 4 are gone, as this step asks. Sign-in is unchanged.

## Set it up

1. In Neon, create a project, a branch named `step-05`, and a dev branch from it.
2. Copy `.dev.vars.example` to `.dev.vars` and fill it in with the **dev** branch's connection string.

```bash
npm run db:migrate                                   # the branch named in .dev.vars
npx wrangler d1 create learn-mcp-step-05-auth        # put the id in wrangler.jsonc
npx wrangler d1 migrations apply AUTH_DB --remote
npx wrangler secret put BETTER_AUTH_SECRET
npx wrangler secret put DATABASE_URL                 # the step-05 branch, after migrating it too
npm run deploy
```

To copy the demo sales into your own company, sign in once from an AI app, find your company ID, then copy:

```bash
npx wrangler d1 execute AUTH_DB --remote --command "SELECT organizationId, email FROM member JOIN user ON user.id = userId"
npm run db:copy-demo -- <your company ID>
```

## Test results (3 December 2026, local)

| Check | Result |
| --- | --- |
| Typecheck | PASSED |
| `npm test`: Workers runtime with a real Postgres 19 (PGlite) built by the same migrations | PASSED, 41 tests |
| `npm audit` | PASSED, 0 vulnerabilities |
| `wrangler deploy --dry-run` | PASSED |
| Live run: `wrangler dev`, the scripts above, browser sign-in and the MCP Inspector | PASSED |
| Deliberately broken versions caught by the tests | PASSED, 2 of 2 |
| Migrations on a fresh Neon branch | PASSED, 4 December 2026 |
| Two test people signed in to the deployed server and called its tools | PASSED, 4 December 2026 |
| Claude (claude.ai, custom connector "Stockroom Step 05 Azeem", OAuth sign-in as test person A, Test A's company): explained the five tables, keyed by `org_id`, and showed twelve months of revenue, December 2025 to November 2026 | PASSED on 6 December 2026, `claude.png`, `claude-revenue.png` |
| ChatGPT (Plugins, custom MCP server "Stockroom Step 05 Azeem", same test person): one table of best-selling products and one of customers who have gone quiet | PASSED on 6 December 2026, `chatgpt.png`, `chatgpt-quiet-customers.png` |
| ChatGPT, the schema | PASSED on 7 December 2026: "Explain our sales database schema" called `describe_schema` and described 6 tables (5 normalized sales tables and 1 staging table) and how they link (`chatgpt-schema.png`, `chatgpt-schema-2.png`) |

The Step 07 security review found defects in code this step shares. They are fixed here too: a spare invitation could let a removed person back in, the sign-in library's own member and role endpoints skipped the server's rules, and a failed membership check wasn't handled. Totals over 2 billion units no longer fail.

## Known limits

- The Worker connects as the database owner until step 6 adds a limited role and row-level security.
- PGlite runs one transaction at a time, so these tests can't show problems between simultaneous transactions.

## Test in Claude and ChatGPT after deploying

| Ask | Expect |
| --- | --- |
| "Explain how our sales database is organized." | `describe_schema`: tables and keys |
| "How did revenue change month by month?" | Twelve months |
| "Which products sell best?" and "Which customers have gone quiet?" | One table each |
| "Why did the old spreadsheet give Harbor Foods two different cities?" | `compare_designs`: Karachi and Hyderabad |

Screenshots: `claude.png` and `chatgpt.png`.

## Cost

One Worker, one D1 database and one Neon branch, all on free plans.

## Reflection

What I learned: I learned why repeating customer details on every order causes problems.  
What was hard and how I got past it: The part I had to think through was which values should stay on an order line. Keeping the sale price there made sense once I compared old orders with today's prices.  
What I will learn next on my own: I want to try checking report totals against the original spreadsheet before and after a migration.
