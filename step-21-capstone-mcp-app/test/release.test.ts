import { beforeAll, describe, expect, it } from "vitest";
import rawBaseline from "../evals/baseline.json";
import { evalBaselineSchema, meetsBaseline, requiredPassRate } from "../evals/scoring";
import pkg from "../package.json";
import { checkWranglerConfig, isPlaceholder, parseWranglerConfig } from "../scripts/check-config";
import type { WranglerConfig } from "../scripts/check-config";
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
  staging.vars = { ...staging.vars, BETTER_AUTH_URL: "https://learn-mcp-step-21-staging.stockroom.workers.dev" };
  staging.d1_databases![0].database_id = "11111111-2222-4333-8444-555555555551";
  staging.hyperdrive![0].id = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb1";

  const prod = cfg.env!.production;
  prod.vars = { ...prod.vars, BETTER_AUTH_URL: "https://learn-mcp-step-21.stockroom.workers.dev" };
  prod.d1_databases![0].database_id = "11111111-2222-4333-8444-555555555552";
  prod.hyperdrive![0].id = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2";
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

    expect((await fetchWorker(new Request("http://localhost/health", { method: "HEAD" }))).status).toBe(200);
    expect((await fetchWorker(new Request("http://localhost/health", { method: "POST" }))).status).toBe(405);
  });
});

describe("wrangler.jsonc and scripts/check-config.ts", () => {
  it("validates the shipped wrangler.jsonc structure (passes with placeholders or real IDs)", () => {
    const shipped = parseWranglerConfig(wranglerRaw);
    expect(shipped.env?.staging?.name).toBe("learn-mcp-step-21-staging");
    expect(shipped.env?.production?.name).toBe("learn-mcp-step-21");
    expect(shipped.hyperdrive).toHaveLength(1);
    expect(shipped.env?.staging?.hyperdrive).toHaveLength(1);
    expect(shipped.env?.production?.hyperdrive).toHaveLength(1);
    expect(checkWranglerConfig(shipped, { allowPlaceholders: true })).toEqual([]);
  });

  it("passes with distinct real IDs and fails on placeholders, missing bindings, extra Hyperdrive or shared resources", () => {
    expect(checkWranglerConfig(filledConfig())).toEqual([]);
    expect(isPlaceholder("REPLACE_WITH_STAGING_HYPERDRIVE_ID")).toBe(true);
    expect(isPlaceholder("00000000000000000000000000000021")).toBe(true);
    expect(isPlaceholder("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb1")).toBe(false);

    const withPlaceholder = filledConfig();
    withPlaceholder.env!.production.hyperdrive![0].id = "REPLACE_WITH_PRODUCTION_HYPERDRIVE_ID";
    expect(checkWranglerConfig(withPlaceholder, { env: "production" }).some((e) => e.includes("Hyperdrive HYPERDRIVE"))).toBe(true);
    expect(checkWranglerConfig(withPlaceholder, { env: "staging" })).toEqual([]);

    const missingBinding = filledConfig();
    missingBinding.env!.staging.durable_objects = { bindings: [] };
    expect(checkWranglerConfig(missingBinding).some((e) => e.includes("staging: missing Durable Object"))).toBe(true);

    const extraHyperdrive = filledConfig();
    extraHyperdrive.env!.production.hyperdrive!.push({ binding: "HYPERDRIVE_EXTRA", id: "ccccccccccccccccccccccccccccccc2" });
    expect(checkWranglerConfig(extraHyperdrive).some((e) => e.includes("expected exactly one Hyperdrive"))).toBe(true);

    const shared = filledConfig();
    shared.env!.staging.d1_databases![0].database_id = shared.env!.production.d1_databases![0].database_id;
    shared.env!.staging.hyperdrive![0].id = shared.env!.production.hyperdrive![0].id;
    const sharedErrors = checkWranglerConfig(shared);
    expect(sharedErrors.some((e) => e.includes("Shared D1 database_id"))).toBe(true);
    expect(sharedErrors.some((e) => e.includes("Shared Hyperdrive id"))).toBe(true);
  });
});

describe("TESTPLAN.md coverage", () => {
  it("lists every registered tool and widget for all three clients (remains green when boxes are ticked)", async () => {
    const { tools } = (await rpc(ada, "tools/list")).result as { tools: { name: string }[] };
    const { resources } = (await rpc(ada, "resources/list")).result as { resources: { name: string; uri: string }[] };

    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      expect(testplan, `TESTPLAN.md is missing tool "${tool.name}"`).toContain(`\`${tool.name}\``);
    }

    const widgets = resources.filter((r) => r.uri.startsWith("ui://"));
    expect(widgets.length).toBe(4);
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
  });
});
