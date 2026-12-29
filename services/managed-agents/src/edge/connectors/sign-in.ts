/**
 * Signing in at a connector's service (design 032 §5): the page that says where a person is sent, the
 * way there, and the way back.
 *
 * A sign-in ends in the browser it began in. The way back carries a state that is given once, and
 * counts only beside the cookie that browser was given for it, so nobody can have another person
 * finish a sign-in for them unseen, nor finish another's.
 */

import { randomToken, seal, sha256Hex, unseal } from "../../crypto/seal.js";
import { escapeHtml } from "../connection-callback.js";
import { readBoundedText } from "../http.js";
import { connectHeading, GONE, linkFields, openLink, outcome, page } from "./connect-page.js";
import { listAgain } from "./mcp-route.js";
import {
  authorizationAddress, callbackAddress, discoverSignIn, documentedClient, enteredClient, redeemCode, registerClient, signInTrouble,
  type OAuthClient, type SignInService,
} from "./oauth.js";
import { challengeOf } from "./probe.js";
import { RemoteFailure } from "./remote.js";
import type { ConnectionView, RemoteConnectorStore } from "./store.js";

const MAX_FORM_BYTES = 32 * 1024;
const MAX_ENTERED = 4 * 1024;
const COOKIE_PATH = "/api/managed-agents/connect";
const COOKIE_SECONDS = 30 * 60;
/** One per sign-in under way, told apart by the start of its state. The public edge passes on no other (api-edge/src/managed_agents.ts). */
const cookieName = (state: string) => `__Secure-oc-connect-${state.slice(0, 8)}`;
/** A sign-in that failed. Not a 502, even when the service is at fault: proxies put a page of their own in place of one. */
const FAILED = 400;
/** The service no longer knows the client, which is then no use to the next person either. */
const CLIENT_REFUSED = ["invalid_client", "unauthorized_client"];

export interface SignInDeps {
  sealingKey: string | undefined;
  /** Where people open this deployment. */
  origin: string;
  storeOf: (accountId: string) => RemoteConnectorStore;
}

/** The page's own post, which says where the person is going, and theirs, which sends them there. */
export async function submitSignIn(request: Request, deps: SignInDeps): Promise<Response> {
  const form = new URLSearchParams((await readBoundedText(request, MAX_FORM_BYTES)) ?? "");
  const org = form.get("org") ?? "";
  const link = form.get("link") ?? "";
  const connectionId = await openLink(deps.sealingKey, "oauth", org, link);
  if (!connectionId) return outcome("The service", "error", GONE, 404);
  const store = deps.storeOf(org);
  const view = await store.waiting(connectionId, "oauth");
  if (!view) return outcome("The service", "error", GONE, 404);
  if (!form.has("go")) return consentPage(view, org, link);

  const { connector } = view;
  try {
    const service = await discoverSignIn(connector.url, (await challengeOf(connector.url)) ?? "", connector.issuer);
    if (!service) return outcome(connector.name, "error", "The server no longer says how to sign in to it.", FAILED);
    const chosen = await clientFor(service, form, view, store, deps.origin);
    if ("ask" in chosen) return clientPage(view, service, { org, link, origin: deps.origin, ...chosen.ask });

    const state = randomToken();
    const verifier = randomToken();
    const scopes = [...new Set([...service.scopes, ...(await store.wantedScopes(connector.id))])];
    const begun = await store.beginSignIn(connectionId, await sha256Hex(state), {
      verifier,
      origin: deps.origin,
      issuer: service.issuer,
      namesItself: service.namesItself,
      tokenEndpoint: service.tokenEndpoint,
      resource: service.resource,
      client: chosen.client,
      clientEntered: chosen.entered,
      scopes,
    });
    if (!begun) return outcome(connector.name, "error", GONE, 404);
    const cookie = await seal(org, deps.sealingKey, "connector-form", `sign-in ${state}`);
    return onwardPage(service, await authorizationAddress(service, { client: chosen.client, origin: deps.origin, state, verifier, scopes }), {
      "set-cookie": `${cookieName(state)}=${cookie}; Path=${COOKIE_PATH}; Max-Age=${COOKIE_SECONDS}; HttpOnly; Secure; SameSite=Lax`,
    });
  } catch (error) {
    return outcome(connector.name, "error", troubleOf(error), FAILED);
  }
}

/** Where the service sends the person back to. */
export async function finishSignIn(request: Request, deps: SignInDeps): Promise<Response> {
  const answer = new URL(request.url).searchParams;
  const state = answer.get("state") ?? "";
  const name = cookieName(state);
  const cookie = (request.headers.get("cookie") ?? "").split(/;\s*/).find((each) => each.startsWith(`${name}=`))?.slice(name.length + 1);
  const org = cookie ? await unseal(cookie, deps.sealingKey, "connector-form", `sign-in ${state}`).catch(() => null) : null;
  if (org === null) {
    return outcome("The service", "error", "This sign-in has expired, or was begun in another browser. Go back to where you started and sign in again.", 400);
  }
  const done = (...[provider, status, message, code]: Parameters<typeof outcome>) =>
    outcome(provider, status, message, code, { "set-cookie": `${name}=; Path=${COOKIE_PATH}; Max-Age=0; HttpOnly; Secure; SameSite=Lax` });

  const store = deps.storeOf(org);
  const taken = await store.takeSignIn(await sha256Hex(state));
  if (!taken) return done("The service", "error", GONE, 404);
  const { view: { connector, connection }, signIn } = taken;
  const again = "Go back to where you started to try again.";
  // Before anything else in the answer is read: another service's says nothing about this sign-in.
  const issuer = answer.get("iss");
  if (issuer === null ? signIn.namesItself : issuer !== signIn.issuer) {
    return done(connector.name, "error", `The answer did not come from the service you were sent to, so it was not used. ${again}`, 400);
  }
  const forgetClient = (refusal: string) =>
    CLIENT_REFUSED.includes(refusal) ? store.dropSignInClient(signIn.issuer, signIn.resource, signIn.client.id) : undefined;
  const refusal = answer.get("error");
  const code = answer.get("code");
  if (refusal !== null || !code) {
    await forgetClient(refusal ?? "");
    return done(connector.name, "error", `You were not signed in. ${again}`, 400);
  }
  try {
    const redeemed = await redeemCode(signIn, code);
    if ("refused" in redeemed) {
      await forgetClient(redeemed.refused);
      const why = signIn.clientEntered ? "did not accept the client ID and secret" : "did not complete the sign-in";
      return done(connector.name, "error", `The service ${why}. ${again}`, FAILED);
    }
    if (!(await store.setSignedIn(connection.id, redeemed.signedIn))) return done(connector.name, "error", GONE, 404);
    if (signIn.clientEntered) await store.keepSignInClient({ ...signIn, entered: true });
  } catch (error) {
    return done(connector.name, "error", `${troubleOf(error)} ${again}`, FAILED);
  }
  try {
    await listAgain(store, connection.id);
  } catch (error) {
    return done(connector.name, "error", `You are signed in, but the tools could not be read. ${troubleOf(error)} ${again}`, FAILED);
  }
  return done(connector.name, "success", "You are signed in. Go back to where you started to review the tools it gives.", 200);
}

type Chosen = { client: OAuthClient; entered: boolean } | { ask: { id?: string; keepsSecret?: boolean; message?: string } };

/**
 * The platform as this service knows it: as before, else by its own description, else registered now,
 * else as the person says. One a sign-in at this connection was begun with and never came back from
 * may be why, so the next way is tried.
 */
async function clientFor(service: SignInService, form: URLSearchParams, view: ConnectionView, store: RemoteConnectorStore, origin: string): Promise<Chosen> {
  const { issuer, resource } = service;
  const kept = await store.signInClient(issuer, resource, origin);
  const id = form.get("client_id")?.trim();
  if (id !== undefined) {
    const secret = form.get("client_secret")?.trim() ?? "";
    if (![id, secret].every((value) => value.length <= MAX_ENTERED && /^[\x20-\x7e]*$/.test(value)) || !id) {
      return { ask: { message: "That does not look like a client ID and secret." } };
    }
    if (!secret && kept?.entered && kept.client.id === id) return kept;
    return { client: enteredClient(service, id, secret), entered: true };
  }
  const tried = await store.triedClient(view.connection.id);
  if (kept && kept.client.id !== tried) return kept;
  if (kept?.entered) return { ask: { id: kept.client.id, keepsSecret: kept.client.secret !== undefined } };
  const documented = documentedClient(service, origin);
  if (documented && documented.id !== tried) return { client: documented, entered: false };
  const registered = await registerClient(service, origin);
  if (registered) {
    await store.keepSignInClient({ issuer, resource, origin, entered: false, ...registered });
    return { client: registered.client, entered: false };
  }
  return documented ? { client: documented, entered: false } : { ask: {} };
}

/** What to tell the person; what they can do nothing about is written down too. */
function troubleOf(error: unknown): string {
  const known = signInTrouble(error) ?? (error instanceof RemoteFailure ? `${error.message}.` : null);
  if (known) return known;
  console.error(JSON.stringify({ level: "error", event: "connectors.sign_in_failed", error: String(error) }));
  return "The service could not be reached.";
}

// ── Pages ────────────────────────────────────────────────────────────────────

const hostOf = (address: string) => escapeHtml(new URL(address).host);

function consentPage(view: ConnectionView, org: string, link: string): Response {
  const { connector } = view;
  return page(
    `Connect ${connector.name}`,
    `<form class="card" method="post">
      <section class="summary">
        ${connectHeading(view)}
        <p>You sign in at <code>${hostOf(connector.issuer ?? connector.url)}</code>, and the server at <code>${escapeHtml(connector.url)}</code> can then act for that account.</p>
        <p>Go on only if you started this connection yourself: whoever did gets the use of the account.</p>
        ${linkFields(org, link)}<input type="hidden" name="go" value="1">
      </section>
      <div class="actions"><button class="button primary" type="submit" autofocus>Sign in</button></div>
    </form>`,
    200,
  );
}

function clientPage(
  view: ConnectionView,
  service: SignInService,
  { org, link, origin, id, keepsSecret, message }: { org: string; link: string; origin: string; id?: string; keepsSecret?: boolean; message?: string },
): Response {
  return page(
    `Connect ${view.connector.name}`,
    `<form class="card" method="post" autocomplete="off">
      <section class="summary">
        ${connectHeading(view)}
        <p>${id ? "The last sign-in did not come back. Check that the OAuth app is right" : `<code>${hostOf(service.issuer)}</code> wants an OAuth app of your own. Make one there`}, with this redirect address:</p>
        <p><code>${escapeHtml(callbackAddress(origin))}</code></p>
        ${message ? `<p class="error" role="alert">${escapeHtml(message)}</p>` : ""}
        <label for="client_id">Client ID</label>
        <input class="field" id="client_id" name="client_id" value="${escapeHtml(id ?? "")}" required autofocus autocomplete="off" spellcheck="false">
        <label for="client_secret">Client secret, if it has one</label>
        <input class="field" id="client_secret" name="client_secret" type="password" autocomplete="off" spellcheck="false"${keepsSecret ? ' placeholder="Leave empty to use the one saved"' : ""}>
        ${linkFields(org, link)}<input type="hidden" name="go" value="1">
      </section>
      <div class="actions"><button class="button primary" type="submit">Sign in</button></div>
    </form>`,
    message ? 422 : 200,
  );
}

/** Not a redirect: a form's answer may not be one to another origin, by the page's own policy. */
function onwardPage(service: SignInService, address: string, headers: Record<string, string>): Response {
  return page(
    "Signing in",
    `<div class="card"><section class="summary"><h1>Signing in</h1><p>You are being sent to <code>${hostOf(service.authorizationEndpoint)}</code>.</p></section><div class="actions"><a class="button primary" href="${escapeHtml(address)}">Continue</a></div></div>`,
    200,
    "",
    { ...headers, refresh: `0;url=${address}` },
  );
}
