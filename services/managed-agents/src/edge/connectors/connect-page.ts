/**
 * The pages where a person gives a connection its credential (design 032 §5): a key typed in
 * (./header-form.ts) or a sign-in at the service (./sign-in.ts). An address carries a sealed link in
 * the fragment, which no server sees: opening it changes nothing, and the page posts the link to be
 * shown what it is for.
 *
 * The link is sealed rather than kept, so a client that reads the connection again and again never
 * spoils the address a person has open. It is spent once the connection has its credential. It names
 * its organization and is opened here, so what somebody made up reaches no organization's object.
 *
 * Only who started the connection may finish it, by their dashboard session: a link sent to another
 * person would otherwise give the sender the use of that person's account.
 */

import { seal, unseal } from "../../crypto/seal.js";
import { escapeHtml, PAGE_STYLE, renderConnectionCallback } from "../connection-callback.js";
import type { ConnectionView, RemoteConnectorStore } from "./store.js";

const LINK_MS = 30 * 60_000;
export const GONE = "This link has expired or was used. Go back to where you started for a new one.";

/** How a connection gets its credential; the page for it has an address of its own. */
export type ConnectWay = "header" | "oauth";
const PATHS: Record<ConnectWay, string> = { header: "header", oauth: "sign-in" };
const PAGES = "/api/managed-agents/connect";

export interface ConnectDeps {
  sealingKey: string | undefined;
  /** Where people open this deployment. */
  origin: string;
  /** Who is signed in to the dashboard in this browser. */
  userId: string | null;
  storeOf: (accountId: string) => RemoteConnectorStore;
}

export async function connectLink(
  sealingKey: string | undefined,
  origin: string,
  way: ConnectWay,
  accountId: string,
  connectionId: string,
): Promise<{ url: string; expiresAt: string }> {
  const expiresAt = Date.now() + LINK_MS;
  const link = await seal(JSON.stringify({ way, connectionId, expiresAt }), sealingKey, "connector-form", accountId);
  return {
    url: `${origin}${pageAddress(way, accountId, link)}`,
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

const pageAddress = (way: ConnectWay, org: string, link: string): string => `${PAGES}/${PATHS[way]}#${new URLSearchParams({ org, link })}`;

/** The connection a link is for, or null for one that is not this organization's or this page's, or has expired. */
async function openLink(sealingKey: string | undefined, way: ConnectWay, accountId: string, link: string): Promise<string | null> {
  const opened = await unseal(link, sealingKey, "connector-form", accountId).catch(() => null);
  if (opened === null) return null;
  const sealed = JSON.parse(opened) as { way: ConnectWay; connectionId: string; expiresAt: number };
  return sealed.way === way && sealed.expiresAt > Date.now() ? sealed.connectionId : null;
}

/** What a page's post is for, once its link is good and the person is who started the connection; else what to answer. */
export async function openForm(
  form: URLSearchParams,
  way: ConnectWay,
  deps: ConnectDeps,
): Promise<{ org: string; link: string; store: RemoteConnectorStore; view: ConnectionView } | Response> {
  const org = form.get("org") ?? "";
  const link = form.get("link") ?? "";
  const connectionId = await openLink(deps.sealingKey, way, org, link);
  if (!connectionId) return outcome("The service", "error", GONE, 404);
  if (!deps.userId) return signInFirst(pageAddress(way, org, link));
  const store = deps.storeOf(org);
  const view = await store.waiting(connectionId, way);
  if (!view) return outcome("The service", "error", GONE, 404);
  if (view.connection.ownerUserId !== deps.userId) return outcome("The service", "error", NOT_YOURS, 403);
  return { org, link, store, view };
}

export const NOT_YOURS = "Another person started this connection, and only they can finish it. If that was you, sign in to OpenComputer as the person who started it.";

function signInFirst(returnTo: string): Response {
  const title = "Sign in to OpenComputer";
  return page(
    title,
    `<div class="card"><section class="summary"><h1>${title}</h1><p>Only the person who started this connection can finish it.</p></section><div class="actions"><a class="button primary" href="/auth/login?${escapeHtml(String(new URLSearchParams({ returnTo })))}">Sign in</a></div></div>`,
    401,
  );
}

/** What an address opens: it posts the link out of its fragment to itself. */
export function openingPage(title: string): Response {
  const nonce = crypto.randomUUID();
  const script = `(function(){var h=new URLSearchParams(location.hash.slice(1)),f=document.getElementById("f"),o=h.get("org"),l=h.get("link");if(!o||!l){document.getElementById("m").textContent=${JSON.stringify(GONE)};return}f.org.value=o;f.link.value=l;history.replaceState(null,"",location.pathname);f.submit()})();`;
  return page(
    title,
    `<form class="card" method="post" id="f"><section class="summary"><h1>${escapeHtml(title)}</h1><p id="m">Opening…</p></section><input type="hidden" name="org"><input type="hidden" name="link"></form><script nonce="${nonce}">${script}</script>`,
    200,
    `script-src 'nonce-${nonce}'; `,
  );
}

/** The heading of a page about one connection. */
export function connectHeading({ connector, connection }: ConnectionView): string {
  const account = connection.label && connection.label !== connector.name ? ` (${escapeHtml(connection.label)})` : "";
  return `<h1>Connect ${escapeHtml(connector.name)}${account}</h1>`;
}

/** What carries the link through a form. */
export const linkFields = (org: string, link: string): string =>
  `<input type="hidden" name="org" value="${escapeHtml(org)}"><input type="hidden" name="link" value="${escapeHtml(link)}">`;

export const outcome = (provider: string, status: "success" | "error", message: string, code: number, headers: Record<string, string> = {}): Response =>
  respond(renderConnectionCallback({ provider, status, message }), code, "", headers);

export function page(title: string, body: string, status: number, scripts = "", headers: Record<string, string> = {}): Response {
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
    headers,
  );
}

function respond(body: string, status: number, scripts: string, headers: Record<string, string>): Response {
  return new Response(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; ${scripts}form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      ...headers,
    },
  });
}
