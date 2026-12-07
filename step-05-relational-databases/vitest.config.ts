import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { migrate } from "./scripts/migrate.ts";
import { startPostgres } from "./test/postgres.ts";

// Each run gets its own empty Postgres, built by the same migrations as the real database.
const postgres = await startPostgres();
const databaseUrl = postgres.url("postgres");
await migrate(databaseUrl);

export default defineConfig(async () => ({
  plugins: [cloudflareTest({
    wrangler: { configPath: "./wrangler.jsonc" },
    remoteBindings: false,
    miniflare: {
      bindings: {
        BETTER_AUTH_URL: "http://localhost",
        BETTER_AUTH_SECRET: "test-only-secret-with-at-least-32-characters",
        DATABASE_URL: databaseUrl,
        TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, "migrations")),
      },
    },
  })],
  // Keep test discovery in the step's test folder, away from local scratch copies.
  test: { include: ["test/**/*.test.ts"], setupFiles: ["./test/migrate.ts"], testTimeout: 20_000, hookTimeout: 60_000 },
}));
