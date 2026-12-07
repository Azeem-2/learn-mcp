https://learn-mcp-step-04.translate-worker.workers.dev/mcp

# Step 04 — Auth

**Status:** DEPLOYED on 4 December 2026. Tested in Claude and ChatGPT on 6 December 2026 (`claude.png`, `chatgpt.png`, `chatgpt-notes-list.png`).

## For you to write

- **Personal explanation:** I added sign-in so each person only sees their own notes. They pick a company when they connect, and the server checks their current membership in D1 every time they call a tool.
- **Done when:** The deployed server refused missing or fake tokens, and two signed-in test users could only see their own notes. Claude and ChatGPT also showed the same notes when signed in as the same person.
- **Learning goal:** I wanted to understand how sign-in, company choice, and permissions fit together.
- **Defence video link:** (milestone step)
- **Reflection**, three lines at the very end of this file: what I learned, what was hard and how I got past it, what I will learn next on my own.

## How a request works

1. Claude or ChatGPT calls `/mcp` without a token and gets a `401` whose `WWW-Authenticate` header leads to the sign-in server.
2. The person signs in (`/sign-in`), picks a company (`/choose-company`) and allows the connection (`/consent`).
3. The app gets a token that names the user (`sub`), the company (`org_id`), this server (`aud`) and the scope `mcp:tools`.
4. On every call, `src/index.ts` checks the token, then `src/identity.ts` reads the person's current role from the `member` table. A removal or demotion therefore takes effect on the next call.
5. `src/notes.ts` builds every key as `org:<orgId>:user:<userId>:note:<noteId>` from that identity. No tool accepts a user or company ID.

Each person and company has its own handler in `src/index.ts`, because a change notice reaches every stream on the same handler. The map holds connections only, never notes.

### Better Auth options

| Option | Why |
| --- | --- |
| `mcp()` | The OAuth server. Its tokens only work for this `/mcp` address. |
| `jwt()` | Signs the tokens. |
| `organization()` | Companies and the roles `admin` and `member`. The first sign-in creates a personal company. |
| `cimd()` | Lets an app identify itself with a metadata document. Only `claude.ai`, `claude.com` and `chatgpt.com` documents are fetched. |
| `refreshTokenReuseInterval: 0` | A refresh token works once. |
| `disabledPaths`, `hooks` in `src/auth.ts` | Close endpoints this server doesn't need. Each has a comment. |

**How each client registers:** Claude and ChatGPT use Client ID Metadata Documents. Claude does so because the server advertises `client_id_metadata_document_supported` and the `none` token method ([Anthropic's requirements](https://claude.com/docs/connectors/building/authentication)). Dynamic Client Registration stays as the fallback, for example for the MCP Inspector.

## SSO and Enterprise-Managed Authorization (optional exercise)

Not built: it needs a test identity provider. **SSO** changes how a person signs in. They use their company account on our sign-in page, then still choose a company and allow the app. **Enterprise-Managed Authorization** removes our sign-in and consent pages: the company's identity provider decides who may connect and gives the AI app an ID-JAG, which the app exchanges for our token.

To accept an ID-JAG, our server would check its signature against the provider's published keys, plus its issuer, audience and expiry. It would then map its subject (and email, for an existing account) to a user and company, and issue our own token. I found no ID-JAG grant in the Better Auth 1.7.29 packages installed here, so it isn't built.

## Set it up

```bash
npx wrangler kv namespace create learn-mcp-step-04-notes   # put the id in wrangler.jsonc
npx wrangler d1 create learn-mcp-step-04-auth              # put the id in wrangler.jsonc
npx wrangler d1 migrations apply AUTH_DB --remote
npx wrangler secret put BETTER_AUTH_SECRET                 # a new value from: openssl rand -base64 32
npm run deploy
```

`BETTER_AUTH_URL` in `wrangler.jsonc` must be the deployed address. To run locally, copy `.dev.vars.example` to `.dev.vars`, run `npm run migrate:local`, then `npm run dev`.

## Test results (3 December 2026, local)

| Check | Result |
| --- | --- |
| Typecheck | PASSED |
| `npm test`, in the Workers runtime with local D1 and KV | PASSED, 99 tests |
| `npm audit` | PASSED, 0 vulnerabilities |
| `wrangler deploy --dry-run` | PASSED |
| Full sign-in through the real pages in headless Chrome | PASSED |
| MCP Inspector with a real token | PASSED |
| Deliberately broken versions caught by the tests | PASSED, 9 of 9 |
| Deployed server: refuses requests without a token or with a fake one, sign-in page and sign-in metadata load | PASSED, 4 December 2026 |
| Two test people signed in to the deployed server and called its tools. One company couldn't see the other's note | PASSED, 4 December 2026 |
| Claude (claude.ai, custom connector, signed in as test person A, Test A's company): saved a Harbor Foods note and listed only that person's notes. The new note showed up in the list a moment after saving, because Workers KV takes a short time to catch up | PASSED on 6 December 2026, `claude.png` |
| ChatGPT (Plugins, custom MCP server "Stockroom Step 04 Azeem", OAuth sign-in as the same test person A, Test A's company): ChatGPT asked before running the write tool, then saved a Harbor Foods note and listed three notes, including the one saved from Claude. Both clients reach the same signed-in person's notes | PASSED on 6 December 2026, `chatgpt.png`, `chatgpt-notes-list.png` |

An independent AI review found seven defects. All are fixed, and the ones that could be tested here have tests: a removed admin returning through an old invitation, consent for a different company than shown, a misleading callback address, connections that couldn't be ended, the member list open to members, a shared rate limit, and requests to an address chosen by an anonymous client. The callback address and the rate limit were checked by reading and in the browser, not by a test.

The Step 07 security review found defects in code this step shares. They are fixed here too: a spare invitation could let a removed person back in, the sign-in library's own member and role endpoints skipped the server's rules, and a failed membership check wasn't handled.

## Known limits

- Emails aren't verified, because the server sends no email.
- A disconnected app's current token keeps working for up to an hour. Removing someone from a company takes effect at once.
- Password hashing may exceed the Workers Free CPU limit (10 ms per request). Check sign-in first after deploying.
- Unused OAuth clients from Dynamic Client Registration stay in D1.

## Test in Claude and ChatGPT after deploying

Add the `/mcp` URL as a custom connector and sign in. Test ChatGPT only on the deployed server.

| Ask | Expect |
| --- | --- |
| "Save an account note for Harbor Foods: send the price list on Friday." | A note is saved |
| "List my account notes." | Only your notes |
| Sign in as a second person and ask the same | None of the first person's notes |
| "Who is in my company?" | Works for an admin. A member gets "403 Forbidden" |

Screenshots: `claude.png` and `chatgpt.png`, showing the sign-in and your own notes.

## Prepare your defence

Follow one `get_note` call: `src/index.ts` (token) → `src/identity.ts` (role) → `src/server.ts` (tool) → `src/notes.ts` (key). The proof is in `test/auth.test.ts`, "one person's notes stay theirs". Practise answering:

- Where does the company come from, and why not from the tool's input?
- What happens to a removed member's token on their next call?
- Why is the role read from D1 and not stored in the token?

## Cost

One Worker, one KV namespace and one D1 database, all on Cloudflare's free plan.

## Reflection

What I learned: I learned that a valid token and current access are two separate checks.  
What was hard and how I got past it: The tricky part was figuring out what happens when someone's role changes. Reading membership from D1 on each call made that easier to reason about.  
What I will learn next on my own: I want to learn how reconnecting and refreshing tokens affect an existing connection.
