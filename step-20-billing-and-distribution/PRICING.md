# Pricing and Unit Economics — Stockroom Sales Assistant (`learn-mcp-step-20`)

> **Assumptions to confirm:** All cost figures, call mixes, and usage ratios below are initial engineering estimates based on published Cloudflare, Neon, and Stripe list pricing as of late 2026. Confirm actual cost per 1,000 tool calls from Workers observability, Neon compute billing, and Stripe reports on real customer traffic before locking in live production prices.

---

## 1. Plans

Stockroom is a **connector-native MCP app**: the customer brings their own Claude or ChatGPT subscription, so Stockroom pays **$0 for LLM inference tokens**. Pricing covers server compute, database storage/compute, embeddings, Durable Objects, background workflows, support, and business margin.

| Plan | Monthly price | Monthly tool-call limit | Included capabilities | Target customer |
| --- | --- | --- | --- | --- |
| **Free** (`free`) | **$0 / mo** | **500 calls / month** | All sales, order, draft, policy search, dashboard, and report tools on shared multi-tenant Postgres (RLS). | Evaluation, solo shop owners, directory reviewers. |
| **Team** (`team`) | **$29 / mo** | **5,000 calls / month** | Everything in Free plus 10x monthly call volume for daily sales teams, recurring reports, and bulk CSV imports. | Small distributors and retailers (3–15 staff). |
| **Business** (`business`) | **$99 / mo** | **25,000 calls / month** | Everything in Team plus 5x higher call headroom, heavy multi-year reporting/imports, and option for dedicated Neon database isolation (`HYPERDRIVE_ENTERPRISE`). | Growing distributors and multi-branch teams (15–50+ staff). |

- A company with no row in `company_plans` defaults to **Free** (`500` calls/month).
- `get_my_plan` and `upgrade_plan` remain callable even after the monthly limit is reached so admins can inspect usage or upgrade without being locked out.
- Costly background actions confirm their estimated share of the monthly limit before running (`bulk_import_orders`: ~10 calls per 50-row batch; multi-year `generate_sales_report`: ~25 calls per year).

---

## 2. Running Cost Model (Assumptions to Confirm)

### Fixed Platform Baseline (Shared Across All Tenants)
| Component | Assumed monthly cost | Notes / assumption to confirm |
| --- | --- | --- |
| Cloudflare Workers Paid plan | $5.00 | Includes 10M Worker requests, 1M DO requests, Queues & Workflows base allowances. |
| Neon Postgres (Launch / shared DB) | $19.00 – $35.00 | Scales to zero when idle; assume ~100–200 CU-hours/month for initial shared multi-tenant cohort. |
| Cloudflare D1 (`AUTH_DB`) & KV (`CACHE`) | ~$0.00 – $1.00 | Small auth tables and 60s-TTL settings cache stay well inside Workers Paid allowances. |
| Custom domain / DNS / observability | ~$1.00 – $5.00 | Cloudflare DNS included; Workers Logs/Traces within Paid quota at small scale. |
| **Estimated fixed baseline** | **~$25 – $46 / mo** | The estimate is covered by two paying Team customers or one Business customer after the modeled variable costs, before support, onboarding, and other business expenses. |

### Estimated Variable Cost per Active Company (at 100% of Plan Limit)

Assumed workload mix per 1,000 tool calls:
- ~75% read queries (Hyperdrive + Postgres + DO usage increment)
- ~15% write/draft calls (`UserState` DO SQLite + Postgres + audit insert)
- ~5% semantic search / policy embedding calls (Workers AI `@cf/baai/bge-m3`)
- ~5% background Queue batches or Workflow steps (imports, event delivery, sales reports)

| Cost item | Free (500 calls) | Team (5,000 calls) | Business (25,000 calls) | Assumption to confirm |
| --- | --- | --- | --- | --- |
| Workers + Durable Objects + Queues + Workflows | ~$0.01 | ~$0.05 | ~$0.25 | Well below $0.01 per 1,000 invocations/DO requests above Paid base allowance. |
| Workers AI (`bge-m3` query & policy embeddings) | ~$0.005 | ~$0.05 | ~$0.25 | ~1–2 embeddings per search/add call; confirm real neuron usage in dashboard. |
| Neon Postgres compute & storage share | ~$0.05 | ~$0.50 | ~$2.50 (shared) / ~$19.00 (dedicated DB) | Confirm actual CU-hours per 1,000 queries and whether Business includes a dedicated Neon project or sells it as an add-on. |
| Stripe payment processing (2.9% + $0.30) | $0.00 | $1.14 | $3.17 | Standard US card rate; international cards or FX add ~1–2%. |
| **Total variable cost (shared DB)** | **~$0.07** | **~$1.74** | **~$6.17** | — |
| **Total variable cost (dedicated Business DB)** | — | — | **~$22.67** | Applies only if a Business tenant is provisioned on a dedicated Neon DB. |

---

## 3. Gross Margin Summary (Assumptions to Confirm)

| Plan | Revenue | Variable cost (100% usage) | Gross profit / tenant | Gross margin |
| --- | --- | --- | --- | --- |
| **Free** | $0.00 | ~$0.07 | -$0.07 | Acquisition / trial cost (bounded by 500-call cap + per-user rate limits) |
| **Team** | $29.00 | ~$1.74 | ~$27.26 | **~94%** |
| **Business (shared DB)** | $99.00 | ~$6.17 | ~$92.83 | **~94%** |
| **Business (dedicated DB)** | $99.00 | ~$22.67 | ~$76.33 | **~77%** |

---

## 4. Assumptions to Confirm After Launch

1. **Average calls per active company per month:** Confirm whether 500 calls/month on Free is enough for genuine evaluation without cannibalizing Team upgrades, and whether 5,000 calls/month fits typical 5–15 person teams.
2. **Heavy background actions:** Measure real Neon CU-hours and Workflow step counts for 5-year sales reports and 500-row CSV imports; adjust `importBatchCallWeight` / `reportYearCallWeight` or meter background steps directly if they dominate compute cost.
3. **Dedicated enterprise database threshold:** Confirm whether dedicated Neon databases (`HYPERDRIVE_ENTERPRISE`) stay profitable at $99/mo or belong in a custom invoiced Enterprise tier ($249+/mo).
4. **International Stripe fees and VAT/sales tax:** Factor in cross-border card fees (+1.5%) and Stripe Tax if selling globally.
5. **Free-tier abuse:** Monitor sign-ups creating multiple Free companies; add email-domain or Cloudflare Turnstile/WAF limits if Free costs exceed budget.
