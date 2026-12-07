import { migrate } from "../scripts/migrate.ts";
import { withDatabase } from "../src/database.ts";
import { startPostgres } from "./postgres.ts";

// Each test run gets its own empty Postgres, built by the same migrations as the real database.
export async function startTestDatabase() {
  const { url } = await startPostgres();
  const asAdmin = (text: string) => withDatabase(url("postgres"), (query) => query(text));
  // It can create roles and tables, like Neon's owner role. Neon's also skips row-level security, so
  // tests run the operator scripts as "bypass" too.
  await asAdmin("CREATE ROLE owner LOGIN CREATEROLE; GRANT CREATE ON DATABASE postgres TO owner; GRANT ALL ON SCHEMA public TO owner");
  // Neon lets the owner enable pgvector. PGlite asks for an admin.
  await asAdmin("CREATE EXTENSION vector");
  await migrate(url("owner"));
  // Two roles that exist only in tests. "writer" may write every table, so only the policies stop it.
  // "bypass" skips the policies, so only the queries' own company filters protect the data.
  await asAdmin(`CREATE ROLE writer LOGIN; CREATE ROLE bypass LOGIN BYPASSRLS;
    GRANT ALL ON SCHEMA public, staging TO writer, bypass;
    GRANT ALL ON ALL TABLES IN SCHEMA public, staging TO writer, bypass`);
  return { admin: url("postgres"), owner: url("owner"), app: url("stockroom_app"), writer: url("writer"), bypass: url("bypass") };
}
export type TestUrls = Awaited<ReturnType<typeof startTestDatabase>>;
