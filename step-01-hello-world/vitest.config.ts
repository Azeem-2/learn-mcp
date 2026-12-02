import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" }, remoteBindings: false })],
  // Keep test discovery in the step's test folder, away from local scratch copies.
  test: { include: ["test/**/*.test.ts"] },
});
