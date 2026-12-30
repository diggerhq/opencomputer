// A published bot's own GitHub App (design 034, 5). Org says who may, the Account object makes and keeps the app, and the
// Computer takes back what the bot was handed as whom it was before.

import { computerOf, type ActorEnv } from "../../actors/addresses.js";
import type { OrgRpc } from "../../actors/org/contract.js";
import type { BotGitHubLeft } from "../../api-objects/bot-github.js";
import type { Principal } from "../../auth/principal.js";
import type { GitHubApps } from "../../edge/github-apps.js";
import { memberId } from "../../ids/session-ids.js";
import { refusalOf, type Reply } from "./reply.js";
import { fieldsOf } from "./request-body.js";

/** Said where GitHub did not confirm that a token of the bot's ended. */
const TOKEN_OUT = "GitHub did not confirm that the bot's last access ended. It ends by itself within the hour.";

type GitHubAppsEnv = ActorEnv & { ACCOUNTS: DurableObjectNamespace };

/** The organization's Account object, as far as the bots' own apps go. */
export const gitHubAppsOf = (env: GitHubAppsEnv, org: string): Pick<GitHubApps, "get" | "start" | "form" | "created" | "installed" | "remove" | "heard"> =>
  (env.ACCOUNTS.getByName(org) as unknown as { gitHubApps(): GitHubApps }).gitHubApps();

export async function botGitHubRoute(request: Request, env: GitHubAppsEnv, p: Principal, op: string, bot: string, org: () => OrgRpc, out: Reply): Promise<Response> {
  const act = op === "bots.github.add" ? "add" : op === "bots.github.remove" ? "remove" : "read";
  let account: number | undefined;
  if (act === "add" && request.body) {
    const asked = await fieldsOf(request, ["account"]);
    if ("error" in asked) return out.error(...asked.error);
    const { account: id } = asked.body;
    if (id !== undefined && (!Number.isSafeInteger(id) || (id as number) <= 0)) return out.error(400, "invalid_request", "account is GitHub's number for the account.", { field: "account" });
    account = id as number | undefined;
  }
  // A key that names nobody is nobody's, though its subject may be a bot's owner: that of another such key.
  const nobodys = p.kind === "key" && p.subject === (await memberId(""));
  if (nobodys && act !== "read") return out.error(403, "forbidden", "This API key does not say who made it. Use a key the bot's owner made.", { reason: "owner_only" });
  const may = await org().botForOwnApp(p, bot, "github", act);
  // A private bot acts as its owner's own threads do.
  if (!may.ok) return act === "read" && may.reason === "not_published" ? out.send(200, { state: "none" }) : refusalOf(out, may);
  const apps = gitHubAppsOf(env, p.org);
  if (act === "read") return out.send(200, await apps.get(bot, may.adds && !nobodys ? p.subject : null));
  if (act === "add") {
    const r = await apps.start({ bot, name: may.name, by: p.subject, ...(account === undefined ? {} : { account }) });
    if (!r.ok) return refusalOf(out, r);
    if (!r.made) out.facts.replayed = true;
    return out.send(r.made ? 201 : 200, r.github);
  }
  const left: BotGitHubLeft = await apps.remove(bot);
  // For the answer. Were we stopped before it, the Account object has it told all the same.
  const { tokenOut } = await computerOf(env, may.machine).gitHubIdentityChanged(bot, { revoke: true });
  const message = [left.message, ...(tokenOut ? [TOKEN_OUT] : [])].filter(Boolean).join(" ");
  return out.send(200, { ...left, ...(message ? { message } : {}) });
}
