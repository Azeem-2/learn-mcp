https://learn-mcp-step-14.learn-mcp-azeem.workers.dev/mcp

# Step 14 — Long-running work with MCP Tasks

**Status:** DEPLOYED on 4 December 2026. Tested in Claude and ChatGPT on 6 and 7 December 2026 (`claude.png`, `claude-finished.png`, `chatgpt.png`, `chatgpt-finished.png`).

## About this step

- **Personal explanation:** I added MCP Tasks for clients that support them and kept the regular run ID and status tool as a fallback. A longer report can pause for confirmation, and the user can cancel it.
- **Done when:** The report widget showed the 2026 run go from waiting to published. A separate five-year request stopped for confirmation and showed cancelled when the answer was no. The live chat didn't confirm whether it used the Tasks protocol.
- **Learning goal:** I wanted to learn how to show progress and ask for input when a chat request starts a long job.

## How it works

`generate_sales_report` starts the Workflow from step 13. A client that supports Tasks gets a task back, and follows it with `tasks/get`, `tasks/update` and `tasks/cancel`. Other clients get a run ID and use `get_report_status`.

- **One ID.** The task, the row in `reports` and the Workflow run share the same ID.
- **Only the starter can use a task.** A colleague, or someone in another company, gets the same "not found" as for a task that doesn't exist.
- **Big reports ask first.** For two to five years, the Workflow counts the orders, moves the task to `input_required` and waits up to a day for the answer. It then checks that the person is still a member. If not, the task is cancelled.
- **Cancelling** marks the report as cancelled and stops the Workflow. A finished report stays finished.

The `TaskStatus` widget shows the progress and then the report.

## Set it up

As in step 13, with the new step's names. Run `0012_report_tasks.sql`. If you already have 10 D1 databases, read `docs/costs-and-cleanup.md` in the repo first: this step's sign-in database may be one too many.

## Test results (3 December 2026, local)

| Check | Result |
| --- | --- |
| Typecheck | PASSED |
| `npm test`, with task replies checked against the official `ext-tasks` package | PASSED, 144 tests |
| Planted bugs: a colleague opens a task, a removed member's task continues, cancelling doesn't stop the run, a task for a client that didn't ask | PASSED, 4 of 4 caught |
| The widget in headless Chrome: running, finished, dark and narrow | PASSED |
| `npm audit` and `wrangler deploy --dry-run` | PASSED |
| Two test people signed in to the deployed server, from two companies. The deployed Workflow made, approved and published a report through the ordinary tools | PASSED, 4 December 2026 |
| Claude | PASSED on 6 December 2026: "generate the 2026 sales report" called `generate_sales_report` and returned run `8f9c67be-…`. The progress widget showed "Waiting for admin approval" with 231 orders, 3,683 units and 18,993.49. It was not approved. The chat did not show whether Claude used the MCP Tasks protocol or the ordinary tool call |
| Claude, a report finishing | PASSED on 7 December 2026: `generate_sales_report` for 2025 returned run `5c693b82-…`. Claude said this client doesn't support MCP Tasks, so it followed the run with `get_report_status`, approved it with `approve_report` as the admin, and the widget showed it "Published" (21 orders, 414 units, 2,024.90) (`claude-finished.png`) |
| ChatGPT | PASSED on 6 December 2026: `get_report_status` for the same run showed the same widget, "Waiting for admin approval". As in steps 11 and 12, the first call was reported as unavailable and the retry worked |
| ChatGPT, approving as an admin | PASSED on 6 December 2026: after an "Allow once" prompt, run `8f9c67be-…` was approved, and the progress widget showed it "Published" (231 orders, 3,683 units, 18,993.49) (`chatgpt-finished.png`) |
| ChatGPT, the 2022 to 2026 confirmation and cancelling | PASSED on 6 December 2026: "Generate the sales report for 2022 to 2026" started run `aeb1d4fb-…`, which stopped at `wait-for-confirmation` with 252 orders and ran nothing more (`chatgpt-confirm.png`). Answering no called `confirm_sales_report` with `confirm: false`, and the status became `cancelled`: "Report cancelled: the multi-year report was not confirmed." (`chatgpt-cancelled.png`). The Cloudflare dashboard was not checked |

## Client support

Checked in the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) on 7 December 2026. Its Tasks column is blank for Claude (web), Claude Desktop and ChatGPT, so none of them is listed as supporting Tasks yet.

- Claude: not listed in the matrix. In the chat, Claude started the report and checked it with `get_report_status`. On 7 December 2026 Claude said in the chat that this client doesn't support MCP Tasks and that it was polling `get_report_status` instead; the report still finished (`claude-finished.png`).
- ChatGPT: not listed in the matrix. ChatGPT used the fallback tools (`generate_sales_report`, `get_report_status`, `confirm_sales_report`, `approve_report`), and the report finished (`chatgpt-finished.png`).

Either way, the report tools work as the fallback.

## Test in Claude and ChatGPT after deploying

| Ask | Expect |
| --- | --- |
| "Generate the 2026 sales report." | A task or a run ID, and the progress widget |
| "Generate the report for 2022 to 2026." | A question with the number of orders. Nothing runs until you confirm |
| Cancel it (or say no) | Cancelled, and the run is terminated in the Cloudflare dashboard |
| "Approve it" as an admin | The finished report |

Screenshots: `claude.png` and `chatgpt.png`, showing a report running and finishing.

## Cost

As in step 13. This is the first step that can pass the free plan's limit of 10 D1 databases.

## Reflection

What I learned: I learned that a progress widget can look the same whether the host uses Tasks or regular tools.  
What was hard and how I got past it: The hard part was telling which route the chat used. The local protocol tests checked the Tasks responses, while the live chat showed the user-facing flow.  
What I will learn next on my own: I want to capture the task requests in a client that lets me see exactly which protocol calls were made.
