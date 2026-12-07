import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { buildWidgets } from "./scripts/build-widgets.ts";
import { startTestDatabase } from "./test/database.ts";

await buildWidgets();
const urls = await startTestDatabase();
const enterpriseUrls = await startTestDatabase();
// The Hyperdrive bindings connect as the same limited role as the deployed server.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = urls.app;
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE = enterpriseUrls.app;

export default defineConfig(async () => ({
  plugins: [cloudflareTest({
    wrangler: { configPath: "./wrangler.jsonc" },
    remoteBindings: false,
    miniflare: {
      bindings: {
        BETTER_AUTH_URL: "http://localhost",
        BETTER_AUTH_SECRET: "test-only-secret-with-at-least-32-characters",
        REQUEST_STATE_SECRET: "test-only-request-state-secret-at-least-32-bytes",
        EMBEDDER: "test",
        // Blank, so a local .dev.vars with Stripe test keys never leaks into the tests.
        // Billing tests pass their own keys through billingEnv().
        STRIPE_SECRET_KEY: "",
        STRIPE_WEBHOOK_SECRET: "",
        STRIPE_PRICE_TEAM: "",
        STRIPE_PRICE_BUSINESS: "",
        TEST_URLS: urls,
        TEST_ENTERPRISE_URLS: enterpriseUrls,
        TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, "migrations")),
      },
    },
  })],
  // Keep test discovery in the step's test folder, away from local scratch copies.
  test: { include: ["test/**/*.test.ts"], setupFiles: ["./test/migrate.ts"], testTimeout: 20_000, hookTimeout: 60_000 },
}));
