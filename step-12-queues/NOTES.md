https://learn-mcp-step-12.learn-mcp-azeem.workers.dev/mcp

# Step 12 — Background imports with Queues

**Status:** DEPLOYED on 4 December 2026. Tested in Claude and ChatGPT on 6 December 2026 (`claude.png`, `chatgpt.png`).

## For you to write

- **Personal explanation:** I added CSV imports that run in the background. The tool returns an import ID, and the queue processes batches with a unique key for each row so a retry doesn't create duplicates.
- **Done when:** The live sample finished with nine orders and three rejected rows, each with a reason. A second company couldn't see the import.
- **Learning goal:** I wanted to learn how to handle a file that takes longer than one tool call can reasonably wait.
- **Reflection**, three lines at the very end of this file: what I learned, what was hard and how I got past it, what I will learn next on my own.

## How it works

1. `bulk_import_orders` checks the CSV, records the import in Neon, sends messages of 50 rows to the queue and returns an import ID.
2. The queue's consumer is the same Worker. For each message it checks again that the person who started the import is still an admin. If not, the import stops and `get_import_status` says why.
3. Good rows become orders. Bad rows are recorded with a reason and don't stop the others.
4. A database error retries the message. After three retries it moves to the dead-letter queue, which marks its rows as failed so the import can finish.

Queues can deliver a message twice. A row is skipped if it's already recorded, and each order carries an ID made from the import and the row, so it can't be saved twice.

**When clients support file uploads:** `bulk_import_orders` would take a file reference instead of text. The file would go straight to R2 without passing through the model, and the consumer would read it in parts. The size limit could then be much higher.

## Set it up

As in step 11, with the new step's names. Run `0010_imports.sql`, and create both queues before the first deploy:

```bash
npx wrangler queues create learn-mcp-step-12-order-imports
npx wrangler queues create learn-mcp-step-12-order-imports-dlq
```

## Test results (3 December 2026, local)

| Check | Result |
| --- | --- |
| Typecheck | PASSED |
| `npm test`, with a simulated queue | PASSED, 119 tests |
| Planted bugs: a demoted admin's import continues, a colleague reads the status, database errors aren't retried, rows are saved twice | PASSED, 4 of 4 caught |
| `npm audit` and `wrangler deploy --dry-run` | PASSED |
| Two test people signed in to the deployed server, from two companies. `samples/orders.csv` went through the real queue: 9 rows saved, 3 refused with reasons. The other company couldn't see the import | PASSED, 4 December 2026 |
| Claude | PASSED on 6 December 2026: the 12 rows of `samples/orders.csv` were imported as Test A (an admin). The import finished with 9 rows done and 3 failed: customer 999 not found, quantity 0, and 30 February. The import ran once only |
| ChatGPT | PASSED on 6 December 2026: the status of the same import (9 done, 3 failed, with the same reasons), without starting a new one. ChatGPT's first call sent `import_id` instead of `importId`, was refused by the input schema, and was reported as "not available"; the retry used the right name. The same thing probably explains the first failed `view_draft` call in step 11 |
| The same import as a member who isn't an admin | NOT RUN in the chat apps |

## Known limits

- 500 rows and 50,000 characters per import, because the text passes through the model.
- The admin check runs once per message. Someone removed while 50 rows are being saved still finishes those 50.
- Orders saved before an import is refused stay saved.

## Test in Claude and ChatGPT after deploying

| Ask | Expect |
| --- | --- |
| "Import these orders" with the text of `samples/orders.csv` | An import ID at once |
| "How is the import going?" | 9 rows done and 3 failed, each with a reason |
| The same import as someone who isn't an admin | Refused |

Screenshots: `claude.png` and `chatgpt.png`, showing an import being started and its status with the failed rows.

## Cost

As in step 11. Queues are on the Workers free plan, with a daily limit on operations.

## Reflection

What I learned: I learned that some rows can fail without wasting the rest of the file.  
What was hard and how I got past it: The tricky part was getting a reliable status lookup. ChatGPT sent `import_id` first, and the retry worked with the schema's `importId` field.  
What I will learn next on my own: I want to try a multi-batch import that reaches the dead-letter queue and see what status the user gets.
