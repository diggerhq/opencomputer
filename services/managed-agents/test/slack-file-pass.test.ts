import { afterEach, describe, expect, it, vi } from "vitest";

import type { RequestIdentity } from "../src/edge/auth.js";
import { type ComputerApiStub, routeComputerApi } from "../src/http/api/dispatch.js";
import { seal } from "../src/crypto/seal.js";
import { FILE_MAX_BYTES, FILE_PASS_MS, filePasses } from "../src/slack-api/file-pass.js";

/**
 * The pass is what stands between a session's machine and the organization's bot token (design 029, S5): these hold who
 * it opens for, until when, and where the token inside may go.
 */

const KEY = btoa("k".repeat(32));
const ORG = "org_1";
const ID = "cs_0123456789abcdef";
const OTHER = "cs_fedcba9876543210";
const TOKEN = "xoxb-secret";
const URL_ = "https://files.slack.com/files-pri/T1-F1/download/a.png";
const FILE = { id: "F1", mimetype: "image/png", url_private: URL_ };

const passFor = async (file: object = FILE, to = { organizationId: ORG, sessionId: ID }, now = Date.now()) =>
  (await filePasses([{ id: "F1", ...file }], TOKEN, to, KEY, now)).F1!;

async function ask(pass: unknown, who: { org?: string; session?: string; kind?: "agent" | "member" } = {}, at = ID): Promise<Response> {
  const { org = ORG, session = ID, kind = "agent" } = who;
  const identity = {
    kind: "user", userId: "user_1", accountId: org, organizationId: org,
    ocPrincipal: { org, subject: kind === "agent" ? session : "usr_1", kind, via: kind === "agent" ? "agent" : "dashboard", ...(kind === "agent" ? { session } : {}), scopes: ["sessions:read"], audiences: [], admin: true, credential: { id: "c", expiresAt: null } },
  } as unknown as RequestIdentity;
  const path = `/sessions/${at}/slack-file`;
  const stub: ComputerApiStub = { computerApi: vi.fn() };
  const request = new Request(`https://blue.test/v1/computer${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pass }) });
  const response = await routeComputerApi(request, { BLUE_CHANNEL_ENCRYPTION_KEY: KEY } as never, identity, org, stub, path);
  expect(stub.computerApi).not.toHaveBeenCalled();
  return response;
}
const codeOf = async (response: Response) => [response.status, ((await response.json()) as { error: { code: string } }).error.code];

/** Slack, answering by address; every request it got, with the token it was shown. */
function slack(answers: Record<string, () => Response>) {
  const asked: [url: string, authorization: string | null][] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    asked.push([url, new Headers(init.headers).get("authorization")]);
    expect(init.redirect).toBe("manual");
    return answers[url]?.() ?? new Response("no", { status: 404 });
  }));
  return asked;
}
const to = (location: string) => () => new Response(null, { status: 302, headers: { location } });

afterEach(() => void vi.unstubAllGlobals());

describe("a pass to a Slack file", () => {
  it("brings the session it was made for the file's bytes, as bytes and nothing else", async () => {
    const asked = slack({ [URL_]: () => new Response("<svg/>", { headers: { "content-type": "image/svg+xml", "content-length": "6", "set-cookie": "a=b" } }) });
    const response = await ask(await passFor());
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("<svg/>");
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("content-length")).toBe("6");
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(asked).toEqual([[URL_, `Bearer ${TOKEN}`]]);
  });

  it("opens for nobody else, and says the same of another's as of nonsense", async () => {
    const asked = slack({});
    const pass = await passFor();
    expect(await codeOf(await ask(await passFor(FILE, { organizationId: ORG, sessionId: OTHER })))).toEqual([403, "pass_invalid"]);
    expect(await codeOf(await ask(await passFor(FILE, { organizationId: "org_2", sessionId: ID })))).toEqual([403, "pass_invalid"]);
    expect(await codeOf(await ask(`${pass.slice(0, -2)}${pass.endsWith("AA") ? "BB" : "AA"}`))).toEqual([403, "pass_invalid"]);
    expect(await codeOf(await ask("nonsense"))).toEqual([403, "pass_invalid"]);
    // Another session's key, at this session's address and at its own; and a person's, an admin's too.
    expect(await codeOf(await ask(pass, { session: OTHER }))).toEqual([403, "forbidden"]);
    expect(await codeOf(await ask(pass, { session: OTHER }, OTHER))).toEqual([403, "pass_invalid"]);
    expect(await codeOf(await ask(pass, { kind: "member" }))).toEqual([403, "forbidden"]);
    expect(asked).toEqual([]);
  });

  it("ends", async () => {
    const asked = slack({ [URL_]: () => new Response("x") });
    expect(await codeOf(await ask(await passFor(FILE, undefined, Date.now() - FILE_PASS_MS)))).toEqual([403, "pass_expired"]);
    expect(asked).toEqual([]);
    expect((await ask(await passFor(FILE, undefined, Date.now() - FILE_PASS_MS + 30_000))).status).toBe(200);
  });

  it("shows the token to Slack's file hosts only: at making, and at every redirect", async () => {
    // Slack's other hosts too: on its API's the token would act for whoever shared a file with such an address.
    const never = ["https://drive.google.com/a", "http://files.slack.com/a", "https://files.slack.com.evil.test/a", "https://evilslack.com/a", "https://files.slack.com@evil.test/a", "nonsense",
      "https://slack.com/api/conversations.history?channel=C1", "https://acme.slack.com/api/users.list", "https://api.slack.com/a", "https://evilfiles.slack.com/a", "https://files.slack.com.slack.com/a"];
    for (const url of never) expect(await filePasses([{ id: "F1", url_private: url }], TOKEN, { organizationId: ORG, sessionId: ID }, KEY)).toEqual({});
    for (const url of ["https://files.slack.com/a", "https://files-edge.slack.com/a", "https://files.slack-gov.com/a", "https://slack-files.com/T1-F1-ab"])
      expect(Object.keys(await filePasses([{ id: "F1", url_private: url }], TOKEN, { organizationId: ORG, sessionId: ID }, KEY))).toEqual(["F1"]);

    const moved = "https://files-edge.slack.com/files-pri/T1-F1/a.png";
    let asked = slack({ [URL_]: to(moved), [moved]: () => new Response("moved") });
    expect(await (await ask(await passFor())).text()).toBe("moved");
    expect(asked.map(([url]) => url)).toEqual([URL_, moved]);

    // Slack's refusal of a token that may not read the file: its sign-in, on a host the token is not shown to.
    const signIn = "https://acme.slack.com/?redir=%2Ffiles-pri%2FT1-F1%2Fa.png";
    asked = slack({ [URL_]: to(signIn), [signIn]: () => new Response("<html>") });
    const refused = await ask(await passFor());
    expect(refused.status).toBe(502);
    expect(((await refused.json()) as { error: { message: string } }).error.message).toContain("files:read");
    expect(asked.map(([url]) => url)).toEqual([URL_]);

    asked = slack({ [URL_]: to("https://slack.com/api/conversations.history?channel=C1") });
    expect(await codeOf(await ask(await passFor()))).toEqual([502, "slack_refused"]);
    expect(asked.map(([url]) => url)).toEqual([URL_]);

    asked = slack({ [URL_]: to("https://evil.test/a") });
    expect(await codeOf(await ask(await passFor()))).toEqual([502, "slack_refused"]);
    expect(asked.map(([url]) => url)).toEqual([URL_]);

    asked = slack({ [URL_]: to(URL_) });
    expect(await codeOf(await ask(await passFor()))).toEqual([502, "slack_refused"]);
    expect(asked).toHaveLength(4);
  });

  it("sends on no more bytes than it says, counted as they pass and not as Slack names them", async () => {
    const small = (maxBytes: number) => seal(JSON.stringify({ url: URL_, token: TOKEN, maxBytes, html: false, exp: Date.now() + 60_000 }), KEY, "slack-file-pass", `${ORG}\0${ID}`);
    const body = (text: string) => new Response(text).body;
    const read = async (response: Response) => response.text().then((text) => text, () => "failed");

    // Named too long: refused before a byte.
    slack({ [URL_]: () => new Response(body("123456"), { headers: { "content-length": "6" } }) });
    expect(await codeOf(await ask(await small(5)))).toEqual([502, "slack_refused"]);
    expect(await read(await ask(await small(6)))).toBe("123456");
    // Not named: cut off as it passes the most.
    slack({ [URL_]: () => new Response(body("123456")) });
    expect(await read(await ask(await small(5)))).toBe("failed");
    expect(await read(await ask(await small(6)))).toBe("123456");
    // Named shorter than it is: held to what was named.
    slack({ [URL_]: () => new Response(body("123456"), { headers: { "content-length": "3" } }) });
    expect(await read(await ask(await small(6)))).toBe("failed");
    // An encoded body's length is not the bytes': counted as not named.
    slack({ [URL_]: () => new Response(body("123456"), { headers: { "content-length": "2", "content-encoding": "gzip" } }) });
    expect(await read(await ask(await small(5)))).toBe("failed");
    expect((await ask(await small(6))).headers.has("content-length")).toBe(false);
    expect(FILE_MAX_BYTES).toBe(1024 ** 3);
  });

  it("does not hand on Slack's sign-in page as the file, but does a file that is a page", async () => {
    const page = () => new Response("<html>", { headers: { "content-type": "text/html; charset=utf-8" } });
    slack({ [URL_]: page });
    expect(await codeOf(await ask(await passFor()))).toEqual([502, "slack_refused"]);
    expect(await (await ask(await passFor({ url_private: URL_, mimetype: "text/html" }))).text()).toBe("<html>");
  });
});
