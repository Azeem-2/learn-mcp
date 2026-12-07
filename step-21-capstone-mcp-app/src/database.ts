import { Client } from "pg";
import type { QueryResultRow } from "pg";

export type Query = <Row extends QueryResultRow>(sql: string, values?: unknown[]) => Promise<Row[]>;

// Opens one connection for one tool call. A Worker can't keep a connection open between requests.
export async function withDatabase<T>(connectionString: string, use: (query: Query) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString, connectionTimeoutMillis: 10_000, query_timeout: 10_000 });
  // Without a listener, a dropped connection would crash the request as an unhandled error.
  // On Workers, pg also reports its own normal close as an error.
  let closing = false;
  client.on("error", (error) => {
    if (!closing) console.error("Database connection lost", { errorType: error.name });
  });
  await client.connect();
  try {
    return await use(async (sql, values) => (await client.query(sql, values)).rows);
  } finally {
    closing = true;
    await client.end();
  }
}

// Runs the work in one transaction that can only touch one company's rows. The setting ends with the
// transaction, so the next user of a pooled connection starts with no company and sees nothing.
export async function forTenant<T>(
  connectionString: string,
  { orgId }: { orgId: string },
  work: (query: Query) => Promise<T>,
): Promise<T> {
  return withDatabase(connectionString, async (query) => {
    await query("BEGIN");
    try {
      await query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await work(query);
      await query("COMMIT");
      return result;
    } catch (error) {
      await query("ROLLBACK").catch(() => {}); // The connection may be the thing that failed.
      throw error;
    }
  });
}
