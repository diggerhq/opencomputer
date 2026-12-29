/**
 * Signing in at a connector's service (design 032 §5): the page that says where a person is sent, the
 * way there, and the way back.
 *
 * A sign-in ends in the browser it began in. The way back carries a state that is given once, and
 * counts only beside the cookie that browser was given for it and for the person who started the
 * connection, so nobody can have another person sign in for them, nor finish another's sign-in.
 */

import { randomToken, seal, sha256Hex, unseal } from "../../crypto/seal.js";
import { escapeHtml } from "../connection-callback.js";
import { readBoundedText } from "../http.js";
import { connectHeading, connectActions, GONE, linkFields, mayChange, openForm, outcome, page, strangerTo, type ConnectDeps, type Visitor } from "./connect-page.js";
import { listAgain } from "./mcp-route.js";
import {
  authorizationAddress, callbackAddress, discoverSignIn, documentedClient, enteredClient, redeemCode, registerClient, signInTrouble,
  type ClientPlace, type OAuthClient, type SignInService,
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

/** The page's own post, which says where the person is going, and theirs, which sends them there. */
export async function submitSignIn(request: Request, deps: ConnectDeps): Promise<Response> {
  const form = new URLSearchParams((await readBoundedText(request, MAX_FORM_BYTES)) ?? "");
  const opened = await openForm(form, "oauth", deps);
  if (opened instanceof Response) return opened;
  const { org, link, store, view, visitor } = opened;
  if (!form.has("go")) return consentPage(view, visitor, org, link);

  const { connector } = view;
  try {
    const service = await discoverSignIn(connector.url, (await challengeOf(connector.url)) ?? "", connector.issuer);
    if (!service) return outcome(connector.name, "error", "The server no longer says how to sign in to it.", FAILED);
    const place = { origin: deps.origin, connectorId: connector.id };
    const callback = callbackAddress(place);
    const chosen = await clientFor(service, form, view, visitor, store, place);
    if ("refused" in chosen) return outcome(connector.name, "error", chosen.refused, chosen.status);
    if ("ask" in chosen) return clientPage(view, visitor, service, { org, link, callback, ...chosen.ask });

    const state = randomToken();
    const verifier = randomToken();
    const scopes = [...new Set([...service.scopes, ...(await store.wantedScopes(connector.id))])];
    const begun = await store.beginSignIn(view.connection.id, await sha256Hex(state), {
      verifier,
      callback,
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
    return onwardPage(service, await authorizationAddress(service, { client: chosen.client, callback, state, verifier, scopes }), {
      "set-cookie": `${cookieName(state)}=${cookie}; Path=${COOKIE_PATH}; Max-Age=${COOKIE_SECONDS}; HttpOnly; Secure; SameSite=Lax`,
    });
  } catch (error) {
    return outcome(connector.name, "error", troubleOf(error), FAILED);
  }
}

/** Where a connector's service sends the person back to. */
export async function finishSignIn(request: Request, connectorId: string, deps: ConnectDeps): Promise<Response> {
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

  const { visitor } = deps;
  // Before the state is spent, so that it still counts once they are signed in again.
  if (!visitor) return outcome("The service", "error", "You are no longer signed in to OpenComputer. Sign in there in another tab, then reload this page.", 401);
  const store = deps.storeOf(org);
  const taken = await store.takeSignIn(await sha256Hex(state));
  if (!taken) return done("The service", "error", GONE, 404);
  const { view: { connector, connection }, signIn } = taken;
  const again = "Go back to where you started to try again.";
  const stranger = strangerTo(taken.view, org, visitor);
  if (stranger) return done("The service", "error", stranger, 403);
  const editor = mayChange(connector, visitor);
  // Before anything else in the answer is read: another service's says nothing about this sign-in, and
  // its code, sent to this one with the verifier, would give this one the other's tokens.
  const issuer = answer.get("iss");
  if (connector.id !== connectorId || (issuer === null ? signIn.namesItself : issuer !== signIn.issuer)) {
    return done(connector.name, "error", `The answer did not come from the service you were sent to, so it was not used. ${again}`, 400);
  }
  const forgetClient = (refusal: string, entered: boolean) =>
    CLIENT_REFUSED.includes(refusal) ? store.dropSignInClient(connector.id, signIn.client.id, entered) : undefined;
  const refusal = answer.get("error");
  const code = answer.get("code");
  if (refusal !== null || !code) {
    // Anybody can write this address, so it takes nothing an editor of the connector typed in.
    await forgetClient(refusal ?? "", editor);
    return done(connector.name, "error", `You were not signed in. ${again}`, 400);
  }
  try {
    const redeemed = await redeemCode(signIn, code);
    if ("refused" in redeemed) {
      await forgetClient(redeemed.refused, true);
      const why = signIn.clientEntered ? "did not accept the client ID and secret" : "did not complete the sign-in";
      return done(connector.name, "error", `The service ${why}. ${again}`, FAILED);
    }
    if (!(await store.setSignedIn(connection.id, redeemed.signedIn))) return done(connector.name, "error", GONE, 404);
    if (signIn.clientEntered && editor) await store.keepSignInClient({ connectorId, origin: deps.origin, client: signIn.client, entered: true });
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

type Chosen =
  | { client: OAuthClient; entered: boolean }
  | { ask: { id?: string; keepsSecret?: boolean; message?: string } }
  | { refused: string; status: number };

/**
 * The platform as this service knows it: as before, else by its own description, else registered now,
 * else as the person says. One a sign-in at this connection was begun with and never came back from
 * may be why, so the next way is tried.
 *
 * Everybody who connects signs in with the client a person typed in, and would lose their connection
 * with it: so it is taken only where one is asked for, from somebody who may change the connector.
 */
async function clientFor(
  service: SignInService, form: URLSearchParams, { connector, connection }: ConnectionView, visitor: Visitor, store: RemoteConnectorStore, place: ClientPlace,
): Promise<Chosen> {
  const editor = mayChange(connector, visitor);
  const kept = await store.signInClient(connector.id, place.origin);
  const known = await knownClient();
  const id = form.get("client_id")?.trim();
  if (known) return id === undefined ? known : { refused: `${connector.name} asks for no OAuth app of your own, so the one you gave was not used.`, status: 400 };
  if (!editor) return { refused: `${connector.name} needs an OAuth app first. Ask the person who added it, or an admin, to connect to it once and set that up.`, status: 403 };
  if (id === undefined) return { ask: kept ? { id: kept.client.id, keepsSecret: kept.client.secret !== undefined } : {} };
  const secret = form.get("client_secret")?.trim() ?? "";
  if (![id, secret].every((value) => value.length <= MAX_ENTERED && /^[\x20-\x7e]*$/.test(value)) || !id) {
    return { ask: { message: "That does not look like a client ID and secret." } };
  }
  if (!secret && kept?.client.id === id) return kept;
  return { client: enteredClient(service, id, secret), entered: true };

  /** One that asks nothing of the person; null when it is for them to say. */
  async function knownClient(): Promise<{ client: OAuthClient; entered: boolean } | null> {
    const tried = await store.triedClient(connection.id);
    if (kept && kept.client.id !== tried) return kept;
    if (kept?.entered) return editor ? null : kept;
    const documented = documentedClient(service, place);
    if (documented && documented.id !== tried) return { client: documented, entered: false };
    const registered = await registerClient(service, place);
    if (registered) {
      await store.keepSignInClient({ ...place, entered: false, ...registered });
      return { client: registered.client, entered: false };
    }
    return documented && { client: documented, entered: false };
  }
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

function consentPage(view: ConnectionView, visitor: Visitor, org: string, link: string): Response {
  const { connector } = view;
  return page(
    `Connect ${connector.name}`,
    `<form class="card" method="post">
      <section class="summary">
        ${connectHeading(view, visitor)}
        <p>You sign in at <code>${hostOf(connector.issuer ?? connector.url)}</code>, and the server at <code>${escapeHtml(connector.url)}</code> can then act for that account.</p>
        ${linkFields(org, link)}<input type="hidden" name="go" value="1">
      </section>
      ${connectActions("Sign in", true)}
    </form>`,
    200,
  );
}

function clientPage(
  view: ConnectionView,
  visitor: Visitor,
  service: SignInService,
  { org, link, callback, id, keepsSecret, message }: { org: string; link: string; callback: string; id?: string; keepsSecret?: boolean; message?: string },
): Response {
  return page(
    `Connect ${view.connector.name}`,
    `<form class="card" method="post" autocomplete="off">
      <section class="summary">
        ${connectHeading(view, visitor)}
        <p>${id ? "The last sign-in did not come back. Check that the OAuth app is right" : `<code>${hostOf(service.issuer)}</code> wants an OAuth app of your own. Make one there`}, with this redirect address:</p>
        <p><code>${escapeHtml(callback)}</code></p>
        ${message ? `<p class="error" role="alert">${escapeHtml(message)}</p>` : ""}
        <label for="client_id">Client ID</label>
        <input class="field" id="client_id" name="client_id" value="${escapeHtml(id ?? "")}" required autofocus autocomplete="off" spellcheck="false">
        <label for="client_secret">Client secret, if it has one</label>
        <input class="field" id="client_secret" name="client_secret" type="password" autocomplete="off" spellcheck="false"${keepsSecret ? ' placeholder="Leave empty to use the one saved"' : ""}>
        ${linkFields(org, link)}<input type="hidden" name="go" value="1">
      </section>
      ${connectActions("Sign in")}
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
