// `POST /sessions/{sessionId}/slack-file` (design 029, S5): a file sent in Slack, to the machine of the session it was
// sent to. The body is the pass its delivery carried (slack-api/file-pass.ts), which holds the address and the token,
// so nothing is asked of any object and nothing is stored: the bytes go from Slack to the caller as they come.
//
// Only the session's own key is served, so a pass read out of a transcript or a log is no use without it. The pass is
// in the body, never the path or a query, which are logged on the way here.

import type { Principal } from "../../auth/principal.js";
import { openFilePass, slackHosted, type SlackFilePass } from "../../slack-api/file-pass.js";
import type { Reply } from "./reply.js";
import { oneString } from "./request-body.js";

const PASS_MAX = 8192;
const REDIRECTS_MAX = 3;

export async function slackFile(request: Request, key: string | undefined, p: Principal, sessionId: string, out: Reply): Promise<Response> {
  if (p.kind !== "agent" || p.session !== sessionId) return out.error(403, "forbidden", "Only the session's own agent reads its Slack files.");
  const body = await oneString(request, "pass", PASS_MAX);
  if ("error" in body) return out.error(...body.error);
  const pass = await openFilePass(body.value, { organizationId: p.org, sessionId }, key);
  if (pass === "invalid") return out.error(403, "pass_invalid", "This is not a pass to a file of this session.");
  if (pass === "expired") return out.error(403, "pass_expired", "The pass to this file has ended.");

  let file: Response | null;
  try {
    file = await fromSlack(pass, request.signal);
  } catch {
    return out.error(502, "slack_unavailable", "Slack did not answer.");
  }
  if (!file) return out.error(502, "slack_refused", "Slack sent the file's address elsewhere.");
  const refuse = async (message: string) => {
    await file.body?.cancel().catch(() => undefined);
    return out.error(502, "slack_refused", message, { slackStatus: file.status });
  };
  if (!file.ok) return refuse(`Slack answered HTTP ${file.status}.`);
  // Without files:read Slack answers 200 with its sign-in page instead of the file.
  if (!pass.html && (file.headers.get("content-type") ?? "").startsWith("text/html")) return refuse("Slack answered with an HTML page (missing files:read scope?).");

  // Whatever the file is, it is bytes here: never a page or a script of this origin.
  const headers = new Headers({ "content-type": "application/octet-stream", "x-content-type-options": "nosniff", "cache-control": "no-store", "x-request-id": out.requestId });
  // The length of an encoded body is not that of the bytes sent on.
  const length = file.headers.get("content-length");
  if (length && !file.headers.has("content-encoding")) headers.set("content-length", length);
  return new Response(file.body, { headers });
}

/** Slack's answer, with the token shown to Slack's hosts alone, at every redirect too; null when one leads elsewhere or on and on. */
async function fromSlack({ url, token }: SlackFilePass, signal: AbortSignal): Promise<Response | null> {
  let at = url;
  for (let hops = 0; hops <= REDIRECTS_MAX; hops++) {
    if (!slackHosted(at)) return null;
    const r = await fetch(at, { headers: { authorization: `Bearer ${token}` }, redirect: "manual", signal });
    const to = r.status >= 300 && r.status < 400 ? r.headers.get("location") : null;
    if (!to || !URL.canParse(to, at)) return r;
    await r.body?.cancel().catch(() => undefined);
    at = new URL(to, at).href;
  }
  return null;
}
