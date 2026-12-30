// The addresses of a published bot's own GitHub App (design 034, 4 and 7): the page that sends its owner to GitHub with the
// manifest, the two returns from there, and the App's webhook. Each carries its own authentication: a sealed link, taken
// only in the dashboard session of the owner it was given to, or a sealed address and the App's signature.

import { computerOf, orgOf, type ActorEnv } from "../../actors/addresses.js";
import type { Principal } from "../../auth/principal.js";
import { randomToken } from "../../crypto/seal.js";
import { type ManagedAgentAuthEnv, signedInMember } from "../../edge/auth.js";
import type { ReturnReason } from "../../edge/github-apps.js";
import { publicOrigin, type PublicOriginEnv } from "../../edge/public-origin.js";
import { type InstallLink, openAddress, openInstallLink } from "../../slack-api/bot-address.js";
import { gitHubAppsOf } from "../api/bot-github-routes.js";
import { readBounded } from "../bounded-body.js";
import { appRequest } from "../slack/app-requests.js";
import { retried } from "../slack/webhooks.js";

export type BotGitHubEnv = PublicOriginEnv & ActorEnv & ManagedAgentAuthEnv & { ACCOUNTS: DurableObjectNamespace; BLUE_CHANNEL_ENCRYPTION_KEY?: string };

type Reason = ReturnReason | "other_person" | "not_allowed" | "unavailable";

const WEBHOOK = /^\/v1\/github\/webhooks\/([\w.-]+)$/;
/** An installation's events name its repositories, which may be thousands. GitHub's own limit is 25 MB. */
const MAX_WEBHOOK_BYTES = 5 * 1024 * 1024;

const problem = (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status });
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Null when the path is not one of them. */
export async function routeBotGitHubPublic(request: Request, env: BotGitHubEnv): Promise<Response | null> {
  const url = new URL(request.url);
  const webhook = WEBHOOK.exec(url.pathname);
  if (webhook) return request.method === "POST" ? heard(request, env, webhook[1]!) : null;
  if (request.method !== "GET") return null;
  switch (url.pathname) {
    case "/v1/github/apps/create":
      return ofOwner(request, env, url, create);
    case "/v1/github/apps/created":
      return ofOwner(request, env, url, created);
    case "/v1/github/apps/installed":
      return ofOwner(request, env, url, installed);
    default:
      return null;
  }
}

const redirect = (to: string) => new Response(null, { status: 302, headers: { location: to, "cache-control": "no-store" } });

/** To the bot's page, or without one to the front page, which say how it went. */
function back(env: BotGitHubEnv, bot: string | null, reason?: Reason): Response {
  const to = new URL(bot === null ? "/" : `/computer/work/t/${encodeURIComponent(bot)}`, publicOrigin(env));
  to.searchParams.set("github", reason === undefined ? "connected" : "error");
  if (reason !== undefined) to.searchParams.set("reason", reason);
  return redirect(to.toString());
}

type Step = (env: BotGitHubEnv, url: URL, link: InstallLink, machine: string) => Promise<Response>;

/** `then`, for the owner the link was given to, who may still do this. Until then GitHub is not asked and nothing is written. */
async function ofOwner(request: Request, env: BotGitHubEnv, url: URL, then: Step): Promise<Response> {
  const link = await openInstallLink("github", url.searchParams.get("state") ?? "", env.BLUE_CHANNEL_ENCRYPTION_KEY);
  if (!link) return back(env, null, "invalid_state");
  // Sent to someone else, it does nothing, whatever they click.
  const visitor = await signedInMember(request, env, url);
  if (visitor?.member !== link.by || visitor.org !== link.org) return back(env, null, "other_person");
  // This session does not say whether they are an admin; adding takes the owner.
  const owner: Principal = { org: link.org, subject: link.by, kind: "member", via: "app", scopes: [], audiences: ["org", `member:${link.by}`], admin: false, credential: { id: `github-install:${link.by}`, expiresAt: null } };
  try {
    const may = await orgOf(env, link.org).botForOwnApp(owner, link.bot, "github", "add");
    return may.ok ? await then(env, url, link, may.machine) : back(env, link.bot, "not_allowed");
  } catch (error) {
    console.error(JSON.stringify({ level: "error", event: "bot_github.return_failed", attempt: link.attempt, message: errorText(error) }));
    return back(env, link.bot, "unavailable");
  }
}

const escaped = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** GitHub takes a manifest as a form post from the person's browser, and in no other way. */
async function create(env: BotGitHubEnv, _url: URL, link: InstallLink): Promise<Response> {
  const form = await gitHubAppsOf(env, link.org).form(link);
  if (!form) return back(env, link.bot, "invalid_state");
  const nonce = randomToken();
  const page = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<meta name="color-scheme" content="light dark">
<title>Create the GitHub App</title>
<style nonce="${nonce}">body{font:16px/1.5 system-ui,sans-serif;max-width:26rem;margin:20vh auto;padding:0 1rem}button{font:inherit;padding:.5rem 1rem}</style>
<p>On to GitHub, to create the app in ${escaped(form.login)}.</p>
<form method="post" action="${escaped(form.action)}">
<input type="hidden" name="manifest" value="${escaped(form.manifest)}">
<button>Go to GitHub</button>
</form>
<script nonce="${nonce}">document.forms[0].submit()</script>
</html>`;
  return new Response(page, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; form-action https://github.com; frame-ancestors 'none'; base-uri 'none'`,
      // The address holds the link, which is for us alone.
      "referrer-policy": "strict-origin",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
    },
  });
}

async function created(env: BotGitHubEnv, url: URL, link: InstallLink): Promise<Response> {
  const code = url.searchParams.get("code");
  if (!code) return back(env, link.bot, "not_created");
  const app = await gitHubAppsOf(env, link.org).created(link, code);
  return app.ok ? redirect(app.next) : back(env, link.bot, app.reason);
}

async function installed(env: BotGitHubEnv, url: URL, link: InstallLink, machine: string): Promise<Response> {
  const code = url.searchParams.get("code");
  // Nobody who may install it did, or the person did not agree to be known: it is still to be installed, with the same link.
  if (!code) return back(env, link.bot, "not_installed");
  const id = Number(url.searchParams.get("installation_id"));
  const app = await gitHubAppsOf(env, link.org).installed(link, code, Number.isSafeInteger(id) && id > 0 ? id : null);
  if (!app.ok) return back(env, link.bot, app.reason);
  await changed(env, machine, link.bot, true).catch((error: unknown) => {
    console.error(JSON.stringify({ level: "error", event: "bot_github.change_untold", attempt: link.attempt, message: errorText(error) }));
  });
  return back(env, link.bot);
}

/**
 * The bot's Computer hears of it. When it does not answer, the bot is still the new one: a token is asked for by its
 * installation, so none of the earlier is given again, and one it holds ends within its hour.
 */
const changed = (env: BotGitHubEnv, machine: string, bot: string, revoke: boolean) => retried(() => computerOf(env, machine).gitHubIdentityChanged(bot, { revoke }), () => undefined);

async function heard(request: Request, env: BotGitHubEnv, token: string): Promise<Response> {
  const address = await openAddress("github", token, env.BLUE_CHANNEL_ENCRYPTION_KEY);
  if (!address) return problem(404, "not_found", "No GitHub App has this address");
  if (!appRequest(address.attempt)) return problem(429, "too_many_requests", "Try again in a minute");
  const body = await readBounded(request, MAX_WEBHOOK_BYTES);
  if (!body) return problem(413, "payload_too_large", "Webhook payload too large");
  try {
    const it = await retried(() => gitHubAppsOf(env, address.org).heard(address.attempt, { event: request.headers.get("x-github-event") ?? "", signature: request.headers.get("x-hub-signature-256"), body }), () => undefined);
    if (it.result === "unsigned") return problem(401, "invalid_signature", "Webhook signature mismatch");
    const machine = it.result === "taken" && it.changed ? (await orgOf(env, address.org).access(it.bot))?.machine : undefined;
    if (it.result === "taken" && machine) await changed(env, machine, it.bot, false);
    return Response.json({ ok: true });
  } catch (error) {
    // GitHub sends nothing again by itself: a person can from the App's page, and a token asked for finds out as well.
    console.error(JSON.stringify({ level: "error", event: "bot_github.delivery_failed", attempt: address.attempt, message: errorText(error) }));
    return problem(503, "unavailable", "Try again");
  }
}
