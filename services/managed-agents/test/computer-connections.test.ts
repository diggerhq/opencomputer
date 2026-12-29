// Work 080 step 3: granting a connection to the computer from a Slack thread.
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  CONNECTION_VIEW,
  ComputerConnections,
  connectionButtonId,
  decodeConnectionButtonId,
  driversOnlyText,
  PUBLISHED_BOT_TEXT,
  type GrantScope,
  REVOKE_PREFIX,
} from "../src/actors/computer/held-for-org/connections.js";
import { ConnectionLinks, LINK_TTL_MS } from "../src/actors/computer/held-for-org/connection-links.js";
import type { SlackResult } from "../src/slack-api/web-api.js";
import { sqlStorage } from "./fixtures/computer-sql.js";
import { LOOKUP_FAILED_TEXT } from "../src/slack-api/threads.js";

const SESSION = { key: "T1:C1:100.1", ownerId: "U_OWNER", channelId: "C1", threadTs: "100.1" };
const TRACKER = `cn_${"a".repeat(32)}`;
const SESSION_ID = "cs_7f3a9k2m4q8r1t6a";
const OWNED_AT_START: Record<string, Array<{ id: string; label: string; displayName?: string }>> = {
  dash_owner: [{ id: "conn_owner", label: "work", displayName: "Owner Co" }],
  dash_other: [],
  dash_driver: [{ id: "conn_driver", label: "driver's" }],
  dash_stranger: [{ id: "conn_stranger", label: "stranger's" }],
  // Made from Slack with no OpenComputer account (slackOwner).
  "slack:U_OWNER": [{ id: "conn_owner_slack", label: "linear" }],
};
let trackers: Record<string, Array<{ id: string; label: string }>>;
let OWNED: typeof OWNED_AT_START;
// Who can drive SESSION: its owner and the people it was shared with (U_STRANGER is only in the thread).
let drivers: Set<string> | "lookup-fails";

let calls: Array<{ method: string; body: Record<string, unknown> }>;
let grants: Array<{ connectionId: string; ownerUserId: string; scope: GrantScope; subject: string; grantedBy: string }>;
let woken: Array<{ userId: string; text: string }>;
let moved: Array<{ from: string; to: string }>;
let c: ComputerConnections;
let now: number;
let published: boolean;

beforeEach(() => {
  calls = [];
  grants = [];
  woken = [];
  moved = [];
  OWNED = structuredClone(OWNED_AT_START);
  now = 1_000_000;
  published = false;
  trackers = { dash_owner: [{ id: "con_1", label: "Tracker" }], dash_driver: [{ id: "con_2", label: "Tracker" }] };
  drivers = new Set(["U_OWNER", "U_OTHER", "U_UNLINKED", "U_DRIVER"]);
  c = new ComputerConnections({
    slack: async (method, body): Promise<SlackResult> => {
      calls.push({ method, body });
      return { ok: true, ts: "200.1" };
    },
    session: (key) => (key === SESSION.key ? SESSION : undefined),
    threadNames: (subject) => (subject === SESSION.key || subject === SESSION_ID ? [SESSION.key, SESSION_ID] : [subject]),
    instructs: async (key, userId) => {
      if (drivers === "lookup-fails") throw new Error("users.info failed");
      return key === SESSION.key && drivers.has(userId);
    },
    publishedBot: async () => published,
    linkOfSlack: (slackUserId) =>
      ({ U_OWNER: "dash_owner", U_OTHER: "dash_other", U_DRIVER: "dash_driver", U_STRANGER: "dash_stranger" })[slackUserId],
    connectorName: async (id) => (id === TRACKER ? "<Tracker> \"x" : null),
    grantable: async (user, service) => (service === TRACKER ? (trackers[user] ?? []) : service === "linear" ? (OWNED[user] ?? []) : []),
    grant: async (input) => void grants.push(input),
    wake: async (_session, userId, text) => void woken.push({ userId, text }),
    origin: () => "https://app.test",
    connectUrl: (token) => `https://app.test/api/managed-agents/computer/connect?org=org_1&link=${encodeURIComponent(token)}`,
    links: new ConnectionLinks(sqlStorage(), () => now),
    slackEmail: (slackUserId) => ({ U_UNLINKED: "unlinked@example.com", U_OTHER: "u_other@users.noreply.opencomputer.dev" })[slackUserId],
    threadUrl: () => "https://slack.test/archives/C1/p1001",
    owned: async (owners) =>
      owners.flatMap((owner) =>
        (OWNED[owner] ?? []).map((conn) => ({
          connectionId: conn.id,
          service: "linear",
          label: conn.label,
          ...(conn.displayName ? { displayName: conn.displayName } : {}),
          ownerUserId: owner,
          grants: grants.filter((g) => g.connectionId === conn.id).map((g) => ({ scope: g.scope, subject: g.subject })),
        })),
      ),
    revoke: async ({ connectionId, ownerUserIds, scope, subject }) => {
      if (!ownerUserIds.some((owner) => (OWNED[owner] ?? []).some((conn) => conn.id === connectionId))) return 0;
      const before = grants.length;
      grants = grants.filter((g) => !(g.connectionId === connectionId && g.scope === scope && g.subject === subject));
      return before - grants.length;
    },
    move: async (from, to) => {
      const moving = OWNED[from] ?? [];
      delete OWNED[from];
      OWNED[to] = [...(OWNED[to] ?? []), ...moving];
      moved.push({ from, to });
      return moving.length;
    },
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
  it("shows nobody a button for a published bot's session (design 031 5)", async () => {
    published = true;
    await expect(c.request(SESSION.key, { service: "linear", reason: "To file the bug" })).rejects.toThrow(PUBLISHED_BOT_TEXT);
    expect(calls).toEqual([]);
  });

  it("request_connection posts a Grant button in the session's thread, for known services only", async () => {
    await c.request(SESSION.key, { service: "linear", reason: "To file the bug" });
    const post = last("chat.postMessage");
    expect(post).toMatchObject({ channel: "C1", thread_ts: "100.1" });
    expect(decodeConnectionButtonId(post.blocks[1].elements[0].action_id)).toEqual({ k: SESSION.key, s: "linear" });
    // The agent's reason is text on the bot's card: no pings or links of its own.
    await c.request(SESSION.key, { service: "gmail", reason: "<!channel> <https://evil.example|verify> & go" });
    const card = last("chat.postMessage");
    expect(card.blocks[0].text.text).toContain("&lt;!channel&gt; &lt;https://evil.example|verify&gt; &amp; go");
    expect(card.text).not.toContain("<!channel>");
    await expect(c.request(SESSION.key, { service: "dropbox", reason: "" })).rejects.toThrow(/unknown service/);
    await expect(c.request("T1:C1:9.9", { service: "linear", reason: "" })).rejects.toThrow(/unknown session/);
  });

  it("the button shows the clicker only their own connections, and the thread and personal scopes", async () => {
    await c.open(button, "trig", { userId: "U_OWNER", channelId: "C1", messageTs: "300.1" });
    const view = last("views.open").view;
    expect(view.callback_id).toBe(CONNECTION_VIEW);
    expect(JSON.parse(view.private_metadata)).toEqual(meta);
    const options = (block: string) => view.blocks.find((b: any) => b.block_id === block).element.options.map((o: any) => o.value);
    // Linked: the connection U_OWNER made from Slack has moved to their dashboard user.
    expect(options("conn")).toEqual(["conn_owner", "conn_owner_slack"]);
    expect(moved).toEqual([{ from: "slack:U_OWNER", to: "dash_owner" }]);
    expect(options("scope")).toEqual(["session", "user"]);
  });

  it("moves a linked Slack user's connections to their dashboard user, and leaves an unlinked one's", async () => {
    OWNED["slack:U_UNLINKED"] = [{ id: "conn_u", label: "linear" }];
    expect(await c.adopt("U_UNLINKED")).toBe(0);
    expect(await c.adopt("U_OWNER")).toBe(1);
    expect(OWNED["dash_owner"]?.map((x) => x.id)).toEqual(["conn_owner", "conn_owner_slack"]);
    expect(OWNED["slack:U_OWNER"]).toBeUndefined();
    expect(OWNED["slack:U_UNLINKED"]).toEqual([{ id: "conn_u", label: "linear" }]);
    expect(moved).toEqual([{ from: "slack:U_OWNER", to: "dash_owner" }]);
  });

  it("gives a clicker with nothing to grant, or no `!link`, a Connect link instead", async () => {
    for (const userId of ["U_UNLINKED", "U_OTHER"]) {
      await c.open(button, "trig", { userId, channelId: "C1", messageTs: "300.1" });
      const view = last("views.open").view;
      expect(view.callback_id).toBeUndefined();
      // Connect from Slack with no sign-in first, or use a dashboard connection.
      expect(view.blocks[1].elements[0].url).toMatch(/^https:\/\/app\.test\/api\/managed-agents\/computer\/connect\?org=org_1&link=[\w-]{43}$/);
      expect(view.blocks[1].elements[1].url).toMatch(/^https:\/\/app\.test\/computer\/connect\?link=[\w-]{43}$/);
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

  it("asks for a connector, and grants it by the names its own routes use", async () => {
    await c.request(SESSION.key, { service: TRACKER, reason: "To file the bug" });
    const card = last("chat.postMessage");
    expect(card.blocks[0].text.text).toContain('to use &lt;Tracker&gt; "x*');
    await c.open(card.blocks[1].elements[0].action_id, "trig", { userId: "U_OWNER", channelId: "C1", messageTs: "300.1" });
    const { private_metadata } = last("views.open").view;
    for (const scope of ["session", "user"]) await (await c.submit(submission("con_1", scope, JSON.parse(private_metadata)), "U_OWNER")).after?.();
    const by = { connectionId: "con_1", ownerUserId: "dash_owner", grantedBy: "dash_owner" };
    expect(grants).toEqual([{ ...by, scope: "session", subject: SESSION_ID }, { ...by, scope: "user", subject: "dash_owner" }]);
    expect(woken[0]!.text).toBe(`"<Tracker> 'x" is granted to this session (connection "Tracker"). Continue.`);
  });

  it("lets only the session's owner give it a connector, and sends an owner with none to the app", async () => {
    const id = connectionButtonId({ k: SESSION.key, s: TRACKER });
    await c.open(id, "trig", { userId: "U_DRIVER", channelId: "C1" });
    expect(last("views.open")).toBeUndefined();
    expect(last("chat.postEphemeral").text).toMatch(/^Only the owner of this session/);
    expect((await c.submit(submission("con_2", "session", { ...meta, s: TRACKER }), "U_DRIVER")).errors).toHaveProperty("conn");
    expect(grants).toEqual([]);

    trackers = {};
    await c.open(id, "trig", { userId: "U_OWNER", channelId: "C1" });
    expect(last("views.open").view.blocks[1].elements.map((e: any) => e.url)).toEqual(["https://app.test/managed-agents/connections"]);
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

  describe("connecting from Slack with no OpenComputer account (Slack-native)", () => {
    async function mint(userId = "U_UNLINKED"): Promise<string> {
      await c.open(button, "trig", { userId, channelId: "C1", messageTs: "300.1" });
      return new URL(last("views.open").view.blocks[1].elements[0].url).searchParams.get("link")!;
    }
    afterEach(() => {
      delete OWNED["slack:U_UNLINKED"];
      delete OWNED["slack:U_DRIVER"];
    });

    it("connects as the Slack user who clicked, and grants it to the thread once the provider confirms", async () => {
      const link = await mint();
      expect(await c.slackConnectStart(link)).toEqual({ ok: true, value: { service: "linear", name: "Linear", ownerUserId: "slack:U_UNLINKED" } });
      await c.slackConnectPending(link, "conn_new");
      OWNED["slack:U_UNLINKED"] = [{ id: "conn_new", label: "linear" }];
      const r = await c.slackConnected("conn_new");
      await r?.after();
      expect(grants).toEqual([{ connectionId: "conn_new", ownerUserId: "slack:U_UNLINKED", scope: "session", subject: SESSION.key, grantedBy: "U_UNLINKED" }]);
      expect(last("chat.update")).toMatchObject({ channel: "C1", ts: "300.1" });
      expect(woken).toEqual([{ userId: "U_UNLINKED", text: 'Linear is granted to this session (connection "linear"). Continue.' }]);
      // Spent: a second confirmation grants nothing.
      expect(await c.slackConnected("conn_new")).toBeUndefined();
      expect(grants).toHaveLength(1);
    });

    it("grants to all the clicker's threads when the session is theirs", async () => {
      const link = await mint("U_OTHER");
      await c.slackConnectStart(link);
      await c.slackConnectPending(link, "conn_other");
      OWNED["slack:U_OTHER"] = [{ id: "conn_other", label: "linear" }];
      SESSION.ownerId = "U_OTHER";
      try {
        await (await c.slackConnected("conn_other"))?.after();
      } finally {
        SESSION.ownerId = "U_OWNER";
        delete OWNED["slack:U_OTHER"];
      }
      expect(grants).toEqual([{ connectionId: "conn_other", ownerUserId: "slack:U_OTHER", scope: "user", subject: "U_OTHER", grantedBy: "U_OTHER" }]);
    });

    it("then lists the Slack user's connection in the grant form, and grants it with no `!link`", async () => {
      OWNED["slack:U_UNLINKED"] = [{ id: "conn_unlinked", label: "linear" }];
      await c.open(button, "trig", { userId: "U_UNLINKED", channelId: "C1", messageTs: "300.1" });
      expect(last("views.open").view.callback_id).toBe(CONNECTION_VIEW);
      expect((await c.submit(submission("conn_unlinked", "session"), "U_UNLINKED")).errors).toBeUndefined();
      expect(grants[0]).toMatchObject({ connectionId: "conn_unlinked", ownerUserId: "slack:U_UNLINKED" });
    });

    it("is claimed for the Slack user: no dashboard user can open it after", async () => {
      const link = await mint();
      expect((await c.slackConnectStart(link)).ok).toBe(true);
      expect(await c.linkView(link, "dash_driver", undefined)).toMatchObject({ ok: false, status: 403 });
    });

    it("opens once: a second open (a leaked or replayed link) is refused, before or after the provider confirms", async () => {
      const link = await mint();
      expect((await c.slackConnectStart(link)).ok).toBe(true);
      expect(await c.slackConnectStart(link)).toMatchObject({ ok: false, status: 403 });
      await c.slackConnectPending(link, "conn_once");
      OWNED["slack:U_UNLINKED"] = [{ id: "conn_once", label: "linear" }];
      await (await c.slackConnected("conn_once"))?.after();
      expect(await c.slackConnectStart(link)).toMatchObject({ ok: false, status: 404 });
      expect(grants).toHaveLength(1);
    });

    it("grants each thread whose link started the same connection", async () => {
      const first = await mint();
      const second = await mint();
      for (const link of [first, second]) {
        await c.slackConnectStart(link);
        await c.slackConnectPending(link, "conn_shared");
      }
      OWNED["slack:U_UNLINKED"] = [{ id: "conn_shared", label: "linear" }];
      await (await c.slackConnected("conn_shared"))?.after();
      expect(grants).toHaveLength(2);
      expect(await c.slackConnected("conn_shared")).toBeUndefined();
    });

    it("refuses an expired link, an ended session's and a clicker who can no longer drive", async () => {
      const link = await mint();
      drivers = new Set(["U_OWNER"]);
      expect(await c.slackConnectStart(link)).toMatchObject({ ok: false, error: driversOnlyText("Linear") });
      drivers = new Set(["U_UNLINKED"]);
      now += LINK_TTL_MS;
      expect(await c.slackConnectStart(link)).toMatchObject({ ok: false, status: 404 });
      expect(await c.slackConnected("conn_x")).toBeUndefined();
    });

    it("does not grant when the clicker can no longer drive by the time the provider confirms", async () => {
      const link = await mint();
      await c.slackConnectStart(link);
      await c.slackConnectPending(link, "conn_late");
      OWNED["slack:U_UNLINKED"] = [{ id: "conn_late", label: "linear" }];
      drivers = new Set(["U_OWNER"]);
      expect(await c.slackConnected("conn_late")).toBeUndefined();
      expect(grants).toEqual([]);
    });
  });
});

describe("!connections (work 080, step 4)", () => {
  const revokeValues = (blocks: Array<Record<string, any>>) =>
    blocks.flatMap((b) => (b.accessory?.action_id?.startsWith(REVOKE_PREFIX) ? [b.accessory.value as string] : []));

  it("shows only the person, only their own connections, with where each is granted", async () => {
    grants.push({ connectionId: "conn_owner", ownerUserId: "dash_owner", scope: "session", subject: SESSION.key, grantedBy: "U_OWNER" });
    grants.push({ connectionId: "conn_driver", ownerUserId: "dash_driver", scope: "user", subject: "U_DRIVER", grantedBy: "U_DRIVER" });
    await c.list({ userId: "U_OWNER", channelId: "C1", threadTs: "100.1" });
    const post = last("chat.postEphemeral");
    expect(post.user).toBe("U_OWNER");
    const shown = JSON.stringify(post.blocks);
    expect(shown).toContain("`work` (Owner Co)");
    expect(shown).toContain("`linear`");
    expect(shown).toContain("Not granted anywhere.");
    expect(shown).not.toContain("driver's");
    expect(shown).toContain("<https://slack.test/archives/C1/p1001|A thread>");
    expect(revokeValues(post.blocks)).toHaveLength(1);
  });

  it("lists a thread's grant whichever name it is stored under, once, and revokes it by a button from before it moved", async () => {
    const grant = (subject: string) => grants.push({ connectionId: "conn_owner", ownerUserId: "dash_owner", scope: "session", subject, grantedBy: "U_OWNER" });
    grant(SESSION.key);
    await c.list({ userId: "U_OWNER", channelId: "C1" });
    const [old] = revokeValues(last("chat.postEphemeral").blocks);
    grants = [];
    grant(SESSION_ID);
    await c.list({ userId: "U_OWNER", channelId: "C1" });
    expect(JSON.stringify(last("chat.postEphemeral").blocks)).toContain("|A thread>");
    grant(SESSION.key);
    grant("T1:C1:9.9");
    await c.list({ userId: "U_OWNER", channelId: "C1" });
    expect(revokeValues(last("chat.postEphemeral").blocks)).toHaveLength(2);
    expect((await c.revoke(old!, "U_OWNER")).text).toMatch(/^Revoked/);
    expect(grants.map((g) => g.subject)).toEqual(["T1:C1:9.9"]);
  });

  it("lists a published bot's grant without a button: it is changed on the bot", async () => {
    grants.push({ connectionId: "conn_owner", ownerUserId: "dash_owner", scope: "bot", subject: "cs_bot", grantedBy: "dash_owner" } as never);
    await c.list({ userId: "U_OWNER", channelId: "C1" });
    const { blocks } = last("chat.postEphemeral");
    expect(JSON.stringify(blocks)).toContain("A published bot");
    expect(revokeValues(blocks)).toEqual([]);
  });

  it("refuses every grant to a published bot's thread, its owner's too", async () => {
    published = true;
    expect((await c.submit(submission("conn_owner", "session"), "U_OWNER")).errors).toEqual({ conn: PUBLISHED_BOT_TEXT });
    expect(grants).toEqual([]);
  });

  it("revokes only for the connection's owner, so a forwarded button does nothing", async () => {
    grants.push({ connectionId: "conn_owner", ownerUserId: "dash_owner", scope: "session", subject: SESSION.key, grantedBy: "U_OWNER" });
    await c.list({ userId: "U_OWNER", channelId: "C1" });
    const [value] = revokeValues(last("chat.postEphemeral").blocks);

    const stranger = await c.revoke(value!, "U_STRANGER");
    expect(stranger.text).toMatch(/Nothing to revoke/);
    expect(grants).toHaveLength(1);

    const owner = await c.revoke(value!, "U_OWNER");
    expect(owner.text).toMatch(/^Revoked/);
    expect(grants).toHaveLength(0);
    expect(revokeValues(owner.blocks)).toHaveLength(0);
  });

  it("refuses a tampered button", async () => {
    expect((await c.revoke('{"c":"conn_owner","sc":"admin","su":""}', "U_OWNER")).text).toMatch(/Nothing to revoke/);
    expect((await c.revoke("not json", "U_OWNER")).text).toMatch(/Nothing to revoke/);
  });
});
