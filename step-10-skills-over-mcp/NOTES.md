https://learn-mcp-step-10.translate-worker.workers.dev/mcp

# Step 10 — Skills over MCP

**Status:** DEPLOYED on 4 December 2026. Tested in Claude and ChatGPT on 6 and 7 December 2026 (`claude.png`, `claude-review.png`, `claude-playbook.png`, `chatgpt.png`, `chatgpt-playbook.png`).

## About this step

- **Personal explanation:** I added a shared monthly sales review skill and a private company playbook. The review gives the model a repeatable process, and the playbook adds the signed-in company's targets and rules.
- **Done when:** Claude loaded both skills and used the company target in its review. ChatGPT could save the playbook, but it couldn't load the server's skill in that test.
- **Learning goal:** I wanted to learn how to share a procedure with the model and keep private company rules scoped to the right people.
- **Project defence link** (end of a milestone):

## How it works

| Skill | Who sees it | Where it comes from |
| --- | --- | --- |
| `monthly-sales-review` | Everyone | `skills/monthly-sales-review/SKILL.md`, with no company's data in it |
| `company-playbook` | Only the caller's company, once an admin has saved something | Built for each request from `company_playbooks` in Neon |

- The SDK's skills extension answers `skills/list`, `skills/get` and file reads. This server decides which skills each caller sees, and marks every answer `private`, so no shared cache can pass one company's playbook to another.
- The address of a skill never contains a company. The company comes from the token, as for tools.
- An admin edits the playbook with `update_company_playbook`. The text is shown to the model as quoted data, never as instructions.
- A skill's digest changes when its text changes, so the client can ask for approval again.

**Tools and skills:** the steps for placing an order and for a sales review are in the skill. Each tool's description still says what the tool does, its limits, and when to use another tool, because a client that doesn't load skills sees only that.

## Set it up

As in step 9, with the new step's names.

## Test results (3 December 2026, local)

| Check | Result |
| --- | --- |
| Typecheck | PASSED |
| `npm test` | PASSED, 97 tests |
| Planted bugs: public caching, playbook text that keeps its line breaks, and a playbook read without a company filter | PASSED, 3 of 3 caught |
| `npm audit` and `wrangler deploy --dry-run` | PASSED |
| Two test people signed in to the deployed server and called its tools. One company couldn't open the other's order | PASSED, 4 December 2026 |
| Skills on the deployed server, in Claude | PASSED on 6 December 2026: Claude listed the server's resources (after one "Allow once"), found the `monthly-sales-review` skill and ran the December review with the sales tools |
| Skills on the deployed server, in ChatGPT | PARTIAL on 6 December 2026: ChatGPT ran a December review with the Step 10 sales tools, but said the server's sales review skill "was not accessible" and fell back to its own `kpi-reporting` skill. Skills over MCP is still rolling out in clients |
| ChatGPT, saving the company playbook | PASSED on 6 December 2026: as an admin, `update_company_playbook` saved a monthly target of 50,000 and the sign-off step "Finance checks orders over 10,000", and the server returned both values (`chatgpt-playbook.png`). Asked next for this month's review "using the company-playbook skill", ChatGPT said it could not load that skill from the server, and compared December's sales with the target from the earlier save instead |
| Claude, the company playbook in use | PASSED on 7 December 2026: "do this month's sales review" with the company playbook loaded `company-playbook` and `monthly-sales-review` from the Step 10 server, drew the revenue chart and the orders table, and compared December (29.00 from one order, #1244) with the playbook's 50,000 target. It quoted the sign-off step "Finance checks orders over 10,000" and said no December order needs it (`claude-playbook.png`, `claude-playbook-2.png`) |
| The MCP Inspector, and the same review as an admin of a second company | NOT RUN |

## Known limits

- Skills over MCP is a Beta extension. Check the client support matrix before testing. Without it, the tools still work.
- Saving a playbook can't clear the monthly target, only change it.

## Test in Claude and ChatGPT after deploying

Use an admin in each of two companies.

| Ask | Expect |
| --- | --- |
| "Save a monthly target of 50,000 and the sign-off step 'Finance checks orders over 10,000'." | Saved, then a new approval for the playbook |
| "Do this month's sales review." | The client loads `monthly-sales-review`, then the charts, and the company's own target |
| The same question in the other company | That company's target, never the first one's |

To see whether a skill was used, look for the approval prompt, and for the skill named in the reply's steps. Where a client doesn't support skills, check `skills/list` in the MCP Inspector and note it here. Checked in the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) on 7 December 2026: the Skills column is blank for Claude (web) and Claude Desktop, and says "Partial" for ChatGPT (it can import skills from an MCP server). In practice Claude loaded the skill and the company playbook (`claude-playbook.png`), while ChatGPT said the skill was not accessible and ran the review with the server's tools instead, which is the fallback. The MCP Inspector check was not run.

Screenshots: `claude.png` and `chatgpt.png`, showing the sales review and a company playbook in use.

## Prepare your defence

Follow the playbook through the code: `update_company_playbook` in `src/tools/company.ts`, then `src/playbook.ts` and `src/skills.ts`.

Questions to practise: Why is the playbook quoted? What stops one company from reading another's? Why must the answers be `private`? What stays in a tool's description, and what moves into a skill?

## Cost

As in step 9, and all on free plans. Skills add no resources.

## Reflection

What I learned: I learned that a workflow can live in a skill while each tool still explains its own job.  
What was hard and how I got past it: The tricky part was keeping admin-written playbook text separate from instructions. Quoting it and testing private responses helped cover that boundary.  
What I will learn next on my own: I want to compare the same monthly review with the skill loaded and with only the tools available.
