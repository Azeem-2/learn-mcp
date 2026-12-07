// The three pages a person sees while connecting Claude or ChatGPT. Better Auth redirects here
// with the signed OAuth request in the page's query string. Each page posts it back, and the
// reply names the next page. Text from the server is only ever set with textContent.
const script = `
const $ = (id) => document.getElementById(id);
const page = new URLSearchParams(location.search);

// Send back only the parameters the server signed.
function signedQuery() {
  const names = new Set(page.getAll("ba_param"));
  const signed = new URLSearchParams();
  for (const [key, value] of page) if (key === "sig" || key === "ba_param" || names.has(key)) signed.append(key, value);
  return signed.has("sig") ? signed.toString() : undefined;
}

async function call(path, body, headers) {
  const response = await fetch("/api/auth" + path, body && {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.message || data?.error_description || "Something went wrong. Start again from your AI app.");
  return data;
}

async function submit(action) {
  $("error").textContent = "";
  for (const button of document.querySelectorAll("button")) button.disabled = true;
  try {
    const next = await action();
    if (next?.url) return location.assign(next.url);
    $("error").textContent = "You're signed in. Add this server in your AI app to connect it.";
  } catch (error) {
    $("error").textContent = error.message;
  }
  for (const button of document.querySelectorAll("button")) button.disabled = false;
}

const steps = {
  signIn() {
    $("form").addEventListener("submit", (event) => {
      event.preventDefault();
      const creating = event.submitter?.value === "create";
      const email = $("email").value, password = $("password").value;
      submit(() => call(creating ? "/sign-up/email" : "/sign-in/email", {
        email, password, ...(creating && { name: $("name").value.trim() || email.split("@")[0] }), oauth_query: signedQuery(),
      }));
    });
  },
  async chooseCompany() {
    for (const company of await call("/organization/list")) {
      const button = document.createElement("button");
      button.textContent = company.name;
      button.addEventListener("click", () => submit(async () => {
        await call("/organization/set-active", { organizationId: company.id });
        return call("/oauth2/continue", { postLogin: true, oauth_query: signedQuery() });
      }));
      $("companies").append(button);
    }
  },
  async consent() {
    const [client, current, companies] = await Promise.all([
      call("/oauth2/public-client?client_id=" + encodeURIComponent(page.get("client_id"))),
      call("/get-session"), call("/organization/list"),
    ]);
    $("client").textContent = client.client_name || "An AI app";
    const callback = new URL(page.get("redirect_uri"));
    // Only a web address proves who receives the answer, so anything else is shown in full.
    $("returns").textContent = callback.protocol === "https:" ? callback.host : callback.href;
    $("local").hidden = callback.protocol === "https:";
    $("scopes").textContent = page.get("scope");
    const company = current.session.activeOrganizationId;
    $("company").textContent = companies.find(({ id }) => id === company)?.name || "your company";
    const answer = (accept) => submit(() => call("/oauth2/consent", { accept, oauth_query: signedQuery() }, { "x-company": company }));
    $("allow").addEventListener("click", () => answer(true));
    $("deny").addEventListener("click", () => answer(false));
  },
  async acceptInvitation() {
    const id = page.get("id");
    const invitation = await call("/organization/get-invitation?id=" + encodeURIComponent(id));
    $("company").textContent = invitation.organizationName;
    $("role").textContent = invitation.role;
    $("accept").addEventListener("click", () => submit(async () => {
      await call("/organization/accept-invitation", { invitationId: id });
      throw new Error("You've joined. Connect this server in your AI app and choose the company.");
    }));
  },
  async connections() {
    const [consents, companies] = await Promise.all([call("/oauth2/get-consents"), call("/organization/list")]);
    if (!consents.length) $("error").textContent = "No apps are connected.";
    for (const { id, clientId, referenceId } of consents) {
      const client = await call("/oauth2/public-client?client_id=" + encodeURIComponent(clientId));
      const button = document.createElement("button");
      button.textContent = "Disconnect " + (client.client_name || "an AI app") + " from " + (companies.find((company) => company.id === referenceId)?.name || "a company you left");
      button.addEventListener("click", () => submit(async () => {
        await call("/oauth2/delete-consent", { id });
        return { url: location.href };
      }));
      $("connections").append(button);
    }
  },
  billingDone() {},
};
Promise.resolve(steps[document.body.dataset.step]()).catch((error) => { $("error").textContent = error.message; });
`;

const style = `
:root { color-scheme: light dark; font: 16px/1.5 system-ui, sans-serif; }
body { max-width: 24rem; margin: 10vh auto; padding: 0 1rem; }
label, input, button { display: block; width: 100%; box-sizing: border-box; font: inherit; }
input, button { margin: .25rem 0 1rem; padding: .6rem; }
#error { color: light-dark(#b00020, #ff8a80); }
`;

const pages: Record<string, { step: string; title: string; body: string }> = {
  "/sign-in": {
    step: "signIn",
    title: "Sign in to Stockroom",
    body: `<form id="form">
      <label>Email <input id="email" type="email" autocomplete="username" required></label>
      <label>Password <input id="password" type="password" autocomplete="current-password" minlength="12" required></label>
      <button value="sign-in">Sign in</button>
      <label>Your name (new accounts only) <input id="name" autocomplete="name" maxlength="80"></label>
      <button value="create">Create account</button>
    </form>`,
  },
  "/choose-company": {
    step: "chooseCompany",
    title: "Choose a company",
    body: `<p>This connection will only reach the company you choose.</p><div id="companies"></div>`,
  },
  "/consent": {
    step: "consent",
    title: "Allow this connection?",
    body: `<p><strong id="client"></strong> (returns to <span id="returns"></span>) wants to use your Stockroom tools for <strong id="company"></strong>.</p>
      <p>Access requested: <span id="scopes"></span></p>
      <p id="local" hidden>This is an app on a device, not a website. Allow it only if you just started connecting it yourself.</p>
      <button id="allow">Allow</button><button id="deny">Deny</button>`,
  },
  "/accept-invitation": {
    step: "acceptInvitation",
    title: "Join a company",
    body: `<p>You're invited to join <strong id="company">a company</strong> as <span id="role">a member</span>.</p>
      <p><a href="/sign-in">Sign in</a> with the invited email first, then open this link again.</p><button id="accept">Join</button>`,
  },
  "/connections": {
    step: "connections",
    title: "Connected apps",
    body: `<p>A disconnected app loses access within an hour. <a href="/sign-in">Sign in</a> first if this list doesn't load.</p><div id="connections"></div>`,
  },
  "/billing/success": {
    step: "billingDone",
    title: "Checkout complete",
    body: `<p>Thank you. Your company's plan updates automatically once Stripe confirms payment. Return to Claude or ChatGPT and run <strong>get_my_plan</strong> to check.</p>`,
  },
  "/billing/cancel": {
    step: "billingDone",
    title: "Checkout cancelled",
    body: `<p>No payment was taken and your company's plan did not change. You can return to Claude or ChatGPT.</p>`,
  },
  "/billing/return": {
    step: "billingDone",
    title: "Returned from billing portal",
    body: `<p>If you updated your subscription, your company's plan updates automatically once Stripe confirms it. Return to Claude or ChatGPT and run <strong>get_my_plan</strong> to check.</p>`,
  },
};

export function authPage(pathname: string): Response | null {
  const page = pages[pathname];
  if (!page) return null;
  const nonce = crypto.randomUUID();
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${page.title}</title>
<style nonce="${nonce}">${style}</style></head><body data-step="${page.step}"><main><h1>${page.title}</h1>
${page.body}<p id="error" role="alert"></p></main><script nonce="${nonce}" type="module">${script}</script></body></html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      // frame-ancestors stops another site from hiding the Allow button inside a frame.
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    },
  });
}
