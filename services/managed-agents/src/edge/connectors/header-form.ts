/**
 * The page where a person enters a connection's key (design 032 §5), so that it passes through no
 * client, conversation or log.
 */

import { escapeHtml } from "../connection-callback.js";
import { readBoundedText } from "../http.js";
import { connectActions, connectHeading, GONE, linkFields, openForm, outcome, page, type ConnectDeps, type Visitor } from "./connect-page.js";
import type { HeaderCredential } from "./contract.js";
import { mayCarryKey } from "./network.js";
import { RemoteFailure, RemoteServer } from "./remote.js";
import type { ConnectionView } from "./store.js";

/** A key of the longest length with every character escaped, and the rest of the form. */
const MAX_FORM_BYTES = 32 * 1024;
const MAX_VALUE = 8 * 1024;

/** The page's own post, which shows the form, and the form's, which holds the key. */
export async function submitHeaderForm(request: Request, deps: ConnectDeps): Promise<Response> {
  const form = new URLSearchParams((await readBoundedText(request, MAX_FORM_BYTES)) ?? "");
  const opened = await openForm(form, "header", deps);
  if (opened instanceof Response) return opened;
  const { org, link, store, view, visitor } = opened;
  if (!form.has("value")) return formPage(view, visitor, { org, link, name: "Authorization" }, 200);

  const name = (form.get("name") ?? "").trim();
  const refuse = (message: string) => formPage(view, visitor, { org, link, name, message }, 422);
  const header = headerOf(name, (form.get("value") ?? "").trim());
  if (typeof header === "string") return refuse(header);
  // Kept only once the server has taken it.
  const startedAt = Date.now();
  let tools;
  try {
    tools = await new RemoteServer({ url: view.connector.url, credential: header }, () => undefined).listTools();
  } catch (error) {
    if (!(error instanceof RemoteFailure)) throw error;
    return refuse(error.trouble === "sign_in_refused" ? `${view.connector.name} did not accept this key in the header ${name}. Check both: its documentation says which header the key goes in.` : `${error.message}.`);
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
  view: ConnectionView,
  visitor: Visitor,
  { org, link, name, message }: { org: string; link: string; name: string; message?: string },
  status: number,
): Response {
  const { connector } = view;
  return page(
    `Connect ${connector.name}`,
    `<form class="card" method="post" autocomplete="off">
      <section class="summary">
        ${connectHeading(view, visitor)}
        <p>The key is sent to <code>${escapeHtml(connector.url)}</code> and nowhere else.</p>
        ${message ? `<p class="error" role="alert">${escapeHtml(message)}</p>` : ""}
        <label for="value">Key</label>
        <input class="field" id="value" name="value" type="password" required autofocus autocomplete="off" spellcheck="false">
        <label for="name">Header it goes in</label>
        <input class="field" id="name" name="name" value="${escapeHtml(name)}" required autocomplete="off" spellcheck="false">
        ${linkFields(org, link)}
      </section>
      ${connectActions("Connect")}
    </form>`,
    status,
  );
}
