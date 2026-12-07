// Applies the numbered files in db/migrations once each, in order. Run it with npm run db:migrate.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";

const folder = path.join(import.meta.dirname, "../db/migrations");

export async function migrate(connectionString: string) {
  const client = new pg.Client({ connectionString });
  client.on("error", (error) => console.error("Database connection lost:", error.message));
  await client.connect();
  const applied: string[] = [];
  try {
    // One runner at a time. The lock ends with the connection.
    await client.query("SELECT pg_advisory_lock(20261203)");
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    const { rows } = await client.query<{ name: string }>("SELECT name FROM schema_migrations");
    const done = new Set(rows.map(({ name }) => name));
    for (const name of (await readdir(folder)).filter((file) => file.endsWith(".sql")).sort()) {
      if (done.has(name)) continue;
      // The file and its record commit together, so a failed file leaves nothing behind.
      await client.query("BEGIN");
      await client.query(await readFile(path.join(folder, name), "utf8"));
      await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
      await client.query("COMMIT");
      applied.push(name);
    }
  } finally {
    await client.end();
  }
  return applied;
}

// Every tenant database: DATABASE_URL for the shared one, DATABASE_URL_<NAME> for each enterprise company.
if (process.argv[1]?.endsWith("migrate.ts")) {
  const databases = Object.entries(process.env).filter(([name, url]) => /^DATABASE_URL(_|$)/.test(name) && url).sort();
  if (!databases.length) throw new Error("Set DATABASE_URL in .env.");
  for (const [name, url] of databases) {
    const applied = await migrate(url!);
    console.log(`${name}: ${applied.length ? `applied ${applied.join(", ")}` : "nothing to apply"}`);
  }
}
