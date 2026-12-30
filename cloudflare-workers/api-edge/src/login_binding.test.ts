import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "./index";

// Which person a browser is signed in as: only a login that browser started may decide it.

const ORIGIN = "https://app.example.com";
const ctx = { waitUntil: vi.fn(), passThroughOnException: vi.fn() } as unknown as ExecutionContext;

/** WorkOS's code exchange; a spent code shows as a call. */
const exchange = vi.fn(async () => Response.json({ user: { id: "wos-1", email: "one@example.com" } }));

const USER = { id: "11111111-1111-4111-8111-111111111111", email: "one@example.com", name: "One", created_at: 1 };
const MEMBERSHIP = { id: "22222222-2222-4222-8222-222222222222", name: "One", plan: "free", is_personal: 1, workos_org_id: null, membership_created_at: 1, org_created_at: 1 };
const statement = (sql: string) => ({
  bind() { return this; },
  first: async () => (sql.includes("FROM users") ? USER : sql.includes("JOIN org_memberships") ? MEMBERSHIP : null),
  all: async () => ({ results: sql.includes("JOIN org_memberships") ? [MEMBERSHIP] : [] }),
  run: async () => ({}),
});
const env = {
  OPENCOMPUTER_DB: { prepare: statement, batch: async () => [] },
  SESSION_JWT_SECRET: "test-secret", WORKOS_CLIENT_ID: "client_test", WORKOS_API_KEY: "sk_test", WORKER_ENV: "test",
} as unknown as Env;

/** A browser: it keeps the cookies it is given, and follows nothing by itself. */
class Browser {
  readonly cookies = new Map<string, string>();
  async open(url: string): Promise<{ status: number; to: URL | null; body: string }> {
    const cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    const response = await worker.fetch(new Request(new URL(url, ORIGIN), { headers: cookie ? { cookie } : {} }), env, ctx);
    for (const set of (response.headers as unknown as { getSetCookie(): string[] }).getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(set)!;
      this.cookies.set(name!, value!);
    }
    const location = response.headers.get("location");
    return { status: response.status, to: location ? new URL(location, ORIGIN) : null, body: await response.text() };
  }
  /** Starts a login and returns the callback address WorkOS sends the browser to. */
  async login(path = "/auth/login"): Promise<string> {
    const { to } = await this.open(path);
    expect(to?.origin).toBe("https://api.workos.com");
    return `/auth/callback?${new URLSearchParams({ code: "code-1", state: to!.searchParams.get("state")! })}`;
  }
  get signedIn(): boolean {
    return this.cookies.has("oc_session");
  }
}

describe("a dashboard login belongs to the browser that started it", () => {
  beforeEach(() => {
    exchange.mockClear();
    vi.stubGlobal("fetch", exchange);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("signs in the browser that started it, and lands where it was going", async () => {
    const browser = new Browser();
    const back = await browser.open(await browser.login("/auth/login?returnTo=%2Fsettings%3Ftab%3Dkeys"));
    expect(back.to?.href).toBe(`${ORIGIN}/settings?tab=keys`);
    expect(browser.signedIn).toBe(true);
  });

  it("does not spend a code another browser started, and signs the person in as themselves instead", async () => {
    const sent = await new Browser().login("/auth/login?returnTo=%2Fsettings");
    // With a login of their own under way, and with none.
    for (const started of [true, false]) {
      const person = new Browser();
      if (started) await person.login();
      const opened = await person.open(sent);
      expect([exchange.mock.calls.length, person.signedIn]).toEqual([0, false]);
      expect(opened.to?.pathname).toBe("/auth/login");
      await person.open(await person.login(opened.to!.href));
      expect([exchange.mock.calls.length, person.signedIn]).toEqual([1, true]);
      exchange.mockClear();
    }
  });

  it("restarts a login that WorkOS started itself, which carries no state", async () => {
    const browser = new Browser();
    const arrived = await browser.open("/auth/callback?code=code-1");
    expect(exchange).not.toHaveBeenCalled();
    await browser.open(await browser.login(arrived.to!.href));
    expect(browser.signedIn).toBe(true);
  });

  it("finishes the logins of several tabs, whichever started last", async () => {
    const browser = new Browser();
    const tabs = [await browser.login(), await browser.login(), await browser.login()];
    for (const tab of [tabs[1]!, tabs[0]!, tabs[2]!]) expect((await browser.open(tab)).to?.pathname).toBe("/dashboard");
  });

  it("restarts once for a browser that keeps no cookies, then says so", async () => {
    const blocked = new Browser();
    const again = await blocked.open(await blocked.login().finally(() => blocked.cookies.clear()));
    const last = await blocked.open(await blocked.login(again.to!.href).finally(() => blocked.cookies.clear()));
    expect([last.status, last.to]).toEqual([400, null]);
    expect(last.body).toContain("Allow cookies");
  });
});
