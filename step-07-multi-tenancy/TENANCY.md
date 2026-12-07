# How this server keeps companies apart

## Decision

Most companies share one database, with row-level security (RLS) on every business table. An **enterprise** company gets its own Neon database.

| | Shared tables with RLS | One schema per company | One database per company |
| --- | --- | --- | --- |
| Isolation | The database hides other companies' rows. A wrong policy affects everyone | Separate tables, same database and roles | Strongest: separate data, roles and compute |
| Cost | Lowest, however many companies | Low | One database each. Idle Neon databases scale to zero |
| Migrations | Once | Once per schema | Once per database |
| Noisy neighbours | Companies share compute | Companies share compute | Separate |
| Backup and restore | Restoring one company means picking its rows | Possible per schema | Simple |
| Compliance | Enough for most | Rarely more convincing than RLS | What strict clients ask for: own region, own keys, clean deletion |

A schema per company has the migration cost of separate databases without their isolation, so it isn't used.

## Where the company comes from

The user picks a company when they connect. It is written into the token (`org_id`) and can't change for that token. `resolveTenant` in `src/tenant.ts` runs once per request:

1. It takes the company and user from the verified token.
2. It reads the current role from the sign-in database. No membership means `403`.
3. It reads the company's tier and database from the `tenants` table.

No tool accepts a company or user ID. To work in another company, the user reconnects.

## Every place that touches company data

| Place | How it gets the company |
| --- | --- |
| Tools that use Postgres | `inTenant`, which opens a transaction for that company in that company's database |
| Settings cache in KV | `tenantKey(tenant, "settings")` gives `org:<orgId>:settings` |
| Member tools (D1) | `tenant.orgId` in every query |
| Durable Objects (from step 11) | `tenantObjectName(tenant)` |
| Queues, Workflows, tasks, events (from step 12) | A `TenantEnvelope`. The handler calls `resolveTenant` again before touching data |
| Logs | Tool name and error type only |
| Resources and prompts | None in this step |

If an enterprise company's database binding is missing, its calls fail. They never fall back to the shared database.

## Invitations

`invite_member` writes through Better Auth's database adapter, because the plugin's own endpoints expect a browser session. `remove_member` uses one SQL statement, so two admins removing each other can't leave a company without an admin.

A new invitation replaces earlier ones for the same email, and leaving a company deletes any that are left. The sign-in library's own endpoints for members and roles are switched off, so these tools are the only way.

**Limit:** the server sends no email. The admin shares the link, and only a signed-in person whose **verified** email matches can accept. Nothing verifies emails yet, so for a test, verify one by hand. First check that the account really belongs to that person, because anyone can sign up with anyone's email:

```bash
npx wrangler d1 execute AUTH_DB --remote --command "UPDATE user SET emailVerified = 1 WHERE email = 'person@example.com'"
```

## Single sign-on per company (optional exercise)

Not built, because it needs a test identity provider. With Better Auth's SSO plugin, one company's provider would be linked to its organization, so its staff land in that company as members. Step 4's SSO only changes how someone signs in. A person in two companies would still choose one when connecting.

## Cross-tenant test results (3 December 2026, local)

`npm test` runs `test/tenancy/` with two shared companies and one enterprise company.

| Attempt | Result |
| --- | --- |
| Read another company's rows in every business table | Refused |
| Write or move a row into another company | Refused |
| Every sales and settings tool, looking for another company's data | None found |
| The same tools with the policies switched off | Same answers, so each query also filters by company |
| A guessed order number from another company | "Not found", the same as for a missing order |
| An enterprise company's order in the shared database | None there |
| Switching to a company the user doesn't belong to | Refused |
| A company or user ID passed to a tool | Refused |
| Access after removal, and an admin tool after demotion | Refused on the next call |
| Background work whose user was removed or demoted | Gets the current role, or nothing |
