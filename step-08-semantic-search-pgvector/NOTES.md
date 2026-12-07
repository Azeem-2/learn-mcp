https://learn-mcp-step-08.translate-worker.workers.dev/mcp

# Step 08 — Search by meaning

**Status:** DEPLOYED on 4 December 2026. Tested in Claude and ChatGPT on 6 and 7 December 2026 (`claude.png`, `chatgpt.png`, `chatgpt-policy.png`).

## About this step

- **Personal explanation:** I added search by meaning for company policies. The app compares the question with saved policy passages, cites good matches, and says when it can't find a close enough answer.
- **Done when:** The same discount question returned 15% for one company and 5% for the other. An uncovered public-holidays question was declined, and the saved-embedding checks passed.
- **Learning goal:** I wanted to learn how meaning-based search works and when it should stop short of giving an answer.
- **Project defence link** (end of a milestone):

## How it works

- Each policy rule is one row in `policy_passages`, with its document, line and a list of 1,024 numbers (an embedding) that stands for its meaning. Product descriptions have one too.
- A search turns the question into an embedding with the same model (`bge-m3` on Workers AI) and returns the three nearest rules in the caller's company.
- If nothing is at least 0.53 similar, `search_sales_policy` returns `abstained: true` and tells the model to say the policies don't cover it.
- Row-level security and the company in every key protect the new tables, like the others. Each tenant's database gets the same migration.

## How the threshold was chosen

I measured 28 questions with the `bge-m3` model running on this PC: the 12 in `evals/retrieval.json`, and 16 more that aren't in the set. The right rule scored at least 0.548, and questions the policies don't cover scored at most 0.509. 0.53 sits between them. The set is small, so check the threshold again with your own policies.

| Measure (12 questions) | Result |
| --- | --- |
| Right rule in the top three | 10 of 10 |
| Abstained when the policies don't cover it | 2 of 2 |

Search by words also found all three product codes (`SAF-001`, `OLV-500`, `TEA-250`), and so did search by meaning. Adding search by words isn't worth it until a question shows otherwise.

`npm run eval:retrieval:test` replays recorded embeddings from `evals/embeddings.json`, so CI needs no network. After changing a policy or question, run `npm run eval:retrieval` with your own Workers AI token to record new ones. The current recording came from the local model, so run it once against Workers AI to confirm the numbers.

## The vector index

PGlite's query plan chose the HNSW index for a company with 2,000 rules and an exact search for one with 5. Both found three results. With iterative scan on, the index keeps looking until it has enough rows of the caller's company. The index starts to matter at tens of thousands of rules.

Storage is about 4 KB for each embedding, plus the index, so roughly 8 to 10 MB for a thousand rules. Embedding a thousand short rules uses about 30,000 tokens, which costs less than a cent. Check Cloudflare's current Workers AI prices.

## Set it up

As in step 7, with the new step's names. Also create a Cloudflare API token that may only run Workers AI, and put it in `.env`. Then:

```bash
npm run db:migrate
npm run embed -- <first company> standard
npm run embed -- <second company> strict DATABASE_URL_ENTERPRISE
```

## Test results (3 December 2026, local)

| Check | Result |
| --- | --- |
| Typecheck | PASSED |
| `npm test`: Workers runtime with Postgres and pgvector (PGlite) | PASSED, 85 tests |
| `npm run eval:retrieval:test` | PASSED, 10 of 10 found and 2 of 2 abstained |
| GitHub Actions workflow (`.github/workflows/step-08.yml`) | PASSED on 7 December 2026, on GitHub after the push of commit 7a312dd |
| `npm audit` and `wrangler deploy --dry-run` | PASSED |
| Two test people signed in to the deployed server and called its tools. The same discount question cited 15% in one company and 5% in the other, and a question the policies don't cover got no answer | PASSED, 4 December 2026 |
| Claude | PASSED on 6 December 2026: "How much discount can I give without asking anyone?" was answered as up to 15% with citations (discounts, lines 1, 2 and 4). The public-holidays question was declined because no policy covers it |
| ChatGPT | PASSED on 6 December 2026: "something for a spicy curry" found Chilli powder 200 g by meaning, citing the product catalog (product 4). The public-holidays question was declined because no passage matched |
| ChatGPT, a cited policy answer | PASSED on 7 December 2026: "What discount do we give on bulk orders?" answered up to 15% without approval, above 15% with the sales director's written approval, and free delivery from 50 cases, citing `discounts` lines 1, 2 and 3 (`chatgpt-policy.png`) |

## Test in Claude and ChatGPT after deploying

Use two people in the two companies above.

| Ask | Expect |
| --- | --- |
| "How much discount can I give without asking anyone?" (both) | 15% in one company, 5% in the other, each with its document and line |
| "How many holidays do staff get?" | "The policies don't cover this" |
| "Find me something for a spicy curry." | Products chosen by description |
| "Save a returns policy: ..." as a member | "403 Forbidden" |

Screenshots: `claude.png` and `chatgpt.png`, each showing a cited policy answer and an abstention.

## Prepare your defence

Follow one search through the code: `src/tools/knowledge.ts`, then `src/embeddings.ts`, `src/policies.ts` and the policy in `db/migrations/0007_semantic_search.sql`.

Questions to practise: Why must the question and the rules use the same model? What happens just below the threshold? What stops one company's search returning another's rule, and which test proves it? What would you change if a customer searched by product code?

## Cost

One Worker, one D1 database, one KV namespace, two Hyperdrive configs and one Neon branch, all on free plans. Workers AI has a free daily allowance.

## Reflection

What I learned: I learned that a confident-looking search result still needs a cutoff and a source.  
What was hard and how I got past it: The tricky part was picking the cutoff. Comparing scores for covered and uncovered questions gave me a starting point of 0.53.  
What I will learn next on my own: I want to test a larger set of real questions and compare meaning search with exact SKU search.
