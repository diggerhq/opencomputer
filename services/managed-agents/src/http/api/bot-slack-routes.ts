// A published bot's own Slack app (design 031, 7). Org says who may, the Slack actor makes and keeps the app. The pasted
// token goes from the request to that one call: never into Org's `Idempotency-Key` rows, a log line or an error.

import { slackOf, type ActorEnv } from "../../actors/addresses.js";
import type { OrgRpc } from "../../actors/org/contract.js";
import type { Principal } from "../../auth/principal.js";
import { memberId } from "../../ids/session-ids.js";
import { refusalOf, type Reply } from "./reply.js";
import { oneString } from "./request-body.js";

const TOKEN_MAX = 1_000;

export async function botSlackRoute(request: Request, env: ActorEnv, p: Principal, op: string, bot: string, idem: string | undefined, org: () => OrgRpc, out: Reply): Promise<Response> {
  const act = op === "bots.slack.add" ? "add" : op === "bots.slack.remove" ? "remove" : "read";
  let configurationToken = "";
  if (act === "add") {
    const token = await oneString(request, "configurationToken", TOKEN_MAX);
    if ("error" in token) return out.error(...token.error);
    configurationToken = token.value.trim();
    // `xoxe-` alone is Slack's refresh token, shown beside this one: it makes no app, and would let us act for longer than asked.
    if (!/^xoxe\.xox[bp]-[\w-]+$/.test(configurationToken)) return out.error(400, "invalid_request", "configurationToken is Slack's app configuration access token. It begins with xoxe.xoxp-", { field: "configurationToken" });
  }
  // A key is its creator's; one that names nobody is nobody's, though its subject may be a bot's owner: that of another such key.
  const nobodys = p.kind === "key" && p.subject === (await memberId(""));
  if (nobodys && act !== "read") return out.error(403, "forbidden", "This API key does not say who made it. Use a key the bot's owner made.", { reason: "owner_only" });
  const may = await org().botForOwnApp(p, bot, "slack", act);
  if (!may.ok) return refusalOf(out, may);
  const slack = slackOf(env, p.org);
  if (act === "read") return out.send(200, await slack.botApp(p, bot, may.adds && !nobodys));
  if (act === "remove") {
    const gone = await slack.dropBotApp(p, bot);
    if (!gone.ok) return refusalOf(out, gone);
    if (!gone.left) return out.send(204, null);
    return out.send(200, { app: gone.left, message: `${gone.left.name} is removed here, but Slack did not let us take it out there. It is yours to delete, at api.slack.com/apps.` });
  }
  const r = await slack.startBotApp(p, { bot, name: may.name, configurationToken, ...(idem ? { retryKey: idem } : {}) });
  if (!r.ok) return refusalOf(out, r);
  if (!r.made) out.facts.replayed = true;
  return out.send(r.made ? 201 : 200, r.slack);
}
