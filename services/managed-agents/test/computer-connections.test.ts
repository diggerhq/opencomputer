// Work 080 step 3: granting a connection to the computer from a Slack thread.
import { beforeEach, describe, expect, it } from "vitest";

import {
  CONNECTION_VIEW,
  ComputerConnections,
  connectionButtonId,
  decodeConnectionButtonId,
  driversOnlyText,
  type GrantScope,
} from "../src/actors/computer/held-for-org/connections.js";
import { ConnectionLinks, LINK_TTL_MS } from "../src/actors/computer/held-for-org/connection-links.js";
import type { SlackResult } from "../src/slack-api/web-api.js";
import { sqlStorage } from "./fixtures/computer-sql.js";
import { LOOKUP_FAILED_TEXT } from "../src/slack-api/threads.js";

const SESSION = { key: "T1:C1:100.1", ownerId: "U_OWNER", channelId: "C1", threadTs: "100.1" };
const OWNED: Record<string, Array<{ id: string; label: string; displayName?: string }>> = {
  dash_owner: [{ id: "conn_owner", label: "work", displayName: "Owner Co" }],
  dash_other: [],
  dash_driver: [{ id: "conn_driver", label: "driver's" }],
  dash_stranger: [{ id: "conn_stranger", label: "stranger's" }],
};
// Who can drive SESSION: its owner and the people it was shared with (U_STRANGER is only in the thread).
let drivers: Set<string> | "lookup-fails";

let calls: Array<{ method: string; body: Record<string, unknown> }>;
let grants: Array<{ connectionId: string; ownerUserId: string; scope: GrantScope; subject: string; grantedBy: string }>;
let woken: Array<{ userId: string; text: string }>;
let c: ComputerConnections;
let now: number;

beforeEach(() => {
  calls = [];
  grants = [];
  woken = [];
  now = 1_000_000;
  drivers = new Set(["U_OWNER", "U_OTHER", "U_UNLINKED", "U_DRIVER"]);
  c = new ComputerConnections({
    slack: async (method, body): Promise<SlackResult> => {
      calls.push({ method, body });
      return { ok: true, ts: "200.1" };
    },
    session: (key) => (key === SESSION.key ? SESSION : undefined),
    instructs: async (key, userId) => {
      if (drivers === "lookup-fails") throw new Error("users.info failed");
      return key === SESSION.key && drivers.has(userId);
    },
    linkOfSlack: (slackUserId) =>
      ({ U_OWNER: "dash_owner", U_OTHER: "dash_other", U_DRIVER: "dash_driver", U_STRANGER: "dash_stranger" })[slackUserId],
    grantable: async (user, service) => (service === "linear" ? (OWNED[user] ?? []) : []),
    grant: async (input) => void grants.push(input),
    wake: async (_session, userId, text) => void woken.push({ userId, text }),
    origin: () => "https://app.test",
    links: new ConnectionLinks(sqlStorage(), () => now),
    slackEmail: (slackUserId) => ({ U_UNLINKED: "unlinked@example.com", U_OTHER: "u_other@users.noreply.opencomputer.dev" })[slackUserId],
    threadUrl: () => "https://slack.test/archives/C1/p1001",
  });
});

const last = (method: string) => calls.filter((call) => call.method === method).at(-1)?.body as Record<string, any>;
const button = connectionButtonId({ k: SESSION.key, s: "linear" });
const meta = { k: SESSION.key, s: "linear", ch: "C1", th: "100.1", rq: "300.1" };
function submission(connectionId: string, scope: string, m: Record<string, string> = meta) {
  return {
    callback_id: CONNECTION_VIEW,
    private_metadata: JSON.stringify(m),
    state: { values: { conn: { v: { selected_option: { value: connectionId } } }, scope: { v: { selected_option: { value: scope } } } } },
  };
}

describe("granting a connection from Slack (work 080)", () => {
  it("request_connection posts a Grant button in the session's thread, for known services only", async () => {
    await c.request(SESSION.key, { service: "linear", reason: "To file the bug" });
    const post = last("chat.postMessage");
    expect(post).toMatchObject({ channel: "C1", thread_ts: "100.1" });
    expect(decodeConnectionButtonId(post.blocks[1].elements[0].action_id)).toEqual({ k: SESSION.key, s: "linear" });
    await expect(c.request(SESSION.key, { service: "dropbox", reason: "" })).rejects.toThrow(/unknown service/);
    await expect(c.request("T1:C1:9.9", { service: "linear", reason: "" })).rejects.toThrow(/unknown session/);
  });

  it("the button shows the clicker only their own connections, and the thread and personal scopes", async () => {
    await c.open(button, "trig", { userId: "U_OWNER", channelId: "C1", messageTs: "300.1" });
    const view = last("views.open").view;
    expect(view.callback_id).toBe(CONNECTION_VIEW);
    expect(JSON.parse(view.private_metadata)).toEqual(meta);
    const options = (block: string) => view.blocks.find((b: any) => b.block_id === block).element.options.map((o: any) => o.value);
    expect(options("conn")).toEqual(["conn_owner"]);
    expect(options("scope")).toEqual(["session", "user"]);
  });

  it("gives a clicker with nothing to grant, or no `!link`, a Connect link instead", async () => {
    for (const userId of ["U_UNLINKED", "U_OTHER"]) {
      await c.open(button, "trig", { userId, channelId: "C1", messageTs: "300.1" });
      const view = last("views.open").view;
      expect(view.callback_id).toBeUndefined();
      expect(view.blocks[1].elements[0].url).toMatch(/^https:\/\/app\.test\/computer\/connect\?link=[\w-]{43}$/);
    }
  });

  it("grants to the thread, updates the request and wakes the session", async () => {
    const r = await c.submit(submission("conn_owner", "session"), "U_OWNER");
    expect(r.errors).toBeUndefined();
    await r.after?.();
    expect(grants).toEqual([{ connectionId: "conn_owner", ownerUserId: "dash_owner", scope: "session", subject: SESSION.key, grantedBy: "U_OWNER" }]);
    expect(last("chat.update")).toMatchObject({ channel: "C1", ts: "300.1" });
    expect(woken).toEqual([{ userId: "U_OWNER", text: expect.stringContaining("Linear is granted") }]);
  });

  it("a personal grant is for the clicker's own threads, so it wakes only their session", async () => {
    const r = await c.submit(submission("conn_owner", "user"), "U_OWNER");
    await r.after?.();
    expect(grants[0]).toMatchObject({ scope: "user", subject: "U_OWNER" });
    expect(woken).toHaveLength(1);
  });

  it("refuses a connection the clicker does not own, an unlinked clicker and an ended session", async () => {
    expect((await c.submit(submission("conn_owner", "session"), "U_OTHER")).errors).toHaveProperty("conn");
    expect((await c.submit(submission("conn_owner", "session"), "U_UNLINKED")).errors).toHaveProperty("conn");
    expect((await c.submit(submission("conn_owner", "session", { ...meta, k: "T1:C1:9.9" }), "U_OWNER")).errors).toHaveProperty("conn");
    expect((await c.submit(submission("conn_owner", "everyone"), "U_OWNER")).errors).toHaveProperty("scope");
    expect(grants).toEqual([]);
  });

  it("refuses, privately, a clicker who cannot drive the session, before showing any connection", async () => {
    await c.open(button, "trig", { userId: "U_STRANGER", channelId: "C1", threadTs: "100.1", messageTs: "300.1" });
    expect(last("views.open")).toBeUndefined();
    expect(last("chat.postEphemeral")).toEqual({ channel: "C1", user: "U_STRANGER", thread_ts: "100.1", text: driversOnlyText("Linear") });
  });

  it("refuses the submission of a clicker who cannot drive the session, even with their own connection", async () => {
    for (const scope of ["session", "user"]) {
      const r = await c.submit(submission("conn_stranger", scope), "U_STRANGER");
      expect(r.errors).toEqual({ conn: driversOnlyText("Linear") });
      expect(r.after).toBeUndefined();
    }
    expect(grants).toEqual([]);
    expect(woken).toEqual([]);
  });

  it("refuses a clicker who could drive when the button was posted but no longer can", async () => {
    await c.open(button, "trig", { userId: "U_DRIVER", channelId: "C1", messageTs: "300.1" });
    expect(last("views.open").view.callback_id).toBe(CONNECTION_VIEW);
    drivers = new Set(["U_OWNER"]);
    expect((await c.submit(submission("conn_driver", "session"), "U_DRIVER")).errors).toEqual({ conn: driversOnlyText("Linear") });
    expect(grants).toEqual([]);
  });

  it("lets a driver who is not the owner grant their own connection to the thread", async () => {
    const r = await c.submit(submission("conn_driver", "session"), "U_DRIVER");
    expect(r.errors).toBeUndefined();
    expect(grants).toEqual([{ connectionId: "conn_driver", ownerUserId: "dash_driver", scope: "session", subject: SESSION.key, grantedBy: "U_DRIVER" }]);
  });

  it("refuses when who can drive cannot be looked up", async () => {
    drivers = "lookup-fails";
    await c.open(button, "trig", { userId: "U_OWNER", channelId: "C1" });
    expect(last("views.open")).toBeUndefined();
    expect(last("chat.postEphemeral").text).toBe(LOOKUP_FAILED_TEXT);
    expect((await c.submit(submission("conn_owner", "session"), "U_OWNER")).errors).toEqual({ conn: LOOKUP_FAILED_TEXT });
    expect(grants).toEqual([]);
  });

  describe("the Connect link", () => {
    async function mint(userId = "U_UNLINKED"): Promise<string> {
      await c.open(button, "trig", { userId, channelId: "C1", messageTs: "300.1" });
      return new URL(last("views.open").view.blocks[1].elements[0].url).searchParams.get("link")!;
    }

    it("shows the signed-in person their own connections, the thread and who asked", async () => {
      const link = await mint();
      const r = await c.linkView(link, "dash_driver", "driver@example.com");
      expect(r).toEqual({
        ok: true,
        value: {
          service: "linear",
          name: "Linear",
          requestedBy: "U_UNLINKED",
          threadUrl: "https://slack.test/archives/C1/p1001",
          scopes: ["session"],
          connections: [{ id: "conn_driver", label: "driver's" }],
        },
      });
    });

    it("grants to the thread, updates the request, wakes the session and is spent", async () => {
      const link = await mint();
      await c.linkView(link, "dash_driver", undefined);
      const r = await c.linkGrant(link, "dash_driver", undefined, "conn_driver", "session");
      expect(r.ok).toBe(true);
      if (r.ok) await r.value.after();
      expect(grants).toEqual([{ connectionId: "conn_driver", ownerUserId: "dash_driver", scope: "session", subject: SESSION.key, grantedBy: "U_UNLINKED" }]);
      expect(last("chat.update")).toMatchObject({ channel: "C1", ts: "300.1" });
      expect(woken).toEqual([{ userId: "U_UNLINKED", text: 'Linear is granted to this session (connection "driver\'s"). Continue.' }]);
      expect(await c.linkGrant(link, "dash_driver", undefined, "conn_driver", "session")).toMatchObject({ ok: false, status: 404 });
      expect(grants).toHaveLength(1);
    });

    it("is the first opener's alone", async () => {
      const link = await mint();
      await c.linkView(link, "dash_driver", undefined);
      expect(await c.linkView(link, "dash_stranger", undefined)).toMatchObject({ ok: false, status: 403 });
      expect(await c.linkGrant(link, "dash_stranger", undefined, "conn_stranger", "session")).toMatchObject({ ok: false, status: 403 });
      expect(grants).toEqual([]);
    });

    it("grants to all the clicker's threads only when the signed-in person is them", async () => {
      const link = await mint();
      expect(await c.linkGrant(link, "dash_driver", "driver@example.com", "conn_driver", "user")).toMatchObject({ ok: false, status: 403 });
      const view = await c.linkView(link, "dash_driver", "Unlinked@Example.com");
      expect(view.ok && view.value.scopes).toEqual(["session", "user"]);
      expect((await c.linkGrant(link, "dash_driver", "Unlinked@Example.com", "conn_driver", "user")).ok).toBe(true);
      expect(grants[0]).toMatchObject({ scope: "user", subject: "U_UNLINKED", ownerUserId: "dash_driver" });
    });

    it("never matches the no-reply address the computer gives a Slack user with no email", async () => {
      const link = await mint("U_OTHER");
      const view = await c.linkView(link, "dash_driver", "u_other@users.noreply.opencomputer.dev");
      expect(view.ok && view.value.scopes).toEqual(["session"]);
    });

    it("refuses a connection the signed-in person does not own, an expired link and a clicker who can no longer drive", async () => {
      const link = await mint();
      expect(await c.linkGrant(link, "dash_driver", undefined, "conn_owner", "session")).toMatchObject({ ok: false, status: 404 });
      drivers = new Set(["U_OWNER"]);
      expect(await c.linkGrant(link, "dash_driver", undefined, "conn_driver", "session")).toMatchObject({ ok: false, error: driversOnlyText("Linear") });
      drivers = new Set(["U_UNLINKED"]);
      now += LINK_TTL_MS;
      expect(await c.linkGrant(link, "dash_driver", undefined, "conn_driver", "session")).toMatchObject({ ok: false, status: 404 });
      expect(grants).toEqual([]);
    });
  });
});
