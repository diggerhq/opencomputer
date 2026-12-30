import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "./index";

// Which person a browser is signed in as: only a login that browser started may decide it.

const ORIGIN = "https://app.example.com";
const ctx = { waitUntil: vi.fn(), passThroughOnException: vi.fn() } as unknown as ExecutionContext;

/** WorkOS's code exchange; a spent code shows as a call. */
const exchange = vi.fn(async () => Response.json({ user: { id: "wos-1", email: "one@example.com" } }));

const USER = { id: "11111111-1111-4111-8111-111111111111", email: "one@example.com", name: "One", created_at: 1 };
const MEMBERSHIP = { id: "22222222-2222-4222-8222-222222222222", name: "One", plan: "free", is_personal: 1, workos_org_id: null, membership_created_at: 1, org_created_at: 1 };
/** An org the person also belongs to, which they can pick in WorkOS's organization picker. */
const TEAM = { ...MEMBERSHIP, id: "33333333-3333-4333-8333-333333333333", name: "Team", is_personal: 0, workos_org_id: "org_team" };
const statement = (sql: string) => ({
  bind() { return this; },
  first: async () =>
    sql.includes("FROM users") ? USER
      : sql.includes("o.workos_org_id = ?2") ? TEAM
      : sql.includes("JOIN org_memberships") ? MEMBERSHIP : null,
  all: async () => ({ results: sql.includes("JOIN org_memberships") ? [MEMBERSHIP] : [] }),
  run: async () => ({}),
});
const env = {
  OPENCOMPUTER_DB: { prepare: statement, batch: async () => [] },
  SESSION_JWT_SECRET: "test-secret", WORKOS_CLIENT_ID: "client_test", WORKOS_API_KEY: "sk_test", WORKER_ENV: "test",
} as unknown as Env;

/**
 * A browser: it keeps the cookies a browser would, and follows nothing by itself. The callback is always
 * opened from another site, WorkOS or a link someone sent; everything else from this one.
 */
class Browser {
  readonly cookies = new Map<string, { value: string; strict: boolean }>();
  constructor(private readonly separator = "; ") {}
  async open(url: string): Promise<{ status: number; to: URL | null; body: string }> {
    const target = new URL(url, ORIGIN);
    const fromElsewhere = target.pathname === "/auth/callback";
    const cookie = [...this.cookies].filter(([, c]) => !(fromElsewhere && c.strict)).map(([name, c]) => `${name}=${c.value}`).join(this.separator);
    const response = await worker.fetch(new Request(target, { headers: cookie ? { cookie } : {} }), env, ctx);
    for (const set of (response.headers as unknown as { getSetCookie(): string[] }).getSetCookie()) this.keep(set);
    const location = response.headers.get("location");
    return { status: response.status, to: location ? new URL(location, ORIGIN) : null, body: await response.text() };
  }
  /** Takes a `set-cookie`, or refuses it by the rules of `__Host-` and `SameSite=None`. */
  keep(set: string): void {
    const [pair, ...rest] = set.split("; ");
    const attributes = new Map(rest.map((part): [string, string | undefined] => { const [key, value] = part.toLowerCase().split("="); return [key!, value]; }));
    const name = pair!.slice(0, pair!.indexOf("="));
    const secure = attributes.has("secure");
    if (name.startsWith("__Host-") && !(secure && attributes.get("path") === "/" && !attributes.has("domain"))) return;
    if (attributes.get("samesite") === "none" && !secure) return;
    if (attributes.get("max-age") === "0") this.cookies.delete(name);
    else this.cookies.set(name, { value: pair!.slice(name.length + 1), strict: attributes.get("samesite") === "strict" });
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

  it("signs in once for several tabs, and lands each where it was going", async () => {
    const browser = new Browser();
    const tabs: string[] = [];
    for (const tab of ["/a", "/b", "/c"]) tabs.push(await browser.login(`/auth/login?returnTo=${encodeURIComponent(tab)}`));
    expect((await browser.open(tabs[1]!)).to?.pathname).toBe("/b");
    // The value ended with that sign-in: the others start again, both before either is back.
    const again: string[] = [];
    for (const late of [tabs[0]!, tabs[2]!]) again.push(await browser.login((await browser.open(late)).to!.href));
    expect(exchange).toHaveBeenCalledTimes(1);
    expect((await browser.open(again[0]!)).to?.pathname).toBe("/a");
    expect((await browser.open(again[1]!)).to?.pathname).toBe("/c");
    expect(exchange).toHaveBeenCalledTimes(2);
  });

  it("lands in the org picked in WorkOS, not the first one", async () => {
    exchange.mockImplementationOnce(async () =>
      Response.json({ user: { id: "wos-1", email: "one@example.com" }, organization_id: "org_team" }));
    const browser = new Browser();
    await browser.open(await browser.login());
    const session = browser.cookies.get("oc_session")!.value;
    expect(JSON.parse(atob(session.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))).org_id).toBe(TEAM.id);
  });

  it("reads the cookie from a client that puts no space between cookies", async () => {
    const browser = new Browser(";");
    browser.keep("other=1; Path=/");
    await browser.open(await browser.login());
    expect(browser.signedIn).toBe(true);
  });

  it("does not take a value a subdomain set under a name that only looks the same", async () => {
    const sender = new Browser();
    const sent = await sender.login();
    const person = new Browser();
    person.keep(`\u00a0__Host-oc_login=${sender.cookies.get("__Host-oc_login")!.value}; Domain=example.com; Path=/`);
    await person.open(sent);
    expect([exchange.mock.calls.length, person.signedIn]).toEqual([0, false]);
  });

  it("restarts once for a browser that keeps no cookies, then says so", async () => {
    const blocked = new Browser();
    const again = await blocked.open(await blocked.login().finally(() => blocked.cookies.clear()));
    const last = await blocked.open(await blocked.login(again.to!.href).finally(() => blocked.cookies.clear()));
    expect([last.status, last.to]).toEqual([400, null]);
    expect(last.body).toContain("Allow cookies");
  });
});
