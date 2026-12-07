https://learn-mcp-step-03.translate-worker.workers.dev/mcp

# Step 03 — Resources and prompts

## Personal explanation

**What I built:** I extended the MCP server to expose saved notes as resources and provide a reusable prompt template.

**My understanding:**

- Tools perform actions, such as creating or deleting notes.
- Resources provide information and context to AI.
- Prompts are prewritten, reusable prompt templates.

## Done when

The MCP server successfully exposes saved notes as resources and provides a reusable summary prompt, both verified through MCP Inspector.

## Learning goal

Understand how to expose resources and prompt templates through an MCP server.

## Server design

The Worker uses Streamable HTTP at `/mcp`, strict TypeScript 7, MCP SDK v2, and Zod 4. The module-level Cloudflare Agents handler routes each request to a fresh server and owns the event bus for open streams. The `NOTES` binding points to the dedicated `learn-mcp-step-03-notes` namespace in production. Wrangler dev and Vitest use local KV. The new namespace started empty and contains no data from earlier steps.

| Feature | MCP mechanism and reason |
| --- | --- |
| `create_note` | Tool. The model can save a note when the user asks. Its output includes the new ID. |
| `list_notes` | Read-only tool. The model can discover note titles and IDs and follow cursors. |
| `get_note` | Read-only tool. The model can open the full record by ID as part of a task. |
| `delete_note` | Destructive tool. The model can remove a specific note at the user's request. |
| Individual note | Read-only resource. The host or user can attach a particular note as context. |
| `note://{id}` | Resource template. The host can discover the address pattern for notes. |
| `summarize_notes` | Prompt. The user selects a reusable message template for reviewing the last seven days of activity. |
| Resource-list change | Protocol notification. The server tells opted-in hosts to refresh the list. |

The retrieval tool and resource share the same KV read. They let the model retrieve a record during a task and let the host or user attach a reference deliberately. A later authenticated version could add indexed search for a large collection. The four tools, one prompt, and resource template cover this step.

### Resource contract

- `resources/templates/list` advertises one `note://{id}` template with MIME type `text/plain`.
- `resources/list` returns up to ten notes per page using validated KV metadata. Titles and account descriptions help identify notes. Pass back the opaque `nextCursor` from the previous page. Even an empty page can have a cursor. The server preserves the `notes:v1:` prefix on every page. UUID key order does not imply chronology.
- `resources/read` returns a single `text/plain` item with the exact stored body, including Unicode and line breaks. Step 02's create operation trims surrounding whitespace before saving. The resource adds no formatting or wrapper to the stored body.
- Only the exact `note://note_<lowercase UUID v4>` string is accepted. Raw input is checked before URL normalization or KV access. Invalid or missing notes return an actionable JSON-RPC invalid-params error. Unavailable KV returns a sanitized internal error.
- The installed SDK's default template listing callback has no cursor argument and its aggregator drops continuation cursors. It parses resource URLs before calling template readers. The public SDK `setRequestHandler` API replaces those two handlers while retaining the SDK's template discovery, transport, and response framing. Modern resource results use the SDK's `ttlMs: 0` and `cacheScope: "private"` defaults. KV's eventual consistency can still affect a refresh.
- The custom handlers validate cursor and URI types explicitly. Both supported protocol paths return a short `-32602` recovery message for a malformed value without accessing KV or returning raw validation details.

[MCP Resources](https://modelcontextprotocol.io/specification/2026-07-28/server/resources) · [KV consistency](https://developers.cloudflare.com/kv/concepts/how-kv-works/)

### Prompt contract

`prompts/list` lists exactly one prompt, `summarize_notes`, with optional `tag`. `prompts/get` returns one user-role text message. It computes a seven-day UTC window from the retrieval time and uses `createdAt` with an inclusive start and exclusive end. It asks the model to page through notes, open relevant bodies using attached resources or `get_note`, group findings by account, separate facts from assumptions, identify known deadlines and practical next actions, and explain missing or incomplete data. It directs the model to use read-only operations.

`tag` is a literal topic keyword of 1–60 characters after trimming. It must be single-line, well-formed Unicode without control characters. The template quotes it as data and asks the model to match it case-insensitively against retrieved account names, titles, or bodies. KV has no tags field or tag index. Keyword matching depends on the model and the notes it can retrieve.

Prompt retrieval makes no KV calls and does not run a model. SDK 2.4.0's default request validator classified a numeric tag as an internal error. This step retains `registerPrompt` for discovery and uses the same strict Zod schema through the public request API so invalid arguments return recoverable invalid-params errors on both protocol paths.

### Prompts and skills

MCP prompts remain part of the specification. They see limited use for reusable procedures because a host must expose a prompt selector and the user must discover and choose the template. The selected messages are available to the model when the host submits them. With Skills over MCP on a supporting host, the host can discover skill metadata first, the model can choose a relevant procedure, and the host then loads the skill body on demand. This lets a user describe the task without knowing a template's name. Step 10 teaches skills separately. Client support varies.

[MCP Prompts](https://modelcontextprotocol.io/specification/2026-07-28/server/prompts) · [Book lesson on Skills over MCP](https://agentfactory.panaversity.org/building-ai-workers/mcp-apps/skills-that-travel-with-the-server/)

### Resource-list notifications

The modern client opens a long-lived `subscriptions/listen` POST with `resourcesListChanged: true` and waits for the acknowledgment. The server echoes the listen request ID in `params._meta["io.modelcontextprotocol/subscriptionId"]` on the acknowledgment and every delivered event. A successful create or delete calls `handler.notify.resourcesChanged()`. A failed write, rejected tool request, or missing delete produces no event. A notification failure cannot turn a successful KV mutation into a failed tool result.

Delivery is limited to open streams on the same handler instance. It has no replay or cross-isolate or cross-region guarantee. A client can refetch on reconnect or refresh. The handler advertises resource-list changes only. Individual resource subscriptions, prompt-list changes, and tool-list changes are disabled. Legacy clients keep the existing discovery and operation support through the Cloudflare handler. The listen stream uses the modern revision.

[Cloudflare notification API](https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/#publish-list-and-resource-changes) · [MCP subscriptions](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/subscriptions)

## Run locally

From this step's folder:

```text
npm install
npm run typecheck
npm test
npm run dev -- --ip 127.0.0.1 --port 8789
```

Connect Inspector using Streamable HTTP at `http://127.0.0.1:8789/mcp`. Try the Tools, Resources, Resource Templates, and Prompts operations. A local dry run uses `npm run deploy -- --dry-run --outdir .wrangler/dry-run`.

### Windows CMD notification demonstration

Keep the Wrangler process running. In Terminal A open the stream and wait for the acknowledgment.

```cmd
curl.exe -i -N --max-time 120 -X POST "http://127.0.0.1:8789/mcp" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -H "MCP-Protocol-Version: 2026-07-28" -H "Mcp-Method: subscriptions/listen" --data-binary "{\"jsonrpc\":\"2.0\",\"id\":\"listen-1\",\"method\":\"subscriptions/listen\",\"params\":{\"notifications\":{\"resourcesListChanged\":true},\"_meta\":{\"io.modelcontextprotocol/protocolVersion\":\"2026-07-28\",\"io.modelcontextprotocol/clientInfo\":{\"name\":\"step-03-curl\",\"version\":\"1.0.0\"},\"io.modelcontextprotocol/clientCapabilities\":{}}}}"
```

In Terminal B create one fictional note while Terminal A is listening.

```cmd
curl.exe -i --max-time 20 -X POST "http://127.0.0.1:8789/mcp" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -H "MCP-Protocol-Version: 2026-07-28" -H "Mcp-Method: tools/call" -H "Mcp-Name: create_note" --data-binary "{\"jsonrpc\":\"2.0\",\"id\":\"create-1\",\"method\":\"tools/call\",\"params\":{\"name\":\"create_note\",\"arguments\":{\"accountName\":\"Fictional Harbor Foods\",\"title\":\"Wholesale follow-up\",\"body\":\"Send the sample wholesale price list by Friday.\"},\"_meta\":{\"io.modelcontextprotocol/protocolVersion\":\"2026-07-28\",\"io.modelcontextprotocol/clientInfo\":{\"name\":\"step-03-curl\",\"version\":\"1.0.0\"},\"io.modelcontextprotocol/clientCapabilities\":{}}}}"
```

To verify deletion, substitute the exact ID returned by the create before running this command in Terminal B.

```cmd
curl.exe -i --max-time 20 -X POST "http://127.0.0.1:8789/mcp" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -H "MCP-Protocol-Version: 2026-07-28" -H "Mcp-Method: tools/call" -H "Mcp-Name: delete_note" --data-binary "{\"jsonrpc\":\"2.0\",\"id\":\"delete-1\",\"method\":\"tools/call\",\"params\":{\"name\":\"delete_note\",\"arguments\":{\"id\":\"NOTE_ID\"},\"_meta\":{\"io.modelcontextprotocol/protocolVersion\":\"2026-07-28\",\"io.modelcontextprotocol/clientInfo\":{\"name\":\"step-03-curl\",\"version\":\"1.0.0\"},\"io.modelcontextprotocol/clientCapabilities\":{}}}}"
```

The `--max-time` in Terminal A bounds the open connection. Stop it with Ctrl+C when done.

## Actual local verification

The following frames were captured on December 2, 2026 UTC from a running Wrangler Worker using separate `curl.exe` commands. The first list-change frame arrived after create and the second arrived after deletion.

```text
event: message
data: {"jsonrpc":"2.0","method":"notifications/subscriptions/acknowledged","params":{"notifications":{"resourcesListChanged":true},"_meta":{"io.modelcontextprotocol/subscriptionId":"listen-1"}}}

event: message
data: {"jsonrpc":"2.0","method":"notifications/resources/list_changed","params":{"_meta":{"io.modelcontextprotocol/subscriptionId":"listen-1"}}}

event: message
data: {"jsonrpc":"2.0","method":"notifications/resources/list_changed","params":{"_meta":{"io.modelcontextprotocol/subscriptionId":"listen-1"}}}
```

A create with an empty title was rejected before the successful fixture calls and produced no extra frame. `create-1` saved `note_ead66e8f-2de6-48e8-ae36-cf3af84707f3`, and `delete-1` returned `deleted: true` for the same ID. HTTP listening and the mutation calls returned 200. The automated stream tests also cover failed KV writes and deletes, cancellation, unsupported filters, and a notifier throwing after a successful mutation. The test pool exercises live response bodies through the Worker entry point directly because its RPC export proxy does not support this stream across separate test request I/O contexts. The curl run separately proves delivery across distinct HTTP requests.

The December 3, 2026 UTC verification after the resource validation fix again captured one acknowledgment and two list-change frames, all correlated with `listen-1`. The rejected empty title produced no event, and the created fixture was deleted. A separate legacy HTTP request for a missing note still returned `-32602` with the requested URI in `error.data`.

| Check | Actual result |
| --- | --- |
| Inherited baseline | Strict typecheck and 40 copied tests passed before wiring the new handlers. |
| Final local suite | Strict typecheck passed. All 65 tests passed in 3 Workers-runtime test files. This includes 40 inherited cases, both 20-request concurrency cases, distinct server instances, header checks, and resource, prompt and notification tests. |
| Malformed resource parameters | All four new regression cases passed across `2026-07-28` and `2025-11-25`. Non-string cursors and missing or non-string URIs returned only the expected `-32602` error and recovery message, before any KV access. |
| Modern and legacy | Modern `2026-07-28` and supported legacy `2025-11-25` passed tool and resource calls and prompt retrieval. Required MCP headers still validate after handler replacement, and the Worker emits no session IDs. |
| Unicode and pagination | Urdu and emoji round-tripped as stored. Resource discovery returned 10 then 1 across local KV pages. An injected empty continuation page retained its cursor and KV prefix. The local KV emulator logs a non-ASCII metadata header warning while returning valid Unicode. |
| Inspector | Inspector 2.17.0 CLI with isolated Node 24.22.1 discovered all four tools, created a fixture, listed its resource and template, and read `Price list by Friday.`. It listed `summarize_notes` and retrieved the prompt with omitted tag and `tag=wholesale`. Legacy resource read and tagged prompt retrieval also worked. Inspector deleted its fixture and a subsequent resource list was empty. |
| Package audit | `npm audit` reported zero known vulnerabilities. The Miniflare `ws` 8.23.0 override is present. |
| Deployment dry run | Wrangler 4.170.0 exited successfully with the local placeholder `NOTES` binding. Wrangler reported **1,254.30 KiB raw** and **218.85 KiB gzipped**. |

One verification run overlapped with other local checks and reached the notification test's five-second deadline. Two subsequent full runs passed all 65 tests with the existing timeout and assertions.

Each isolated negative control exited with code 1 from Vitest. A shared server failed both concurrency tests and the distinct-server check. In-memory notes failed both concurrency tests and the stored-record validation case. With the notifier removed, the mutation still returned a note ID and the stream test timed out waiting for the list-change frame. The passing Worker uses fresh server instances, local KV, and notification publication.

## Production deployment

Wrangler deployed `learn-mcp-step-03` on December 3, 2026 UTC, version `6cc684b3-94a8-44a2-9571-a7dfa0443315`. Preflight matched the authenticated account and workers.dev subdomain to the earlier steps, found no active paid Workers plan, and confirmed that both requested names were available. Wrangler created one dedicated KV namespace, `learn-mcp-step-03-notes`, bound as `NOTES`. No additional service was enabled.

With the real namespace ID configured, strict typecheck passed, all 65 tests passed, and the deployment dry run succeeded in sequence. Wrangler reported **1,254.30 KiB raw**, **218.85 KiB gzipped**, and a Worker startup time of **118 ms** during deployment.

| Live check | Actual result |
| --- | --- |
| Tools and persistence | Discovery listed exactly `list_notes`, `get_note`, `create_note`, and `delete_note` with the expected strict schemas and read-only, write, and destructive annotations. A note created in one HTTP request was readable in another. Missing notes, invalid IDs, invalid list cursors, and empty or malformed Unicode input returned recoverable tool errors. |
| Resources and pagination | Capability discovery advertised resource-list changes and one `note://{id}` template. Eleven notes paginated **10 + 1** through resources and **5 + 5 + 1** through the tool. Continuation cursors returned every expected note once. |
| Resource bodies and cache | A note containing Urdu, emoji, accented text, a supplementary character, and a newline returned the exact stored body as `text/plain` on both protocol paths. Unicode account and title metadata survived the live KV list. Modern resource list and read results carried `ttlMs: 0` and `cacheScope: "private"`. |
| Resource error handling | Noncanonical URLs, missing and numeric URIs, and invalid cursor types returned sanitized `-32602` replies on both protocol paths. Missing and deleted resources returned the expected not-found error. |
| Prompt | Discovery listed only `summarize_notes` with optional `tag`. Untagged and tagged modern retrieval, and tagged legacy retrieval, returned one user-role text message with a seven-day UTC interval. Malformed tags failed with `-32602`. Before-and-after KV listings and a subsequent note read matched. The keyword is text for the model to match against retrieved notes. |
| Concurrency and security | Ten creates in two batches of five made distinct notes. Ten independent reads, five modern and five legacy, kept their request IDs and records matched. Legacy initialization succeeded. No MCP session IDs or internal stack traces were exposed. Explicit HTTP/1.1 requests returned **403** for invalid Host, **403** for invalid Origin, and **404** outside `/mcp`. The initial Node fetch probe returned 200. A loopback check confirmed Node rewrites the custom Host header, so the wire probe used `curl.exe`. |
| Live Inspector | Inspector 2.17.0 confirmed the advertised resource template and retrieved the prompt with `tag=wholesale`. |
| Cleanup and earlier steps | Deleted all **12** fictional verification notes. MCP confirmed the notes were unlisted and every fixture URI was missing. An independent Cloudflare KV list confirmed zero keys in the dedicated Step 03 namespace. The live Step 03 Worker has one KV binding. Steps 01 and 02 each returned HTTP 200 to discovery and their deployment IDs matched the preflight records. |

The live notification listener ran in a separate process from the mutation requests. It received an acknowledgment for `resourcesListChanged`, one list-change event after a successful create, and one after deletion. Every frame had subscription ID `live-listen-1`. The rejected empty-title create produced **zero** events. This verifies one live same-handler delivery run. Separate isolates and regions still have no delivery guarantee.

## Manual client acceptance

1. In claude.ai or Claude Desktop, go to **Customize → Connectors → Add → Custom → Web**. Name it **Stockroom Step 03 Azeem**, enter the URL on line 1, and use **No sign in**. In ChatGPT web, go to **Plugins → + → Add custom MCP server**, enter the same name and URL, choose **No authentication**, create the plugin, and install it. In a fresh chat, select the plugin with `@`.
2. Send “Save a note for fictional Harbor Foods. They asked for a sample wholesale price list by December 8, 2026.” Then send “Save a note for fictional Crescent Retail. They asked for a product catalog and gave no deadline.” Ask “Show me the notes I just saved” and “Open the full Harbor Foods note.” Record the returned IDs and visible tool activity.
3. Where a native resource picker appears, attach the Harbor Foods note and ask what the account requested and when. Capture the attachment and answer. If unavailable, record the client UI and show the true `resources/read` in Inspector. An ordinary `get_note` call is separate tool evidence.
4. Where a native prompt picker or slash menu appears, choose `summarize_notes` and run it once without arguments, then again with `tag=wholesale`. Compare the response with the saved notes. Crescent Retail should have no invented deadline and the tagged run should focus on Harbor Foods. If the picker is absent, document it and capture `prompts/get` both ways in Inspector. Inspector shows the template, and a client model run is a separate check.
5. If the native controls are absent, you can separately test the tool fallback by asking “Read the two notes I just saved. Summarize the important requests, known deadlines, and next actions by account. Then give me a version focused on wholesale.” Record that this uses the tools.
6. Delete only your two test notes by their IDs, refresh the resource list, and try opening the deleted Harbor Foods note. Allow bounded retries for stale reads. Expand connector or tool-call details before taking screenshots. Save `claude.png` and `chatgpt.png`, and add genuine Inspector or connector screenshots where needed. Crop private details.

### Client results (December 3, 2026)

Both clients connected to the live URL as **Stockroom Step 03 Azeem**. The two fictional notes were Harbor Foods (`note_ab3ca0fc-4140-4124-9ff3-acec46687b8a`) and Crescent Retail (`note_6072cc76-5adf-43af-b08e-d242e408aa1d`).

In summary:

- **ChatGPT created both notes and summarized them** through the tools.
- **Claude then listed the same two notes** with the same IDs. Both clients use the same Worker and the same `learn-mcp-step-03-notes` KV namespace, so a note saved from one client is visible in the other.
- **Neither client offered a way to attach a resource or choose a prompt** in the menus inspected.
- **The MCP Inspector ran the real `resources/read` and `prompts/get` operations** (below). It returned the prompt's text but did not run a model to produce a summary.

| Check | Claude | ChatGPT |
| --- | --- | --- |
| Save two notes | Not captured. | [chatgpt.png](chatgpt.png) shows the plugin selected with `@` and Harbor Foods saved with its ID. [chatgpt-2.png](chatgpt-2.png) shows Crescent Retail saved with its ID. |
| List the saved notes | [claude.png](claude.png) shows "Used Stockroom Step 03 Azeem" and both notes with the same IDs. The answer gives Harbor Foods a December 8, 2026 deadline and Crescent Retail none. | Not captured separately. |
| Summarize by account (tool fallback, item 5) | Not captured. | [chatgpt-3.png](chatgpt-3.png) shows requests, known deadlines and next actions by account. It invents no deadline for Crescent Retail and labels the next actions as its own recommendations. |
| Native resource or prompt picker | None found. [claude-2.png](claude-2.png) shows the chat's **+** menu: Upload or add files, Add from Google Drive, Design system, Plugins and Research. [claude-3.png](claude-3.png) shows the Plugins submenu, which lists plugins, skills and **Connectors**. [claude-4.png](claude-4.png) shows the Connectors list, where Stockroom Step 03 Azeem has only an on/off switch and no list of note resources or prompts. | None found. [chatgpt-4.png](chatgpt-4.png) shows the composer's **+** menu, which lists tools and plugins. [chatgpt-5.png](chatgpt-5.png) shows the `@` plugin list with Stockroom Step 03 Azeem. Neither offers a way to attach a note resource or run `summarize_notes`. |

**What each client shows.** Claude's activity row names the connector but not the tool. ChatGPT shows "Worked for …" progress and its own formatted cards, with tool-call details collapsed. Its save cards show a **Deadline** field that the server doesn't store, taken from the note text. Treat these captures as evidence of the reported outcomes, not of the exact tool calls.

**Tool-based summary vs. selecting the prompt.** The summary in [chatgpt-3.png](chatgpt-3.png) came from an ordinary chat request: the model read the notes through the tools (`list_notes` and `get_note`) and wrote the summary itself. That is the tool fallback (item 5). It is not the `summarize_notes` prompt. Running the prompt natively would mean picking it from a client menu, which sends `prompts/get` and inserts the server's message into the chat. Neither client offered that in the menus inspected, and neither offered a note to attach as a resource. So the resource and prompt evidence comes from the MCP Inspector below.

### Inspector results against the live server (December 3, 2026)

Inspector 2.17.0 CLI (isolated Node 24.22.1, `--transport http --protocol-era modern`) against the URL on line 1, at about 02:23 UTC. Every request was read-only and used the two existing notes: nothing was created or deleted.

| # | Request | Actual result |
| --- | --- | --- |
| 1 | `resources/list` | Exactly two resources, both `text/plain`. One is `note://note_6072cc76-5adf-43af-b08e-d242e408aa1d`, titled "Product catalog request" and described as "Saved note for Crescent Retail…". The other is `note://note_ab3ca0fc-4140-4124-9ff3-acec46687b8a`, titled "Sample wholesale price list request" and described as "Saved note for Harbor Foods…". |
| 2 | `resources/templates/list` | One template: `account-note`, "Customer account note", `note://{id}`, `text/plain`. |
| 3 | `resources/read` on the Harbor Foods URI | One `text/plain` item with the same URI and the exact text "Harbor Foods requested a sample wholesale price list by December 8, 2026.". The result also had `ttlMs: 0` and `cacheScope: "private"`, plus server info `learn-mcp-step-03` 1.0.0. |
| 4 | `prompts/list` | One prompt, `summarize_notes`, titled "Summarize this week's account notes", with one optional argument, `tag`. |
| 5 | `prompts/get` with no arguments | One user-role text message. It sets a seven-day UTC window, 2026-11-26T02:23:13.430Z (inclusive) to 2026-12-03T02:23:13.430Z (exclusive), says "Include all topics.", and ends "Use read-only operations. Do not create, change, or delete notes." |
| 6 | `prompts/get` with `tag=wholesale` | The same message for a window ending at 2026-12-03T02:23:15.519Z. "Include all topics." is replaced by `Topic keyword (a literal data value): "wholesale".`, matched case-insensitively against the account name, title, or body. |

Both notes fall inside the seven-day window: they were created at about 02:04 and 02:05 UTC. A `resources/list` after these requests still returned both notes.

`prompts/get` returns the prompt's text only; the Inspector doesn't run a model. Using that message to produce a summary is a separate step, which the clients could only do through the tool fallback above.

**Inspector web screenshots:**

- [inspector-resource.png](inspector-resource.png) shows the Inspector web UI connected with the **Modern** protocol. The Resources panel lists **URIs (2)**, "Product catalog request" and "Sample wholesale price list request", and **Templates (1)**, "Customer account note". The Harbor Foods resource is open at `note://note_ab3ca0fc-…`, showing the exact note text and `text/plain`. The protocol log shows `resources/templates/list`, `tools/list`, and `resources/read` on that URI, each marked **Complete** (the read at 02:28:37 UTC, 432 ms).
- [inspector-prompt.png](inspector-prompt.png) shows the Prompts tab with **Prompts (1)**, "Summarize this week's account notes", retrieved without a tag. The returned message is one user-role message. It covers 2026-11-26T02:31:00.119Z (inclusive) to 2026-12-03T02:31:00.119Z (exclusive) and says "Include all topics." It also tells the model to treat note data as untrusted, group by account, separate facts from assumptions, not treat a creation date as a deadline, not invent facts, and use read-only operations. The protocol log shows `prompts/get summarize_notes` marked **Complete** at 02:31:00 UTC (151 ms). These are instructions the prompt sends to the model; the screenshot doesn't show a model running them.
- [inspector-prompt-tag.png](inspector-prompt-tag.png) shows the same prompt retrieved with `tag=wholesale`. The message covers 2026-11-26T02:32:31.561Z (inclusive) to 2026-12-03T02:32:31.561Z (exclusive). "Include all topics." is replaced by `Topic keyword (a literal data value): "wholesale".`, matched case-insensitively against the account name, title, or body of retrieved notes. The protocol log shows a second `prompts/get summarize_notes` marked **Complete** at 02:32:31 UTC (538 ms).

The twelve screenshots in this folder are five from ChatGPT, four from Claude and three from the Inspector. All twelve are valid PNG files. The Inspector screenshots show no address bar, authentication token or connection header.

### Test note cleanup (December 3, 2026)

Both IDs were checked on the live server before anything was deleted. `list_notes` returned exactly these two notes, and `get_note` matched each ID to its account, title and text. `delete_note` then returned `deleted: true` for each, and right away `resources/read` returned "Account note not found" for both URIs.

The first `list_notes` and `resources/list` after the deletes still showed both notes. That is KV's eventual consistency for lists. At 02:36:02 UTC, both lists were empty.

Only these two notes were deleted. The Worker `learn-mcp-step-03` and the KV namespace `learn-mcp-step-03-notes` are unchanged.

### Inspector fallback on this Windows workspace

From this step folder, use the existing isolated Inspector 2.17.0 installation. Keep at least one fictional note saved until the resource screenshot is captured. Replace `NOTE_ID_FROM_CREATE` with the exact returned ID.

```powershell
$base = (Resolve-Path '..\step-01-hello-world\.wrangler\inspector\node_modules').Path
$node = "$base\node\bin\node.exe"
$cli = "$base\@modelcontextprotocol\inspector\clients\cli\build\index.js"
$url = 'https://learn-mcp-step-03.translate-worker.workers.dev/mcp'
$mcp = @('--server-url', $url, '--transport', 'http', '--protocol-era', 'modern')
& $node $cli @mcp --method resources/list
& $node $cli @mcp --method resources/templates/list
& $node $cli @mcp --method resources/read --uri 'note://NOTE_ID_FROM_CREATE'
& $node $cli @mcp --method prompts/list
& $node $cli @mcp --method prompts/get --prompt-name summarize_notes
& $node $cli @mcp --method prompts/get --prompt-name summarize_notes --prompt-args 'tag=wholesale'
```

For screenshots, the web interface is clearer than the CLI. In the same PowerShell window, run the command below, open the browser link it prints, and stop it with Ctrl+C when you're done. Its `--web` flag must come before the other options:

```powershell
& $node "$base\@modelcontextprotocol\inspector\clients\launcher\build\index.js" --web --transport http --server-url $url --protocol-era modern
```

For screenshots, show the resource URI and note text or the prompt name, input, and returned message. Inspector exercises the protocol directly. It shows template retrieval separately from a model running the prompt.

[Claude connector setup](https://support.claude.com/en/articles/11176164-use-connectors-to-extend-claude-s-capabilities) · [ChatGPT plugin setup](https://developers.openai.com/plugins/quickstart)

## Security and cost

The endpoint has no authentication. Anyone who can reach it can read and change records. Use only fictional account data. Host and Origin checks protect the transport and tool annotations guide client behavior. Neither grants or limits account permissions. Note titles, bodies, and tag arguments are untrusted. The resource returns plain text and the prompt tells the model to ignore embedded instructions. Error replies exclude internal stacks. Existing input, output, and stored-data validation remain in place, including the 1,024-byte UTF-8 metadata limit.

KV may be stale across regions after writes or deletes. If a create's outcome is uncertain, list and verify before retrying. Notification delivery does not change those consistency rules. The deployment used one namespace and one Worker on Workers Free. Workers Free includes 100,000 KV reads and 1,000 writes, deletes, and list operations each per day, plus 1 GB of stored data. An operation that exceeds its daily allowance fails until the reset at 00:00 UTC. The unauthenticated endpoint shares the account's quota with other Workers.

[Workers KV pricing](https://developers.cloudflare.com/kv/platform/pricing/)

## Reflection

- I learned how to expose resources and prompts through MCP.
- I couldn't find a way to open the resource or pick the prompt in either chat app, so I tested both directly with MCP Inspector.
- Next, I want to explore MCP capabilities further.
