import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { hostToken } from "../src/actors/computer/host-link/host-token.js";

const KEY = "selfhost-test-key";
const call = (method: string, path: string) =>
  SELF.fetch(`https://gateway.test${path}`, { method, headers: { authorization: `Bearer ${KEY}` } });

type Account = {
  getGitHubApp(): Promise<unknown>;
  write(w: Record<string, unknown>): Promise<void>;
  status(): Promise<unknown>;
  listGitHubInstallations(): Promise<{ id: string; accountLogin: string; state: string }[]>;
  mintGitHubInstallationToken(input: { installationId: string; repositories?: string[] }): Promise<{ outcome: string; token?: string; code?: string }>;
};
const account = () => (env as unknown as { ACCOUNTS: DurableObjectNamespace }).ACCOUNTS.getByName("org_selfhost") as unknown as Account;

function nextMessage(socket: WebSocket, type: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${type} frame`)), 5000);
    const listener = (event: MessageEvent) => {
      const frame = JSON.parse(String(event.data));
      if (frame.t !== type) return;
      clearTimeout(timer);
      socket.removeEventListener("message", listener);
      resolve(frame);
    };
    socket.addEventListener("message", listener);
  });
}

/** A real RSA key for the app JWT, its PEM armor built here so the secret scan does not take it for a committed one. */
async function appKeyPem(): Promise<string> {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  const body = btoa(String.fromCharCode(...der)).replace(/.{64}/g, "$&\n");
  const armor = (edge: string) => `${"-".repeat(5)}${edge} PRIVATE KEY${"-".repeat(5)}`;
  return [armor("BEGIN"), body, armor("END")].join("\n");
}

describe("self-hosted gateway: GitHub on the dashboard", () => {
  it("has no GitHub App to hand out", async () => {
    expect(await account().getGitHubApp()).toBeNull();
  });

  it("answers GET /v1/github as not connected", async () => {
    const res = await call("GET", "/v1/github");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ connections: [], app: null });
  });

  it("refuses connect with github_app_not_configured", async () => {
    const res = await call("POST", "/v1/github/connect");
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).toContain("github_app_not_configured");
  });

  it("answers the Connections page's other reads as empty", async () => {
    for (const path of ["/v1/connections", "/v1/agents"]) {
      const res = await call("GET", path);
      expect(res.status, path).toBe(200);
    }
  });

  it("still answers other hosted routes 404", async () => {
    expect((await call("GET", "/v1/sessions")).status).toBe(404);
    expect((await call("POST", "/v1/github")).status).toBe(404);
  });

  it("connects the app /setup stored and mints installation tokens for sessions", async () => {
    const pem = await appKeyPem();
    await account().write({ step: "github", appId: "4242", slug: "oc-selfhost", clientId: "Iv1.selfhost", privateKey: pem, clientSecret: "client-secret-value" });
    const secrets = [pem.split("\n")[1]!, "client-secret-value"];
    const leaks = (text: string) => secrets.filter((secret) => text.includes(secret));

    const listed = await call("GET", "/v1/github");
    expect(await listed.json()).toEqual({ connections: [], app: { slug: "oc-selfhost" } });
    expect(leaks(JSON.stringify(await account().status()))).toEqual([]);

    const connect = await call("POST", "/v1/github/connect");
    expect(connect.status).toBe(200);
    const connectBody = await connect.text();
    expect(leaks(connectBody)).toEqual([]);
    const installUrl = new URL((JSON.parse(connectBody) as { installUrl: string }).installUrl);
    expect(installUrl.origin + installUrl.pathname).toBe("https://github.com/apps/oc-selfhost/installations/new");
    const state = installUrl.searchParams.get("state")!;

    // GitHub sends the browser back without the API key: the callback is public, the state is the proof.
    const back = (code: string) =>
      SELF.fetch(`https://gateway.test/v1/github/callback?${new URLSearchParams({ code, installation_id: "42", setup_action: "install", state })}`);
    const bound = await back("good-code");
    expect(bound.status).toBe(200);
    expect(leaks(await bound.text())).toEqual([]);
    expect((await back("good-code")).status, "a state works once").toBe(400);

    const installations = await account().listGitHubInstallations();
    expect(installations).toMatchObject([{ accountLogin: "octo-org", state: "active" }]);
    const after = await (await call("GET", "/v1/github")).text();
    expect(JSON.parse(after)).toMatchObject({ connections: [{ accountLogin: "octo-org" }], app: { slug: "oc-selfhost" } });
    expect(leaks(after)).toEqual([]);

    // What the Computer and pull-access ask for a session's git and gh.
    const minted = await account().mintGitHubInstallationToken({ installationId: installations[0]!.id, repositories: ["app"] });
    expect(minted).toMatchObject({ outcome: "minted", token: "ghs_installation_token" });
    expect(await account().mintGitHubInstallationToken({ installationId: "missing" })).toMatchObject({ outcome: "not_connected" });
  });

  it("does not bind an installation without the installer's OAuth code", async () => {
    await account().write({ step: "github", appId: "4242", slug: "oc-selfhost", clientId: "Iv1.selfhost", privateKey: await appKeyPem(), clientSecret: "client-secret-value" });
    const before = await account().listGitHubInstallations();
    const installUrl = new URL(((await (await call("POST", "/v1/github/connect")).json()) as { installUrl: string }).installUrl);
    const res = await SELF.fetch(`https://gateway.test/v1/github/callback?${new URLSearchParams({ code: "stolen-code", installation_id: "42", state: installUrl.searchParams.get("state")! })}`);
    expect(res.status).toBe(502);
    expect(await account().listGitHubInstallations()).toEqual(before);
  });

  it("hands a session's host an installation token for git and gh, through the Computer", async () => {
    // The app stored and installation 42 connected, as the dashboard does it.
    await account().write({ step: "github", appId: "4242", slug: "oc-selfhost", clientId: "Iv1.selfhost", privateKey: await appKeyPem(), clientSecret: "client-secret-value" });
    const state = new URL(((await (await call("POST", "/v1/github/connect")).json()) as { installUrl: string }).installUrl).searchParams.get("state")!;
    expect((await SELF.fetch(`https://gateway.test/v1/github/callback?${new URLSearchParams({ code: "good-code", installation_id: "42", state })}`)).status).toBe(200);

    // The host as serve.mjs links it: organizationId = BLUE_ACCOUNT_ID, the account the dashboard connected.
    const upgraded = await SELF.fetch("https://gateway.test/v1/computer/host?organizationId=org_selfhost", {
      headers: { upgrade: "websocket", authorization: `Bearer ${await hostToken("selfhost-host-token-key", "org_selfhost")}` },
    });
    expect(upgraded.status).toBe(101);
    const socket = upgraded.webSocket!;
    socket.accept();
    const welcomed = nextMessage(socket, "welcome");
    socket.send(JSON.stringify({ t: "hello", protocol: 6, hostId: "org_selfhost", version: "test", sessions: [] }));
    await welcomed;

    // What the runner's git credential helper and GH_TOKEN ask the host for (computer/src/host/tokens.ts).
    const answered = nextMessage(socket, "token");
    socket.send(JSON.stringify({ t: "token", id: "tok_1", sessionKey: "cs_0000000000000000", kind: "github", repos: ["octo-org/app"] }));
    const answer = await answered;
    expect(answer).toMatchObject({ id: "tok_1", result: { token: "ghs_installation_token", expiresAt: "2099-01-01T00:00:00Z" } });
    expect(answer.error).toBeUndefined();

    // A repository no installation grants: an error for the model, no token.
    const refused = nextMessage(socket, "token");
    socket.send(JSON.stringify({ t: "token", id: "tok_2", kind: "github", repos: ["someone-else/repo"] }));
    expect(await refused).toMatchObject({ id: "tok_2", error: expect.any(String) });
    socket.close();
  });
});
