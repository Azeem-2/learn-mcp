import { env } from "cloudflare:workers";
import { forTenant, withDatabase } from "../src/database";
import type { TestUrls } from "./database";

export const { TEST_URLS: urls, TEST_ENTERPRISE_URLS: enterpriseUrls } = env as Env & { TEST_URLS: TestUrls; TEST_ENTERPRISE_URLS: TestUrls };
type Any = Record<string, any>; // Test-only: each test checks the fields it reads.

// Runs as the superuser, which sees every company.
export const sql = (text: string, values: unknown[] = [], url = urls.admin) => withDatabase(url, (query) => query<Any>(text, values));
export const sqlAs = (url: string, orgId: string, text: string, values: unknown[] = []) =>
  forTenant(url, { orgId }, (query) => query<Any>(text, values));

// A copy of this Worker's bindings with a different shared database.
export const envWith = (connectionString: string) => ({ ...env, HYPERDRIVE: { connectionString } as Hyperdrive });
