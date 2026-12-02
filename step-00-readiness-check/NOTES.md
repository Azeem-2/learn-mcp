# Step 00: Readiness check — notes

## Tool versions

| Tool | Version | Notes |
| --- | --- | --- |
| Node.js | v26.7.0 | Meets the "24 or later" requirement |
| npm | 11.19.0 | |
| Git | 2.47.1.windows.2 | |
| Wrangler | 4.170.0 | From `npx wrangler --version` |
| Claude Code CLI | 2.1.333 | Checked in an earlier session, not checked again for these notes |
| Codex CLI | 0.172.0 | Optional, for the second AI's review |

**Setup**

- OS: Windows
- Fork: https://github.com/Azeem-2/learn-mcp
- Local clone: `D:\learn-mcp` (checked with `git rev-parse --show-toplevel`)
- Skills: `build-mcp-server`, `build-mcp-app` and `build-mcpb` are set up at project level for both Claude and Codex.

## Results

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Pending: fork, clone and remotes are done; commit, tag and push still to do | Guided learning with ChatGPT: repositories, forks, remotes, commits and tags |
| 2. The terminal | Yes | Guided learning with ChatGPT: commands, tool versions and environment variables |
| 3. Reading TypeScript | Yes: 10/10 on a practice retest | Guided learning with ChatGPT: data types, input validation, functions, `async`/`await` and error handling |
| 4. HTTP, JSON and APIs | Yes: `curl.exe -i` exercise done, and 10/10 on a practice assessment | Guided learning with ChatGPT: status codes, JSON responses and Bearer authentication |
| 5. SQL basics | Yes, on a later try: 8/10 first time, some retests failed, then 10/10 on a final simplified retest | Guided learning with ChatGPT: tables, primary and foreign keys, `JOIN`, `WHERE`, `GROUP BY` and `SUM` |
| 6. Keeping secrets safe | Yes: 10/10 | Guided learning with ChatGPT: `.gitignore`, local and production secrets, and rotating credentials |
| 7. Working with Claude in a Claude project | Mostly: see the details below | Guided learning with ChatGPT: planning, manual permissions, MCP skills and remote deployment models |

**How I studied.** I used ChatGPT as an interactive tutor. It explained the ideas in simple language, gave practical examples, set assessments, graded my answers and helped me understand my mistakes. I also did the practical exercises described below. When I made mistakes, I revised the ideas and took more tests. The "What I read" column records this guided study. It does not claim that I read the specific book lessons listed in the Step 00 README.

## Details

### 1. Git and GitHub

- Forked and cloned. `git remote -v` shows `origin` as `https://github.com/Azeem-2/learn-mcp.git` (my fork) and `upstream` as `https://github.com/panaversity/learn-mcp.git` (the bootcamp repo), for both fetch and push.
- `main` is in sync with `origin/main`, and the working tree was clean before these notes were written.
- The latest commit before submission is `57becaa`.
- Still to do by hand in GitHub Desktop: read the diff of this file, commit it as `step-00: readiness check`, tag it `step-00-done`, push, and check that both show on the fork's GitHub page.

### 2. The terminal

- `node`, `npm`, `git` and `npx wrangler` all printed a version (see the table above).
- I set `STOCKROOM_ENV=dev` in a CMD session and read it back there. In a new, separate CMD session it was not set, because the variable lives only in the session where it was set.

### 3. Reading TypeScript

- 10/10 on a new practice retest with ChatGPT.
- I understood input validation, `async`/`await`, HTTP error handling and what the function returns.

### 4. HTTP, JSON and APIs

- 10/10 on a practice assessment.
- I understood HTTP 200, HTTP 404, JSON responses and `Authorization: Bearer` authentication.
- I ran `curl.exe -i https://api.github.com/repos/panaversity/learn-mcp`:
  - **Status:** `200 OK`, so the request worked.
  - **`content-type`:** `application/json; charset=utf-8`, so the body is JSON.
  - **`"default_branch"`:** `"main"`, for the repository `panaversity/learn-mcp`.

### 5. SQL basics

- 8/10 on a practice assessment.
- I understood `JOIN`, `WHERE`, primary keys and foreign keys.
- At first I missed one qualifying order when working out the `SUM`. I reviewed the mistake and now understand the correct result.
- My next retests were not successful: they showed I still had trouble with `SUM` and grouping.
- I revised how `WHERE`, `GROUP BY` and `SUM` work together. `WHERE` removes rows before grouping, and `SUM` then adds up the rows left in each group.
- Final simplified retest: 10/10. The question used one `orders` table and no `JOIN`:

  ```sql
  SELECT customer, SUM(total) AS sales
  FROM orders
  WHERE total > 100
  GROUP BY customer;
  ```

  The orders were Karachi Foods 300, 200 and 50, and Lahore Traders 400 and 300. My answers were Karachi Foods 500 (300 + 200; `WHERE` removes the order of 50) and Lahore Traders 700 (400 + 300). Both were correct.

### 6. Keeping secrets safe

- 10/10.
- I read the repo's real `.gitignore` and used `git check-ignore` to confirm that git ignores all four of these files: `.dev.vars`, `.dev.vars.local`, `.env` and `.env.local`.
- I understood where secrets go:
  - **Locally:** in `.dev.vars`.
  - **In production:** set with `npx wrangler secret put NEON_URL`.
  - **After a leak:** rotate the credential straight away.

### 7. Working with Claude in a Claude project

Knowledge assessment: 10/10. The practical session, item by item:

| Pass condition | Result |
| --- | --- |
| Project has the local folder, the GitHub fork and "never commit or push" instructions | **Verified for this session:** Claude worked in `D:\learn-mcp`, whose `origin` is my fork. Each of my requests told it explicitly never to commit, tag or push, and the repo's `AGENTS.md` (loaded through `CLAUDE.md`) gives the same rule. Claude made no commits: `NOTES.md` is the only change, and it is not committed. **Not verified:** the saved settings of my Claude project (its added folder, its connected GitHub fork and its own instructions) |
| Claude proposes a plan before acting | Yes. Claude showed a plan and waited for my approval |
| I approve or refuse each command | I picked manual approval rather than bypassing permissions. In a new session I switched from Auto mode to Manual mode and approved `git log -1 --oneline`, which returned `57becaa update for universal ai apps`. Claude confirmed Auto mode was off, but I did not separately confirm that a permission dialog appeared |
| I start `build-mcp-server` and ask about the deployment model | Yes. I started `/build-mcp-server` and it recommended a remote MCP server over Streamable HTTP, hosted on Cloudflare Workers |
| Claude's account of its permissions, folders and accounts matches my settings | I checked the folders it can reach, the connected accounts and the permission settings. The session had more permissions and account access than the bootcamp needs |
| GitHub Desktop shows no commit I didn't make | Yes. No unexpected local commits |

## Assessment summary

ChatGPT practice assessments: 48/50 (96%). This is a practice score, not an official Examination Board score.

The 48/50 adds up checks 3 to 7 (10 + 10 + 8 + 10 + 10) and uses my first SQL score of 8/10. After that I passed a simplified SQL retest with 10/10 (see check 5). The retest is not counted in the 48/50.

## Reflection

**What I learned:**
I learned the basic technical concepts required to start building MCP servers and how to work with Claude and Codex while maintaining human control.

**What was difficult and how I overcame it:**
SQL aggregation was initially difficult for me. I made mistakes when calculating grouped totals, but after simple explanations, examples and multiple retests, I understood the concept and answered the final simplified assessment correctly.

**What I will learn next:**
I want to learn how to build, test and deploy remote MCP servers on Cloudflare Workers using TypeScript and AI coding agents.
