/**
 * The page where a person enters a connection's key (design 032 §5), so that it passes through no
 * client, conversation or log. Its address carries a sealed link in the fragment, which no server
 * sees: opening it changes nothing, and the page posts the link to be shown what it is for.
 *
 * The link is sealed rather than kept, so a client that reads the connection again and again never
 * spoils the address a person has open. It is spent once the connection has its key. It names its
 * organization and is opened here, so what somebody made up reaches no organization's object.
 */

import { seal, unseal } from "../../crypto/seal.js";
import { escapeHtml, PAGE_STYLE, renderConnectionCallback } from "../connection-callback.js";
import { readBoundedText } from "../http.js";
import type { HeaderCredential } from "./contract.js";
import { mayCarryKey } from "./network.js";
import { RemoteFailure, RemoteServer } from "./remote.js";
import type { ConnectionView, RemoteConnectorStore } from "./store.js";

/** A key of the longest length with every character escaped, and the rest of the form. */
const MAX_FORM_BYTES = 32 * 1024;
const MAX_VALUE = 8 * 1024;
const LINK_MS = 30 * 60_000;
const GONE = "This link has expired or was used. Go back to where you started for a new one.";

export async function headerFormLink(
  sealingKey: string | undefined,
  origin: string,
  accountId: string,
  connectionId: string,
): Promise<{ url: string; expiresAt: string }> {
  const expiresAt = Date.now() + LINK_MS;
  const link = await seal(JSON.stringify({ connectionId, expiresAt }), sealingKey, "connector-form", accountId);
  return {
    url: `${origin}/api/managed-agents/connect/header#${new URLSearchParams({ org: accountId, link })}`,
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

/** The connection a link is for, or null for one that is not this organization's, or has expired. */
async function openLink(sealingKey: string | undefined, accountId: string, link: string): Promise<string | null> {
  const opened = await unseal(link, sealingKey, "connector-form", accountId).catch(() => null);
  if (opened === null) return null;
  const { connectionId, expiresAt } = JSON.parse(opened) as { connectionId: string; expiresAt: number };
  return expiresAt > Date.now() ? connectionId : null;
}

export function headerFormPage(): Response {
  const nonce = crypto.randomUUID();
  const script = `(function(){var h=new URLSearchParams(location.hash.slice(1)),f=document.getElementById("f"),o=h.get("org"),l=h.get("link");if(!o||!l){document.getElementById("m").textContent=${JSON.stringify(GONE)};return}f.org.value=o;f.link.value=l;history.replaceState(null,"",location.pathname);f.submit()})();`;
  return page(
    "Enter a key",
    `<form class="card" method="post" id="f"><section class="summary"><h1>Enter a key</h1><p id="m">Opening…</p></section><input type="hidden" name="org"><input type="hidden" name="link"></form><script nonce="${nonce}">${script}</script>`,
    200,
    `script-src 'nonce-${nonce}'; `,
  );
}

/** The page's own post, which shows the form, and the form's, which holds the key. */
export async function submitHeaderForm(
  request: Request,
  sealingKey: string | undefined,
  storeOf: (accountId: string) => RemoteConnectorStore,
): Promise<Response> {
  const form = new URLSearchParams((await readBoundedText(request, MAX_FORM_BYTES)) ?? "");
  const org = form.get("org") ?? "";
  const link = form.get("link") ?? "";
  const connectionId = await openLink(sealingKey, org, link);
  if (!connectionId) return outcome("The service", "error", GONE, 404);
  const store = storeOf(org);
  const view = await store.waitingForHeader(connectionId);
  if (!view) return outcome("The service", "error", GONE, 404);
  if (!form.has("value")) return formPage(view, { org, link, name: "Authorization" }, 200);

  const name = (form.get("name") ?? "").trim();
  const refuse = (message: string) => formPage(view, { org, link, name, message }, 422);
  const header = headerOf(name, (form.get("value") ?? "").trim());
  if (typeof header === "string") return refuse(header);
  // Kept only once the server has taken it.
  const startedAt = Date.now();
  let tools;
  try {
    tools = await new RemoteServer({ url: view.connector.url, credential: header }, () => undefined).listTools();
  } catch (error) {
    if (!(error instanceof RemoteFailure)) throw error;
    return refuse(error.trouble === "sign_in_refused" ? `${view.connector.name} did not accept this key.` : `${error.message}.`);
  }
  if (!(await store.setHeaderCredential(view.connection.id, header))) return outcome(view.connector.name, "error", GONE, 404);
  await store.recordListing(view.connection.id, tools, startedAt);
  return outcome(view.connector.name, "success", "The key works and is saved. Go back to where you started to review the tools it gives.", 200);
}

/** The header to send, or what is wrong with it. */
function headerOf(name: string, value: string): HeaderCredential | string {
  if (!mayCarryKey(name)) return "That header cannot carry a key.";
  if (!value) return "Enter the key.";
  if (value.length > MAX_VALUE || !/^[\x20-\x7e]+$/.test(value)) return "That does not look like a key: it is too long, or has characters a header cannot hold.";
  // What people are given is the key alone; the scheme before it is easily missed.
  return { name, value: /^authorization$/i.test(name) && !value.includes(" ") ? `Bearer ${value}` : value };
}

function formPage(
  { connector, connection }: ConnectionView,
  { org, link, name, message }: { org: string; link: string; name: string; message?: string },
  status: number,
): Response {
  const account = connection.label && connection.label !== connector.name ? ` (${escapeHtml(connection.label)})` : "";
  return page(
    `Connect ${connector.name}`,
    `<form class="card" method="post" autocomplete="off">
      <section class="summary">
        <h1>Connect ${escapeHtml(connector.name)}${account}</h1>
        <p>The key is sent to <code>${escapeHtml(connector.url)}</code> and nowhere else. Enter one only if you started this connection yourself.</p>
        ${message ? `<p class="error" role="alert">${escapeHtml(message)}</p>` : ""}
        <label for="value">Key</label>
        <input class="field" id="value" name="value" type="password" required autofocus autocomplete="off" spellcheck="false">
        <label for="name">Header it goes in</label>
        <input class="field" id="name" name="name" value="${escapeHtml(name)}" required autocomplete="off" spellcheck="false">
        <input type="hidden" name="org" value="${escapeHtml(org)}"><input type="hidden" name="link" value="${escapeHtml(link)}">
      </section>
      <div class="actions"><button class="button primary" type="submit">Connect</button></div>
    </form>`,
    status,
  );
}

const outcome = (provider: string, status: "success" | "error", message: string, code: number): Response =>
  respond(renderConnectionCallback({ provider, status, message }), code);

function page(title: string, body: string, status: number, scripts = ""): Response {
  return respond(
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light">
  <meta name="referrer" content="no-referrer">
  <title>${escapeHtml(title)} · OpenComputer</title>
  <style>
${PAGE_STYLE}    code { font: 13px var(--mono); overflow-wrap: anywhere; }
    label { display: block; margin: 18px 0 6px; font-weight: 500; }
    .field { width: 100%; height: 36px; padding: 0 10px; border: 1px solid var(--border); border-radius: 4px; background: white; color: var(--ink); font: 13px var(--mono); }
    .field:focus-visible { outline: 3px solid hsl(45 5% 48% / .5); outline-offset: 1px; }
    .summary p.error { color: hsl(0 65% 42%); }
  </style>
</head>
<body>
  <header><span class="brand">opencomputer</span></header>
  <main>${body}</main>
</body>
</html>`,
    status,
    scripts,
  );
}

function respond(body: string, status: number, scripts = ""): Response {
  return new Response(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; ${scripts}form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
    },
  });
}
