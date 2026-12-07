https://learn-mcp-step-01.translate-worker.workers.dev/mcp

# Stockroom Step 01

## What I built

We built an MCP server with two tools: `greet` and `get_time`.

## Why I chose Cloudflare

Cloudflare hosts our MCP server online for free, allowing Claude and ChatGPT to access it.

## Why each request needs a fresh MCP server

Each request should get a fresh MCP server so that one caller’s request and information stay separate from another caller’s.

## Desired outcome — Done when

The MCP server is deployed on Cloudflare, and both tools work successfully in Claude and ChatGPT.

## Learning goal

I want to learn how to build MCP servers and deploy them on Cloudflare.

## How it works

The Worker serves `/mcp` over Streamable HTTP. One Cloudflare handler lives at module scope. It calls a factory that creates a fresh MCP server and registers both tools for each request.

- **2025-11-25 compatibility.** Installed Cloudflare Agents 0.34.1 calls the factory, checks whether the server already has a transport, and connects a new Streamable HTTP transport with session ID generation disabled. An overlapping request that receives the same server can be rejected while the first transport is still connected. The SDK handles the older client's initialize sequence.
- **2026-07-28 protocol.** In the installed SDK 2.4.0, `serveModern` sets the negotiated revision and seeds the server's client identity and capabilities from the current request before dispatch. Reusing one server risks overwriting request-specific values or carrying them into another call. The SDK also guards against reuse while a transport is connected. A passing greeting test alone cannot establish that this mutable state is isolated.

To find the installed code, search for `createLegacyCompatibilityRequestHandler` in `node_modules/agents/dist/` and `serveModern` and `seedClientIdentityFromEnvelope` in `node_modules/@modelcontextprotocol/server/dist/`.

- `greet` accepts up to 100 Unicode code points, including surrounding spaces. It rejects blank names and control characters before trimming spaces and returning a greeting.
- `get_time` defaults to UTC and returns an ISO timestamp, the runtime's resolved timezone name, and the time formatted in that zone.

The tools use Zod schemas for the input and structured output. MCP SDK v2 validates the arguments before calling a tool and validates the structured result before returning it. Both tools are read-only and use no accounts, data bindings, or secrets.

## Run and test locally

Run these commands from `step-01-hello-world/`.

```sh
npm ci
npm run typecheck
npm test
npm run dev
```

`npm run typecheck` regenerates the Worker declarations and checks the server, configuration, and tests together in strict TypeScript 7. The step ignores the regenerated declarations in Git. One type configuration keeps this step's check simple. Vitest's declarations are compile-time inputs and Wrangler bundles from `src/index.ts`. `skipLibCheck` avoids overlapping Worker and Node declarations.

Vitest uses Cloudflare's Workers integration. Two HTTP tests send 20 concurrent tool calls each. A separate test observes the factory's return values to check that the 2026-07-28 and 2025-11-25 paths each create a server per request.

Wrangler's config includes its installed JSON Schema for editor validation. Hosted observability is disabled for Step 01. Use Wrangler's local output and Inspector for debugging.

With the local Worker running, launch the Inspector on a supported Node runtime.

```sh
npx @modelcontextprotocol/inspector@2.17.0
```

Select **Streamable HTTP** and connect to `http://localhost:8787/mcp` or the localhost port Wrangler prints. List the tools, call `greet` with `Amina`, and call `get_time` with `Asia/Karachi` and with the timezone omitted. Inspector 2.17.0 requires at least Node 24.22.1 on the 24.x line.

## Local test evidence

Verified on 2 December 2026 against the Worker at `http://127.0.0.1:8787/mcp`.

| Check | Observed result |
| --- | --- |
| `npm run typecheck` | Exit 0. Wrangler 4.170.0 generated `worker-configuration.d.ts` and TypeScript 7.0.2 reported zero errors. |
| `npm test -- --reporter=verbose` | 27 passed in Cloudflare's Workers runtime. Coverage includes tool titles and schema declarations, Unicode name limits and errors, timezone normalization, and HTTP 403 for an untrusted Host or Origin. |
| 2025-11-25 regression | `initialize` negotiated 2025-11-25 with HTTP 200. `notifications/initialized` returned 202, and `tools/call` returned the expected greeting with HTTP 200. No session ID was issued. |
| Both concurrent call batches | 20 of 20 modern calls and 20 of 20 legacy calls returned HTTP 200 with the correct request ID and greeting and no session ID header. The factory observation test saw four distinct instances across two modern and two legacy requests. |
| Shared-server negative control | Both concurrency tests passed in an ignored scratch copy before mutation. Returning one module-level server made the legacy batch fail with 17 HTTP 500s. Cloudflare reported that those requests received an instance already serving another request. The modern batch still passed. The scratch Worker source was restored and matched the project source by hash. |
| Inspector 2.17.0, modern Streamable HTTP | Strict discovery listed both tool names and titles. `greet` returned `Hello, Ámina!`. `get_time` normalized `asia/karachi` to `Asia/Karachi` and returned `2 Dec 2026, 19:38:15 GMT+5`. Omitting the timezone returned `2 Dec 2026, 14:38:16 UTC`. A control character and an invalid timezone each produced a clear validation error. |
| Inspector 2.17.0, legacy stateless compatibility | The same endpoint returned `Hello, Amina!` through the older protocol path. |
| `npm audit` | Exit 0, with zero known vulnerabilities in the project dependency tree. The lockfile pins Miniflare's copy of `ws` to 8.23.0 for the upstream security fix. [Release notes](https://github.com/websockets/ws/releases/tag/8.23.0) |
| `wrangler deploy --dry-run --outdir .wrangler/review-dry-run` | Exit 0. Wrangler bundled 1234.81 KiB, or 213.55 KiB gzipped, found no bindings, and exited in dry-run mode. |

Inspector used an isolated Node 24.22.1 under the ignored `.wrangler/inspector/` folder. Scratch logs are in `.wrangler/review-negative-control/`. Vitest discovers tests under `test/` so local scratch copies stay out of the normal suite. The loopback Worker was stopped after verification.

## Deployment and live evidence

On 2 December 2026, `npm run deploy` published `learn-mcp-step-01` using Wrangler 4.170.0. The authenticated account had a `workers.dev` subdomain and zero paid Workers subscriptions. Cloudflare confirmed the Worker name was available before deployment. Deployed version `8c39d171-3c00-4395-9818-b7e9ea4b9080`.

| Live check | Observed result |
| --- | --- |
| Discovery and tool listing | The 2026-07-28 endpoint identified itself as `learn-mcp-step-01` and listed `greet` and `get_time` with input and output schemas and read-only annotations. |
| `greet` with `Amina` | `Hello, Amina!` |
| `get_time` with `Asia/Karachi` | `2 Dec 2026, 21:04:36 GMT+5` with UTC timestamp `2026-12-02T16:04:36.156Z`. |
| `get_time` with the timezone omitted | `2 Dec 2026, 16:04:36 UTC` with UTC timestamp `2026-12-02T16:04:36.217Z`. |
| Request validation and routing | The Worker rejected a name containing a control character and an invalid timezone. An untrusted Origin returned HTTP 403 with an MCP error. A mismatched Host received HTTP 403 at the public endpoint. A path outside `/mcp` returned HTTP 404. |
| Compatibility and concurrent requests | The 2025-11-25 initialization returned HTTP 200 and its notification returned 202. Each protocol path passed a 20-call concurrent batch with matching request IDs and greetings and zero session IDs. |
| Published configuration | Cloudflare confirmed the exact version, compatibility date `2026-12-02`, zero bindings, and Logpush off. The Wrangler config sets hosted observability to false. The settings API omitted that field, so the deployed toggle was not independently confirmed. |

The final submission audit reran strict type checking and all 27 Workers tests successfully. `npm audit` again reported zero known vulnerabilities. The same public endpoint passed discovery and both tool calls, including the UTC default. Both protocol paths again passed 20 concurrent calls without session IDs. Invalid input, Origin, Host, and route checks returned the expected results.

Run `npm run deploy` from this folder for future approved releases. Keep the public URL reachable for grading.

## Claude and ChatGPT results

Both live client tests used the connector or plugin named **Stockroom Step 01 Azeem** on 2 December 2026.

| Client | `greet("Amina")` | `get_time("Asia/Karachi")` | Screenshot |
| --- | --- | --- | --- |
| Claude | `Hello, Amina!` | 9:20:58 PM, 2 December 2026, GMT+5 | [claude.png](claude.png) shows both native tool-use rows and their reported results. |
| ChatGPT | `Hello, Amina!` | 9:17:51 PM, 2 December 2026, GMT+5 | [chatgpt.png](chatgpt.png) shows the selected plugin, expanded activity for both calls, and their results. |

## Reflection

- **What I learned:** I learned how an MCP server works, how its tools are accessed, and how it is hosted online using Cloudflare.
- **What was difficult:** Getting MCP Inspector to run took a bit because it needed a newer Node version, so I ran it with a separate Node 24.22.1 install.
- **What I will learn next:** I want to improve my understanding of building MCP servers and deploying them on Cloudflare.
