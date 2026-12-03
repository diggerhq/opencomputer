import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import type { ComputerDurableObject } from "../src/actors/computer/durable-object.js";
import { hostToken } from "../src/actors/computer/host-link/host-token.js";
import { modelKey } from "../src/actors/computer/held-for-org/model-access/model-key.js";
import { CALVIN_PROTOCOL_VERSION } from "../src/host-protocol/frames.js";
import { linkSlack } from "./fixtures/computer-link.js";

/**
 * Work 097, protocol 5 (design C2 and C8), in the real ComputerDurableObject:
 * a host whose hello says 5 gets its managed model as a route on a profile of
 * its model proxy, and no key in its credentials; a host that says 4 gets
 * what it always got. The host's hello decides, and nothing else.
 */

const ORIGIN = "https://managedagents.test";
const SHARED_KEY = "sk-ant-test";

type Stub = DurableObjectStub<ComputerDurableObject>;
type Account = {
  bindManagedModelCredential(input: Record<string, string>): Promise<string>;
  deleteManagedModelCredential(provider: string): Promise<boolean>;
};
const computers = () => (env as unknown as { COMPUTERS: DurableObjectNamespace<ComputerDurableObject> }).COMPUTERS;
const account = (org: string) => (env as unknown as { ACCOUNTS: { getByName(name: string): Account } }).ACCOUNTS.getByName(org);
const inside = <T,>(stub: Stub, fn: (instance: any, state: DurableObjectState) => T) => runInDurableObject(stub, fn as never) as Promise<T>;

const profile = (name: string, harness: string) => ({ name, vars: ["token"], harness: { [harness]: {} } });
const PROFILES = [profile("anthropic-key", "claude"), profile("openrouter", "claude")];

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

/** A linked organization whose billing gate admits it; `paid: false` for one on the free plan. */
async function organization(org: string, team: string, paid = true): Promise<Stub> {
  const stub = computers().getByName(org);
  await linkSlack(stub, org, { teamId: team, teamName: "Profiles", botUserId: "UBOTPROF", botToken: "xoxb-profiles-token", installerUserId: "U0OWNER" });
  await inside(stub, (instance) => {
    instance.env = {
      ...instance.env,
      // An earlier test may leave a halted billing gate on the shared env.
      OPENCOMPUTER_BILLING: { checkAdmission: async () => ({ allowed: true, isHalted: false, haltedAt: null, reason: null, paid, modelAccess: null }) },
    };
  });
  return stub;
}

/** The organization's host connects and says `hello`; its socket and the welcome it got. */
async function connect(org: string, hello: Record<string, unknown>): Promise<{ socket: WebSocket; welcome: any }> {
  const upgraded = await SELF.fetch(`${ORIGIN}/v1/computer/host?organizationId=${org}`, {
    headers: { upgrade: "websocket", authorization: `Bearer ${await hostToken("test-computer-host-token-key", org)}` },
  });
  const socket = upgraded.webSocket!;
  socket.accept();
  const welcomed = nextMessage(socket, "welcome");
  // The hello's read of the Slack actor pushes the credentials again; a later push is a change's.
  const slackRead = nextMessage(socket, "credentials");
  socket.send(JSON.stringify({ t: "hello", hostId: org, version: "test", sessions: [], journals: [], ...hello }));
  const welcome = await welcomed;
  await slackRead;
  return { socket, welcome };
}

const route = async (name: string, token: string) => ({ mode: "profile", profile: name, vars: { token }, key: await modelKey(name, { token }) });

describe("a host and its model profiles", () => {
  it("gets the managed model as a profile route, never as a key in its credentials", async () => {
    const ORG = "org_profiles";
    const TEAM = "T0PROFILES";
    await account(ORG).bindManagedModelCredential({ provider: "openrouter", key: "sk-or-profiles", orKeyHash: "or-hash-p1", operationId: "op-p1" });
    const stub = await organization(ORG, TEAM);

    const { socket, welcome } = await connect(ORG, { protocol: CALVIN_PROTOCOL_VERSION, profiles: PROFILES });
    expect(welcome.protocol).toBe(CALVIN_PROTOCOL_VERSION);
    expect(welcome.credentials).not.toHaveProperty("anthropicApiKey");
    expect(welcome.credentials).not.toHaveProperty("anthropicBaseUrl");
    expect(welcome.models).toEqual({ claude: await route("openrouter", "sk-or-profiles") });

    // What the proxy observed and bound is the hosted implementation's business: nothing answers, nothing breaks.
    const key = welcome.models.claude.key;
    socket.send(JSON.stringify({ t: "model-bound", sessionKey: `${TEAM}:C1:500.1`, mode: "profile", profile: "openrouter", key }));
    socket.send(JSON.stringify({ t: "model-observed", sessionKey: `${TEAM}:C1:500.1`, key, profile: "openrouter", status: 401, headers: {} }));
    socket.send(JSON.stringify({ t: "model-response", id: "nobody-asked", status: 200 }));

    // A deleted key: the shared one, on its own profile, pushed like any credential change.
    await account(ORG).deleteManagedModelCredential("openrouter");
    const pushed = nextMessage(socket, "credentials");
    await stub.modelKeyChanged();
    const credentials = await pushed;
    expect(credentials.models).toEqual({ claude: await route("anthropic-key", SHARED_KEY) });
    expect(JSON.stringify(credentials.credentials)).not.toContain(SHARED_KEY);
    socket.close();
  }, 20_000);

  it("is refused, in the backend's words, a profile its hello does not list", async () => {
    const ORG = "org_profiles_unlisted";
    await account(ORG).bindManagedModelCredential({ provider: "openrouter", key: "sk-or-unlisted", orKeyHash: "or-hash-p2", operationId: "op-p2" });
    await organization(ORG, "T0PROFUNL");

    const listed = await connect(ORG, { protocol: CALVIN_PROTOCOL_VERSION, profiles: [profile("anthropic-key", "claude")] });
    expect(listed.welcome.models).toEqual({ claude: { mode: "refuse", reason: "This computer has no model profile `openrouter`." } });

    // The same host with its model proxy down says no profiles: the last list stands.
    const again = nextMessage(listed.socket, "welcome");
    listed.socket.send(JSON.stringify({ t: "hello", protocol: CALVIN_PROTOCOL_VERSION, hostId: ORG, version: "test", sessions: [], journals: [] }));
    expect((await again).models.claude.mode).toBe("refuse");

    // The proxy back, with the profile: the route.
    const back = nextMessage(listed.socket, "welcome");
    listed.socket.send(JSON.stringify({ t: "hello", protocol: CALVIN_PROTOCOL_VERSION, hostId: ORG, version: "test", sessions: [], journals: [], profiles: PROFILES }));
    expect((await back).models).toEqual({ claude: await route("openrouter", "sk-or-unlisted") });
    listed.socket.close();
  }, 20_000);

  it("lists the harnesses its profiles serve", async () => {
    const ORG = "org_profiles_harness";
    const stub = await organization(ORG, "T0PROFHAR");
    const harnesses = () => inside(stub, (instance) => instance.harnesses() as string[]);

    const first = await connect(ORG, { protocol: CALVIN_PROTOCOL_VERSION, profiles: PROFILES });
    expect(await harnesses()).toEqual(["claude"]);
    const again = nextMessage(first.socket, "welcome");
    first.socket.send(JSON.stringify({ t: "hello", protocol: CALVIN_PROTOCOL_VERSION, hostId: ORG, version: "test", sessions: [], journals: [], profiles: [...PROFILES, profile("openai-key", "codex")] }));
    await again;
    expect(await harnesses()).toEqual(["claude", "codex"]);
    first.socket.close();
  });
});

describe("the organization's own Anthropic API key", () => {
  const OWN_KEY = `sk-ant-api03-${"k".repeat(40)}WXYZ`;
  const anthropic = (status: number) => async () => new Response("{}", { status });

  it("replaces the managed route, and the free plan's refusal, until it is deleted", async () => {
    const ORG = "org_byok";
    await account(ORG).bindManagedModelCredential({ provider: "openrouter", key: "sk-or-byok", orKeyHash: "or-hash-b1", operationId: "op-b1" });
    const stub = await organization(ORG, "T0BYOK", false);

    const { socket, welcome } = await connect(ORG, { protocol: CALVIN_PROTOCOL_VERSION, profiles: PROFILES });
    expect(welcome.models.claude.mode).toBe("refuse");
    expect(welcome.models.claude.reason).toContain("Anthropic API key");

    const pushed = nextMessage(socket, "credentials");
    const set = await inside(stub, (instance) => instance.modelKeySet(ORG, "anthropic", ` ${OWN_KEY}\n`, anthropic(200)));
    expect(set).toEqual({ ok: true, verified: true, modelKeys: { anthropic: { last4: "WXYZ", setAt: expect.any(String) } } });
    const credentials = await pushed;
    expect(credentials.models).toEqual({ claude: await route("anthropic-key", OWN_KEY) });
    expect(JSON.stringify(credentials.credentials)).not.toContain(OWN_KEY);
    expect((await stub.overview(ORG)).modelKeys.anthropic?.last4).toBe("WXYZ");
    expect(await inside(stub, (instance) => instance.needsSubscription() as Promise<boolean>)).toBe(false);

    const back = nextMessage(socket, "credentials");
    expect(await stub.modelKeyDelete(ORG, "anthropic")).toEqual({ anthropic: null });
    expect((await back).models.claude.mode).toBe("refuse");
    socket.close();
  }, 20_000);

  it("is not saved when it is not an API key or Anthropic refuses it, and is when Anthropic cannot answer", async () => {
    const ORG = "org_byok_checks";
    const stub = await organization(ORG, "T0BYOKCHK");
    const set = (key: string, status: number) => inside(stub, (instance) => instance.modelKeySet(ORG, "anthropic", key, anthropic(status)));

    expect(await set(`sk-ant-oat01-${"t".repeat(40)}`, 200)).toMatchObject({ ok: false, code: "computer_model_key_format" });
    expect(await set(OWN_KEY, 401)).toMatchObject({ ok: false, code: "computer_model_key_rejected" });
    expect((await stub.overview(ORG)).modelKeys).toEqual({ anthropic: null });
    expect(await set(OWN_KEY, 529)).toMatchObject({ ok: true, verified: false });
  });
});
