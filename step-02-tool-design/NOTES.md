https://learn-mcp-step-02.translate-worker.workers.dev/mcp

# Stockroom Step 02

**What I built.** Instead of using traditional applications to write down notes and important points, we can now use ChatGPT or Claude to create, list, retrieve and delete notes stored in Cloudflare KV through our MCP server.

**Why I used Cloudflare KV.** KV stores our notes as JSON records with unique identifiers so that individual notes can be identified correctly. It provides persistent storage instead of relying on temporary Worker memory, which can be lost between requests.

**Why tool design matters.** Clear tool names, descriptions and schemas help the AI understand which MCP function to call and what information to provide.

**Done when:** All four notes tools work through natural-language requests in Claude and ChatGPT, notes persist in Cloudflare KV, and invalid requests return useful errors.

> ⚠️ **Fictional data only.** Step 02 has no sign-in. Anyone who has the `/mcp` URL can list, read, create and delete every note. Never save real customer names, contacts or business details here. Sign-in and per-user notes arrive in step 4.

## Storage and request isolation

The Worker `learn-mcp-step-02` exposes Streamable HTTP at `/mcp`. A single Cloudflare handler calls a fresh MCP SDK v2 server factory on each request. Each server receives the `NOTES` binding. Notes live in Workers KV and can be read by a different Worker instance on the next request.

Each key is `notes:v1:<id>`, with a server-generated UUID v4 prefixed by `note_`. The JSON record contains the ID, fictional customer account name, title, body, and UTC creation time. The key metadata carries the account name, title, and creation time so each list page can return summaries with one KV list call. The server checks the actual UTF-8 size of serialized metadata against KV's 1,024-byte limit and validates data read back from KV.

Every page uses the same key prefix and passes KV its opaque cursor. The tool puts a `notes-v1:` prefix on the cursor, so the input schema rejects a cursor without that prefix (such as `garbage`) before KV is called. An empty page can still have a continuation cursor.

The prefix checks the shape of a cursor. KV handles its opaque contents. Local Inspector returned an empty, complete page for `notes-v1:bogus`. On the deployed Worker, the same cursor and `notes-v1:!not-issued!` each returned “Start a new list without the cursor.” An unprefixed invalid cursor failed input validation. These observations cover the specific inputs tested. KV lists in key order, and random IDs provide no chronological ordering. KV is eventually consistent. A create or delete can take 60 seconds or more to appear in another region. If a write's outcome is uncertain, check for the record and allow for that delay before trying again. [KV list API](https://developers.cloudflare.com/kv/api/list-keys/) · [KV consistency](https://developers.cloudflare.com/kv/concepts/how-kv-works/)

## Tool contracts

| Tool | Inputs | Structured result |
| --- | --- | --- |
| `list_notes` | Optional limit from 1 to 25, default 10, and optional continuation cursor | Note summaries and a nullable next cursor |
| `get_note` | Exact note ID | Full note |
| `create_note` | Account name and title up to 80 Unicode code points each, body up to 2,000. All three are required. | Saved note including its generated ID |
| `delete_note` | Exact note ID | ID and deletion confirmation |

Each tool publishes strict Zod object schemas for input and output. Inputs reject blank values, unsupported control characters, malformed Unicode (lone surrogates, checked with `String.prototype.isWellFormed()`), and extra fields. Valid international text, including Urdu, supplementary characters and emoji, is stored unchanged. Rejecting malformed Unicode also keeps the metadata well under KV's 1,024-byte limit; the byte check stays as a safety net. Successful results include structured data, a brief text summary, and a compact JSON text fallback. The SDK validates the structured result before returning it. Missing records and KV failures return recovery advice. Create failures tell the caller to check for a possibly saved note before retrying.

When a KV call fails, the server logs one line with the tool name and the error's type (for example `create_note failed { errorType: "Error" }`). It never logs note text, IDs or raw error messages. Hosted observability is off, so read these with `wrangler tail` after deployment, or in the `wrangler dev` output locally.

## Security and limits

**Security limitations.** The server is public and does not have authentication. Anyone with access to the endpoint can potentially read, create or delete notes. Therefore, it should not be used for real or confidential customer information.

- **Annotations are hints, not permissions.** The list and get tools are marked read-only. Create is a write that can produce a duplicate if repeated. Delete is destructive and targets exactly one ID. Claude and ChatGPT can use these hints to decide when to ask the user before calling a tool, for example confirming a delete. They enforce nothing: a client may ignore them, and a direct HTTP request can call any tool. Real permissions need server-side checks, which arrive with sign-in in step 4.
- **No authentication.** The endpoint is public and unauthenticated in Step 02, so use only fictional data (see the warning at the top).
- **Workers Free KV limits.** The free plan allows 1,000 key writes, 1,000 deletes and 1,000 list requests a day (and 100,000 reads). Once a limit is reached, further operations of that type fail until the daily reset at 00:00 UTC. Because the URL is public, anyone who has it could use up the day's writes. Share the URL only with graders. [KV pricing](https://developers.cloudflare.com/kv/platform/pricing/)
- **Untrusted note text.** Saved fields are untrusted text. The Worker neither interprets them as instructions nor uses them to perform follow-up actions, and results label them as untrusted data.

## Run locally

From `step-02-tool-design/`:

```powershell
npm ci
npm run typecheck
npm test
npm run dev -- --ip 127.0.0.1 --port 8788
```

Open MCP Inspector against `http://127.0.0.1:8788/mcp`. The configuration now contains the deployed namespace ID. Wrangler dev and the Workers test suite still use local KV. Wrangler's generated type declarations, local data, and caches are ignored in Git. See [TOOL-DESIGN.md](TOOL-DESIGN.md) for the teaching example and five prompts to run in both clients.

The dedicated namespace already exists. Future approved releases use `npm run deploy` with the existing `NOTES` binding. Keep the Step 01 Worker live. [KV pricing](https://developers.cloudflare.com/kv/platform/pricing/)

## Local verification

Verified on 2 December 2026, after the malformed-Unicode, description and logging changes. Wrangler reported the Step 02 `NOTES` binding in local mode.

| Check | Observed result |
| --- | --- |
| Strict TypeScript 7 | `npm run typecheck` exited 0 after Wrangler generated the `NOTES: KVNamespace` binding type. With `skipLibCheck` off, no errors were reported in `src/`, `test/`, `examples/` or `vitest.config.ts`. |
| Workers-runtime suite | **40 of 40 passed** in each of three runs. Tests used local KV for discovery and CRUD, note independence, persistence across requests, protocol compatibility, pagination, Unicode limits, malformed Unicode, Urdu and emoji round trips, corrupt records and metadata, instruction-like note text, and the Host, Origin, and route checks. Controlled bindings in the same runtime covered an empty page with a continuation cursor, simulated KV failures, and the failure log contents. |
| Malformed Unicode | A lone high surrogate in the account name, a lone low surrogate in the title, and a reversed surrogate pair in the body were each rejected with a field-specific "invalid Unicode character" error, and KV held zero notes afterwards. With the `isWellFormed()` check removed in a scratch copy, those three tests failed. |
| International text | An Urdu account name and body, a ZWJ family emoji, a supplementary character (𠮷) and 📋 were saved and returned unchanged. Miniflare prints a warning that it passes non-ASCII metadata to local KV in a header; the round trip still succeeds locally. |
| Metadata byte boundary | The UTF-8 size check accepted exactly 1,024 bytes and rejected 1,025 bytes. A note with supplementary characters at the field limits was saved to local KV. |
| Failure logging | Simulated KV failures logged `<tool> failed { errorType: "Error" }`, and the logs did not contain the failure message. |
| Concurrency and server identity | **20 of 20** modern creates produced distinct IDs and request-matched records. **20 of 20** legacy reads returned the requested records and request IDs. Neither batch issued session IDs. The factory test observed four distinct server instances across four requests. |
| Negative controls (scratch copies) | Reusing one server for every request failed 5 tests, including both concurrency tests and the distinct-server test; its legacy batch returned **19 HTTP 500s**. Keeping notes in a Worker-memory `Map` instead of KV also failed 5 tests. The project files were not changed. |
| MCP Inspector 2.17.0 (CLI mode, isolated Node 24.22.1) | Discovery listed exactly the four notes tools with their titles and annotations. Inspector saved an English note and an Urdu note, listed them one per page with the returned cursor, opened a note, rejected the cursor `garbage` and a blank title with validation errors, deleted both notes, and got a not-found error when opening a deleted note. The made-up cursor `notes-v1:bogus` returned an empty, complete page. |
| Dependency audit | `npm audit` reported zero known vulnerabilities. The Step 01 dependency pins and the Miniflare `ws` override were preserved. |
| Wrangler dry run | `wrangler deploy --dry-run` exited 0 with the placeholder `NOTES` binding and a 215.25 KiB gzip bundle. It stopped before deployment. |

## Deployment and production verification

On 2 December 2026, the Step 01 Cloudflare account was verified as Workers Free. Both Step 02 names were available. Wrangler created the dedicated namespace `learn-mcp-step-02-notes` and published `learn-mcp-step-02` with that single namespace bound as `NOTES`. Deployed version `0273d13f-52aa-437b-8d83-0432bc9a35ef`.

| Check | Observed result |
| --- | --- |
| Release checks with the actual namespace ID | Strict typecheck exited 0, **40 of 40 Workers-runtime tests passed** using local KV, and the dry run exited 0 with a **215.25 KiB** gzip bundle. |
| MCP compatibility and discovery | Modern `2026-07-28` discovery returned HTTP 200. Legacy `2025-11-25` initialization returned 200 and its notification returned 202. Both tool listings included exactly `list_notes`, `get_note`, `create_note`, and `delete_note` with the expected input and output schemas and annotations. No session IDs were issued. |
| Persistence and pagination | A saved note was retrieved in a separate HTTP request. With limit 1, the production listing traversed three pages and returned both test notes once each. The response summaries omitted note bodies. |
| Non-ASCII metadata and record body | A fictional note with the account name `خیالی کراچی فوڈز 🧾` preserved its Urdu and emoji in the title and account metadata returned by the list. The full body round-tripped exactly through a legacy call, including Urdu, emoji, accented and supplementary characters, and its newline. Serialized metadata measured **152 UTF-8 bytes**. The local Miniflare warning about a non-ASCII metadata header did not indicate a production failure for this record. |
| Invalid inputs and cursor recovery | Live calls rejected missing, blank, and oversized note bodies, a lone high surrogate in a body, a lone low surrogate in an account name, and a malformed note ID. An invalid unprefixed cursor and a fabricated cursor with the expected prefix each produced a recoverable tool error. Error bodies exposed no stack traces or sensitive details. |
| Concurrency and cleanup | Four parallel creates returned distinct IDs. Four parallel reads matched those records across both protocol versions. All **six** records created by this run were deleted and independently returned not-found responses. A read-only KV inventory found zero remaining note keys. |
| Routing and protections | A non-MCP path returned HTTP 404. A disallowed Origin returned an MCP error with HTTP 403. A mismatched Host received HTTP 403 at the public endpoint. |
| Step 01 | The deployed version matched Step 01's recorded version. Its public MCP discovery still returned HTTP 200 after Step 02 deployed. |

## Claude and ChatGPT acceptance evidence

Both clients used the **Stockroom Step 02 Azeem** connector or plugin on 2 December 2026 with a fictional Karachi Foods note about a wholesale price list. These captures record what each client displayed.

The same five prompts were typed in both clients. None names a tool. The first matches [TOOL-DESIGN.md](TOOL-DESIGN.md); the other four use earlier wording rather than the current table:

1. “Add a note for Karachi Foods: Ali wants the wholesale price list by Friday.” (In Claude with “use Stockroom Step 02 Azeem” added; in ChatGPT with the plugin selected by @-mention.)
2. “Show me up to five saved customer account notes.”
3. “Show me the full Karachi Foods note I just saved.”
4. “Delete the Karachi Foods note I just saved. It was only for testing.”
5. “Open account note note_00000000-0000-4000-8000-000000000000.”

**What each client shows.** Claude's activity rows name the tool used for save, list, fetch and delete. For the missing note, the row says only “Used Stockroom Step 02 Azeem”, without the tool. ChatGPT shows the selected plugin, “Worked for …” progress lines and its own formatted cards, but the tool-call details stay collapsed, so the screenshots don't show which tool ChatGPT called. The cards are ChatGPT's own presentation, not raw tool output. The save card shows a “Follow-up deadline” field the server doesn't store, and the list card shows the note body, which `list_notes` doesn't return (ChatGPT likely reused it from the earlier save result). Treat the ChatGPT captures as evidence of the reported outcomes, not of the exact tool calls.

| Scenario | Claude | ChatGPT |
| --- | --- | --- |
| Save a note | [claude.png](claude.png) shows the save tool and the title “Wholesale price list due Friday.” | [chatgpt.png](chatgpt.png) shows the selected plugin and a save confirmation for “Wholesale price list request.” |
| List up to five notes | [claude.png](claude.png) shows the list tool returning the saved note. | [chatgpt-2.png](chatgpt-2.png) shows a one-note result with its ID. |
| Open the full note | [claude-2.png](claude-2.png) shows the fetch tool and the full note. | [chatgpt-3.png](chatgpt-3.png) shows the full note and the same ID as the list result. |
| Delete the test note | [claude-3.png](claude-3.png) shows the delete tool and its confirmation. | [chatgpt-4.png](chatgpt-4.png) shows the client reporting successful deletion. |
| Open a missing note | [claude-3.png](claude-3.png) shows a missing-ID response and an invitation to try a different ID. | [chatgpt-4.png](chatgpt-4.png) shows the not-found response and an option to view saved notes. |

The current recommended prompts and expected tool selections are in [TOOL-DESIGN.md](TOOL-DESIGN.md).

## Reflection

- I learned how to build AI-native applications instead of traditional tools that require users to manually enter information into rows, columns and forms. With AI, users can describe what they want in natural language, and the AI can organize and save the information using MCP tools.
- The local warning made me wonder if KV would save Urdu and emoji properly, so I saved a sample note on the deployed Worker and checked that the text came back unchanged.
- Next, I want to learn how to build similar AI-native applications that make everyday tasks easier.
