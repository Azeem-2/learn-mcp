https://learn-mcp-step-13.learn-mcp-azeem.workers.dev/mcp

# Step 13 — Durable reports with Cloudflare Workflows

**Status:** DEPLOYED on 4 December 2026. Tested in Claude and ChatGPT on 6 and 7 December 2026 (`claude.png`, `claude-approved.png`, `chatgpt.png`, `chatgpt-approved.png`).

## About this step

- **Personal explanation:** I used a Cloudflare Workflow to build and save a sales report, then pause until an admin approves it. The server checks access again before publishing.
- **Done when:** The 2026 report moved from waiting for approval to published after the admin approved it. The other company couldn't approve the run.
- **Learning goal:** I wanted to learn how a job can pause for a person and pick up where it left off.

## How it works

`start_sales_report` records the report in Neon, starts the Workflow and returns a run ID. The Workflow then:

| Step | What it does | Why it's safe to repeat |
| --- | --- | --- |
| `read-orders-page-N` | Adds up 100 orders | It reads the same orders again and stores nothing |
| `save-report` | Saves the totals by month, product and customer | It writes the same values |
| `wait-for-approval` | Waits up to 7 days for `approve_report` | Nothing runs while it waits |
| `publish` | Checks both people's rights, then publishes | It writes the same status |

Every step looks up the starter's membership again and goes through the tenant router. Right before publishing, the approver must still be an admin. If someone has lost their rights, the report ends as `refused` with the reason.

A Workflow suits this job because it's one job with ordered steps and a long wait. The queue in step 12 suits many small independent jobs.

## Set it up

As in step 12, with the new step's names. Run `0011_reports.sql`. Wrangler creates the Workflow on deploy.

## Test results (3 December 2026, local)

| Check | Result |
| --- | --- |
| Typecheck | PASSED |
| `npm test`, with the Workflow run by the local runtime | PASSED, 132 tests |
| Planted bugs: a demoted approver publishes, pages overlap, members approve, another company reads a run | PASSED, 4 of 4 caught |
| `npm audit` and `wrangler deploy --dry-run` | PASSED |
| Two test people signed in to the deployed server, from two companies. The deployed Workflow made a report, waited for approval and published it. The other company couldn't approve it | PASSED, 4 December 2026 |
| Claude | PASSED on 6 December 2026: "make the 2026 sales report" started Workflow run `a11c3e63-…`, which built the report (231 orders, 18,993.49) and stopped at the `wait-for-approval` step. It was not approved in Claude; ChatGPT approved it, see below |
| Claude, starting, checking and approving | PASSED on 7 December 2026: "start the 2025 sales report … then approve and publish it" started run `109f0241-…`, which was waiting for approval about 5 seconds later. Claude approved it as the admin, and the next status check showed `published` (21 orders, 414 units, 2,024.90) (`claude-approved.png`) |
| ChatGPT | PASSED on 6 December 2026: `get_report_status` for the same run returned `waiting_for_approval`, step `wait-for-approval`, not approved, not published |
| ChatGPT, approving as an admin | PASSED on 6 December 2026: after an "Allow once" prompt, `approve_report` for run `a11c3e63-…` returned `approved: true`, and `get_report_status` then showed `published` (231 orders, 3,683 units, 18,993.49) (`chatgpt-approved.png`) |
| Approving as a member (refused) | NOT RUN in the chat apps |

The test output shows some "uncaught exception" lines. They come from tests that stop a run on purpose.

## Known limits

- An order added while a report is being made may or may not be in it.
- The local runtime can skip the 7-day wait. The real wait hasn't been tested.

## Test in Claude and ChatGPT after deploying

| Ask | Expect |
| --- | --- |
| "Make the 2026 sales report." | A run ID at once |
| "Is it ready?" | The current step, then the totals and "waiting for approval" |
| "Approve it" as a member | Refused |
| "Approve it" as an admin | Published |

Watch the run in the Cloudflare dashboard under **Workers & Pages**, then **Workflows**.

Screenshots: `claude.png` and `chatgpt.png`, showing a report being started, checked and approved.

## Cost

As in step 12. Workflows are on the Workers free plan.

## Reflection

What I learned: I learned that work can outlive the request that started it, so permissions need another check before publication.  
What was hard and how I got past it: The part I had to think through was what should happen if the approver loses access while the report is waiting. Checking the role at publish time handles that.  
What I will learn next on my own: I want to test the full approval timeout and check how the status explains it.
