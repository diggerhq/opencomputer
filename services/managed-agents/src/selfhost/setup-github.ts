// /setup's GitHub App step (setup.ts). The app is the operator's own; the dashboard's Connections
// page installs it through the hosted flow (POST /v1/github/connect, GET /v1/github/callback in
// edge/index.ts), which binds an installation only with the OAuth code GitHub sends the person who
// installed it, so the app needs its client ID and secret as well as its key, and "Request user
// authorization (OAuth) during installation". There is no webhook endpoint on this gateway.
//
// Two ways in: the operator creates the app by hand from the values this card shows, or in one click
// with GitHub's manifest flow: a form posts the manifest to github.com, GitHub sends the browser back
// to /setup/github/manifest/callback with a code, and the code's conversion
// (POST /app-manifests/{code}/conversions) gives the app's ID, slug, key, client ID and secret.

import { GITHUB_API } from "../edge/github.js";
import type { SetupStatus, SetupWrite } from "./setup.js";
import { alert, back, card, esc, page, pill } from "./setup-style.js";

export const GITHUB_MANIFEST_CALLBACK_PATH = "/setup/github/manifest/callback";
/** The hosted app's repository permissions (docs/self-hosting/azure.mdx), as GitHub names them. */
export const GITHUB_APP_PERMISSIONS = { metadata: "read", contents: "write", pull_requests: "write", checks: "write" } as const;
const PERMISSION_LABELS = ["Contents: Read and write", "Pull requests: Read and write", "Checks: Read and write", "Metadata: Read-only"];
const SECRET_MAX = 16 * 1024;

/** Where GitHub sends the browser after an install or an update: the hosted callback, served by this gateway. */
export const gitHubCallbackUrl = (publicUrl: string) => `${publicUrl}/v1/github/callback`;

/** Form builders from setup.ts's page, which carry its CSRF field. */
export interface GitHubCardUi {
  form(action: string, inner: string, button: string, opts?: { inline?: boolean; variant?: "outline" | "danger" | "big" }): string;
  field(name: string, label: string, value?: string): string;
  secret(name: string, label: string, set: boolean): string;
}

/** Whether the app has everything the install flow and token minting need. */
export const gitHubComplete = (github: SetupStatus["github"]) => !!(github?.clientId && github.privateKey && github.clientSecret);

export function gitHubCard(num: string, github: SetupStatus["github"], publicUrl: string | null, ui: GitHubCardUi): string {
  const status = gitHubComplete(github) ? pill("ok", "set") : github ? pill("warn", "incomplete") : pill("neutral", "optional");
  const values = publicUrl
    ? `<p class="note">Sessions get installation tokens for git and <code>gh</code> on the repositories the app is installed on; people connect it from the dashboard's Connections page. Create the app in one click, or by hand at GitHub's Developer settings with:</p>
<ul><li>Callback URL: <code>${esc(gitHubCallbackUrl(publicUrl))}</code>, and <b>Request user authorization (OAuth) during installation</b> checked.</li>
<li>Setup URL: <code>${esc(gitHubCallbackUrl(publicUrl))}</code> (GitHub greys it out once the box above is checked), and <b>Redirect on update</b> checked.</li>
<li>Webhook: <b>Active</b> unchecked. This gateway has no webhook endpoint.</li>
<li>Repository permissions: ${PERMISSION_LABELS.map(esc).join(", ")}.</li>
<li>Then generate a client secret and a private key, and paste them below with the App ID, slug and client ID.</li></ul>
${ui.form("/setup/github/manifest", ui.field("organization", 'GitHub organization <span class="note">(empty: your personal account)</span>'), "Create the app on GitHub", { variant: "outline" })}`
    : `<p class="note">Set <code>PUBLIC_URL</code> to the gateway's public origin and restart it: GitHub sends people back to it after they install the app.</p>`;
  return card(
    "s-github",
    num,
    "GitHub App",
    status,
    `${values}
${ui.form(
  "/setup/github",
  ui.field("app_id", "App ID", github?.appId ?? "") +
    ui.field("slug", "App slug", github?.slug ?? "") +
    ui.field("client_id", "Client ID", github?.clientId ?? "") +
    ui.secret("client_secret", "Client secret", !!github?.clientSecret) +
    `<label>Private key (PEM) ${github?.privateKey ? pill("ok", "set") : pill("neutral", "not set")}<textarea name="private_key" rows="3" autocomplete="off" placeholder="${github?.privateKey ? "leave empty to keep" : ""}"></textarea></label>`,
  "Save",
)}`,
  );
}

const text = (form: URLSearchParams, name: string, max = 512) => {
  const value = (form.get(name) ?? "").trim();
  return value.length <= max ? value : null;
};

/** The values of a GitHub App, checked; the error to show otherwise. */
function checked(v: { appId: string | null; slug: string | null; clientId: string | null; privateKey: string; clientSecret: string }): { write: SetupWrite } | { error: string } {
  if (!v.appId || !/^\d{1,20}$/.test(v.appId)) return { error: "The App ID is a number." };
  if (!v.slug || !/^[a-z0-9-]{1,100}$/.test(v.slug)) return { error: "The slug is the app's URL name (lowercase letters, digits, dashes)." };
  if (!v.clientId || !/^[A-Za-z0-9.]{1,100}$/.test(v.clientId)) return { error: "The client ID is required (from the app's General page)." };
  if (v.privateKey && !/^-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(v.privateKey)) return { error: "The private key must be the PEM file's contents." };
  return {
    write: {
      step: "github",
      appId: v.appId,
      slug: v.slug,
      clientId: v.clientId,
      ...(v.privateKey ? { privateKey: v.privateKey } : {}),
      ...(v.clientSecret ? { clientSecret: v.clientSecret } : {}),
    },
  };
}

/** The manifest GitHub creates the app from: the values the card lists. */
export function gitHubManifest(publicUrl: string, redirectUrl: string): Record<string, unknown> {
  return {
    name: `OpenComputer ${new URL(publicUrl).hostname}`.slice(0, 34),
    url: publicUrl,
    redirect_url: redirectUrl,
    callback_urls: [gitHubCallbackUrl(publicUrl)],
    setup_url: gitHubCallbackUrl(publicUrl),
    setup_on_update: true,
    request_oauth_on_install: true,
    public: false,
    default_permissions: GITHUB_APP_PERMISSIONS,
    default_events: [],
  };
}

export interface GitHubStepContext {
  publicUrl: string | null;
  /** This request's origin, where GitHub sends the browser back to /setup. */
  origin: string;
  /** A fresh signed state for the manifest flow (setup.ts). */
  manifestState(): Promise<string>;
}

/** The step's POSTs: a write to store, an error, or a page; null for a path that is not this step's. */
export async function gitHubStep(path: string, form: URLSearchParams, ctx: GitHubStepContext): Promise<{ write?: SetupWrite; error?: string; done?: string } | Response | null> {
  if (path === "/setup/github") {
    const result = checked({
      appId: text(form, "app_id", 50),
      slug: text(form, "slug", 100),
      clientId: text(form, "client_id", 100),
      privateKey: text(form, "private_key", SECRET_MAX) ?? "",
      clientSecret: text(form, "client_secret", SECRET_MAX) ?? "",
    });
    return "error" in result ? result : { write: result.write, done: "GitHub App saved." };
  }
  if (path === "/setup/github/manifest") {
    if (!ctx.publicUrl) return { error: "Set PUBLIC_URL first." };
    const organization = text(form, "organization", 39) ?? "";
    if (organization && !/^[A-Za-z0-9-]{1,39}$/.test(organization)) return { error: "That is not a GitHub organization name." };
    const target = new URL(organization ? `https://github.com/organizations/${organization}/settings/apps/new` : "https://github.com/settings/apps/new");
    target.searchParams.set("state", await ctx.manifestState());
    const manifest = JSON.stringify(gitHubManifest(ctx.publicUrl, `${ctx.origin}${GITHUB_MANIFEST_CALLBACK_PATH}`));
    return page(
      200,
      "Create the GitHub App",
      `<section class="card"><p>GitHub shows the app's settings for ${organization ? `the organization <b>${esc(organization)}</b>` : "your personal account"}; you can rename it there. GitHub then sends you back here, and the app's ID, key and client secret are saved.</p>
<form method="post" action="${esc(target.toString())}"><input type="hidden" name="manifest" value="${esc(manifest)}"><button>Continue to GitHub</button></form></section>${back}`,
    );
  }
  return null;
}

/**
 * GET /setup/github/manifest/callback?code=…&state=…. GitHub's redirect is cross-site, so the
 * SameSite=Strict setup cookie is not sent: without it, a same-origin "Continue" link to this URL
 * brings it. With it, the signed state proves /setup started this, and the code's conversion gives
 * the app to store.
 */
export async function gitHubManifestCallback(
  url: URL,
  ctx: { signedIn: boolean; stateOk(state: string): Promise<boolean>; fetch: typeof fetch },
): Promise<{ write: SetupWrite } | Response> {
  const code = url.searchParams.get("code") ?? "";
  const failed = (message: string, status = 400) => page(status, "GitHub App not saved", `${alert("err", message)}${back}`);
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(code) || !(await ctx.stateOk(url.searchParams.get("state") ?? ""))) {
    return failed("This link did not come from this setup page, or it expired. Create the app again.");
  }
  if (!ctx.signedIn) {
    return page(200, "Save the GitHub App", `<section class="card"><p>GitHub created the app. Save it to this gateway:</p><p><a class="button" href="${esc(url.pathname + url.search)}">Continue</a></p></section>`);
  }
  let response: Response;
  try {
    response = await ctx.fetch(`${GITHUB_API}/app-manifests/${encodeURIComponent(code)}/conversions`, {
      method: "POST",
      headers: { accept: "application/vnd.github+json", "user-agent": "opencomputer-selfhost-setup" },
    });
  } catch {
    return failed("GitHub could not be reached. Create the app again.", 502);
  }
  const app = (await response.json().catch(() => null)) as { id?: unknown; slug?: unknown; client_id?: unknown; client_secret?: unknown; pem?: unknown } | null;
  if (!response.ok || !app) return failed(`GitHub refused the app's code (${response.status}); it works once, within an hour. Create the app again.`, 502);
  const result = checked({
    appId: typeof app.id === "number" ? String(app.id) : null,
    slug: typeof app.slug === "string" ? app.slug : null,
    clientId: typeof app.client_id === "string" ? app.client_id : null,
    privateKey: typeof app.pem === "string" ? app.pem : "",
    clientSecret: typeof app.client_secret === "string" ? app.client_secret : "",
  });
  if ("error" in result || !("privateKey" in result.write) || !("clientSecret" in result.write)) return failed("GitHub's answer was missing the app's values.", 502);
  return { write: result.write };
}
