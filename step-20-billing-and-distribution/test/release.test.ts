import { beforeAll, describe, expect, it } from "vitest";
import rawBaseline from "../evals/baseline.json";
import { evalBaselineSchema, meetsBaseline, requiredPassRate } from "../evals/scoring";
import pkg from "../package.json";
import { checkWranglerConfig, isPlaceholder, parseWranglerConfig } from "../scripts/check-config";
import type { WranglerConfig } from "../scripts/check-config";
import { isEventsDlq, isEventsQueue, stagingEventsDlqName, stagingEventsQueueName } from "../src/events";
import { isImportDlq, isImportQueue, stagingImportDlqName, stagingImportQueueName } from "../src/imports";
import testplan from "../TESTPLAN.md";
import wranglerRaw from "../wrangler.jsonc?raw";
import { rpc } from "./mcp-http";
import { connect, fetchWorker } from "./oauth";
import type { Person } from "./oauth";

let ada: Person;
beforeAll(async () => { ada = await connect("Ada"); });

function filledConfig(): WranglerConfig {
  const cfg = parseWranglerConfig(wranglerRaw);
  const staging = cfg.env!.staging;
  staging.vars = { ...staging.vars, BETTER_AUTH_URL: "https://learn-mcp-step-20-staging.stockroom.workers.dev" };
  staging.d1_databases![0].database_id = "11111111-2222-4333-8444-555555555551";
  staging.kv_namespaces![0].id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1";
  staging.hyperdrive![0].id = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb1";
  staging.hyperdrive![1].id = "ccccccccccccccccccccccccccccccc1";

  const prod = cfg.env!.production;
  prod.vars = { ...prod.vars, BETTER_AUTH_URL: "https://learn-mcp-step-20.stockroom.workers.dev" };
  prod.d1_databases![0].database_id = "11111111-2222-4333-8444-555555555552";
  prod.kv_namespaces![0].id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2";
  prod.hyperdrive![0].id = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2";
  prod.hyperdrive![1].id = "ccccccccccccccccccccccccccccccc2";
  return cfg;
}

describe("GET /health", () => {
  it("returns only status and version with no auth, no secrets, and no tenant data", async () => {
    const response = await fetchWorker(new Request("http://localhost/health"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json<Record<string, unknown>>();
    expect(Object.keys(body).sort()).toEqual(["status", "version"]);
    expect(body).toEqual({ status: "ok", version: pkg.version });

    const head = await fetchWorker(new Request("http://localhost/health", { method: "HEAD" }));
    expect(head.status).toBe(200);

    const post = await fetchWorker(new Request("http://localhost/health", { method: "POST" }));
    expect(post.status).toBe(405);
  });
});

describe("wrangler.jsonc and scripts/check-config.ts", () => {
  it("validates the shipped wrangler.jsonc structure", () => {
    const shipped = parseWranglerConfig(wranglerRaw);
    expect(shipped.env?.staging?.name).toBe("learn-mcp-step-20-staging");
    expect(shipped.env?.production?.name).toBe("learn-mcp-step-20");
    expect(shipped.env?.staging?.triggers?.crons ?? []).toEqual([]);
    expect(shipped.env?.production?.triggers?.crons).toEqual(["0 */6 * * *"]);

    expect(checkWranglerConfig(shipped, { allowPlaceholders: true })).toEqual([]);
  });

  it("passes when staging and production have real distinct IDs, and fails on placeholders, missing bindings, or shared resources", () => {
    expect(checkWranglerConfig(filledConfig())).toEqual([]);
    expect(isPlaceholder("REPLACE_WITH_STAGING_CACHE_KV_ID")).toBe(true);
    expect(isPlaceholder("00000000000000000000000000000020")).toBe(true);
    expect(isPlaceholder("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1")).toBe(false);

    // Placeholder left in one field.
    const withPlaceholder = filledConfig();
    withPlaceholder.env!.production.kv_namespaces![0].id = "REPLACE_WITH_PRODUCTION_CACHE_KV_ID";
    expect(checkWranglerConfig(withPlaceholder, { env: "production" }).some((e) => e.includes("KV CACHE"))).toBe(true);
    expect(checkWranglerConfig(withPlaceholder, { env: "staging" })).toEqual([]);

    // Missing binding in one environment.
    const missingBinding = filledConfig();
    missingBinding.env!.staging.ai = undefined;
    missingBinding.env!.production.workflows = [];
    const missingErrors = checkWranglerConfig(missingBinding);
    expect(missingErrors.some((e) => e.includes("staging: missing AI"))).toBe(true);
    expect(missingErrors.some((e) => e.includes("production: missing Workflow"))).toBe(true);

    // Shared resources across staging and production, and duplicate Hyperdrive inside one env.
    const shared = filledConfig();
    shared.env!.staging.d1_databases![0].database_id = shared.env!.production.d1_databases![0].database_id;
    shared.env!.staging.queues!.producers![0].queue = shared.env!.production.queues!.producers![0].queue;
    shared.env!.production.hyperdrive![1].id = shared.env!.production.hyperdrive![0].id;
    const sharedErrors = checkWranglerConfig(shared);
    expect(sharedErrors.some((e) => e.includes("Shared D1 database_id"))).toBe(true);
    expect(sharedErrors.some((e) => e.includes("Shared Queue"))).toBe(true);
    expect(sharedErrors.some((e) => e.includes("Shared Hyperdrive id") && e.includes("within production"))).toBe(true);

    // Cron on staging is rejected (free plan 5-cron limit).
    const stagingCron = filledConfig();
    stagingCron.env!.staging.triggers = { crons: ["0 */6 * * *"] };
    expect(checkWranglerConfig(stagingCron).some((e) => e.includes("staging: must not configure cron"))).toBe(true);
  });

  it("recognizes both staging and production queue names in queue routing helpers", () => {
    expect(isEventsQueue(stagingEventsQueueName)).toBe(true);
    expect(isEventsDlq(stagingEventsDlqName)).toBe(true);
    expect(isImportQueue(stagingImportQueueName)).toBe(true);
    expect(isImportDlq(stagingImportDlqName)).toBe(true);
    expect(isEventsQueue("unknown-queue")).toBe(false);
    expect(isImportQueue("unknown-queue")).toBe(false);
  });
});

describe("TESTPLAN.md coverage", () => {
  it("lists every registered tool and widget for all three clients", async () => {
    const { tools } = (await rpc(ada, "tools/list")).result as { tools: { name: string }[] };
    const { resources } = (await rpc(ada, "resources/list")).result as { resources: { name: string; uri: string }[] };

    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      expect(testplan, `TESTPLAN.md is missing tool "${tool.name}"`).toContain(`\`${tool.name}\``);
    }

    const widgets = resources.filter((r) => r.uri.startsWith("ui://"));
    expect(widgets.length).toBeGreaterThan(0);
    for (const widget of widgets) {
      expect(testplan, `TESTPLAN.md is missing widget URI "${widget.uri}"`).toContain(widget.uri);
      expect(testplan, `TESTPLAN.md is missing widget name "${widget.name}"`).toContain(`\`${widget.name}\``);
    }

    for (const client of ["claude.ai", "Claude Desktop", "ChatGPT"]) {
      expect(testplan).toContain(client);
    }
  });
});

describe("evals/baseline.json", () => {
  it("parses cleanly and gates pass rates against the saved baseline", () => {
    const baseline = evalBaselineSchema.parse(rawBaseline);
    expect(requiredPassRate(baseline)).toBeGreaterThanOrEqual(0.9);
    expect(meetsBaseline(baseline.passRate, baseline)).toBe(true);
    expect(meetsBaseline(baseline.passRate - 0.01, baseline)).toBe(false);
    const stricter = { ...baseline, passRate: 0.95 };
    expect(meetsBaseline(0.92, stricter)).toBe(false);
    expect(meetsBaseline(0.95, stricter)).toBe(true);
  });
});
