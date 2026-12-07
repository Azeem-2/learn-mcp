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
