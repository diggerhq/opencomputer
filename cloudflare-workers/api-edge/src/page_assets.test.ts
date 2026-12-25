import { describe, expect, it } from "vitest";
import { mintSessionJWT, SESSION_TTL_SEC } from "./jwt";
import { fetchAsset, withWhoCookie, setCookies, withWhoOfSession } from "./page_assets";

const SECRET = "test-secret";
const assets = (type: string, status = 200) => {
  const seen: Request[] = [];
  const fetcher = {
    fetch: async (req: Request) => {
      seen.push(req);
      return new Response(status === 304 ? null : "x", {
        status,
        headers: { "content-type": type, "cache-control": "public, max-age=0, must-revalidate" },
      });
    },
  } as unknown as Fetcher;
  return { fetcher, seen };
};
const page = (cookie?: string, dest = "document") =>
  new Request("https://app.test/computer/work", { headers: { "sec-fetch-dest": dest, ...(cookie ? { cookie } : {}) } });

describe("fetchAsset", () => {
  it("keeps a hashed file for good, and asks for it whole", async () => {
    const { fetcher, seen } = assets("text/javascript");
    const res = await fetchAsset(new Request("https://app.test/assets/a-1.js", { headers: { "if-none-match": '"e"' } }), fetcher);
    expect(res.headers.get("cache-control")).toContain("immutable");
    expect(seen[0].headers.get("if-none-match")).toBeNull();
  });

  it("does not keep the page a missing file is answered with", async () => {
    const res = await fetchAsset(new Request("https://app.test/assets/gone.js"), assets("text/html; charset=utf-8").fetcher);
    expect(res.headers.get("cache-control")).toContain("must-revalidate");
  });

  it("leaves pages alone", async () => {
    const { fetcher, seen } = assets("text/html");
    const res = await fetchAsset(new Request("https://app.test/", { headers: { "if-none-match": '"e"' } }), fetcher);
    expect(res.headers.get("cache-control")).toContain("must-revalidate");
    expect(seen[0].headers.get("if-none-match")).toBe('"e"');
  });
});

describe("withWhoCookie", () => {
  it("names the session's person and organization, also on a 304", async () => {
    const jwt = await mintSessionJWT(SECRET, "org-1", "user-1", "pro");
    const res = await withWhoCookie(page(`oc_session=${jwt}`), new Response(null, { status: 304 }), SECRET);
    expect(res.status).toBe(304);
    expect(res.headers.get("set-cookie")).toContain("oc_who=org-1.user-1;");
    expect(res.headers.get("set-cookie")).not.toContain("HttpOnly");
  });

  it("replaces another person's", async () => {
    const jwt = await mintSessionJWT(SECRET, "org-1", "user-2", "pro");
    const res = await withWhoCookie(page(`oc_who=org-1.user-1; oc_session=${jwt}`), new Response("x"), SECRET);
    expect(res.headers.get("set-cookie")).toContain("oc_who=org-1.user-2;");
  });

  it("clears it when the session does not verify", async () => {
    for (const session of ["", "; oc_session=forged"]) {
      const res = await withWhoCookie(page(`oc_who=org-1.user-1${session}`), new Response("x"), SECRET);
      expect(res.headers.get("set-cookie")).toContain("oc_who=; ");
      expect(res.headers.get("set-cookie")).toContain("Max-Age=0");
    }
  });

  it("moves its end with the session's, also when it already matches", async () => {
    const jwt = await mintSessionJWT(SECRET, "org-1", "user-1", "pro");
    const res = await withWhoCookie(page(`oc_who=org-1.user-1; oc_session=${jwt}`), new Response("x"), SECRET);
    const age = Number(/oc_who=org-1\.user-1;.*Max-Age=(\d+)/.exec(res.headers.get("set-cookie") ?? "")?.[1]);
    expect(age).toBeGreaterThan(SESSION_TTL_SEC - 10);
    expect(age).toBeLessThanOrEqual(SESSION_TTL_SEC);
  });

  it("says nothing for a visitor, or for a file", async () => {
    const jwt = await mintSessionJWT(SECRET, "org-1", "user-1", "pro");
    for (const req of [page(), page(`oc_session=${jwt}`, "script")]) {
      expect((await withWhoCookie(req, new Response("x"), SECRET)).headers.get("set-cookie")).toBeNull();
    }
  });
});

// A page opened from the device makes no request, so the name must already be right.
describe("withWhoOfSession", () => {
  const answered = (...cookies: string[]) => {
    const headers = new Headers({ location: "/" });
    for (const c of cookies) headers.append("set-cookie", c);
    return withWhoOfSession(new Response(null, { status: 302, headers }));
  };

  it("names the person a session is set for, for as long as the session", async () => {
    const jwt = await mintSessionJWT(SECRET, "org-2", "user-2", "pro");
    const res = answered(`oc_session=${jwt}; HttpOnly; Path=/`);
    expect(res.status).toBe(302);
    const [session, who] = setCookies(res.headers);
    expect(session).toContain(jwt);
    expect(who).toMatch(/^oc_who=org-2\.user-2; Secure; SameSite=Lax; Path=\/; Max-Age=\d{4,}$/);
  });

  it("clears the name when the session is cleared", () => {
    const [, , who] = setCookies(answered("oc_session=; HttpOnly; Path=/; Max-Age=0", "other=1").headers);
    expect(who).toBe("oc_who=; Secure; SameSite=Lax; Path=/; Max-Age=0");
  });

  it("leaves any other answer as it is", () => {
    const res = new Response("x", { headers: { "set-cookie": "oc_ft=1" } });
    expect(withWhoOfSession(res)).toBe(res);
  });
});
