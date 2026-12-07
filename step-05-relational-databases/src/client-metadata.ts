// Claude and ChatGPT identify themselves with a Client ID Metadata Document (CIMD): their
// client_id is an HTTPS URL that this server fetches. Fetching a URL chosen by a stranger is a
// server-side request forgery risk, so only these publishers' hosts are ever fetched. Other
// clients can use Dynamic Client Registration, the fallback the MCP spec still allows.
const publishers = new Set(["claude.ai", "claude.com", "chatgpt.com"]);

export function isAllowedMetadataUrl(value: string) {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" && url.port === "" && !url.username && !url.password && publishers.has(url.hostname);
}

// Better Auth asks for redirect: "error", which a Worker's fetch doesn't support. With "manual"
// a redirect comes back as a normal 3xx response, and it is refused here. 304 Not Modified is not
// a redirect: it is how a cached document is revalidated with If-None-Match.
export async function fetchClientMetadata(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = input instanceof Request ? input.url : String(input);
  if (!isAllowedMetadataUrl(url)) throw new TypeError("This client metadata host is not allowed.");
  const response = await fetch(url, { ...init, redirect: "manual" });
  if (response.status >= 300 && response.status < 400 && response.status !== 304) {
    await response.body?.cancel();
    throw new TypeError("Client metadata redirects are not allowed.");
  }
  return response;
}
