import { afterEach, describe, expect, it, vi } from "vitest";
import { DESKTOP_LINK, handleAgentConnected, handleDesktopLink } from "./onboarding_handoff";

const caller = { orgID: "o1", userID: "u1" };

function dbReturning(row: unknown): D1Database {
  return { prepare: () => ({ bind: () => ({ first: async () => row }) }) } as unknown as D1Database;
}

describe("onboarding handoff", () => {
  afterEach(() => vi.restoreAllMocks());

  it("emails the signed-in person a desktop link, once a day", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
    const env = { LOOPS_API_KEY: "k", OPENCOMPUTER_DB: dbReturning({ email: "ann@example.com" }) };
    const res = await handleDesktopLink(env, caller);
    expect(await res.json()).toEqual({ sent: true });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("https://app.loops.so/api/v1/events/send");
    expect(JSON.parse(String(init?.body))).toMatchObject({
      email: "ann@example.com",
      userId: "u1",
      eventName: "desktop_link_requested",
      eventProperties: { link: DESKTOP_LINK },
    });
    const day = new Date().toISOString().slice(0, 10);
    expect(new Headers(init?.headers).get("idempotency-key")).toBe(`u1:desktop_link:${day}`);
  });

  it("says not sent when Loops is off", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const res = await handleDesktopLink({ OPENCOMPUTER_DB: dbReturning({ email: "ann@example.com" }) }, caller);
    expect(await res.json()).toEqual({ sent: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends AgentConnected with the signup's click ids", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
    const db = dbReturning({ user_id: "u1", fbclid: "clk", first_seen_at: 100, fbc: null, fbp: "fb.1.2.3", user_agent: "UA" });
    const res = await handleAgentConnected({ META_CAPI_TOKEN: "t", OPENCOMPUTER_DB: db }, caller);
    expect(res.status).toBe(204);
    const event = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).data[0];
    expect(event).toMatchObject({
      event_name: "AgentConnected",
      event_id: "agent_connected:o1",
      user_data: { fbc: "fb.1.100000.clk", fbp: "fb.1.2.3", client_user_agent: "UA" },
    });
  });
});
