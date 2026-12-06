// GitHub, faked for the self-hosted gateway's tests (selfhost-entry.test.ts): app 4242's OAuth code
// `good-code` belongs to a person who can reach installation 42 (account `octo-org`); installation 42
// mints tokens for an app JWT and grants `octo-org/app`; an unknown installation is gone (404).
const APP_ID = 4242;
const json = (body, status = 200) => Response.json(body, { status });

export async function fakeGitHubOutbound(request) {
  const url = new URL(request.url);
  if (url.hostname === "github.com" && url.pathname === "/login/oauth/access_token") {
    const form = new URLSearchParams(await request.text());
    if (form.get("client_id") !== "Iv1.selfhost" || form.get("client_secret") !== "client-secret-value") return json({ error: "incorrect_client_credentials" });
    return form.get("code") === "good-code" ? json({ access_token: "user-token" }) : json({ error: "bad_verification_code" });
  }
  if (url.hostname !== "api.github.com") return new Response("not found", { status: 404 });
  if (url.pathname === "/user/installations" && request.headers.get("authorization") === "Bearer user-token") {
    return json({ installations: [{ id: 42, app_id: APP_ID, account: { id: 7, login: "octo-org", type: "Organization" }, repository_selection: "selected" }] });
  }
  if (url.pathname === "/installation/repositories" && request.headers.get("authorization") === "Bearer ghs_installation_token") {
    return json({ total_count: 1, repositories: [{ name: "app", full_name: "octo-org/app", default_branch: "main", archived: false }] });
  }
  const mint = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname);
  if (mint && request.method === "POST") {
    const jwt = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
    const claims = JSON.parse(atob((jwt.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/")) || "{}");
    if (String(claims.iss) !== String(APP_ID)) return json({ message: "Bad credentials" }, 401);
    if (mint[1] !== "42") return json({ message: "Not Found" }, 404);
    return json({ token: "ghs_installation_token", expires_at: "2099-01-01T00:00:00Z" }, 201);
  }
  return json({ message: "Not Found" }, 404);
}
