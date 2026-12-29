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
import type { Connector } from "./contract.js";
import type { ConnectionView, RemoteConnectorStore } from "./store.js";

const LINK_MS = 30 * 60_000;
export const GONE = "This link has expired or was used. Go back to where you started for a new one.";

/** How a connection gets its credential; the page for it has an address of its own. */
export type ConnectWay = "header" | "oauth" | "catalogue";
const PATHS: Record<ConnectWay, string> = { header: "header", oauth: "sign-in", catalogue: "catalogue" };
const PAGES = "/api/managed-agents/connect";
/** Where a tab keeps its link while the person signs in to OpenComputer: the way there passes through an identity provider, which must not see it. */
const KEPT = "oc-connect-link";

export interface Visitor {
  userId: string;
  admin: boolean;
  accountId: string;
  name?: string;
  email?: string;
  organization?: string;
}

export interface ConnectDeps {
  sealingKey: string | undefined;
  /** Where people open this deployment. */
  origin: string;
  /** Who is signed in to the dashboard in this browser, and in which organization. */
  visitor: Visitor | null;
  storeOf: (accountId: string) => RemoteConnectorStore;
  /** The Composio project's key, for the catalogue's sign-ins; absent where there is no catalogue. */
  catalogueKey?: string;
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
    url: `${origin}${PAGES}/${PATHS[way]}#${new URLSearchParams({ org: accountId, link })}`,
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

interface Link {
  way: ConnectWay;
  connectionId: string;
  expiresAt: number;
}

/** What a link says, or null for one that is not this organization's, or no link: a sign-in's cookie is sealed with the same key. */
async function openLink(sealingKey: string | undefined, accountId: string, link: string): Promise<Link | null> {
  try {
    return JSON.parse(await unseal(link, sealingKey, "connector-form", accountId)) as Link;
  } catch {
    return null;
  }
}

/** What a page's post is for, once its link is good and the person is who started the connection; else what to answer. */
export async function openForm(
  form: URLSearchParams,
  way: ConnectWay,
  deps: ConnectDeps,
): Promise<{ org: string; link: string; store: RemoteConnectorStore; view: ConnectionView; visitor: Visitor } | Response> {
  const org = form.get("org") ?? "";
  const link = form.get("link") ?? "";
  const opened = await openLink(deps.sealingKey, org, link);
  if (!opened) return outcome("The service", "error", GONE, 400);
  if (opened.way !== way || opened.expiresAt <= Date.now()) return outcome("The service", "error", GONE, 404);
  const { visitor } = deps;
  if (!visitor) return signInFirst(way, org, link);
  const store = deps.storeOf(org);
  const view = await store.waiting(opened.connectionId, way);
  if (!view) return outcome("The service", "error", GONE, 404);
  const stranger = strangerTo(view, org, visitor);
  if (stranger) return outcome("The service", "error", stranger, 403);
  return { org, link, store, view, visitor };
}

/** Why a connection is not this visitor's to finish, or null when it is. */
export function strangerTo({ connection }: ConnectionView, org: string, visitor: Visitor): string | null {
  if (connection.ownerUserId !== visitor.userId) return NOT_YOURS;
  return visitor.accountId === org ? null : "This connection belongs to another of your organizations. Switch to that one in OpenComputer, then start again.";
}

/** Who may rename or remove a connector, and say which OAuth app it signs in with. */
export const mayChange = (connector: Connector, person: { userId: string; admin: boolean }): boolean =>
  connector.addedBy === person.userId || person.admin;

const NOT_YOURS = "Another person started this connection, and only they can finish it. If that was you, sign in to OpenComputer as the person who started it.";

function signInFirst(way: ConnectWay, org: string, link: string): Response {
  const title = "Sign in to OpenComputer";
  const nonce = crypto.randomUUID();
  const kept = escapeHtml(String(new URLSearchParams({ org, link })));
  return page(
    title,
    `<div class="card"><section class="summary"><h1>${title}</h1><p>Only the person who started this connection can finish it.</p></section><div class="actions"><a class="button primary" href="/auth/login?${new URLSearchParams({ returnTo: `${PAGES}/${PATHS[way]}` })}">Sign in</a></div></div><script nonce="${nonce}" data-link="${kept}">try{sessionStorage.setItem("${KEPT}",document.currentScript.dataset.link)}catch(e){}</script>`,
    401,
    `script-src 'nonce-${nonce}'; `,
  );
}

/** What an address opens: it posts the link out of its fragment, or the one its tab kept, to itself. */
export function openingPage(title: string): Response {
  const nonce = crypto.randomUUID();
  const script = `(function(){var k="";try{k=sessionStorage.getItem("${KEPT}")||"";sessionStorage.removeItem("${KEPT}")}catch(e){}var h=new URLSearchParams(location.hash.slice(1)||k),f=document.getElementById("f"),o=h.get("org"),l=h.get("link");if(!o||!l){document.getElementById("m").textContent=${JSON.stringify(GONE)};return}f.org.value=o;f.link.value=l;history.replaceState(null,"",location.pathname);f.submit()})();`;
  return page(
    title,
    `<form class="card" method="post" id="f"><section class="summary"><h1>${escapeHtml(title)}</h1><p id="m">Opening…</p></section><input type="hidden" name="org"><input type="hidden" name="link"></form><script nonce="${nonce}">${script}</script>`,
    200,
    `script-src 'nonce-${nonce}'; `,
  );
}

/**
 * The heading of a page about one connection, and to whom it gives the account: a person can be signed
 * in as somebody else without knowing, and would hand that one the use of their account.
 */
export function connectHeading({ connector, connection }: ConnectionView, visitor: Visitor): string {
  const account = connection.label && connection.label !== connector.name ? ` (${escapeHtml(connection.label)})` : "";
  const { name, email, organization, userId } = visitor;
  const person = `<strong>${escapeHtml(name || email || userId)}</strong>${name && email ? ` (${escapeHtml(email)})` : ""}`;
  const at = organization ? ` in <strong>${escapeHtml(organization)}</strong>` : "";
  return `<h1>Connect ${escapeHtml(connector.name)}${account}</h1>
        <p>You are signed in to OpenComputer as ${person}${at}, who will be able to use the account you connect.</p>`;
}

/** The page's own step, and the way out for somebody who is not the person it names. */
export const connectActions = (label: string, autofocus = false): string =>
  `<div class="actions"><button class="button primary" type="submit"${autofocus ? " autofocus" : ""}>${label}</button><a class="button" href="/">This is not me</a></div>`;

/** What carries the link through a form. */
export const linkFields = (org: string, link: string): string =>
  `<input type="hidden" name="org" value="${escapeHtml(org)}"><input type="hidden" name="link" value="${escapeHtml(link)}">`;

export const outcome = (provider: string, status: "success" | "error", message: string, code: number, headers: Record<string, string> = {}): Response =>
  respond(renderConnectionCallback({ provider, status, message, terminal: false }), code, "", headers);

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
