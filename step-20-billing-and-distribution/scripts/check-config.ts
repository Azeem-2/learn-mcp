// Validates wrangler.jsonc before staging or production deploys.
// Fails if a placeholder ID/URL remains, a binding is missing, or two environments share a resource.
import { readFile } from "node:fs/promises";
import path from "node:path";

export type DeployEnv = "staging" | "production";

export type WranglerEnvConfig = {
  name?: string;
  vars?: Record<string, string>;
  secrets?: { required?: string[] };
  d1_databases?: { binding: string; database_name?: string; database_id?: string }[];
  kv_namespaces?: { binding: string; id?: string }[];
  hyperdrive?: { binding: string; id?: string }[];
  ai?: { binding?: string };
  durable_objects?: { bindings?: { name: string; class_name?: string }[] };
  queues?: {
    producers?: { binding: string; queue?: string }[];
    consumers?: { queue: string; dead_letter_queue?: string }[];
  };
  workflows?: { binding: string; name?: string; class_name?: string }[];
  triggers?: { crons?: string[] };
  routes?: (string | { pattern?: string; custom_domain?: boolean })[];
};

export type WranglerConfig = WranglerEnvConfig & {
  env?: Record<string, WranglerEnvConfig>;
};

const deployEnvs: readonly DeployEnv[] = ["staging", "production"];

// Strips // line comments, /* block comments */, and trailing commas without touching string contents.
export function stripJsonc(raw: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && next === "/") {
      while (i < raw.length && raw[i] !== "\n") i++;
      if (i < raw.length) out += "\n";
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      i += 1;
    } else {
      out += ch;
    }
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

export function parseWranglerConfig(raw: string): WranglerConfig {
  return JSON.parse(stripJsonc(raw)) as WranglerConfig;
}

export function isPlaceholder(value: string | undefined): boolean {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) return true;
  if (/REPLACE_WITH|PLACEHOLDER|YOUR[-_]?SUBDOMAIN|<[^>]+>/i.test(trimmed)) return true;
  // Local dev dummy hex/UUID IDs (e.g. 0000...0018, 1000...0018, 00000000-0000-0000-0000-000000000020).
  if (/^[01]0{20,}[0-9a-f]{0,12}$/i.test(trimmed)) return true;
  if (/^0{8}-0{4}-0{4}-0{4}-0{10,12}[0-9a-f]{0,2}$/i.test(trimmed)) return true;
  return false;
}

function checkEnvironmentBindings(label: string, cfg: WranglerEnvConfig, errors: string[]) {
  if (!cfg.vars?.BETTER_AUTH_URL?.trim()) errors.push(`${label}: missing vars.BETTER_AUTH_URL.`);
  const requiredSecrets = new Set(cfg.secrets?.required ?? []);
  for (const secret of ["BETTER_AUTH_SECRET", "REQUEST_STATE_SECRET", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"]) {
    if (!requiredSecrets.has(secret)) errors.push(`${label}: missing required secret "${secret}".`);
  }
  const d1 = cfg.d1_databases?.find((d) => d.binding === "AUTH_DB");
  if (!d1?.database_name || !d1.database_id) errors.push(`${label}: missing D1 binding AUTH_DB.`);
  const kv = cfg.kv_namespaces?.find((k) => k.binding === "CACHE");
  if (!kv?.id) errors.push(`${label}: missing KV binding CACHE.`);
  for (const binding of ["HYPERDRIVE", "HYPERDRIVE_ENTERPRISE"]) {
    const hd = cfg.hyperdrive?.find((h) => h.binding === binding);
    if (!hd?.id) errors.push(`${label}: missing Hyperdrive binding ${binding}.`);
  }
  if (cfg.ai?.binding !== "AI") errors.push(`${label}: missing AI binding "AI".`);

  const dos = cfg.durable_objects?.bindings ?? [];
  for (const [name, className] of [
    ["USER_STATE", "UserState"],
    ["EVENT_SUBSCRIPTIONS", "EventSubscriptions"],
    ["COMPANY_USAGE", "CompanyUsage"],
  ]) {
    if (!dos.some((b) => b.name === name && b.class_name === className)) {
      errors.push(`${label}: missing Durable Object binding ${name} (${className}).`);
    }
  }

  const producers = cfg.queues?.producers ?? [];
  const consumers = cfg.queues?.consumers ?? [];
  const consumerMap = new Map(consumers.map((c) => [c.queue, c]));
  for (const binding of ["ORDER_IMPORTS", "EVENTS"]) {
    const prod = producers.find((p) => p.binding === binding);
    if (!prod?.queue) {
      errors.push(`${label}: missing queue producer binding ${binding}.`);
      continue;
    }
    const consumer = consumerMap.get(prod.queue);
    if (!consumer) {
      errors.push(`${label}: missing queue consumer for "${prod.queue}".`);
      continue;
    }
    if (!consumer.dead_letter_queue) {
      errors.push(`${label}: queue consumer "${prod.queue}" has no dead_letter_queue.`);
    } else if (!consumerMap.has(consumer.dead_letter_queue)) {
      errors.push(`${label}: missing dead-letter queue consumer for "${consumer.dead_letter_queue}".`);
    }
  }

  const wf = cfg.workflows?.find((w) => w.binding === "SALES_REPORTS" && w.class_name === "GenerateSalesReport");
  if (!wf?.name) errors.push(`${label}: missing Workflow binding SALES_REPORTS (GenerateSalesReport).`);
}

function checkPlaceholders(label: DeployEnv, cfg: WranglerEnvConfig, errors: string[]) {
  const url = cfg.vars?.BETTER_AUTH_URL ?? "";
  if (isPlaceholder(url)) {
    errors.push(`${label}: vars.BETTER_AUTH_URL still contains a placeholder ("${url}").`);
  } else {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:") errors.push(`${label}: vars.BETTER_AUTH_URL must use https.`);
    } catch {
      errors.push(`${label}: vars.BETTER_AUTH_URL is not a valid URL.`);
    }
  }
  for (const d1 of cfg.d1_databases ?? []) {
    if (isPlaceholder(d1.database_id)) errors.push(`${label}: D1 ${d1.binding} still has placeholder database_id.`);
  }
  for (const kv of cfg.kv_namespaces ?? []) {
    if (isPlaceholder(kv.id)) errors.push(`${label}: KV ${kv.binding} still has placeholder id.`);
  }
  for (const hd of cfg.hyperdrive ?? []) {
    if (isPlaceholder(hd.id)) errors.push(`${label}: Hyperdrive ${hd.binding} still has placeholder id.`);
  }
}

type ResourceTag = { kind: string; value: string; owner: string };

function collectResources(owner: string, cfg: WranglerEnvConfig): ResourceTag[] {
  const items: ResourceTag[] = [];
  const push = (kind: string, value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed) items.push({ kind, value: trimmed, owner });
  };
  push("Worker name", cfg.name);
  if (cfg.vars?.BETTER_AUTH_URL) push("BETTER_AUTH_URL", cfg.vars.BETTER_AUTH_URL.replace(/\/+$/, ""));
  for (const d1 of cfg.d1_databases ?? []) {
    push("D1 database_id", d1.database_id);
    push("D1 database_name", d1.database_name);
  }
  for (const kv of cfg.kv_namespaces ?? []) push("KV id", kv.id);
  for (const hd of cfg.hyperdrive ?? []) push("Hyperdrive id", hd.id);
  const queueNames = new Set<string>();
  for (const p of cfg.queues?.producers ?? []) if (p.queue) queueNames.add(p.queue);
  for (const c of cfg.queues?.consumers ?? []) {
    if (c.queue) queueNames.add(c.queue);
    if (c.dead_letter_queue) queueNames.add(c.dead_letter_queue);
  }
  for (const q of queueNames) push("Queue", q);
  for (const wf of cfg.workflows ?? []) push("Workflow", wf.name);
  for (const route of cfg.routes ?? []) {
    push("Route", typeof route === "string" ? route : route.pattern);
  }
  return items;
}

export function checkWranglerConfig(
  config: WranglerConfig,
  options: { env?: DeployEnv; allowPlaceholders?: boolean } = {},
): string[] {
  const errors: string[] = [];
  checkEnvironmentBindings("local", config, errors);

  for (const envName of deployEnvs) {
    const envCfg = config.env?.[envName];
    if (!envCfg) {
      errors.push(`Missing env.${envName} in wrangler.jsonc.`);
      continue;
    }
    if (!envCfg.name?.trim()) errors.push(`${envName}: missing Worker name.`);
    checkEnvironmentBindings(envName, envCfg, errors);
  }

  const staging = config.env?.staging;
  const production = config.env?.production;
  if (staging && (staging.triggers?.crons?.length ?? 0) > 0) {
    errors.push("staging: must not configure cron triggers (free plan allows 5 per account; keep cron on production only).");
  }
  if (production && (production.triggers?.crons?.length ?? 0) === 0) {
    errors.push("production: missing cron trigger for the outbox sweep.");
  }

  // Detect shared resources between staging and production, and duplicate Hyperdrive IDs within one env.
  if (staging && production) {
    const seen = new Map<string, string>();
    for (const item of [...collectResources("staging", staging), ...collectResources("production", production)]) {
      const key = `${item.kind}:${item.value}`;
      const prev = seen.get(key);
      if (prev) {
        const scope = prev === item.owner ? `within ${item.owner}` : `between ${prev} and ${item.owner}`;
        errors.push(`Shared ${item.kind} "${item.value}" ${scope}.`);
      } else {
        seen.set(key, item.owner);
      }
    }
  }

  if (!options.allowPlaceholders) {
    const targets = options.env ? [options.env] : [...deployEnvs];
    for (const envName of targets) {
      const envCfg = config.env?.[envName];
      if (envCfg) checkPlaceholders(envName, envCfg, errors);
    }
  }
  return errors;
}

if (process.argv[1]?.endsWith("check-config.ts")) {
  const args = process.argv.slice(2);
  let targetEnv: DeployEnv | undefined;
  let allowPlaceholders = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--env") {
      const next = args[++i];
      if (next !== "staging" && next !== "production") {
        console.error('Usage: node scripts/check-config.ts [--env staging|production] [--structure-only]');
        process.exit(1);
      }
      targetEnv = next;
    } else if (args[i] === "--structure-only") {
      allowPlaceholders = true;
    } else {
      console.error(`Unknown argument: ${args[i]}`);
      process.exit(1);
    }
  }
  const configPath = path.join(import.meta.dirname, "../wrangler.jsonc");
  const config = parseWranglerConfig(await readFile(configPath, "utf8"));
  const errors = checkWranglerConfig(config, { env: targetEnv, allowPlaceholders });
  if (errors.length > 0) {
    console.error("wrangler.jsonc check FAILED:");
    for (const err of errors) console.error(`- ${err}`);
    process.exit(1);
  }
  console.log(`wrangler.jsonc check passed (${targetEnv ?? "all environments"}${allowPlaceholders ? ", structure only" : ""}).`);
}
