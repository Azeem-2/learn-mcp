export const maxWebhookBodyBytes = 256 * 1024;
export const maxVerificationResponseBytes = 4 * 1024;
export const maxWebhookUrlLength = 2_048;
export const webhookTimeoutMs = 5_000;
const dohEndpoint = "https://cloudflare-dns.com/dns-query";
const blockedSuffixes = [".localhost", ".local", ".internal", ".arpa"];

export type DeliveryErrorReason = "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "challenge_failed";
export type ValidatedWebhookUrl = { ok: true; url: string; hostname: string; isIpLiteral: boolean } | { ok: false; reason: string };
export type WebhookPostResult =
  | { ok: true; status: number; body: string }
  | { ok: false; status?: number; reason: DeliveryErrorReason; redirected?: boolean };

function parseIpv4Part(part: string): number | null {
  if (/^0x[0-9a-f]+$/i.test(part)) return Number.parseInt(part.slice(2), 16);
  if (/^0[0-7]+$/.test(part)) return Number.parseInt(part, 8);
  return /^\d+$/.test(part) ? Number(part) : null;
}

// Parses dotted-quad, shorthand (127.1), decimal (2130706433), hex (0x7f000001) and octal IPv4 forms.
export function parseIpv4(host: string): number | null {
  const parts = host.split(".");
  if (parts.length < 1 || parts.length > 4) return null;
  const nums = parts.map(parseIpv4Part);
  if (nums.some((n) => n === null || !Number.isSafeInteger(n) || n < 0)) return null;
  const values = nums as number[];
  const last = values[values.length - 1];
  if (last >= 2 ** (8 * (5 - values.length))) return null;
  let result = last;
  for (let i = 0; i < values.length - 1; i++) {
    if (values[i] > 255) return null;
    result += values[i] * 2 ** (8 * (3 - i));
  }
  return result >>> 0;
}

// Rejects all IANA IPv4 Special-Purpose ranges (private, loopback, link-local, CGNAT, multicast, reserved).
export function isPublicIpv4(ip: number): boolean {
  const [a, b, c] = [(ip >>> 24) & 0xff, (ip >>> 16) & 0xff, (ip >>> 8) & 0xff];
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && ((b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99) || b === 168)) return false;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
  return !(a === 203 && b === 0 && c === 113);
}

export function parseIpv6(raw: string): Uint16Array | null {
  const text = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  if (!text || text.includes("%")) return null;
  const sides = text.split("::");
  if (sides.length > 2) return null;

  const expand = (side: string): number[] | null => {
    if (!side) return [];
    const out: number[] = [];
    const tokens = side.split(":");
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].includes(".")) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4(tokens[i]);
        if (v4 === null) return null;
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else if (/^[0-9a-f]{1,4}$/i.test(tokens[i])) {
        out.push(Number.parseInt(tokens[i], 16));
      } else {
        return null;
      }
    }
    return out;
  };

  const left = expand(sides[0]);
  const right = sides.length === 2 ? expand(sides[1]) : [];
  if (!left || !right) return null;
  const fill = sides.length === 2 ? 8 - (left.length + right.length) : 0;
  if (fill < 0 || (sides.length === 2 && fill === 0) || (sides.length === 1 && left.length !== 8)) return null;
  return Uint16Array.from([...left, ...Array.from({ length: fill }, () => 0), ...right]);
}

// Allows only global unicast (2000::/3) minus special-purpose subranges (Teredo, docs, 6to4, ORCHID).
// Automatically blocks ::, ::1, ::ffff:0:0/96 (IPv4-mapped IPv6), fc00::/7, fe80::/10 and ff00::/8.
export function isPublicIpv6(groups: Uint16Array): boolean {
  const [g0, g1] = groups;
  if ((g0 & 0xe000) !== 0x2000 || g0 === 0x2002) return false;
  if (g0 === 0x2001 && (g1 === 0x0000 || g1 === 0x0002 || g1 === 0x0db8 || (g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020)) return false;
  return !(g0 === 0x3fff && (g1 & 0xf000) === 0x0000);
}

export function isPublicIp(address: string): boolean {
  if (address.includes(":") || address.startsWith("[")) {
    const v6 = parseIpv6(address);
    return v6 !== null && isPublicIpv6(v6);
  }
  const v4 = parseIpv4(address);
  return v4 !== null && isPublicIpv4(v4);
}

export function validateWebhookUrl(raw: string): ValidatedWebhookUrl {
  if (raw.length > maxWebhookUrlLength) {
    return { ok: false, reason: `Webhook URL must be at most ${maxWebhookUrlLength} characters.` };
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, reason: "Webhook URL is not valid." };
  }
  if (parsed.protocol !== "https:") return { ok: false, reason: "Webhook URL must use https." };
  if (parsed.port !== "" && parsed.port !== "443") return { ok: false, reason: "Webhook URL must use port 443." };
  if (parsed.username !== "" || parsed.password !== "" || /^https:\/\/[^/?#]*@/i.test(raw)) {
    return { ok: false, reason: "Webhook URL must not include credentials." };
  }

  const rawHost = parsed.hostname.toLowerCase();
  const host = rawHost.replace(/\.+$/, "");
  if (!host) return { ok: false, reason: "Webhook URL must include a host." };
  if (rawHost.startsWith("[") || rawHost.includes(":")) {
    const v6 = parseIpv6(rawHost);
    return v6 && isPublicIpv6(v6) ? { ok: true, url: parsed.toString(), hostname: rawHost, isIpLiteral: true } : { ok: false, reason: "Webhook URL must point to a public address." };
  }
  const v4 = parseIpv4(host);
  if (v4 !== null) {
    return isPublicIpv4(v4) ? { ok: true, url: parsed.toString(), hostname: host, isIpLiteral: true } : { ok: false, reason: "Webhook URL must point to a public address." };
  }
  if (host === "localhost" || blockedSuffixes.some((suffix) => host.endsWith(suffix))) {
    return { ok: false, reason: "Webhook URL must not target a local or internal host." };
  }
  if (!host.includes(".") || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) {
    return { ok: false, reason: "Webhook URL must use a valid public domain name." };
  }
  return { ok: true, url: parsed.toString(), hostname: host, isIpLiteral: false };
}

type DohResponse = { Status?: number; Answer?: { type?: number; data?: string }[] };

async function queryDoh(hostname: string, type: "A" | "AAAA"): Promise<string[] | null> {
  try {
    const response = await fetch(`${dohEndpoint}?name=${encodeURIComponent(hostname)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
      redirect: "manual",
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const json = await response.json<DohResponse>();
    if (json.Status !== 0 && json.Status !== 3) return null;
    const wanted = type === "A" ? 1 : 28;
    return (json.Answer ?? []).filter((a) => a.type === wanted && typeof a.data === "string").map((a) => a.data as string);
  } catch {
    return null;
  }
}

// Resolves A and AAAA over Cloudflare DoH before each delivery and refuses if any address is
// non-public. DNS can still change between this check and fetch() because Workers' fetch cannot pin
// a resolved IP with custom TLS SNI; checking right before each delivery narrows the rebinding window.
export async function verifyPublicHost(rawUrl: string): Promise<{ ok: true; url: string } | { ok: false; reason: DeliveryErrorReason }> {
  const checked = validateWebhookUrl(rawUrl);
  if (!checked.ok) return { ok: false, reason: "connection_refused" };
  if (checked.isIpLiteral) return { ok: true, url: checked.url };
  const [v4, v6] = await Promise.all([queryDoh(checked.hostname, "A"), queryDoh(checked.hostname, "AAAA")]);
  if (v4 === null || v6 === null) return { ok: false, reason: "connection_refused" };
  const addresses = [...v4, ...v6];
  return addresses.length > 0 && addresses.every(isPublicIp) ? { ok: true, url: checked.url } : { ok: false, reason: "connection_refused" };
}

function classifyFetchError(error: unknown): DeliveryErrorReason {
  if (error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError")) return "timeout";
  const text = error instanceof Error ? `${error.name} ${error.message}`.toLowerCase() : "";
  if (text.includes("timeout") || text.includes("abort")) return "timeout";
  return text.includes("tls") || text.includes("ssl") || text.includes("cert") ? "tls_error" : "connection_refused";
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let [text, total] = ["", 0];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      total += value.byteLength;
      if (total > maxBytes) { await reader.cancel().catch(() => {}); return null; }
      text += decoder.decode(value, { stream: true });
    }
  } finally { reader.releaseLock(); }
}

export async function postWebhook(
  rawUrl: string,
  body: string,
  headers: Record<string, string>,
  options: { timeoutMs?: number; maxResponseBytes?: number } = {},
): Promise<WebhookPostResult> {
  if (new TextEncoder().encode(body).byteLength > maxWebhookBodyBytes) return { ok: false, status: 413, reason: "http_4xx" };
  const host = await verifyPublicHost(rawUrl);
  if (!host.ok) return { ok: false, reason: host.reason };
  try {
    const response = await fetch(host.url, {
      method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(options.timeoutMs ?? webhookTimeoutMs),
    });
    if (response.status >= 200 && response.status < 300) {
      if (!options.maxResponseBytes) {
        await response.body?.cancel().catch(() => {});
        return { ok: true, status: response.status, body: "" };
      }
      const text = await readBoundedText(response, options.maxResponseBytes);
      return text === null ? { ok: false, status: response.status, reason: "challenge_failed" } : { ok: true, status: response.status, body: text };
    }
    await response.body?.cancel().catch(() => {});
    if (response.status >= 300 && response.status < 400) return { ok: false, status: response.status, reason: "http_4xx", redirected: true };
    return { ok: false, status: response.status, reason: response.status >= 500 ? "http_5xx" : "http_4xx" };
  } catch (error) {
    return { ok: false, reason: classifyFetchError(error) };
  }
}
