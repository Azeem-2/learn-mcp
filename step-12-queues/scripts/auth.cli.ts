// Only for `npm run auth:generate`. Better Auth's CLI can't open a D1 binding, so it reads the
// same plugin options with an empty in-memory SQLite database in D1's place.
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { authOptions } from "../src/auth";

const options = authOptions({
  AUTH_DB: null as never, // Replaced below, before anything reads it.
  BETTER_AUTH_URL: "http://localhost:8787",
  BETTER_AUTH_SECRET: "only-used-while-generating-the-schema",
});
export const auth = betterAuth({ ...options, database: new DatabaseSync(":memory:") });
