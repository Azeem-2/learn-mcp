// Moves a company to its own database, before it has any data:
// npm run db:set-tier -- <company ID> HYPERDRIVE_ENTERPRISE
import { forTenant } from "../src/database.ts";

export async function setTier(sharedDatabaseUrl: string, orgId: string, database: string) {
  await forTenant(sharedDatabaseUrl, { orgId }, async (query) => {
    // Neon's owner role skips row-level security, so each query names the company.
    const tables = await query<{ name: string }>(`SELECT attrelid::regclass::text AS name FROM pg_attribute JOIN pg_class ON pg_class.oid = attrelid
      WHERE attname = 'org_id' AND relkind = 'r'`);
    for (const { name } of tables) {
      const [{ used }] = await query<{ used: boolean }>(`SELECT EXISTS (SELECT FROM ${name} WHERE org_id = $1) AS used`, [orgId]);
      if (used) throw new Error(`This company already has rows in ${name} in the shared database. Move them first.`);
    }
    await query("INSERT INTO tenants (org_id, tier, database) VALUES ($1, 'enterprise', $2)", [orgId, database]);
  });
}

if (process.argv[1]?.endsWith("set-tier.ts")) {
  const [orgId, database] = process.argv.slice(2);
  if (!process.env.DATABASE_URL || !orgId || !database) throw new Error("Set DATABASE_URL in .env, and pass a company ID and a binding name.");
  await setTier(process.env.DATABASE_URL, orgId, database);
  console.log(`${orgId} now uses ${database}.`);
}
