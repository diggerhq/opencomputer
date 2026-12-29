/**
 * Signing in to a catalogue service (./catalogue.ts): the page that says where a person is sent, the
 * way there through Composio, and the way back. As for any connector (./sign-in.ts), the way back
 * counts once, beside the cookie its browser was given, for the person who started the connection.
 */

import { randomToken, seal, sha256Hex, unseal } from "../../crypto/seal.js";
import { escapeHtml } from "../connection-callback.js";
import { readBoundedText } from "../http.js";
import { catalogueSignedIn, catalogueSignIn, CatalogueTrouble, entryAt } from "./catalogue.js";
import { connectActions, connectHeading, GONE, linkFields, openForm, outcome, page, strangerTo, type ConnectDeps } from "./connect-page.js";
import { listAgain } from "./mcp-route.js";
import { RemoteFailure } from "./remote.js";

const MAX_FORM_BYTES = 32 * 1024;
const COOKIE_PATH = "/api/managed-agents/connect";
const COOKIE_SECONDS = 30 * 60;
const cookieName = (state: string) => `__Secure-oc-connect-${state.slice(0, 8)}`;
const FAILED = 400;
const AGAIN = "Go back to where you started to try again.";

/** Composio's user for a connection: its own, so that the account it signs in to is this connection's alone. */
export const catalogueUser = (connectionId: string) => `oc-connector:${connectionId}`;

export async function submitCatalogueSignIn(request: Request, deps: ConnectDeps): Promise<Response> {
  const form = new URLSearchParams((await readBoundedText(request, MAX_FORM_BYTES)) ?? "");
  const opened = await openForm(form, "catalogue", deps);
  if (opened instanceof Response) return opened;
  const { org, link, store, view, visitor } = opened;
  const { connector, connection } = view;
  const entry = entryAt(connector.url);
  if (!entry || !deps.catalogueKey) return outcome(connector.name, "error", `${connector.name} cannot be connected here now.`, 503);
  if (!form.has("go")) {
    return page(
      `Connect ${connector.name}`,
      `<form class="card" method="post">
        <section class="summary">
          ${connectHeading(view, visitor)}
          <p>You sign in to ${escapeHtml(connector.name)} on the next page, and agents can then act for that account where you let them.</p>
          ${linkFields(org, link)}<input type="hidden" name="go" value="1">
        </section>
        ${connectActions("Sign in", true)}
      </form>`,
      200,
    );
  }
  const state = randomToken();
  if (!(await store.beginCatalogueSignIn(connection.id, await sha256Hex(state)))) return outcome(connector.name, "error", GONE, 404);
  const callback = new URL(`${deps.origin}${COOKIE_PATH}/${connector.id}/callback`);
  callback.searchParams.set("state", state);
  let address: string;
  try {
    address = await catalogueSignIn(deps.catalogueKey, entry, catalogueUser(connection.id), callback.href);
  } catch (error) {
    return outcome(connector.name, "error", `${troubleOf(error)} ${AGAIN}`, FAILED);
  }
  const cookie = await seal(org, deps.sealingKey, "connector-form", `sign-in ${state}`);
  return page(
    "Signing in",
    `<div class="card"><section class="summary"><h1>Signing in</h1><p>You are being sent to sign in to ${escapeHtml(connector.name)}.</p></section><div class="actions"><a class="button primary" href="${escapeHtml(address)}">Continue</a></div></div>`,
    200,
    "",
    {
      "set-cookie": `${cookieName(state)}=${cookie}; Path=${COOKIE_PATH}; Max-Age=${COOKIE_SECONDS}; HttpOnly; Secure; SameSite=Lax`,
      refresh: `0;url=${address}`,
    },
  );
}

/** Where Composio sends the person back to, with the account it made. */
export async function finishCatalogueSignIn(request: Request, connectorId: string, deps: ConnectDeps): Promise<Response> {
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
  if (!visitor) return outcome("The service", "error", "You are no longer signed in to OpenComputer. Sign in there in another tab, then reload this page.", 401);
  const store = deps.storeOf(org);
  const view = await store.takeCatalogueSignIn(await sha256Hex(state));
  if (!view) return done("The service", "error", GONE, 404);
  const { connector, connection } = view;
  const stranger = strangerTo(view, org, visitor);
  if (stranger) return done("The service", "error", stranger, 403);
  const entry = entryAt(connector.url);
  if (connector.id !== connectorId || !entry || !deps.catalogueKey) return done(connector.name, "error", `The answer was not for this sign-in, so it was not used. ${AGAIN}`, 400);
  const accountId = answer.get("connected_account_id") ?? answer.get("connectedAccountId") ?? "";
  if (answer.get("status") !== "success" || !accountId) return done(connector.name, "error", `You were not signed in. ${AGAIN}`, 400);
  try {
    const signedIn = await catalogueSignedIn(deps.catalogueKey, entry, catalogueUser(connection.id), accountId);
    if (!signedIn) return done(connector.name, "error", `The account was not the one this sign-in made, so it was not used. ${AGAIN}`, 400);
    if (!(await store.setCatalogueSignedIn(connection.id, signedIn.credential, signedIn.account))) return done(connector.name, "error", GONE, 404);
  } catch (error) {
    return done(connector.name, "error", `${troubleOf(error)} ${AGAIN}`, FAILED);
  }
  try {
    await listAgain(store, connection.id);
  } catch (error) {
    return done(connector.name, "error", `You are signed in, but the tools could not be read. ${troubleOf(error)} ${AGAIN}`, FAILED);
  }
  return done(connector.name, "success", "You are signed in. Go back to where you started to review the tools it gives.", 200);
}

function troubleOf(error: unknown): string {
  if (error instanceof CatalogueTrouble || error instanceof RemoteFailure) return `${error.message}.`;
  console.error(JSON.stringify({ level: "error", event: "connectors.catalogue_sign_in_failed", error: String(error) }));
  return "The service could not be reached.";
}
