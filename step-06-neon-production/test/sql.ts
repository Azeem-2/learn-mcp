import { env } from "cloudflare:workers";
import { forTenant, withDatabase } from "../src/database";
import type { TestUrls } from "./database";

export const urls = (env as Env & { TEST_URLS: TestUrls }).TEST_URLS;
type Any = Record<string, any>; // Test-only: each test checks the fields it reads.

// Runs as the superuser, which sees every company.
export const sql = (text: string, values: unknown[] = []) => withDatabase(urls.admin, (query) => query<Any>(text, values));
export const sqlAs = (url: string, orgId: string, text: string, values: unknown[] = []) =>
  forTenant(url, { orgId }, (query) => query<Any>(text, values));
