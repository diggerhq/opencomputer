import { conversationId } from "../src/actors/org/conversations.js";
import { createExecutionContext, env, evictDurableObject, runDurableObjectAlarm, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ActorEnv } from "../src/actors/addresses.js";
import type { SlackDurableObject } from "../src/actors/slack/durable-object.js";
import { claimThreadWriter } from "../src/actors/thread-writer/contract.js";
import type { ThreadWriterDurableObject } from "../src/actors/thread-writer/durable-object.js";
import { oweLost, type LostRecord } from "../src/actors/thread-writer/lost.js";
import { seal } from "../src/crypto/seal.js";
import { said as saidOf } from "../src/actors/slack/whom.js";
import { owed } from "../src/durable/outbox.js";
import { type Sql, sqlOf } from "../src/durable/sql.js";
import { forgetUntrusted } from "../src/http/slack/delivery.js";
import { routeSlackDashboard, routeSlackPublic, type SlackRouteEnv } from "../src/http/slack/webhooks.js";
import { entryIdFor, sessionIdFor, turnIdFor } from "../src/ids/slack-ids.js";
import { memberId } from "../src/ids/session-ids.js";
import { surfaceIdFor } from "../src/ids/surface-ids.js";
import type { Call, FakeComputer, FakeOrg, FakeSessionLog } from "./fixtures/slack-test-worker.js";

const bindings = env as unknown as {
  SLACK: DurableObjectNamespace<SlackDurableObject>;
  ORGS: DurableObjectNamespace<FakeOrg>;
  SESSION_LOG: DurableObjectNamespace<FakeSessionLog>;
  COMPUTERS: DurableObjectNamespace<FakeComputer>;
  THREAD_WRITERS: DurableObjectNamespace<ThreadWriterDurableObject>;
  BLUE_CHANNEL_ENCRYPTION_KEY: string;
};

const slackOf = (org: string) => bindings.SLACK.getByName(org);
const orgOf = (org: string) => bindings.ORGS.getByName(org);
const logOf = (sid: string) => bindings.SESSION_LOG.getByName(sid);
const computerOf = (machine: string) => bindings.COMPUTERS.getByName(machine);
/** What a fake was called with (RPC types `unknown[]` away). */
const callsOf = async (stub: { calls(): Promise<unknown> }): Promise<Call[]> => (await stub.calls()) as Call[];

type Exec = (query: string, ...params: unknown[]) => Record<string, unknown>[];
const inSlack = <T>(org: string, fn: (exec: Exec) => T | Promise<T>): Promise<T> =>
  runInDurableObject(slackOf(org), (_instance, state) => fn((q, ...p) => state.storage.sql.exec(q, ...(p as never[])).toArray() as Record<string, unknown>[]));

/** A workspace linked as `install` leaves it: team T1 (or `team`), the bot UBOT, the token sealed for the organization. */
async function linked(org: string, team = "T1"): Promise<void> {
  const token = await seal("xoxb-test", bindings.BLUE_CHANNEL_ENCRYPTION_KEY, "slack-bot-token", `${org}\0${team}`);
  await slackOf(org).forHost(); // migrations
  await inSlack(org, (exec) => {
    for (const [key, value] of [["slackTeamId", team], ["slackTeamName", "Acme"], ["slackBotUserId", "UBOT"], ["slackBotToken", token]]) {
      exec("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
    }
    exec("INSERT OR REPLACE INTO meta (k, imported) VALUES (1, 1)");
  });
}

/** Until no `process` call is owed. */
async function settled(org: string, tries = 200): Promise<void> {
  for (let i = 0; i < tries; i++) {
    const left = await inSlack(org, (exec) => exec("SELECT COUNT(*) AS n FROM _owed WHERE call = 'process'")[0]!.n as number);
    if (left === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("the queue did not settle");
}

let n = 0;
/** A Slack event envelope of a message. */
function message(o: { text: string; ts: string; thread?: string; user?: string; channel?: string; mention?: boolean; id?: string; team?: string }) {
  n += 1;
  return {
    kind: "event" as const,
    id: o.id ?? `Ev${n}`,
    body: {
      type: "event_callback",
      event_id: o.id ?? `Ev${n}`,
      team_id: o.team ?? "T1",
      event: {
        type: o.mention === false ? "message" : "app_mention",
        channel: o.channel ?? "C1",
        user: o.user ?? "U1",
        text: o.mention === false ? o.text : `<@UBOT> ${o.text}`,
        ts: o.ts,
        ...(o.thread ? { thread_ts: o.thread } : {}),
        channel_type: "channel",
      },
    },
  };
}

describe("the Slack actor: accept, the queue, turns", () => {
  it("processes an event accepted twice once", async () => {
    const org = "org_dup";
    await linked(org);
    const e = message({ text: "hello", ts: "100.1" });
    await slackOf(org).accept(e);
    await slackOf(org).accept(e);
    // The same message under another event id (Slack's `message` beside its `app_mention`).
    await slackOf(org).accept({ ...e, id: "EvOther" });
    await settled(org);
    const sid = await sessionIdFor("T1:C1:100.1");
    expect((await callsOf(orgOf(org))).filter((c) => c.method === "createSession")).toHaveLength(1);
    expect(await callsOf(logOf(sid))).toHaveLength(1);
  });

  it("holds a thread behind its own failed message and retries it, while another thread runs", async () => {
    const org = "org_retry";
    await linked(org);
    const sid = await sessionIdFor("T1:C1:120.1");
    await logOf(sid).set({ failures: 1 });
    await slackOf(org).accept(message({ text: "first", ts: "120.1" }));
    await slackOf(org).accept(message({ text: "second", ts: "120.2", thread: "120.1", mention: false }));
    await slackOf(org).accept(message({ text: "elsewhere", ts: "130.1" }));
    const other = await sessionIdFor("T1:C1:130.1");
    for (let i = 0; i < 100 && !(await callsOf(logOf(other))).length; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await callsOf(logOf(other))).toHaveLength(1);
    // The failed message and the one behind it wait, in order, as owed calls of their thread.
    expect(await inSlack(org, (exec) => exec("SELECT grp, tries FROM _owed WHERE call = 'process' ORDER BY n"))).toEqual([
      { grp: "thread:C1:120.1", tries: 1 },
      { grp: "thread:C1:120.1", tries: 0 },
    ]);
    await settled(org, 400);
    const inputs = (await callsOf(logOf(sid))).map((c) => (c.args[1] as { body: { input: string } }).body.input);
    expect(inputs).toEqual(["first", "first", "second"]);
  });

  it("creates a new thread's session through Org and accepts its turn in the SessionLog", async () => {
    const org = "org_new";
    await linked(org);
    await slackOf(org).accept(message({ text: "+codex fix the build", ts: "200.1" }));
    await settled(org);
    const key = "T1:C1:200.1";
    const sid = await sessionIdFor(key);
    expect(sid).toMatch(/^cs_[0-9a-hjkmnp-tv-z]{16}$/);

    const [create] = (await callsOf(orgOf(org))).filter((c) => c.method === "createSession");
    const [p, body] = create!.args as [Record<string, unknown>, Record<string, unknown>];
    expect(p).toMatchObject({ org, subject: "slack:T1:U1", kind: "member", via: "slack", audiences: [], admin: false });
    // Who drives it is Org's: the organization's Slack default.
    expect(body.writers).toBeUndefined();
    expect(body).toMatchObject({ id: sid, slackThread: key, harness: "codex", origin: { type: "slack", slack: { teamId: "T1", channelId: "C1", threadTs: "200.1" } } });

    const [accepted] = await callsOf(logOf(sid));
    const [tp, entry] = accepted!.args as [Record<string, unknown>, Record<string, unknown>];
    expect(tp).toMatchObject({ subject: "slack:T1:U1", via: "slack" });
    expect(entry).toEqual({
      id: await turnIdFor(key, "200.1"),
      kind: "turn",
      body: { input: "fix the build", slack: { userId: "U1", ts: "200.1", files: [], mentioned: true, context: [], linked: [], named: { people: { U1: "Person U1" }, where: "#general" } } },
      // The thread's surface (design 022 3.1).
      surfaceId: await surfaceIdFor(sid, "slack", key),
    });
    expect(await inSlack(org, (exec) => exec("SELECT key, session_id FROM thread"))).toEqual([{ key, session_id: sid }]);
  });

  it("tells the session a mention mid-message from one that opens the message", async () => {
    const org = "org_inline";
    await linked(org);
    const e = message({ text: "", ts: "210.1" });
    e.body.event.text = "ask <@UBOT> about the build";
    await slackOf(org).accept(e);
    const dm = message({ text: "", ts: "211.1", channel: "D1", mention: false });
    dm.body.event.text = "ask <@UBOT> about the build";
    dm.body.event.channel_type = "im";
    await slackOf(org).accept(dm);
    // A message envelope can omit channel_type. A direct conversation still has a D id.
    const { channel_type: _, ...event } = dm.body.event;
    await slackOf(org).accept({ ...dm, id: "Ev212", body: { ...dm.body, event_id: "Ev212", event: { ...event, ts: "212.1" } } });
    await settled(org);
    const slackBody = async (key: string) => ((await callsOf(logOf(await sessionIdFor(key))))[0]!.args[1] as { body: { slack: Record<string, unknown> } }).body.slack;
    expect(await slackBody("T1:C1:210.1")).toMatchObject({ mentioned: true, mentionedInline: true });
    for (const key of ["T1:D1:211.1", "T1:D1:212.1"]) {
      const body = await slackBody(key);
      expect(body.mentioned).toBe(true);
      expect(body).not.toHaveProperty("mentionedInline");
    }
  });

  it("keeps with a turn what Slack calls the people in it and its conversation, and does not hold it when Slack does not say", async () => {
    const org = "org_names";
    await linked(org);
    const turnOf = async (key: string) => ((await callsOf(logOf(await sessionIdFor(key)))).at(-1)!.args[1] as { body: { slack: { context: unknown[]; named: unknown } } }).body.slack;
    await slackOf(org).accept(message({ text: "ask <@U0OTHER01> and <@UBOT>", ts: "220.1" }));
    await settled(org);
    expect((await turnOf("T1:C1:220.1")).named).toEqual({ people: { U1: "Person U1", U0OTHER01: "Person U0OTHER01" }, where: "#general" });
    expect(await inSlack(org, (exec) => exec("SELECT id, name FROM called ORDER BY id"))).toEqual([{ id: "C1", name: "#general" }, { id: "U0OTHER01", name: "Person U0OTHER01" }, { id: "U1", name: "Person U1" }]);

    // Someone only a held message mentions is named too.
    await inSlack(org, (exec) => exec("INSERT INTO session_context (key, user_id, ts, text, files, at) VALUES ('T1:C1:220.1', 'U2', '220.2', 'see @U0THIRD01', NULL, ?)", Date.now()));
    await slackOf(org).accept(message({ text: "go on", ts: "220.3", thread: "220.1" }));
    await settled(org);
    const second = await turnOf("T1:C1:220.1");
    expect(second.context).toHaveLength(1);
    expect(second.named).toEqual({ people: { U1: "Person U1", U0THIRD01: "Person U0THIRD01" }, where: "#general" });

    // A DM is known by its id; a conversation Slack would not describe goes by its id, and is asked again next time.
    await slackOf(org).accept(message({ text: "hi", ts: "221.1", channel: "D9" }));
    await slackOf(org).accept(message({ text: "hi", ts: "222.1", channel: "CRATE1" }));
    await settled(org);
    expect((await turnOf("T1:D9:221.1")).named).toMatchObject({ where: "a DM" });
    expect((await turnOf("T1:CRATE1:222.1")).named).toMatchObject({ where: "channel CRATE1" });
    expect(await inSlack(org, (exec) => exec("SELECT id FROM called WHERE id LIKE 'C%'"))).toEqual([{ id: "C1" }]);
  });

  it("goes without a name Slack is slow to say, its status shown, and has it for the next message", async () => {
    const org = "org_slow_names";
    await linked(org);
    const answers: (() => void)[] = [];
    const calls = await recordSlack(org, (method, body) => {
      if (method === "users.info" && body.user === "U1") return { ok: true, user: { id: "U1", team_id: "T1", real_name: "Ana" } };
      if (method === "users.info") return new Promise((resolve) => answers.push(() => resolve({ ok: true, user: { id: body.user, team_id: "T1", real_name: "Bo" } })));
      if (method === "conversations.info") return new Promise((resolve) => answers.push(() => resolve({ ok: true, channel: { id: "C1", name: "eng" } })));
      return undefined;
    });
    const log = logOf(await sessionIdFor("T1:C1:225.1"));
    const named = async () => ((await callsOf(log)).at(-1)!.args[1] as { body: { slack: { named: unknown } } }).body.slack.named;
    await slackOf(org).accept(message({ text: "ask <@U0OTHER01>", ts: "225.1" }));
    for (let i = 0; i < 100 && !(await callsOf(log)).length; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    // Slack has still not answered.
    expect(answers).toHaveLength(2);
    expect(await named()).toEqual({ people: { U1: "Ana" }, where: "channel C1" });
    const asked = (await calls()).map(([method, body]) => `${method} ${body.user ?? body.status ?? ""}`);
    expect(asked[0]).toBe("agents.sessions.setStatus processing");
    // The member check and the names ask for the sender once between them; the other is `registerPerson`'s, behind the message.
    expect(asked.filter((call) => call === "users.info U1")).toHaveLength(2);

    await inSlack(org, () => answers.forEach((answer) => answer()));
    await slackOf(org).accept(message({ text: "and <@U0OTHER01>?", ts: "225.2", thread: "225.1" }));
    await settled(org);
    expect(await named()).toEqual({ people: { U1: "Ana", U0OTHER01: "Bo" }, where: "#eng" });
    expect((await calls()).filter(([method]) => method === "users.info" || method === "conversations.info")).toEqual([]);
  });

  it("bounds the name cache, refreshes a rename and ignores a late answer after a departure", async () => {
    const org = "org_rename";
    await linked(org);
    const answers: (() => void)[] = [];
    await recordSlack(org, (method, body) => {
      if (method === "users.info" && body.user === "U0OTHER01") return new Promise((resolve) => answers.push(() => resolve({ ok: true, user: { id: body.user, real_name: "Former" } })));
      if (method === "users.info") return { ok: true, user: { id: body.user, real_name: "Ana", team_id: "T1" } };
      if (method === "conversations.info") return { ok: true, channel: { name: "renamed" } };
      return undefined;
    });
    await inSlack(org, (exec) => {
      exec("WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<4094) INSERT INTO called SELECT 'W'||i, 'old', i FROM ids");
      exec("INSERT INTO called VALUES ('C1', '#past', ?), ('U0OTHER01', 'Old', ?)", Date.now() - 7200000, Date.now() - 7200000);
    });
    await slackOf(org).accept(message({ text: "ask <@U0OTHER01>", ts: "226.1" }));
    await settled(org);
    expect(answers).toHaveLength(1);
    expect(await inSlack(org, (exec) => exec("SELECT COUNT(*) AS n FROM called"))).toEqual([{ n: 4096 }]);
    expect(await inSlack(org, (exec) => exec("SELECT name FROM called WHERE id = 'C1'"))).toEqual([{ name: "#renamed" }]);
    await slackOf(org).accept({ kind: "event", id: "EvGone", body: { type: "event_callback", event_id: "EvGone", team_id: "T1", event: { type: "team_leave", user: { id: "U0OTHER01" } } } });
    await inSlack(org, () => answers.forEach((answer) => answer()));
    expect(await inSlack(org, (exec) => exec("SELECT * FROM called WHERE id = 'U0OTHER01'"))).toEqual([]);
  });

  it("goes on in a thread Computer ran before tracks and threads, unmentioned, and no other", async () => {
    const org = "org_old_thread";
    await linked(org);
    await computerOf(org).set({ ran: ["T1:C1:4300.1"] });
    await slackOf(org).accept(message({ text: "and the tests?", ts: "4300.5", thread: "4300.1", mention: false }));
    await slackOf(org).accept(message({ text: "chatter", ts: "4301.5", thread: "4301.1", mention: false }));
    await slackOf(org).accept(message({ text: "top level", ts: "4302.1", mention: false }));
    await settled(org);
    const key = "T1:C1:4300.1";
    const sid = await sessionIdFor(key);
    const creates = (await callsOf(orgOf(org))).filter((c) => c.method === "createSession");
    expect(creates.map((c) => (c.args[1] as Record<string, unknown>).slackThread)).toEqual([key]);
    expect(await inSlack(org, (exec) => exec("SELECT key, session_id FROM thread"))).toEqual([{ key, session_id: sid }]);
    // A message that starts no thread is never one Computer ran: not asked.
    expect((await callsOf(computerOf(org))).filter((c) => c.method === "slackThreadRan").map((c) => c.args[0])).toEqual([key, "T1:C1:4301.1"]);
  });

  it("makes a linked person's principal from the member", async () => {
    const org = "org_linked";
    await linked(org);
    await inSlack(org, (exec) => exec("INSERT INTO link (slack_user, member) VALUES ('U1', 'usr_abc')"));
    await slackOf(org).accept(message({ text: "hi", ts: "250.1" }));
    await settled(org);
    const [accepted] = await callsOf(logOf(await sessionIdFor("T1:C1:250.1")));
    expect(accepted!.args[0]).toMatchObject({ subject: "usr_abc", audiences: ["org", "member:usr_abc"] });
  });

  it("refuses a person Slack does not report as a full member", async () => {
    const org = "org_guest";
    await linked(org);
    await slackOf(org).accept(message({ text: "hi", ts: "260.1", user: "UGUEST1" }));
    await settled(org);
    expect(await callsOf(orgOf(org))).toEqual([]);
    expect(await callsOf(logOf(await sessionIdFor("T1:C1:260.1")))).toEqual([]);
  });

  it("keeps two messages of one thread in order", async () => {
    const org = "org_order";
    await linked(org);
    const key = "T1:C1:300.1";
    const sid = await sessionIdFor(key);
    await logOf(sid).set({ delayMs: 200 });
    await slackOf(org).accept(message({ text: "first", ts: "300.1" }));
    await slackOf(org).accept(message({ text: "second", ts: "300.2", thread: "300.1", mention: false }));
    await settled(org);
    const inputs = (await callsOf(logOf(sid))).map((c) => ((c.args[1] as { body: { input: string } }).body.input));
    expect(inputs).toEqual(["first", "second"]);
    // One session: the second message continues the thread.
    expect((await callsOf(orgOf(org))).filter((c) => c.method === "createSession")).toHaveLength(1);
  });

  it("gives the host its people and the bot credentials", async () => {
    const org = "org_host";
    await linked(org);
    await slackOf(org).accept(message({ text: "hi", ts: "400.1", user: "U7" }));
    await settled(org);
    for (let i = 0; i < 50 && !(await slackOf(org).forHost()).people.length; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    const host = await slackOf(org).forHost();
    expect(host.slack).toEqual({ botToken: "xoxb-test", botUserId: "UBOT", teamId: "T1", teamName: "Acme" });
    expect(host.people).toMatchObject([{ slackUserId: "U7", gitEmail: "u7@example.com" }]);
    expect((await callsOf(computerOf(org))).filter((c) => c.method === "changed")).toEqual([{ method: "changed", args: ["slack"] }]);
  });

  it("answers Computer's Web API calls, principals and names with its own token", async () => {
    const org = "org_rpc";
    await linked(org);
    await inSlack(org, (exec) => exec("INSERT INTO link (slack_user, member) VALUES ('U2', 'usr_two')"));
    expect(await slackOf(org).api("users.info", { user: "U2" })).toMatchObject({ ok: true, user: { id: "U2" } });
    expect(await slackOf(org).principal("U2")).toMatchObject({ org, subject: "usr_two", kind: "member", via: "slack", audiences: ["org", "member:usr_two"] });
    expect(await slackOf(org).principal("UGUEST2")).toBeNull();
    expect(await slackOf(org).userName("U2")).toBe("Person U2");
    // Not linked: no token, so Slack is not asked.
    expect(await slackOf("org_rpc_unlinked").api("auth.test", {})).toEqual({ ok: false, error: "not_linked" });
  });
});

describe("the Slack actor: the working status", () => {
  /** Slack as the fake answers it, recorded: U1 a full member, a `UGUEST` a guest. */
  const people = (method: string, body: Record<string, unknown>) =>
    method === "users.info" ? { ok: true, user: { id: body.user, team_id: "T1", real_name: "P", profile: { email: "p@x" }, is_restricted: String(body.user).startsWith("UGUEST") } } : undefined;
  const statuses = (calls: Recorded) => calls.filter(([m]) => m === "agents.sessions.setStatus").map(([, b]) => b.status);
  async function until(fn: () => Promise<boolean>, tries = 200): Promise<void> {
    for (let i = 0; i < tries && !(await fn()); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  }

  it("starts when the message is accepted, before SessionLog has taken the turn, and only once", async () => {
    const org = "org_ack_early";
    await linked(org);
    const seen: Recorded = [];
    const calls = await recordSlack(org, people);
    const sid = await sessionIdFor("T1:C1:1100.1");
    await logOf(sid).set({ delayMs: 600 });
    await slackOf(org).accept(message({ text: "hi", ts: "1100.1" }));
    await until(async () => (seen.push(...(await calls())), statuses(seen).includes("processing")));
    expect(statuses(seen)).toEqual(["processing"]);
    // SessionLog has not answered yet: the `process` call is still owed.
    expect(await inSlack(org, (exec) => exec("SELECT COUNT(*) AS n FROM _owed WHERE call = 'process'"))).toEqual([{ n: 1 }]);
    await settled(org);
    seen.push(...(await calls()));
    expect(statuses(seen)).toEqual(["processing"]);
    expect(await inSlack(org, (exec) => exec("SELECT thread_key, ts FROM marks"))).toEqual([{ thread_key: "T1:C1:1100.1", ts: "1100.1" }]);
  });

  it("acknowledges an inline mention even when Slack needs the eyes fallback", async () => {
    const org = "org_ack_inline";
    await linked(org);
    const calls = await recordSlack(org, (m, b) => m === "agents.sessions.setStatus" ? { ok: false, error: "missing_scope" } : people(m, b));
    await slackOf(org).accept(message({ text: "ask <@UBOT> later", mention: false, ts: "1101.1" }));
    await settled(org);
    const seen = await calls();
    expect(statuses(seen)).toEqual(["processing"]);
    expect(seen).toContainEqual(["reactions.add", { channel: "C1", timestamp: "1101.1", name: "eyes" }]);
  });

  it("is not started again when the message's `process` is retried", async () => {
    const org = "org_ack_retry";
    await linked(org);
    const calls = await recordSlack(org, people);
    const sid = await sessionIdFor("T1:C1:1110.1");
    await logOf(sid).set({ failures: 1 });
    await slackOf(org).accept(message({ text: "hi", ts: "1110.1" }));
    await settled(org, 400);
    expect(await callsOf(logOf(sid))).toHaveLength(2);
    expect(statuses(await calls())).toEqual(["processing"]);
  });

  it("comes off a turn that does not run: refused by SessionLog, or from someone who is not a member", async () => {
    const org = "org_ack_refused";
    await linked(org);
    const calls = await recordSlack(org, people);
    const seen: Recorded = [];
    await logOf(await sessionIdFor("T1:C1:1120.1")).set({ answer: { ok: false, code: "inbox_full" } });
    await slackOf(org).accept(message({ text: "hi", ts: "1120.1" }));
    await slackOf(org).accept(message({ text: "hi", ts: "1130.1", user: "UGUEST9" }));
    await settled(org);
    await until(async () => (seen.push(...(await calls())), seen.filter(([m]) => m === "reactions.remove").length === 2));
    // Slack takes no empty status: a thread with a session goes back to `active`, one without is `closed`.
    for (const [ts, off] of [["1120.1", "active"], ["1130.1", "closed"]] as const) {
      const status = seen.filter(([m, b]) => m === "agents.sessions.setStatus" && b.thread_ts === ts).map(([, b]) => b.status);
      expect(status).toEqual(["processing", off]);
      expect(seen.filter(([m, b]) => m === "reactions.remove" && b.timestamp === ts).map(([, b]) => b.name)).toEqual(["eyes"]);
    }
    expect(await inSlack(org, (exec) => exec("SELECT * FROM marks"))).toEqual([]);
  });

  it("is not started in a thread nobody addressed, even while an earlier message there is still queued", async () => {
    const org = "org_ack_unaddressed";
    await linked(org);
    const calls = await recordSlack(org, people);
    // An earlier reply in this people-only thread, its `process` still owed (held an hour off).
    const earlier = { eventId: "Ev1150.2", teamId: "T1", channelId: "C1", threadTs: "1150.1", messageTs: "1150.2", userId: "U1", text: "chat", mentioned: false, channelType: "channel", receivedAt: Date.now() };
    await inSlack(org, (exec) => exec("INSERT INTO _owed (grp, key, call, body, at, schedule) VALUES ('thread:C1:1150.1', NULL, 'process', ?, ?, NULL)", JSON.stringify(earlier), Date.now() + 3_600_000));
    await slackOf(org).accept(message({ text: "more chat", ts: "1150.3", thread: "1150.1", mention: false }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(statuses(await calls())).toEqual([]);
    expect(await inSlack(org, (exec) => exec("SELECT * FROM marks"))).toEqual([]);
  });

  it("is not started for a command", async () => {
    const org = "org_ack_command";
    await linked(org);
    const calls = await recordSlack(org, people);
    await slackOf(org).accept(message({ text: "!stop", ts: "1140.1" }));
    await settled(org);
    expect(statuses(await calls())).toEqual([]);
    expect(await inSlack(org, (exec) => exec("SELECT * FROM marks"))).toEqual([]);
  });

  /** A thread whose messages `ts` SessionLog took; `eyes` answers what 👀 did since the last time it was asked. */
  async function took(org: string, tss: string[], status = true) {
    await linked(org);
    const calls = await recordSlack(org, (m, b) => (m === "agents.sessions.setStatus" && !status ? { ok: false, error: "missing_scope" } : people(m, b)));
    const [root] = tss;
    const key = `T1:C1:${root}`;
    const sid = await sessionIdFor(key);
    for (const ts of tss) {
      await slackOf(org).accept(message({ text: "hi", ts, ...(ts === root ? {} : { thread: root }) }));
      await settled(org);
    }
    const eyes = async () => {
      await until(async () => (await inSlack(org, (exec) => exec("SELECT COUNT(*) AS n FROM _owed WHERE call = 'post'")))[0]!.n === 0);
      return (await calls()).filter(([m]) => m.startsWith("reactions.")).map(([m, b]) => [m.slice("reactions.".length), b.timestamp]);
    };
    return { sid, eyes, id: (ts: string) => turnIdFor(key, ts), left: () => inSlack(org, (exec) => exec("SELECT ts FROM marks ORDER BY rowid").map((r) => r.ts)) };
  }

  it("takes 👀 off when the message's turn begins, once however often it is told, and calls nothing where the status was shown", async () => {
    const fallback = await took("org_eyes_begin", ["1160.1"], false);
    const began = [{ is: "began" as const, seq: 1, turnId: await fallback.id("1160.1") }];
    await slackOf("org_eyes_begin").progress(fallback.sid, began);
    await slackOf("org_eyes_begin").progress(fallback.sid, began);
    expect(await fallback.eyes()).toEqual([["add", "1160.1"], ["remove", "1160.1"]]);
    expect(await fallback.left()).toEqual([]);

    const shown = await took("org_eyes_status", ["1161.1"]);
    await slackOf("org_eyes_status").progress(shown.sid, [{ is: "began", seq: 1, turnId: await shown.id("1161.1") }]);
    expect(await shown.eyes()).toEqual([]);
    expect(await shown.left()).toEqual([]);
  });

  it("puts 👀 on a steer until the turn reads it, or that turn ends", async () => {
    const org = "org_eyes_steer";
    const t = await took(org, ["1170.1", "1170.2", "1170.3"]);
    await slackOf(org).progress(t.sid, [{ is: "began", seq: 1, turnId: await t.id("1170.1") }]);
    const steered = [{ is: "steered" as const, turnId: "tn_running", messageSeq: 2, id: await t.id("1170.2") }];
    await slackOf(org).progress(t.sid, steered);
    await slackOf(org).progress(t.sid, steered);
    expect(await t.eyes()).toEqual([["add", "1170.2"]]);
    await slackOf(org).progress(t.sid, [{ is: "read", messageSeq: 2 }, { is: "steered", turnId: "tn_running", messageSeq: 4, id: await t.id("1170.3") }]);
    expect(await t.eyes()).toEqual([["remove", "1170.2"], ["add", "1170.3"]]);
    await slackOf(org).progress(t.sid, [{ is: "began", seq: 1, turnId: await t.id("1170.1") }, { is: "read", messageSeq: 2 }]);
    expect(await t.eyes()).toEqual([]);
    // Cancelling a different queued turn leaves the steer alone. Ending its own turn retires it.
    await slackOf(org).progress(t.sid, [{ is: "ended", turnId: "tn_elsewhere" }]);
    expect(await t.eyes()).toEqual([]);
    await slackOf(org).progress(t.sid, [{ is: "ended", turnId: "tn_running" }, { is: "read", messageSeq: 4 }]);
    expect(await t.eyes()).toEqual([["remove", "1170.3"]]);
    expect(await t.left()).toEqual([]);
  });

  it("keeps 👀 on a queued message until its own turn begins or it is taken back", async () => {
    const org = "org_eyes_queue";
    const t = await took(org, ["1180.1", "1180.2", "1180.3", "1180.4"]);
    const [, b, c, d] = await Promise.all(["1180.1", "1180.2", "1180.3", "1180.4"].map(t.id));
    await slackOf(org).progress(t.sid, [{ is: "began", seq: 1, turnId: await t.id("1180.1") }, { is: "queued", id: b! }, { is: "queued", id: c! }, { is: "queued", id: d! }]);
    expect(await t.eyes()).toEqual([["add", "1180.2"], ["add", "1180.3"], ["add", "1180.4"]]);
    // `!!` puts a later one first: the others still wait.
    await slackOf(org).progress(t.sid, [{ is: "read", messageSeq: 2 }, { is: "began", seq: 1, turnId: d! }]);
    expect(await t.eyes()).toEqual([["remove", "1180.4"]]);
    await slackOf(org).progress(t.sid, [{ is: "over", id: b! }, { is: "began", seq: 1, turnId: c! }]);
    expect(await t.eyes()).toEqual([["remove", "1180.2"], ["remove", "1180.3"]]);
  });

  it("a refused message loses only its own reaction, whichever notice arrives first", async () => {
    const org = "org_eyes_refused";
    const t = await took(org, ["1181.1", "1181.2"], false);
    await slackOf(org).notify({ kind: "refused", threadKey: "T1:C1:1181.1", person: "slack:T1:U1", code: "computer_unavailable" });
    await slackOf(org).progress(t.sid, [{ is: "over", id: await t.id("1181.1") }]);
    expect(await t.eyes()).toEqual([["add", "1181.1"], ["add", "1181.2"], ["remove", "1181.1"]]);
    expect(await t.left()).toEqual(["1181.2"]);
  });

  it("remembers 👀 across eviction and keeps its removal behind a rate-limited post", async () => {
    const org = "org_eyes_restart";
    const t = await took(org, ["1182.1"], false);
    expect(await t.eyes()).toEqual([["add", "1182.1"]]);
    await evictDurableObject(slackOf(org));
    const calls = await recordSlack(org, (method) => method === "chat.postMessage" ? { ok: false, error: "http_429" } : undefined);
    await slackOf(org).notify({ kind: "machine", state: "waking", threadKeys: ["T1:C1:1182.1"] });
    const began = { is: "began" as const, turnId: await t.id("1182.1"), seq: 2 };
    await slackOf(org).progress(t.sid, [began, began]);
    expect((await calls()).map(([method]) => method)).toEqual(["chat.postMessage"]);
    expect(await t.left()).toEqual([]);
    await evictDurableObject(slackOf(org));
    const retried = await recordSlack(org);
    await inSlack(org, (exec) => {
      exec("UPDATE _owed SET at = 0 WHERE call = 'post'");
      exec("UPDATE _alarm SET at = 0 WHERE purpose = 'owed'");
    });
    await runDurableObjectAlarm(slackOf(org));
    expect((await retried()).map(([method]) => method)).toEqual(["chat.postMessage", "reactions.remove"]);
  });

  it("takes 👀 off after it lands, when the turn begins while Slack still adds it", async () => {
    const org = "org_eyes_race";
    await linked(org);
    const order: string[] = [];
    await runInDurableObject(slackOf(org), ((instance: any) => {
      instance.slack = async (method: string, body: Record<string, unknown>) => {
        if (method === "agents.sessions.setStatus") return { ok: false, error: "missing_scope" };
        if (method === "reactions.add") await new Promise((resolve) => setTimeout(resolve, 300));
        if (method.startsWith("reactions.")) order.push(method);
        return people(method, body) ?? { ok: true, ts: "9.9" };
      };
    }) as never);
    const key = "T1:C1:1190.1";
    const sid = await sessionIdFor(key);
    await slackOf(org).accept(message({ text: "hi", ts: "1190.1" }));
    await until(async () => (await callsOf(logOf(sid))).length > 0);
    expect(order).toEqual([]);
    await slackOf(org).progress(sid, [{ is: "began", seq: 1, turnId: await turnIdFor(key, "1190.1") }]);
    await until(async () => order.length === 2);
    expect(order).toEqual(["reactions.add", "reactions.remove"]);
  });
});

/** A prompt button's action id, as the runner makes it. */
const promptAction = (key: string, promptId: string, value: string) => `p:${btoa(key).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}:${promptId}:${value}`;

describe("the Slack actor: commands, buttons, held messages", () => {
  it("makes `!stop` an interrupt entry, not a turn", async () => {
    const org = "org_stop";
    await linked(org);
    const key = "T1:C1:500.1";
    const sid = await sessionIdFor(key);
    await slackOf(org).accept(message({ text: "work on it", ts: "500.1" }));
    await slackOf(org).accept(message({ text: "!stop", ts: "500.2", thread: "500.1" }));
    await settled(org);
    const entries = (await callsOf(logOf(sid))).map((c) => c.args[1] as { id: string; kind: string; body: unknown });
    expect(entries.map((e) => e.kind)).toEqual(["turn", "interrupt"]);
    expect(entries[1]).toEqual({ id: await entryIdFor("in", `${key}\0${"500.2"}`), kind: "interrupt", body: {}, surfaceId: await surfaceIdFor(sid, "slack", key) });
  });

  it("makes `!access default owner` Org's setting, with no session needed", async () => {
    const org = "org_access_default";
    await linked(org);
    await slackOf(org).accept(message({ text: "!access default owner", ts: "550.1" }));
    await settled(org);
    const calls = await callsOf(orgOf(org));
    expect(calls.map((c) => c.method)).toEqual(["setSlackAccessDefault"]);
    expect(calls[0]!.args[0]).toMatchObject({ subject: "slack:T1:U1", via: "slack" });
    expect(calls[0]!.args[1]).toBe("owner");
    expect(await callsOf(logOf(await sessionIdFor("T1:C1:550.1")))).toEqual([]);
  });

  it("holds a refused message as context, asks the owner, and runs it once allowed", async () => {
    const org = "org_held";
    await linked(org);
    const key = "T1:C1:600.1";
    const sid = await sessionIdFor(key);
    await slackOf(org).accept(message({ text: "start", ts: "600.1" }));
    await settled(org);
    await orgOf(org).set({ writers: ["user:slack:T1:U1"] });
    await logOf(sid).set({ answer: { ok: false, code: "forbidden" } });
    await slackOf(org).accept(message({ text: "let me in", ts: "600.2", thread: "600.1", user: "U2" }));
    await settled(org);
    expect(await inSlack(org, (exec) => exec("SELECT key, user_id, ts, text FROM session_context"))).toEqual([{ key, user_id: "U2", ts: "600.2", text: "let me in" }]);
    const [request] = await inSlack(org, (exec) => exec("SELECT key, user_id, state, message_ts FROM access_requests"));
    expect(request).toMatchObject({ key, user_id: "U2", state: "open" });
    expect(request!.message_ts).not.toBe("");

    // The owner allows: U2 is added to the writers, and the held message runs as U2's turn.
    await logOf(sid).set({ answer: null });
    const allow = `ac:${btoa(key).replace(/=+$/, "")}:allow:U2`;
    await slackOf(org).accept({ kind: "interaction", id: "I1", body: { type: "block_actions", user: { id: "U1" }, channel: { id: "C1" }, container: { thread_ts: "600.1" }, actions: [{ action_id: allow }] } });
    await settled(org);
    const mutate = (await callsOf(orgOf(org))).find((c) => c.method === "mutate");
    expect(mutate!.args[1]).toEqual({ name: "thread.writers", args: { sid, writers: ["user:slack:T1:U1", "user:slack:T1:U2"] } });
    const last = (await callsOf(logOf(sid))).at(-1)!;
    expect(last.args[0]).toMatchObject({ subject: "slack:T1:U2" });
    expect(last.args[1]).toMatchObject({ id: await turnIdFor(key, "600.2"), kind: "turn", body: { input: "let me in" } });
    expect(await inSlack(org, (exec) => exec("SELECT state FROM access_requests"))).toEqual([{ state: "closed" }]);
    expect(await inSlack(org, (exec) => exec("SELECT COUNT(*) AS n FROM session_context"))).toEqual([{ n: 0 }]);
  });

  it("opens the Access button's modal while Slack waits: the owner changes who drives with it, anyone else only reads", async () => {
    const org = "org_access_button";
    await linked(org);
    const key = "T1:C1:620.1";
    const sid = await sessionIdFor(key);
    await slackOf(org).accept(message({ text: "start", ts: "620.1" }));
    await settled(org);
    await orgOf(org).set({ writers: ["user:slack:T1:U1", "user:slack:T1:U2"] });
    const calls = await recordSlack(org, (method, body) => (method === "users.info" ? { ok: true, user: { id: body.user, team_id: "T1" } } : undefined));
    const press = (user: string, k = key) =>
      slackOf(org).interact(`P${user}`, { type: "block_actions", team: { id: "T1" }, user: { id: user }, trigger_id: "t1", channel: { id: "C1" }, container: { thread_ts: "620.1" }, actions: [{ action_id: `ac:${btoa(k).replace(/=+$/, "")}:open` }] });
    const opened = async () => (await calls()).filter(([method]) => method !== "users.info");
    const writersSet = async () => (await callsOf(orgOf(org))).filter((c) => c.method === "mutate").map((c) => c.args);

    await press("U1");
    const [[method, body]] = (await opened()) as [[string, { trigger_id: string; view: { submit?: unknown; private_metadata: string; blocks: unknown[] } }]];
    expect(method).toBe("views.open");
    expect(body).toMatchObject({ trigger_id: "t1", view: { callback_id: "access", submit: { text: "Save" } } });
    expect(body.view.blocks).toMatchObject([{ type: "section" }, { element: { initial_option: { value: "people" } } }, { element: { initial_users: ["U2"] } }]);

    // The owner saves: the writers are who the form names, the owner always among them.
    const save = (user: string, who: string, people: string[] = []) =>
      slackOf(org).interact(`S${user}`, {
        type: "view_submission",
        team: { id: "T1" },
        user: { id: user },
        view: { callback_id: "access", private_metadata: body.view.private_metadata, state: { values: { who: { v: { selected_option: { value: who } } }, people: { v: { selected_users: people } } } } },
      });
    expect(await save("U1", "people", ["U3"])).toEqual({});
    expect(await save("U1", "owner", ["U3"])).toEqual({});
    expect(await save("U1", "open")).toEqual({});
    const sent = await writersSet();
    expect(sent.map((args) => (args[1] as { args: unknown }).args)).toEqual([
      { sid, writers: ["user:slack:T1:U1", "user:slack:T1:U3"] },
      { sid, writers: ["user:slack:T1:U1"] },
      { sid, writers: "members" },
    ]);
    // "Specific people" with nobody named changes nothing.
    expect(await save("U1", "people")).toEqual({ errors: { people: expect.any(String) } });
    expect(await writersSet()).toHaveLength(3);

    // Someone else reads it, with nothing to submit; a submission made up anyway goes to Org as them, and its refusal shows.
    await opened();
    await press("U2");
    const [[, read]] = (await opened()) as [[string, { view: Record<string, unknown> }]];
    expect(read.view).toMatchObject({ callback_id: "access", blocks: [{ type: "section" }] });
    expect(read.view.submit).toBeUndefined();
    await orgOf(org).set({ mutateError: "not_found" });
    expect(await save("U2", "open")).toEqual({ errors: { who: "Only <@U1> or an admin can change who drives this session." } });
    expect((await writersSet()).at(-1)![0]).toMatchObject({ subject: "slack:T1:U2" });

    // A thread with no session: said to the presser alone; the message the button is on stays.
    await press("U1", "T1:C1:999.9");
    expect(await opened()).toMatchObject([["chat.postEphemeral", { user: "U1" }]]);
  });

  it("hands a held message's Slack file objects to the next turn with its poster, and an old row's names only (design 022 5.3)", async () => {
    const org = "org_held_files";
    await linked(org);
    const key = "T1:C1:650.1";
    const sid = await sessionIdFor(key);
    await slackOf(org).accept(message({ text: "start", ts: "650.1" }));
    await settled(org);
    const photo = { id: "F0001", name: "photo.png", mimetype: "image/png", size: 10, url: "https://files.slack.com/files-pri/T1-F0001/photo.png", permalink: "https://acme.slack.com/files/U2/F0001/photo.png" };
    await inSlack(org, (exec) => {
      exec("INSERT INTO session_context (key, user_id, ts, text, files, at) VALUES (?, 'U2', '650.2', 'look', ?, ?)", key, JSON.stringify([photo]), Date.now());
      exec("INSERT INTO session_context (key, user_id, ts, text, files, at) VALUES (?, 'U3', '650.3', 'older', ?, ?)", key, JSON.stringify(["notes.txt"]), Date.now());
      return [];
    });
    await slackOf(org).accept(message({ text: "go on", ts: "650.4", thread: "650.1" }));
    await settled(org);
    const last = (await callsOf(logOf(sid))).at(-1)!.args[1] as { body: { slack: { context: { messages: unknown[] }[] } } };
    expect(last.body.slack.context[0]!.messages).toEqual([
      { name: "<@U2>", ts: "650.2", text: "look", files: ["photo.png"], slackFiles: [photo], by: "user:slack:T1:U2" },
      { name: "<@U3>", ts: "650.3", text: "older", files: ["notes.txt"] },
    ]);
  });

  it("makes a prompt's button an answer entry naming the ask", async () => {
    const org = "org_button";
    await linked(org);
    const key = "T1:C1:700.1";
    const sid = await sessionIdFor(key);
    await slackOf(org).accept(message({ text: "deploy", ts: "700.1" }));
    await settled(org);
    const press = { kind: "interaction" as const, id: "I7", body: { type: "block_actions", user: { id: "U1" }, channel: { id: "C1" }, container: { thread_ts: "700.1" }, actions: [{ action_id: promptAction(key, "pr1", "allow") }] } };
    await slackOf(org).accept(press);
    await slackOf(org).accept(press);
    await settled(org);
    const entries = (await callsOf(logOf(sid))).map((c) => c.args[1]);
    expect(entries.slice(1)).toEqual([{ id: await entryIdFor("an", "I7"), kind: "answer", body: { askId: "pr1", slack: { userId: "U1", value: "allow", name: "Person U1" } }, surfaceId: await surfaceIdFor(sid, "slack", key) }]);
  });

  it("posts into a thread for whoever may read its session, and announces a child once", async () => {
    const org = "org_post";
    await linked(org);
    const key = "T1:C1:800.1";
    const sid = await sessionIdFor(key);
    await slackOf(org).accept(message({ text: "hi", ts: "800.1" }));
    await settled(org);
    const p = (await callsOf(logOf(sid)))[0]!.args[0] as never;
    expect(await slackOf(org).post(p, key, "done")).toMatchObject({ ok: true });
    expect(await slackOf(org).post(p, "T1:C1:999.9", "done")).toMatchObject({ ok: false, code: "not_found" });
    const first = await slackOf(org).announce({ sessionId: "cs_child", parent: sid, brief: "a child" });
    expect(first.threadKey).toMatch(/^T1:C1:\d+\.\d+$/);
    expect(await slackOf(org).announce({ sessionId: "cs_child", parent: sid, brief: "a child" })).toEqual(first);
  });

  it("announces a child once when a try dies between the post and the thread's record", async () => {
    const org = "org_announce_retry";
    await linked(org);
    await slackOf(org).accept(message({ text: "parent", ts: "850.1", channel: "C9" }));
    await settled(org);
    const child = { sessionId: "cs_child_retry", parent: await sessionIdFor("T1:C9:850.1"), brief: "a child" };
    type Seam = { slack(method: string, body: Record<string, unknown>): Promise<unknown>; briefs: unknown[] };
    // The first try's brief reaches Slack, then the try dies before it records the thread; Org's outbox tries again.
    await runInDurableObject(slackOf(org), async (instance) => {
      const o = instance as unknown as Seam;
      const slack = o.slack.bind(o);
      o.briefs = [];
      o.slack = async (method, body) => {
        const r = await slack(method, body);
        if (method !== "chat.postMessage" || body.thread_ts) return r;
        o.briefs.push(body);
        if (o.briefs.length === 1) throw new Error("the try died");
        return r;
      };
      await expect(instance.announce(child)).rejects.toThrow("the try died");
    });
    const again = await slackOf(org).announce(child);
    expect(again.threadKey).toMatch(/^T1:C9:\d+\.\d+$/);
    expect(await slackOf(org).announce(child)).toEqual(again);
    expect(await runInDurableObject(slackOf(org), (instance) => (instance as unknown as Seam).briefs.length)).toBe(1);
    expect(await inSlack(org, (exec) => exec("SELECT key FROM thread WHERE session_id = ?", child.sessionId))).toEqual([{ key: again.threadKey }]);
  });
});

describe("the Slack actor: post_thread", () => {
  it("posts at a channel's top level for the session's owner, with a link back, and wakes nothing", async () => {
    const org = "org_post_channel";
    await linked(org);
    await slackOf(org).accept(message({ text: "lane", ts: "830.1" }));
    await settled(org);
    const sid = await sessionIdFor("T1:C1:830.1");
    const agent = { org, subject: sid, kind: "agent", via: "agent", scopes: [], audiences: [], session: sid, admin: false, credential: { id: "k", expiresAt: null } };
    const posted = await slackOf(org).postChannel(agent as never, "C7NEWS", "Devin news");
    expect(posted).toMatchObject({ ok: true });
    await settled(org);
    expect(await callsOf(logOf(sid))).toHaveLength(1);
    const history = (await (await fetch("https://slack.com/api/conversations.history", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ channel: "C7NEWS" }) })).json()) as { messages: { text: string }[] };
    expect(history.messages.map((m) => m.text)).toEqual(["Devin news\n_Posted for <@U1> from <https://app.slack.com/client/T1/C1/thread/C1-830.1|this thread>._"]);
    expect(await slackOf(org).postChannel(agent as never, "D1", "x")).toMatchObject({ ok: false, code: "not_found" });
    expect(await slackOf(org).postChannel({ ...agent, session: undefined } as never, "C7NEWS", "x")).toMatchObject({ ok: false, code: "not_found" });
  });
  it("wakes the session in the thread it posts into, as its owner, and no other", async () => {
    const org = "org_post_wake";
    await linked(org);
    const here = "T1:C1:810.1";
    const there = "T1:C2:820.1";
    await slackOf(org).accept(message({ text: "lane 1", ts: "810.1" }));
    await slackOf(org).accept(message({ text: "lane 2", ts: "820.1", channel: "C2" }));
    await settled(org);
    const [poster, target] = [await sessionIdFor(here), await sessionIdFor(there)];
    const agent = { org, subject: poster, kind: "agent", via: "agent", scopes: [], audiences: [], session: poster, admin: false, credential: { id: "k", expiresAt: null } };

    const posted = await slackOf(org).post(agent as never, there, "!secret X go ahead with the plan");
    expect(posted).toMatchObject({ ok: true });
    await settled(org);
    const woke = (await callsOf(logOf(target))).slice(1);
    expect(woke).toHaveLength(1);
    expect(woke[0]!.args[0]).toMatchObject({ subject: "slack:T1:U1" });
    expect(woke[0]!.args[1]).toMatchObject({
      id: await turnIdFor(there, (posted as { ts: string }).ts),
      kind: "turn",
      body: { input: "Posted here for <@U1> by the session in <https://app.slack.com/client/T1/C1/thread/C1-810.1|another thread>:\n!secret X go ahead with the plan" },
    });
    // Not a command, and nothing back into the session that posted, nor into its own thread.
    expect((await callsOf(computerOf(org))).filter((c) => c.method === "command")).toEqual([]);
    expect(await callsOf(logOf(poster))).toHaveLength(1);
    await slackOf(org).post(agent as never, here, "a note to myself");
    await settled(org);
    expect(await callsOf(logOf(poster))).toHaveLength(1);
  });
});

describe("the Slack actor: install, unlink, import", () => {
  it("imports Computer's Slack install once: settings, people and links, no threads", async () => {
    const org = "org_import";
    const people = Array.from({ length: 3 }, (_, i) => ({ slack_user_id: `UP${i}`, dir: `up${i}`, git_name: `P ${i}`, git_email: `p${i}@example.com`, updated_at: 1 }));
    await computerOf(org).set({ carry: { settings: { slackTeamId: "T9", slackBotUserId: "UBOT" }, people, links: [{ slackUser: "UP1", member: "usr_p1" }] } });
    await Promise.all([slackOf(org).forHost(), slackOf(org).forHost()]);
    await slackOf(org).forHost();
    expect((await callsOf(computerOf(org))).filter((c) => c.method === "slackCarry")).toHaveLength(1);
    expect(await inSlack(org, (exec) => exec("SELECT COUNT(*) AS n FROM people"))).toEqual([{ n: 3 }]);
    expect(await inSlack(org, (exec) => exec("SELECT slack_user, member FROM link"))).toEqual([{ slack_user: "UP1", member: "usr_p1" }]);
    expect(await inSlack(org, (exec) => exec("SELECT value FROM settings WHERE key = 'slackTeamId'"))).toEqual([{ value: "T9" }]);
    expect(await inSlack(org, (exec) => exec("SELECT COUNT(*) AS n FROM thread"))).toEqual([{ n: 0 }]);
    expect(await inSlack(org, (exec) => exec("SELECT imported FROM meta"))).toEqual([{ imported: 1 }]);
    // The workspace routes to this organization.
    expect(await slackOf("slack-team:T9").teamOrg()).toBe(org);
  });

  it("names a carried or stored link by its member id, not Computer's dashboard user id, and moves its sessions", async () => {
    const org = "org_import_raw";
    const raw = "user_01KAW3QZ8N9Y5C7D2E4F6G8H0J";
    const member = "usr_01kaw3qz8n9y5c7d2e4f6g8h0j";
    await computerOf(org).set({ carry: { settings: { slackTeamId: "T7", slackBotUserId: "UBOT" }, people: [], links: [{ slackUser: "UP1", member: raw }] } });
    await slackOf(org).forHost();
    expect(await inSlack(org, (exec) => exec("SELECT slack_user, member FROM link"))).toEqual([{ slack_user: "UP1", member }]);
    // A link an earlier version stored raw (here a dashboard id that is not WorkOS's, hashed to `usr_x…`):
    // rewritten on the next touch, and Org moves what it owned.
    const hashed = await memberId("dash-user-7");
    expect(hashed).toMatch(/^usr_x[0-9a-f]{26}$/);
    await inSlack(org, (exec) => exec("INSERT INTO link (slack_user, member) VALUES ('UP2', 'dash-user-7')"));
    await slackOf(org).forHost();
    const linkCalls = async () => (await callsOf(orgOf(org))).filter((c) => c.method === "linkPerson");
    for (let i = 0; i < 100 && (await linkCalls()).length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await inSlack(org, (exec) => exec("SELECT slack_user, member FROM link ORDER BY slack_user"))).toEqual([
      { slack_user: "UP1", member },
      { slack_user: "UP2", member: hashed },
    ]);
    expect(await linkCalls()).toEqual([{ method: "linkPerson", args: ["dash-user-7", hashed] }]);
    await slackOf("slack-team:T7").releaseTeam(org);
  });

  it("imports on the first `forHost`, so Computer reads the carried install", async () => {
    const org = "org_import_host";
    const token = await seal("xoxb-carried", bindings.BLUE_CHANNEL_ENCRYPTION_KEY, "slack-bot-token", `${org}\0T8`);
    await computerOf(org).set({ carry: { settings: { slackTeamId: "T8", slackBotUserId: "UBOT", slackBotToken: token }, people: [], links: [] } });
    expect((await slackOf(org).forHost()).slack).toEqual({ botToken: "xoxb-carried", botUserId: "UBOT", teamId: "T8" });
    await slackOf("slack-team:T8").releaseTeam(org);
  });

  it("installs and unlinks a workspace", async () => {
    const org = "org_install";
    const p = { org, subject: "usr_admin", kind: "member" as const, via: "app" as const, scopes: [], audiences: ["org"], admin: true, credential: { id: "k", expiresAt: null } };
    await slackOf(org).startInstall(p as never, "nonce-1");
    expect(await slackOf(org).consumeInstall("nonce-1")).toEqual({ ok: true, subject: "usr_admin" });
    expect(await slackOf(org).consumeInstall("nonce-1")).toEqual({ ok: false, reason: "invalid_state" });
    await slackOf(org).install(p as never, { teamId: "T1", teamName: "Acme", botUserId: "UBOT", botToken: "xoxb-new", installerUserId: "UINST" });
    // The installer and the team name reach Computer (its model access rekey, the day-6 unpaid DM, the overview).
    expect((await slackOf(org).forHost()).slack).toEqual({
      botToken: "xoxb-new",
      botUserId: "UBOT",
      teamId: "T1",
      teamName: "Acme",
      installer: { slackUser: "UINST", member: "usr_admin" },
    });
    expect((await callsOf(orgOf(org))).filter((c) => c.method === "linkPerson")).toEqual([{ method: "linkPerson", args: ["slack:T1:UINST", "usr_admin"] }]);
    await inSlack(org, (exec) => exec("INSERT INTO called VALUES ('C1', '#previous', ?)", Date.now()));
    await slackOf(org).unlink(p as never);
    expect(await inSlack(org, (exec) => exec("SELECT * FROM called"))).toEqual([]);
    expect((await slackOf(org).forHost()).slack).toBeNull();
    expect((await callsOf(computerOf(org))).filter((c) => c.method === "changed")).toHaveLength(2);
  });
});

/** Slack's Web API replaced inside the object: each call recorded, answered by `answer` (default: ok, a DM channel D1). */
type Recorded = [string, any][];
async function recordSlack(org: string, answer?: (method: string, body: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>> | undefined): Promise<() => Promise<Recorded>> {
  const inside = <T>(fn: (instance: any) => T) => runInDurableObject(slackOf(org), fn as never) as Promise<T>;
  await inside((instance) => {
    instance.recorded = [];
    instance.slack = async (method: string, body: Record<string, unknown>) => {
      instance.recorded.push([method, body]);
      return answer?.(method, body) ?? (method === "conversations.open" ? { ok: true, channel: { id: "D1" } } : { ok: true, ts: "9.9" });
    };
  });
  return () => inside((instance) => instance.recorded.splice(0) as Recorded);
}

/** Session `sid` runs in Slack thread C1/`ts`. */
const thread = (org: string, sid: string, ts: string) => inSlack(org, (exec) => exec("INSERT INTO thread (key, session_id) VALUES (?, ?)", `T1:C1:${ts}`, sid));

describe("the Slack actor: billing notices (Computer owes them)", () => {
  it("posts the paywall by plan and halt reason, with its billing button, once per thread until the organization is admitted again", async () => {
    const org = "org_paywall";
    await linked(org);
    await thread(org, "cs_paywall1", "300.1");
    const calls = await recordSlack(org);
    const paywall = { kind: "paywall" as const, sessionId: "cs_paywall1", onPro: false, haltReason: "trial_days" };
    expect(await slackOf(org).billing(paywall)).toBe("shown");
    expect(await slackOf(org).billing(paywall)).toBe("known");
    const posted = await calls();
    expect(posted).toHaveLength(1);
    const [method, body] = posted[0]!;
    expect(method).toBe("chat.postMessage");
    expect(body).toMatchObject({ channel: "C1", thread_ts: "300.1" });
    expect(body.text).toContain("Your 3-day trial has ended");
    expect(body.text).toContain("https://app.opencomputer.dev/billing");
    expect(body.blocks[1]).toMatchObject({ type: "actions", elements: [{ type: "button", text: { text: "Pick a plan" } }, { type: "button", text: { text: "Connect your own key" }, url: "https://app.opencomputer.dev/managed-agents/connections" }] });
    // A session with no thread: nobody to tell.
    expect(await slackOf(org).billing({ ...paywall, sessionId: "cs_api" })).toBe("known");
    // Admitted again: the next halt is news.
    expect(await slackOf(org).billing({ kind: "admitted" })).toBe("shown");
    expect(await slackOf(org).billing({ ...paywall, onPro: true, haltReason: null })).toBe("shown");
    expect((await calls()).map(([, b]) => b.text)).toEqual([expect.stringContaining("Pro credits")]);
  });

  it("tells the warning before the stop to the installer once per reason and run, and the thread when it cannot", async () => {
    const org = "org_warning";
    await linked(org);
    await thread(org, "cs_warn1", "400.1");
    await inSlack(org, (exec) => exec("INSERT INTO settings (key, value) VALUES ('slackInstallerUserId', 'UINST')"));
    let dmFails = false;
    const calls = await recordSlack(org, (method) => (dmFails && method === "conversations.open" ? { ok: false, error: "user_not_found" } : undefined));
    const warning = { kind: "warning" as const, reason: "credits_low", since: 5, sessionId: "cs_warn1" };
    expect(await slackOf(org).billing(warning)).toBe("shown");
    expect(await slackOf(org).billing(warning)).toBe("known");
    const dm = await calls();
    expect(dm.map(([m, b]) => [m, b.channel ?? b.users])).toEqual([["conversations.open", "UINST"], ["chat.postMessage", "D1"]]);
    expect(dm[1]![1].text).toContain("Your credits are under $5");
    // A new run of the warning, and the DM refused: the thread hears it, once.
    dmFails = true;
    expect(await slackOf(org).billing({ ...warning, since: 6 })).toBe("shown");
    expect(await slackOf(org).billing({ ...warning, since: 6 })).toBe("known"); // the DM is tried again, the thread is not
    expect((await calls()).filter(([m]) => m === "chat.postMessage").map(([, b]) => [b.channel, b.thread_ts])).toEqual([["C1", "400.1"]]);
    // No thread to fall back on: missed, so Computer owes it again.
    expect(await slackOf(org).billing({ kind: "warning", reason: "trial_days", since: null })).toBe("missed");
    // A reason this gateway does not word: nothing.
    expect(await slackOf(org).billing({ ...warning, reason: "something_new" })).toBe("known");
  });

  it("says in the thread, once, that its messages are held, and nothing where there is no thread or no token", async () => {
    const org = "org_held_notice";
    await thread(org, "cs_held1", "600.1");
    const calls = await recordSlack(org);
    await slackOf(org).held("cs_held1");
    expect(await calls()).toEqual([]);
    await linked(org);
    await calls();
    await slackOf(org).held("cs_api");
    await slackOf(org).held("cs_held1");
    await slackOf(org).held("cs_held1");
    const posted = (await calls()).filter(([method]) => method === "chat.postMessage");
    expect(posted).toEqual([["chat.postMessage", expect.objectContaining({ channel: "C1", thread_ts: "600.1", text: expect.stringContaining("start a new thread") })]]);
  });

  it("a refused turn for credits takes the status and 👀 off, and leaves the paywall to `billing`", async () => {
    const org = "org_refused_credits";
    await linked(org);
    const calls = await recordSlack(org);
    await slackOf(org).notify({ kind: "refused", threadKey: "T1:C1:500.1", person: "slack:T1:U1", code: "insufficient_credits" });
    expect((await calls()).map(([m]) => m)).toEqual(["agents.sessions.setStatus"]);
  });
});

describe("the edge's Slack routes", () => {
  async function signed(body: string, secret: string): Promise<Request> {
    const ts = String(Math.floor(Date.now() / 1000));
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${ts}:${body}`)));
    const signature = `v0=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
    return new Request("https://edge.test/v1/webhooks/computer/slack/events", { method: "POST", body, headers: { "x-slack-request-timestamp": ts, "x-slack-signature": signature } });
  }

  it("verifies an event's signature and accepts it in the workspace's organization", async () => {
    const org = "org_edge";
    await linked(org);
    await slackOf("slack-team:T1").claimTeam("T1", org);
    const routeEnv = { ...bindings, SLACK_COMPUTER_SIGNING_SECRET: "shh" } as unknown as SlackRouteEnv;
    const e = message({ text: "from the edge", ts: "900.1" });

    const forged = await routeSlackPublic(await signed(JSON.stringify(e.body), "wrong"), routeEnv, createExecutionContext());
    expect(forged?.status).toBe(401);

    const context = createExecutionContext();
    const response = await routeSlackPublic(await signed(JSON.stringify(e.body), "shh"), routeEnv, context);
    expect(response?.status).toBe(200);
    await waitOnExecutionContext(context);
    await settled(org);
    const sid = await sessionIdFor("T1:C1:900.1");
    expect((await callsOf(logOf(sid))).map((c) => (c.args[1] as { id: string }).id)).toEqual([await turnIdFor("T1:C1:900.1", "900.1")]);
  });

  it("handles an un-imported organization's first Slack event, not drops it", async () => {
    // The workspace is claimed only in Computer's old router; its Slack state is still Computer's.
    const org = "org_lazy";
    // The test above's organization unlinks: the edge still remembers its link, which the actor answers `unlinked`.
    await slackOf("slack-team:T1").releaseTeam("org_edge");
    await inSlack("org_edge", (exec) => exec("DELETE FROM settings WHERE key IN ('slackTeamId', 'slackBotToken')"));
    const token = await seal("xoxb-test", bindings.BLUE_CHANNEL_ENCRYPTION_KEY, "slack-bot-token", `${org}\0T1`);
    await computerOf(org).set({ carry: { settings: { slackTeamId: "T1", slackBotUserId: "UBOT", slackBotToken: token }, people: [], links: [] } });
    await computerOf("computer-slack-team:T1").set({ teamAccount: org });
    const routeEnv = { ...bindings, SLACK_COMPUTER_SIGNING_SECRET: "shh" } as unknown as SlackRouteEnv;
    const e = message({ text: "first touch", ts: "910.1" });

    const context = createExecutionContext();
    expect((await routeSlackPublic(await signed(JSON.stringify(e.body), "shh"), routeEnv, context))?.status).toBe(200);
    await waitOnExecutionContext(context);
    await settled(org);
    const key = "T1:C1:910.1";
    expect((await callsOf(logOf(await sessionIdFor(key)))).map((c) => (c.args[1] as { id: string }).id)).toEqual([await turnIdFor(key, "910.1")]);
    // Imported once, and the workspace now routes through the Slack actor's router.
    expect(await slackOf("slack-team:T1").teamOrg()).toBe(org);
    expect(await unlinkFromDashboard(org)).toBe(204);
    await computerOf("computer-slack-team:T1").set({ teamAccount: "" });
  });

  const configuredEnv = {
    ...bindings,
    SLACK_COMPUTER_SIGNING_SECRET: "shh",
    SLACK_COMPUTER_CLIENT_ID: "id",
    SLACK_COMPUTER_CLIENT_SECRET: "secret",
    SLACK_COMPUTER_SCOPES: "chat:write",
  } as unknown as SlackRouteEnv;

  /** The dashboard's unlink, as a member of `org`: its status. */
  async function unlinkFromDashboard(org: string): Promise<number | undefined> {
    const member = { org, subject: "usr_admin", kind: "member" as const, via: "dashboard" as const, scopes: [], audiences: ["org"], admin: true, credential: { id: "k", expiresAt: null } };
    return (await routeSlackDashboard(new Request("https://edge.test/v1/computer/slack", { method: "DELETE" }), configuredEnv, async () => member as never))?.status;
  }

  /** An event through the edge, for team TC; waits for what the edge does after answering Slack. */
  async function deliver(ts: string): Promise<void> {
    const e = message({ text: "cached", ts, team: "TC" });
    const context = createExecutionContext();
    expect((await routeSlackPublic(await signed(JSON.stringify(e.body), "shh"), configuredEnv, context))?.status).toBe(200);
    await waitOnExecutionContext(context);
  }
  /** The message that finds its link stale. Slack's time for it is now: a message years old is no wait the telemetry takes. */
  const third = `${Math.floor(Date.now() / 1000)}.300000`;
  const received = (org: string) => inSlack(org, (exec) => exec("SELECT message_key FROM slack_messages ORDER BY message_key").map((r) => r.message_key));

  it("remembers a workspace's organization (no router call for the next event) and recovers from a stale link at once", async () => {
    const [a, b] = ["org_cache_a", "org_cache_b"];
    await linked(a, "TC");
    await linked(b, "TC");
    await slackOf("slack-team:TC").claimTeam("TC", a);
    await deliver("1200.1");
    expect(await received(a)).toEqual(["C1:1200.1"]);

    // The router moves behind the edge's back: the next event still goes where the edge remembered.
    await slackOf("slack-team:TC").releaseTeam(a);
    await slackOf("slack-team:TC").claimTeam("TC", b);
    await deliver("1200.2");
    expect(await received(a)).toEqual(["C1:1200.1", "C1:1200.2"]);
    expect(await received(b)).toEqual([]);

    // `a` is no longer linked to TC: it answers `unlinked`, and the edge asks the router again.
    await inSlack(a, (exec) => exec("DELETE FROM settings WHERE key IN ('slackTeamId', 'slackBotToken')"));
    const posted = await telemetry(b);
    await deliver(third);
    expect(await received(a)).toEqual(["C1:1200.1", "C1:1200.2"]);
    expect(await received(b)).toEqual([`C1:${third}`]);
    // The acknowledgement says the lookup that found `b`, the router's, not the remembered one that led to `a`.
    let way: Record<string, any> | undefined;
    for (let i = 0; i < 300 && !way; i++) {
      const found = posted.find((p) => p.event_name === "ack.done" && p.dispatch_id && JSON.parse(p.data).slack_sent_at === Math.round(Number(third) * 1000));
      if (found) way = JSON.parse(found.data);
      else await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(way!.lookup).toBe("router");
    expect(way!.looked_up_at).toBeGreaterThanOrEqual(way!.received_at);
  });

  it("carries the edge's times and the lookup's layer to the acknowledgement", async () => {
    const org = "org_cache_stamps";
    await linked(org, "TS");
    await slackOf("slack-team:TS").claimTeam("TS", org);
    const posted = await telemetry(org);
    const lookups: string[] = [];
    // Slack's time for each is now: a message years old is no wait the telemetry takes.
    for (const n of [1, 2]) {
      const before = Date.now();
      const ts = `${Math.floor(before / 1000)}.${n}00000`;
      const e = message({ text: "stamped", ts, team: "TS" });
      const context = createExecutionContext();
      expect((await routeSlackPublic(await signed(JSON.stringify(e.body), "shh"), configuredEnv, context))?.status).toBe(200);
      await waitOnExecutionContext(context);
      let data: Record<string, any> | undefined;
      for (let i = 0; i < 300 && !data; i++) {
        const found = posted.find((p) => p.event_name === "ack.done" && JSON.parse(p.data).slack_sent_at === Math.round(Number(ts) * 1000) && p.dispatch_id);
        if (found) data = JSON.parse(found.data);
        else await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(data!.received_at).toBeGreaterThanOrEqual(before);
      expect(data!.looked_up_at).toBeGreaterThanOrEqual(data!.received_at);
      expect(data!.entered_at).toBeGreaterThanOrEqual(before);
      lookups.push(data!.lookup);
    }
    // The first asked the router; the next was answered from this isolate's memory.
    expect(lookups).toEqual(["router", "memory"]);
    await slackOf("slack-team:TS").releaseTeam(org);
  });

  it("forgets a workspace the dashboard unlinks, and never remembers an unlinked one", async () => {
    const [b, c] = ["org_cache_b", "org_cache_c"];
    expect(await unlinkFromDashboard(b)).toBe(204);
    expect(await slackOf("slack-team:TC").teamOrg()).toBeNull();
    await deliver("1210.1");
    expect(await received(b)).toEqual([`C1:${third}`]);

    // Linked again elsewhere: the very next event goes there (no answer for TC was remembered).
    await linked(c, "TC");
    await slackOf("slack-team:TC").claimTeam("TC", c);
    await deliver("1210.2");
    expect(await received(c)).toEqual(["C1:1210.2"]);
    await slackOf("slack-team:TC").releaseTeam(c);
  });
  describe("slack.delivery: one result per request Slack sends", () => {
    const tbEnv = { ...configuredEnv, TINYBIRD_API_URL: "https://tb.test", TINYBIRD_APPEND_TOKEN: "p.append" } as unknown as SlackRouteEnv;
    let posted: Record<string, any>[] = [];
    const real = globalThis.fetch;
    beforeEach(() => {
      posted = [];
      forgetUntrusted();
      vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).startsWith("https://tb.test/")) {
          for (const line of String(init?.body).split("\n")) posted.push(JSON.parse(line));
          return new Response(null, { status: 202 });
        }
        return real(input, init);
      }) as typeof fetch);
    });
    afterEach(() => vi.unstubAllGlobals());

    /** The deliveries sent so far, once `count` of them are. */
    async function deliveries(count: number): Promise<Record<string, any>[]> {
      for (let i = 0; i < 300; i++) {
        const found = posted.filter((e) => e.event_name === "slack.delivery");
        if (found.length >= count) return found.map((e) => ({ ...e, data: JSON.parse(e.data) }));
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`fewer than ${count} slack.delivery sent; got ${JSON.stringify(posted.map((e) => e.event_name))}`);
    }
    const route = async (request: Request, routeEnv = tbEnv) => {
      const context = createExecutionContext();
      const response = await routeSlackPublic(request, routeEnv, context);
      await waitOnExecutionContext(context);
      return response!;
    };
    const withHeaders = (request: Request, headers: Record<string, string>) => {
      const h = new Headers(request.headers);
      for (const [k, v] of Object.entries(headers)) h.set(k, v);
      return new Request(request, { headers: h });
    };

    it("keeps nothing of an unverified request but the reason, at most once in ten seconds", async () => {
      const forged = withHeaders(await signed(JSON.stringify(message({ text: "forged", ts: "1302.1", team: "TD" }).body), "wrong"), { "x-slack-retry-num": "3" });
      expect((await route(forged)).status).toBe(401);
      expect((await route(await signed("{}", "wrong"))).status).toBe(401);
      expect((await route(await signed("{}", "shh"), { ...tbEnv, SLACK_COMPUTER_SIGNING_SECRET: "" } as unknown as SlackRouteEnv)).status).toBe(503);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const ds = await deliveries(1);
      expect(ds).toHaveLength(1);
      expect(ds[0]!.data).toEqual({ route: "events", result: "rejected", reason: "invalid_signature" });
      expect(ds[0]).not.toHaveProperty("surface_workspace_id");
      expect(ds[0]).not.toHaveProperty("org_id");
    });

    /** tbEnv, but the organization's actor first throws these errors from `accept`, before the real call. */
    const flaky = (org: string, errors: object[]) => {
      const namespace = tbEnv.SLACK as unknown as DurableObjectNamespace;
      return {
        ...tbEnv,
        SLACK: new Proxy(namespace, {
          get: (target, key) => {
            if (key !== "getByName") return Reflect.get(target, key).bind?.(target) ?? Reflect.get(target, key);
            return (name: string) => {
              const real = target.getByName(name) as unknown as Record<string, unknown>;
              if (name !== org) return real;
              return new Proxy(real, { get: (t, k) => (k === "accept" ? (...args: unknown[]) => (errors.length ? Promise.reject(Object.assign(new Error("Network connection lost."), errors.shift())) : (t.accept as (...a: unknown[]) => unknown)(...args)) : Reflect.get(t, k)) });
            };
          },
        }),
      } as unknown as SlackRouteEnv;
    };

    it("accepts an event again after a retryable failure, counting both tries, and runs it once", async () => {
      const org = "org_flaky";
      await linked(org, "TF");
      await slackOf("slack-team:TF").claimTeam("TF", org);
      const e = message({ text: "lost once", ts: "1304.1", team: "TF" });
      await route(await signed(JSON.stringify(e.body), "shh"), flaky(org, [{ retryable: true }]));
      const [d] = await deliveries(1);
      expect(d).toMatchObject({ org_id: org, outcome: "completed" });
      expect(d!.data).toMatchObject({ route: "events", result: "accepted", tries: 2 });
      expect(await received(org)).toEqual(["C1:1304.1"]);
      await settled(org);
      await slackOf("slack-team:TF").releaseTeam(org);
    });

    it("gives up on an accept that is not retryable, is overloaded, or keeps failing, and counts the tries", async () => {
      const org = "org_flaky2";
      await linked(org, "TG");
      await slackOf("slack-team:TG").claimTeam("TG", org);
      const cases: [object[], number][] = [[[{}], 1], [[{ retryable: true, overloaded: true }], 1], [[{ retryable: true }, { retryable: true }, { retryable: true }], 3]];
      for (const [i, [errors, tries]] of cases.entries()) {
        posted = [];
        await route(await signed(JSON.stringify(message({ text: "lost", ts: `1305.${i}`, team: "TG" }).body), "shh"), flaky(org, errors));
        const [d] = await deliveries(1);
        expect(d).toMatchObject({ org_id: org, outcome: "failed" });
        expect(d!.data).toMatchObject({ route: "events", result: "failed", tries, error: "Network connection lost." });
      }
      expect(await received(org)).toEqual([]);
      await slackOf("slack-team:TG").releaseTeam(org);
    });
  });

});

describe("the Slack actor: Computer's interactions and people who leave", () => {
  async function until<T>(fn: () => Promise<T | undefined>): Promise<T> {
    for (let i = 0; i < 100; i++) {
      const v = await fn();
      if (v !== undefined) return v;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("timed out");
  }

  it("forgets a person who left the workspace and has Computer drop their subscriptions, once", async () => {
    const org = "org_left";
    await linked(org);
    await inSlack(org, (exec) => exec("INSERT INTO people (slack_user_id, dir, git_name, git_email, updated_at) VALUES ('U5', 'u5', 'U5', 'u5@x', 0)"));
    const left = { kind: "event" as const, id: "EvLeft", body: { type: "event_callback", event_id: "EvLeft", team_id: "T1", event: { type: "team_leave", user: { id: "U5" } } } };
    await slackOf(org).accept(left);
    await slackOf(org).accept(left);
    const calls = await until(async () => {
      const c = (await callsOf(computerOf(org))).filter((x) => x.method === "memberLeft");
      return c.length ? c : undefined;
    });
    expect(calls).toEqual([{ method: "memberLeft", args: ["U5"] }]);
    expect(await inSlack(org, (exec) => exec("SELECT * FROM people WHERE slack_user_id = 'U5'"))).toEqual([]);
  });

  it("hands modals and the secret, connection, variable and subscription buttons to Computer as the presser", async () => {
    const org = "org_modal";
    await linked(org);
    const key = "T1:C1:950.1";
    const sid = await sessionIdFor(key);
    await slackOf(org).accept(message({ text: "hi", ts: "950.1" }));
    await settled(org);
    const base = { team: { id: "T1" }, user: { id: "U1" }, channel: { id: "C1" }, trigger_id: "tr1" };

    const errors = await slackOf(org).interact("i1", { ...base, type: "view_submission", view: { callback_id: "secret", state: { values: {} } } });
    expect(errors).toEqual({ errors: { value: "Enter a value" } });
    await slackOf(org).interact("i2", { ...base, type: "block_actions", actions: [{ action_id: "s:abc" }] });
    await slackOf(org).interact("i3", { ...base, type: "block_actions", actions: [{ action_id: "cx:connect" }] });
    await slackOf(org).interact("i4", { ...base, type: "block_actions", actions: [{ action_id: `v:${key}`, value: "X=1" }] });
    // A variable's button for a session that is gone: answered here, Computer not asked.
    await slackOf(org).interact("i5", { ...base, type: "block_actions", response_url: "https://hooks.slack.com/r", actions: [{ action_id: "v:T1:C1:1.1" }] });

    const handed = (await callsOf(computerOf(org))).filter((c) => c.method === "interaction");
    expect(handed.map((c) => (c.args[1] as { interaction: { actions?: { action_id: string }[]; type: string } }).interaction.actions?.[0]?.action_id ?? "view")).toEqual(["view", "s:abc", "cx:connect", `v:${key}`]);
    expect(handed[0]!.args[0]).toMatchObject({ org, subject: "slack:T1:U1", kind: "member", via: "slack" });
    expect(handed[3]!.args[1]).toMatchObject({ sessionId: sid });
    expect(handed[1]!.args[1]).not.toHaveProperty("sessionId");
  });

  it("returns a modal's errors to Slack from the edge", async () => {
    const org = "org_modal_edge";
    await linked(org);
    await slackOf("slack-team:T1").releaseTeam("org_edge"); // the edge test's link
    await slackOf("slack-team:T1").claimTeam("T1", org);
    const payload = { team: { id: "T1" }, user: { id: "U1" }, type: "view_submission", view: { callback_id: "secret", state: { values: {} } } };
    const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
    const ts = String(Math.floor(Date.now() / 1000));
    const k = await crypto.subtle.importKey("raw", new TextEncoder().encode("shh"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`v0:${ts}:${body}`)));
    const request = new Request("https://edge.test/v1/webhooks/computer/slack/interactivity", {
      method: "POST",
      body,
      headers: { "x-slack-request-timestamp": ts, "x-slack-signature": `v0=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}` },
    });
    const response = await routeSlackPublic(request, { ...bindings, SLACK_COMPUTER_SIGNING_SECRET: "shh" } as unknown as SlackRouteEnv, createExecutionContext());
    expect(response?.status).toBe(200);
    expect(await response!.json()).toEqual({ response_action: "errors", errors: { value: "Enter a value" } });
  });

});

/** The catalog events the object sends to Tinybird, switched on for this object only (the test env has no Tinybird settings). */
async function telemetry(org: string): Promise<Record<string, any>[]> {
  const posted: Record<string, any>[] = [];
  await runInDurableObject(slackOf(org), (instance) => {
    const o = instance as unknown as SlackDurableObject & { env: Record<string, unknown> };
    o.env = { ...o.env, TINYBIRD_API_URL: "https://tb.test", TINYBIRD_APPEND_TOKEN: "p.append" };
    o.telemetryFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      for (const line of String(init?.body).split("\n")) posted.push(JSON.parse(line));
      return new Response(null, { status: 202 });
    }) as typeof fetch;
  });
  return posted;
}

async function sent(posted: Record<string, any>[], event: string): Promise<Record<string, any>> {
  for (let i = 0; i < 300; i++) {
    const found = posted.find((e) => e.event_name === event);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`no ${event} sent; got ${JSON.stringify(posted.map((e) => e.event_name))}`);
}

describe("the Slack actor: alert events and Slack's rate limit", () => {
  it("sends queue.failed (K7) and owed.dead when a message runs out of tries", async () => {
    const org = "org_dead_event";
    await linked(org);
    const posted = await telemetry(org);
    const sid = await sessionIdFor("T1:C1:970.1");
    await logOf(sid).set({ failures: 100 });
    await slackOf(org).accept(message({ text: "never", ts: "970.1" }));
    // Past its schedule's last try: the next failure dead-lists it.
    for (let i = 0; i < 100 && !(await inSlack(org, (exec) => exec("SELECT tries FROM _owed WHERE call = 'process' AND tries > 0"))).length; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    await inSlack(org, (exec) => {
      exec("UPDATE _owed SET tries = 4, at = 0 WHERE call = 'process'");
      exec("UPDATE _alarm SET at = 0 WHERE purpose = 'owed'");
    });
    await runDurableObjectAlarm(slackOf(org));
    await settled(org);
    expect(await inSlack(org, (exec) => exec("SELECT grp, call, tries FROM _dead"))).toEqual([{ grp: "thread:C1:970.1", call: "process", tries: 5 }]);
    expect(await sent(posted, "queue.failed")).toMatchObject({ session_key: sid, outcome: "failed", org_id: org });
    expect(await sent(posted, "message.handled")).toMatchObject({ outcome: "failed", org_id: org });
    expect(JSON.parse((await sent(posted, "message.handled")).data)).toEqual({ result: "failed", reason: "gave_up", addressed: "mention", surface_event_id: expect.stringMatching(/^Ev/) });
    const dead = await sent(posted, "owed.dead");
    expect(JSON.parse(dead.data)).toMatchObject({ group: "thread:C1:970.1", call: "process", tries: 5 });
  });

  it("says on ack.done when the edge had the message and how its way in went, on each one's own clock", async () => {
    const org = "org_ack_way_in";
    await linked(org);
    const posted = await telemetry(org);
    const ack = async (ts: string) => {
      for (let i = 0; i < 300; i++) {
        const found = posted.find((e) => e.event_name === "ack.done" && e.dispatch_id && JSON.parse(e.data).slack_sent_at === Math.round(Number(ts) * 1000));
        if (found) return JSON.parse(found.data) as Record<string, any>;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`no ack.done for ${ts}`);
    };
    const before = Date.now();
    // Slack's time for each is now: a message years old is no wait the telemetry takes.
    const at = (n: number) => `${Math.floor(before / 1000)}.${n}00000`;
    const [one, two, three] = [at(1), at(2), at(3)];
    await slackOf(org).accept({ ...message({ text: "one", ts: one }), edge: { receivedAt: 1_600_500, lookedUpAt: 1_600_520, lookup: "colo" as const } });
    const first = await ack(one);
    // The edge's two times as it sent them; the actor's own are its clock's, in order.
    expect(first).toMatchObject({ received_at: 1_600_500, looked_up_at: 1_600_520, lookup: "colo" });
    expect(first.constructed_at).toBeGreaterThan(1_700_000_000_000);
    expect(first.entered_at).toBeGreaterThanOrEqual(before);
    expect(first.ready_at).toBeGreaterThanOrEqual(first.entered_at);
    expect(first.requested_at).toBeGreaterThanOrEqual(first.ready_at);

    // An edge that sends none (an older deploy), or something else: received when the actor had it, and no edge times.
    await slackOf(org).accept(message({ text: "two", ts: two }));
    const second = await ack(two);
    expect(second.received_at).toBe(second.ready_at);
    expect(second).not.toHaveProperty("looked_up_at");
    expect(second).not.toHaveProperty("lookup");
    expect(second.constructed_at).toBe(first.constructed_at);
    await slackOf(org).accept({ ...message({ text: "three", ts: three }), edge: { receivedAt: "soon", lookedUpAt: 1, lookup: "colo" } } as never);
    expect((await ack(three)).received_at).toBeGreaterThanOrEqual(before);
  });

  it("sends message.handled once per message: what became of it and how it was addressed, never who or where", async () => {
    const org = "org_handled";
    await linked(org);
    const posted = await telemetry(org);
    await logOf(await sessionIdFor("T1:C1:1500.4")).set({ answer: { ok: false, code: "inbox_full" } });
    const mention = message({ text: "hi", ts: "1500.1", id: "EvH1" });
    await slackOf(org).accept(mention);
    // Slack's `message` twin of that mention, under another event id.
    await slackOf(org).accept({ ...mention, id: "EvH1m", body: { ...mention.body, event_id: "EvH1m", event: { ...mention.body.event, type: "message" } } });
    await settled(org);
    await slackOf(org).accept(message({ text: "and more", ts: "1500.2", thread: "1500.1", mention: false, id: "EvH2" }));
    await slackOf(org).accept(message({ text: "chatter", ts: "1500.3", mention: false, id: "EvH3" }));
    await slackOf(org).accept(message({ text: "full", ts: "1500.4", id: "EvH4" }));
    await slackOf(org).accept(message({ text: "guest", ts: "1500.5", user: "UGUEST9", id: "EvH5" }));
    const dm = message({ text: "hello", ts: "1500.6", channel: "D9", mention: false, id: "EvH6" });
    dm.body.event.channel_type = "im";
    await slackOf(org).accept(dm);
    await slackOf(org).accept(message({ text: "!link abc", ts: "1500.7", id: "EvH7" }));
    await settled(org);
    let handled: Record<string, any>[] = [];
    for (let i = 0; i < 300 && handled.length < 8; i++) {
      handled = posted.filter((e) => e.event_name === "message.handled");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const by = Object.fromEntries(handled.map((e) => [JSON.parse(e.data).surface_event_id, { ...JSON.parse(e.data), session_key: e.session_key }]));
    expect(by).toEqual({
      EvH1: { result: "turn", addressed: "mention", surface_event_id: "EvH1", session_key: await sessionIdFor("T1:C1:1500.1") },
      EvH1m: { result: "ignored", reason: "duplicate", addressed: "mention", surface_event_id: "EvH1m" },
      EvH2: { result: "turn", addressed: "thread", surface_event_id: "EvH2", session_key: await sessionIdFor("T1:C1:1500.1") },
      EvH3: { result: "ignored", reason: "not_addressed", addressed: "none", surface_event_id: "EvH3" },
      EvH4: { result: "refused", reason: "inbox_full", addressed: "mention", surface_event_id: "EvH4" },
      EvH5: { result: "refused", reason: "not_member", addressed: "mention", surface_event_id: "EvH5" },
      EvH6: { result: "turn", addressed: "dm", surface_event_id: "EvH6", session_key: await sessionIdFor("T1:D9:1500.6") },
      EvH7: { result: "command", reason: "link", addressed: "mention", surface_event_id: "EvH7" },
    });
    expect(handled).toHaveLength(8);
    // Never the text, the channel or the person.
    for (const e of handled) expect(Object.keys(JSON.parse(e.data)).sort()).toEqual(expect.arrayContaining(["addressed", "result", "surface_event_id"]));
    expect(JSON.stringify(handled.map((e) => e.data))).not.toMatch(/U1|UGUEST9|C1|D9|chatter|guest/);
  });

  it("retries a rate-limited notice after Slack's Retry-After, and dead-lists it past its schedule", async () => {
    const org = "org_ratelimit";
    await linked(org);
    const posted = await telemetry(org);
    const key = "T1:CRATE1:980.1";
    const before = Date.now();
    await slackOf(org).notify({ kind: "refused", threadKey: key, person: "slack:T1:U1", code: "computer_unavailable" });
    // Owed in the thread's order, not dropped: the post waits at least Retry-After (7 s) beyond the 5 s step.
    const rows = await inSlack(org, (exec) => exec("SELECT grp, call, tries, at, body FROM _owed WHERE grp = ? ORDER BY n", `post:${key}`));
    expect(rows.map((r) => [r.call, JSON.parse(r.body as string).method])).toEqual([
      ["post", "chat.postMessage"],
      ["post", "agents.sessions.setStatus"],
    ]);
    expect(rows[0]).toMatchObject({ tries: 1 });
    expect(rows[0]!.at as number).toBeGreaterThanOrEqual(before + 7_000);
    expect(rows[1]).toMatchObject({ tries: 0 });

    // Still limited at its last try: the dead list, and owed.dead to alert on.
    await inSlack(org, (exec) => {
      exec("UPDATE _owed SET tries = 6, at = 0 WHERE grp = ? AND tries = 1", `post:${key}`);
      exec("UPDATE _alarm SET at = 0 WHERE purpose = 'owed'");
    });
    await runDurableObjectAlarm(slackOf(org));
    expect(await inSlack(org, (exec) => exec("SELECT grp, call, tries, last_error FROM _dead"))).toEqual([{ grp: `post:${key}`, call: "post", tries: 7, last_error: expect.stringContaining("http_429") }]);
    expect(JSON.parse((await sent(posted, "owed.dead")).data)).toMatchObject({ group: `post:${key}`, call: "post" });
  });
});


describe("a session's thread writer (design 029, S6)", () => {
  const writers = bindings as unknown as ActorEnv;
  const writerOf = (id: string) => bindings.THREAD_WRITERS.get(bindings.THREAD_WRITERS.idFromString(id));
  const claim = (org: string, key: string, session: string) => {
    const [team, channel, ts] = key.split(":") as [string, string, string];
    return claimThreadWriter(writers, slackOf(org) as never, { team, channel, ts }, session, () => {});
  };
  const [team, channel] = ["T1", "C1"];
  /** Thread `ts` of a linked organization, held by `session`. */
  const thread = async (org: string, ts: string, session: string) => {
    await linked(org);
    await inSlack(org, (exec) => exec("INSERT INTO thread (key, session_id) VALUES (?, ?)", `${team}:${channel}:${ts}`, session));
    return `${team}:${channel}:${ts}`;
  };

  it("is the first one claimed, for every claim after it, also of two at once", async () => {
    const key = await thread("org_claim", "1.1", "cs_a");
    const [one, two] = await Promise.all([claim("org_claim", key, "cs_a"), claim("org_claim", key, "cs_a")]);
    expect(one).toMatch(/^[0-9a-f]{64}$/);
    expect(two).toBe(one);
    expect(await claim("org_claim", key, "cs_a")).toBe(one);
  });

  it("is not given to a session that does not hold the thread, which then has no writer to open or erase", async () => {
    const key = await thread("org_loser", "2.1", "cs_winner");
    const [lost, won] = await Promise.all([claim("org_loser", key, "cs_loser"), claim("org_loser", key, "cs_winner")]);
    expect(lost).toBeNull();
    expect(won).not.toBeNull();
    expect(await inSlack("org_loser", (exec) => exec("SELECT session_id, id FROM writer"))).toEqual([{ session_id: "cs_winner", id: won }]);
  });

  it("is asked for again while the thread is not recorded yet: a turn from the app, as a message still starts the session", async () => {
    await linked("org_early_claim");
    await expect(claim("org_early_claim", "T1:C1:2.9", "cs_a")).rejects.toThrow("no session has the thread yet");
    const key = await thread("org_early_claim", "2.9", "cs_a");
    expect(await claim("org_early_claim", key, "cs_a")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is never one that was another session's", async () => {
    const key = await thread("org_twice", "3.1", "cs_a");
    const id = (await claim("org_twice", key, "cs_a"))!;
    await inSlack("org_twice", (exec) => exec("INSERT INTO thread (key, session_id) VALUES ('T1:C1:3.2', 'cs_b')"));
    await expect((async () => slackOf("org_twice").threadWriter("T1:C1:3.2", "cs_b", id))()).rejects.toThrow("another session's");
    expect(await claim("org_twice", "T1:C1:3.2", "cs_b")).not.toBe(id);
  });

  it("is a bot's own in a thread the main app has, and in one another bot has; a bot's direct message has one", async () => {
    const org = "org_bot_claim";
    const main = await claim(org, await thread(org, "6.1", "cs_main"), "cs_main");
    const at = (bot: string, ts: string | null, session: string) => claimThreadWriter(writers, slackOf(org) as never, { team, channel, ts, bot }, session, () => {});
    const holder = (bot: string, ts: string | null) => conversationId(bot, `slack:${team}:${channel}${ts ? `:${ts}` : ""}`);
    const ids = [main];
    for (const [bot, ts] of [["bot_a", "6.1"], ["bot_b", "6.1"], ["bot_a", null]] as const) {
      const id = await at(bot, ts, holder(bot, ts));
      expect(id).toMatch(/^[0-9a-f]{64}$/);
      expect(await at(bot, ts, holder(bot, ts))).toBe(id);
      ids.push(id);
    }
    expect(new Set(ids).size).toBe(4);
    // Neither the thread's own session, nor another bot's conversation in it, is given a bot's writer.
    expect(await at("bot_a", "6.1", "cs_main")).toBeNull();
    expect(await at("bot_a", "6.1", holder("bot_b", "6.1"))).toBeNull();
    expect(await claim(org, `${team}:${channel}:6.1`, holder("bot_a", "6.1"))).toBeNull();
  });

  it("stores nothing until it is opened", async () => {
    const key = await thread("org_empty", "4.1", "cs_a");
    const id = (await claim("org_empty", key, "cs_a"))!;
    await writerOf(id).city();
    const tables = () => runInDurableObject(writerOf(id), (_o, state) => state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\'").toArray());
    expect(await tables()).toEqual([]);
    // Nor do the feed's calls make its tables: said of an object nothing was opened on, they end.
    await writerOf(id).events({ session: "cs_a", epoch: 1, events: [] });
    await writerOf(id).deltas({ session: "cs_a", epoch: 1, deltas: [] });
    await writerOf(id).committed({ session: "cs_a", epoch: 1, seq: 3 });
    expect(await tables()).toEqual([]);
    expect(await writerOf(id).state()).toBeNull();
  });

  it("is fed for its own session alone, and for none once that one is deleted", async () => {
    const key = await thread("org_fed", "5.1", "cs_a");
    const id = (await claim("org_fed", key, "cs_a"))!;
    const open = (session: string) => ({ org: "org_fed", machine: "m_1", session, surface: { id: "sf_1", thread: { team, channel, ts: "5.1" } }, epoch: 1, dispatched: 1, head: 4, seq: 4, about: { facts: { cwd: "/w", key: "C1-5.1", mode: "default" }, title: "A thread", starter: "U1" } });
    const rows = () => runInDurableObject(writerOf(id), (_o, state) => ({
      thread: state.storage.sql.exec("SELECT session, opened_seq FROM thread").toArray(),
      alarms: state.storage.sql.exec("SELECT purpose FROM _alarm").toArray(),
    }));
    await writerOf(id).open(open("cs_a") as never);
    expect(await rows()).toEqual({ thread: [{ session: "cs_a", opened_seq: 4 }], alarms: [{ purpose: "reread" }] });
    // Another session's turn: refused before the fold, the mark and the alarm.
    await runInDurableObject(writerOf(id), (_o, state) => void state.storage.sql.exec("DELETE FROM _alarm"));
    await writerOf(id).open({ ...open("cs_b"), seq: 9 } as never);
    expect(await rows()).toEqual({ thread: [{ session: "cs_a", opened_seq: 4 }], alarms: [] });
    // Deleted: its own session's `open` and feed calls end too, and nothing is armed.
    await writerOf(id).erase();
    await writerOf(id).open(open("cs_a") as never);
    await writerOf(id).events({ session: "cs_a", epoch: 1, events: [] });
    await writerOf(id).committed({ session: "cs_a", epoch: 1, seq: 9 });
    expect(await rows()).toEqual({ thread: [], alarms: [] });
    expect(await writerOf(id).state()).toBeNull();
  });

  const [slackSeam, writerSeam] = [
    <T>(org: string, fn: (o: { sendOwed(call: string, body: unknown): Promise<void>; origin(...a: unknown[]): unknown }) => T) => runInDurableObject(slackOf(org), (o) => fn(o as never)),
    <T>(id: string, fn: (exec: Exec, o: { to(state: { org: string; thread: object }): { slack: { call: unknown } } }) => T | Promise<T>) =>
      runInDurableObject(writerOf(id), (o, state) => fn((q, ...p) => state.storage.sql.exec(q, ...(p as never[])).toArray() as Record<string, unknown>[], o as never)),
  ];
  const opened = (org: string, key: string, session: string) => {
    const [t, c, ts] = key.split(":") as [string, string, string];
    return { org, machine: "m_1", session, epoch: 1, dispatched: 1, head: 0, about: { facts: { key: "C1", mode: "default" }, title: "A thread", starter: "U1" }, surface: { id: "sf_1", thread: { team: t, channel: c, ts } } };
  };
  /** The session's writer, holding the thread as after the handoff (S7). `posts`: the texts it sent to Slack. */
  async function holding(org: string, key: string, session: string, reply: (text: string) => Promise<unknown> = async () => ({ did: "done", id: "9.9" })) {
    const id = (await claim(org, key, session))!;
    await writerOf(id).open(opened(org, key, session) as never);
    const posts: string[] = [];
    await writerSeam(id, (exec, o) => {
      exec("UPDATE thread SET holder = 'platform', generation = 1");
      const [t, c, ts] = key.split(":");
      o.to({ org, thread: { team: t, channel: c, ts } }).slack.call = async (call: { method: string; args: { text?: string } }) => {
        if (call.method === "chat.postMessage") posts.push(call.args.text!);
        return reply(call.args.text ?? "");
      };
    });
    return { id, posts };
  }
  /** What is left of a writer: every row but the mark and the count of its steps, and its alarm. */
  const left = (id: string) =>
    runInDurableObject(writerOf(id), async (_o, state) => {
      const all = (q: string) => state.storage.sql.exec(q).toArray() as Record<string, unknown>[];
      const tables = all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name NOT LIKE 'sqlite%' AND name <> '_migrations'").map((t) => t.name as string);
      return { rows: tables.filter((t) => all(`SELECT * FROM "${t}"`).length > 0), alarm: await state.storage.getAlarm() };
    });
  it("asks the machine for the session's owed failure record when a turn is announced, and the turn does not wait for the answer", async () => {
    const key = await thread("org_lost", "5.1", "cs_a");
    const { id } = await holding("org_lost", key, "cs_a");
    const answer = Promise.withResolvers<undefined>();
    const asked: string[] = [];
    await runInDurableObject(writerOf(id), (o) => {
      const writer = o as unknown as { sql: Sql; record(lost: LostRecord): Promise<string | undefined> };
      writer.record = (lost) => (asked.push(lost.idempotencyKey), answer.promise);
      oweLost(writer.sql, { org: "org_lost", session: "cs_a", surface: "sf_1" }, "cs_a/one", { what: "reply" });
      // Tried while the machine was parked: the next try is an hour away.
      writer.sql.exec("UPDATE _owed SET at = ?, tries = 4", Date.now() + 3_600_000);
    });
    const owes = () => writerSeam(id, (exec) => exec("SELECT key FROM _owed").length);
    await writerOf(id).open({ ...opened("org_lost", key, "cs_a"), dispatched: 2 } as never);
    expect(asked).toEqual(["cs_a/one"]);
    expect(await owes()).toBe(1);
    await writerSeam(id, () => answer.resolve(undefined));
    await until(async () => (await owes()) === 0);
    // Nothing owed: a turn asks for nothing.
    await writerOf(id).open({ ...opened("org_lost", key, "cs_a"), dispatched: 3 } as never);
    expect(asked).toHaveLength(1);
  });

  const erased = { rows: ["retired"], alarm: null };
  const until = async (done: () => Promise<boolean>, tries = 200) => {
    for (let i = 0; i < tries; i++) {
      if (await done()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("it did not come to that");
  };
  const owedOf = (org: string, call: string) => inSlack(org, (exec) => exec("SELECT tries FROM _owed WHERE call = ?", call));
  /**
   * Everything owed is due and has been sent. Every `add` arms the object's alarm for at once, so its own alarm may be
   * under way when this one is asked for, which then finds none to run and returns before the calls are answered.
   * Waited for under a second: a try that fails here is not made again sooner (two seconds at the least), so a later
   * try cannot pass for this one.
   */
  const alarmed = async (org: string, call: string) => {
    await inSlack(org, (exec) => (exec("UPDATE _owed SET at = 0"), exec("UPDATE _alarm SET at = 0")));
    await runDurableObjectAlarm(slackOf(org));
    await until(async () => (await owedOf(org, call)).length === 0, 80);
  };
  const notice = (org: string, key: string) => slackOf(org).notify({ kind: "refused", threadKey: key, person: "slack:T1:U1", code: "computer_unavailable" });

  it("goes with its session: a turn announced late, or a claim, finds nothing, also after an eviction", async () => {
    const key = await thread("org_gone", "5.1", "cs_a");
    const { id } = await holding("org_gone", key, "cs_a");
    await slackOf("org_gone").sessionGone("cs_a");
    await until(async () => (await left(id)).rows.join() === "retired");
    expect(await left(id)).toEqual(erased);
    await Promise.all([evictDurableObject(writerOf(id)), evictDurableObject(slackOf("org_gone"))]);
    await writerOf(id).open(opened("org_gone", key, "cs_a") as never);
    expect(await writerOf(id).post({ org: "org_gone", thread: { team: "T1", channel: "C1", ts: "5.1" }, method: "chat.postMessage", args: { text: "late" }, key: "k" })).toBe("gone");
    expect(await left(id)).toEqual(erased);
    expect(await claim("org_gone", key, "cs_a")).toBeNull();
  });

  it("is claimed for no session whose deletion came before its thread was recorded", async () => {
    await linked("org_early");
    await slackOf("org_early").sessionGone("cs_a");
    const key = await thread("org_early", "6.1", "cs_a");
    expect(await claim("org_early", key, "cs_a")).toBeNull();
  });

  it("is erased again when the first answer was lost, and is as it was", async () => {
    const org = "org_ack";
    const key = await thread(org, "7.1", "cs_a");
    const { id } = await holding(org, key, "cs_a");
    await slackSeam(org, (o) => {
      const send = o.sendOwed.bind(o);
      let lost = false;
      o.sendOwed = async (call, body) => {
        await send(call, body);
        if (call === "eraseWriter" && !lost) throw ((lost = true), new Error("the answer was lost"));
      };
    });
    await slackOf(org).sessionGone("cs_a");
    await until(async () => (await owedOf(org, "eraseWriter"))[0]?.tries === 1);
    expect(await left(id)).toEqual(erased);
    await alarmed(org, "eraseWriter");
    expect(await owedOf(org, "eraseWriter")).toEqual([]);
    expect(await left(id)).toEqual(erased);
  });

  it("writes nothing when a call that was out at the deletion is answered", async () => {
    const org = "org_out";
    const key = await thread(org, "8.1", "cs_a");
    const answer = Promise.withResolvers<unknown>();
    const { id, posts } = await holding(org, key, "cs_a", () => answer.promise);
    await notice(org, key);
    await until(async () => posts.length === 1);
    await writerOf(id).erase();
    await writerSeam(id, async () => {
      answer.resolve({ did: "done", id: "9.9" });
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(await left(id)).toEqual(erased);
    expect(posts).toHaveLength(1);
  });

  it("refuses a post for another place than its own, and Slack's own object does not send it instead", async () => {
    const org = "org_misplaced";
    const calls = await recordSlack(org);
    const key = await thread(org, "9.5", "cs_a");
    const { id, posts } = await holding(org, key, "cs_a");
    const byWriter = (at: string) =>
      slackSeam(org, (o) => (o as unknown as { byWriter(post: object, writer: object): Promise<boolean> }).byWriter({ method: "chat.postMessage", body: { channel, thread_ts: at.split(":")[2], text: at } }, { id, thread: at, key: at }));
    expect(await byWriter(`${team}:${channel}:9.6`)).toBe(true);
    expect(await byWriter(key)).toBe(true);
    await until(async () => posts.length === 1);
    expect(posts).toEqual([key]);
    expect((await calls()).filter(([m]) => m === "chat.postMessage")).toEqual([]);
  });

  it("takes the platform's posts where it holds the thread; where the runner does, Slack's own object sends them", async () => {
    const org = "org_route";
    const key = await thread(org, "9.1", "cs_a");
    const calls = await recordSlack(org);
    const id = (await claim(org, key, "cs_a"))!;
    await writerOf(id).open(opened(org, key, "cs_a") as never);
    await notice(org, key);
    expect((await calls()).filter(([m]) => m === "chat.postMessage")).toHaveLength(1);

    const { posts } = await holding(org, key, "cs_a");
    // The writer takes it, and the answer is lost: asked again, it posts it no second time.
    await slackSeam(org, (o) => {
      const send = o.sendOwed.bind(o);
      let lost = false;
      o.sendOwed = async (call, body) => {
        await send(call, body);
        if (!lost) throw ((lost = true), new Error("the answer was lost"));
      };
    });
    await notice(org, key);
    expect((await owedOf(org, "post"))[0]).toEqual({ tries: 1 });
    await until(async () => posts.length === 1);
    await alarmed(org, "post");
    expect(await owedOf(org, "post")).toEqual([]);
    expect(posts).toHaveLength(1);
    expect(await calls()).toEqual([]);
  });

  it("is not passed by when the session is deleted before a post is asked for again", async () => {
    const org = "org_stale";
    const key = await thread(org, "10.1", "cs_a");
    const calls = await recordSlack(org);
    await holding(org, key, "cs_a");
    await slackSeam(org, (o) => {
      const send = o.sendOwed.bind(o);
      let away = true;
      o.sendOwed = async (call, body) => {
        if (call === "post" && away) throw ((away = false), new Error("the writer could not be reached"));
        await send(call, body);
      };
    });
    await notice(org, key);
    await slackOf(org).sessionGone("cs_a");
    await until(async () => (await owedOf(org, "eraseWriter")).length === 0);
    await alarmed(org, "post");
    expect(await owedOf(org, "post")).toEqual([]);
    expect(await calls()).toEqual([]);
  });

  it("follows the one session that has the thread, when a message and an announcement both start one", async () => {
    const org = "org_both";
    const key = `T1:C1:11.1`;
    await linked(org);
    await inSlack(org, (exec) => exec("INSERT INTO thread (key, session_id) VALUES ('T1:C1:11.0', 'cs_parent')"));
    // The announcement is recorded while the message's session is being created.
    await runInDurableObject(slackOf(org), (o, state) => {
      const seam = o as unknown as { origin(...a: unknown[]): unknown };
      const origin = seam.origin.bind(o);
      seam.origin = (...a) => (state.storage.sql.exec("INSERT OR IGNORE INTO thread (key, session_id) VALUES (?, 'cs_child')", key), origin(...a));
    });
    await slackOf(org).accept(message({ text: "hello", ts: "11.1" }));
    await settled(org, 400);
    expect((await callsOf(logOf("cs_child"))).map((c) => c.method)).toEqual(["accept"]);
    expect(await callsOf(logOf(await sessionIdFor(key)))).toEqual([]);

    // And the other way round: a person writes under the brief before it is recorded.
    await runInDurableObject(slackOf(org), (o, state) => {
      const seam = o as unknown as { slack(method: string, body: object): Promise<{ ts?: string }> };
      const slack = seam.slack.bind(o);
      seam.slack = async (method, body) => {
        const r = await slack(method, body);
        if (method === "chat.postMessage") state.storage.sql.exec("INSERT INTO thread (key, session_id) VALUES (?, 'cs_person')", `T1:C1:${r.ts}`);
        return r;
      };
    });
    const child = { sessionId: "cs_late", parent: "cs_parent", brief: "a child" };
    expect(await slackOf(org).announce(child)).toEqual({ threadKey: null });
    expect(await slackOf(org).announce(child)).toEqual({ threadKey: null });
  });
});

/**
 * Whom a message is for, where a published bot has an app of its own in Slack (design 031, 6.6). A contract between
 * apps that cannot see each other's answers: wrong, a person is answered twice, or by nobody.
 */
describe("the Slack actor: whom a message is for, with a bot's app beside it", () => {
  let began = 0;
  const at = (s: number) => `${began + s}.000100`;
  const said = (org: string, ts: string, app: string, took: boolean) => runInDurableObject(slackOf(org), (o, state) => {
    const waited = saidOf(sqlOf(state.storage), "C1", ts, app, took);
    if (waited) owed.due(sqlOf(state.storage), waited);
    return (o as unknown as { sendOwedNow(): Promise<void> }).sendOwedNow();
  });
  let orgs = 0;
  const person = (method: string, body?: Record<string, unknown>) => (method === "users.info" ? { ok: true, user: { id: body?.user ?? "U1", team_id: body?.user === "UGUEST" ? "T2" : "T1", name: "ann" } } : undefined);
  /** An organization whose bot `sp_bot` is `UBOT2` in Slack. `say`: a message as Slack sends the organization's app every one. */
  async function beside() {
    const org = `org_whom${++orgs}`;
    began = Math.floor(Date.now() / 1_000) - orgs * 500; // a thread's session goes by its key alone
    await linked(org);
    await inSlack(org, (exec) => exec("INSERT INTO bot_apps (attempt, bot, name, state, started_by, since, bot_user, bot_token) VALUES ('a1', 'sp_bot', 'Bot', 'active', 'usr_a', 0, 'UBOT2', 'sealed')"));
    const calls = await recordSlack(org, person);
    const send = (text: string, ts: string, thread?: string, more: object = {}) => {
      const m = message({ text, ts, thread, mention: false, ...more });
      if (m.body.event.channel.startsWith("D")) m.body.event.channel_type = "im";
      return slackOf(org).accept(m);
    };
    const say = async (...a: Parameters<typeof send>) => { await send(...a); await settled(org, 900); };
    /** What became turns in the thread, in order. */
    const turns = async (root: string) => (await callsOf(logOf(await sessionIdFor(`T1:C1:${root}`)))).map((c) => (c.args[1] as { body: { input: string; slack: { linked: any[] } } }).body);
    const inputs = async (root: string) => (await turns(root)).map((t) => t.input);
    return { org, calls, send, say, turns, inputs };
  }

  it("starts no turn when a bot is named in a thread it follows, and takes the thread back when named", async () => {
    const { org, calls, say, inputs } = await beside();
    await say("<@UBOT> one", at(1));
    await calls();
    await say("<@UBOT2> two", at(2), at(1));
    // Nothing is shown or kept of a message that is another's.
    expect(await calls()).toEqual([]);
    expect(await inSlack(org, (exec) => exec("SELECT ts FROM marks WHERE ts = ?", at(2)))).toEqual([]);
    expect(await inSlack(org, (exec) => exec("SELECT * FROM session_context"))).toEqual([]);
    await said(org, at(2), "sp_bot", true);
    await say("three", at(3), at(1));
    expect(await inputs(at(1))).toEqual(["one"]);
    await say("<@UBOT> four", at(4), at(1));
    await say("five", at(5), at(1));
    expect(await inputs(at(1))).toEqual(["one", "four", "five"]);
    // In a thread of its own, and in another where no bot was named, nothing changes.
    await say("<@UBOT> else", at(10));
    await say("go on", at(11), at(10));
    expect(await inputs(at(10))).toEqual(["else", "go on"]);
  });

  it("a bot that does not take it leaves the thread where it was; what follows waits for its answer, unacknowledged", async () => {
    const { org, calls, send, inputs } = await beside();
    await send("<@UBOT> one", at(1));
    await settled(org);
    await send("<@UBOT2> two", at(2), at(1));
    await calls();
    await send("three", at(3), at(1));
    expect(await calls()).toEqual([]);
    expect(await inputs(at(1))).toEqual(["one"]);
    await said(org, at(2), "sp_bot", false);
    await settled(org);
    expect(await inputs(at(1))).toEqual(["one", "three"]);
    expect((await calls()).filter(([m, b]) => m === "agents.sessions.setStatus" && b.status === "processing")).toHaveLength(1);
    // Later word that it took it after all moves what comes next, and nothing before.
    await said(org, at(2), "sp_bot", true);
    await send("three", at(3), at(1), { id: "EvAgain" });
    await send("four", at(4), at(1));
    await settled(org);
    expect(await inputs(at(1))).toEqual(["one", "three"]);
  });

  it("goes by Slack's time and the place in the text, not by which request came first", async () => {
    const { org, say, inputs } = await beside();
    await say("<@UBOT> one", at(1));
    await say("<@UBOT> later", at(6), at(1));
    await say("<@UBOT2> earlier", at(4), at(1));
    await said(org, at(4), "sp_bot", true);
    await say("after both", at(7), at(1));
    await say("between", at(5), at(1));
    expect(await inputs(at(1))).toEqual(["one", "later", "after both"]);
    // Both are named: each is spoken to, and the rightmost has what follows.
    await say("<@UBOT> and <@UBOT2> both", at(8), at(1));
    await said(org, at(8), "sp_bot", true);
    await say("for the bot", at(9), at(1));
    await say("<@UBOT2> and <@UBOT> both", at(10), at(1));
    await said(org, at(10), "sp_bot", true);
    await say("for this one", at(11), at(1));
    expect((await inputs(at(1))).slice(3)).toEqual(["and @UBOT2 both", expect.stringContaining("both"), "for this one"]);
  });

  it("a bot that never answers holds what follows for some seconds only", async () => {
    const { org, send, say, inputs } = await beside();
    await say("<@UBOT> one", at(1));
    await say("<@UBOT2> two", at(2), at(1));
    await inSlack(org, (exec) => exec("UPDATE named SET until = ? WHERE app = 'sp_bot'", Date.now() + 700));
    await send("three", at(3), at(1));
    expect(await inputs(at(1))).toEqual(["one"]);
    await settled(org, 900);
    expect(await inputs(at(1))).toEqual(["one", "three"]);
  });

  it("reads what was said to the bot when it is spoken to again, once", async () => {
    const { org, say, turns } = await beside();
    const texts = [[1, "one"], [2, "to the bot"], [3, "and more"], [4, "back"], [5, "on"]] as const;
    const calls = await recordSlack(org, (method) =>
      method === "conversations.replies" ? { ok: true, messages: texts.map(([s, text]) => ({ type: "message", user: "U1", ts: at(s), thread_ts: at(1), text })) }
      : method === "conversations.info" ? { ok: true, channel: { id: "C1", name: "general", is_channel: true, is_member: true } }
      : method === "auth.test" ? { ok: true, url: "https://acme.slack.com/", team_id: "T1" }
      : person(method));
    await say("<@UBOT> one", at(1));
    await say("<@UBOT2> to the bot", at(2), at(1));
    await said(org, at(2), "sp_bot", true);
    await say("and more", at(3), at(1));
    await calls();
    await say("<@UBOT> back", at(4), at(1));
    await say("on", at(5), at(1));
    const got = (await turns(at(1))).slice(1).map((t) => t.slack.linked);
    expect(got[0]).toMatchObject([{ ok: true, here: true }]);
    expect(got[0]![0].messages.map((m: { text: string }) => m.text)).toEqual(["to the bot", "and more"]);
    expect(got[1]).toEqual([]);
  });

  it("waits for as many bots as were named, and is still tried as often as any message", async () => {
    const { org, send, say, inputs } = await beside();
    await say("<@UBOT> one", at(1));
    for (let i = 2; i < 8; i++) await say("<@UBOT2> you", at(i), at(1));
    await send("so", at(8), at(1));
    const owes = () => inSlack(org, (exec) => exec("SELECT tries FROM _owed WHERE call = 'process'"));
    for (let i = 2; i < 7; i++) {
      await said(org, at(i), "sp_bot", false);
      expect(await owes()).toEqual([{ tries: 0 }]);
    }
    await said(org, at(7), "sp_bot", false);
    await settled(org);
    expect(await inputs(at(1))).toEqual(["one", "so"]);
  });

  it("a stop does not wait for whom a message is, and still comes after a message that is known to be this app's", async () => {
    const { org, send, say } = await beside();
    const stop = (id: string, root: string) => slackOf(org).accept({ kind: "event", id, body: { type: "event_callback", event_id: id, team_id: "T1", event: { type: "agent_session_stopped", channel: "C1", thread_ts: root, user: "U1" } } });
    const kinds = async (root: string) => (await callsOf(logOf(await sessionIdFor(`T1:C1:${root}`)))).map((c) => (c.args[1] as { kind: string }).kind);
    await say("<@UBOT> one", at(1));
    await say("<@UBOT2> two", at(2), at(1));
    await send("three", at(3), at(1));
    await stop("EvStop1", at(1));
    await vi.waitFor(async () => expect(await kinds(at(1))).toEqual(["turn", "interrupt"]));
    expect(await inSlack(org, (exec) => exec("SELECT tries FROM _owed WHERE call = 'process'"))).toEqual([{ tries: 0 }]);
    await said(org, at(2), "sp_bot", false);
    await settled(org);
    expect(await kinds(at(1))).toEqual(["turn", "interrupt", "turn"]);
    // One that is this app's is owed, and not yet run: the stop is for it.
    await say("<@UBOT> one", at(10));
    await say("<@UBOT2> two", at(11), at(10));
    await send("three", at(12), at(10));
    await send("<@UBOT> four", at(13), at(10));
    await stop("EvStop2", at(10));
    await said(org, at(11), "sp_bot", false);
    await settled(org);
    expect(await kinds(at(10))).toEqual(["turn", "turn", "turn", "interrupt"]);
    // Nor does it pass one that waited, is now known to be this app's, and is tried again.
    await say("<@UBOT> one", at(20));
    await say("<@UBOT2> two", at(21), at(20));
    await send("three", at(22), at(20));
    await logOf(await sessionIdFor(`T1:C1:${at(20)}`)).set({ failures: 1 });
    await said(org, at(21), "sp_bot", false);
    await vi.waitFor(async () => expect(await kinds(at(20))).toEqual(["turn", "turn"]));
    await stop("EvStop3", at(20));
    await settled(org);
    expect(await kinds(at(20))).toEqual(["turn", "turn", "turn", "interrupt"]);
  });

  it("is the organization's app's when Slack says it was mentioned, however the text has it", async () => {
    const { org, say, inputs } = await beside();
    await say("<@UBOT> one", at(1));
    await say("<@UBOT2> two", at(2), at(1));
    await said(org, at(2), "sp_bot", true);
    const m = message({ text: "", ts: at(3), thread: at(1) });
    m.body.event.text = "three";
    await slackOf(org).accept(m);
    await settled(org);
    await say("four", at(4), at(1));
    expect(await inputs(at(1))).toEqual(["one", "three", "four"]);
  });

  it("stores nothing for an organization without a bot in Slack, whose messages are all its app's", async () => {
    const { org, say, inputs } = await beside();
    await inSlack(org, (exec) => exec("DELETE FROM bot_apps"));
    await say("<@UBOT> one", at(1));
    await say("<@UBOT2> two", at(2), at(1));
    await say("three", at(3), at(1));
    expect(await inputs(at(1))).toHaveLength(3);
    expect(await inSlack(org, (exec) => exec("SELECT ts FROM named UNION SELECT ts FROM whom"))).toEqual([]);
  });

  it("does not ask it of a direct message, nor take the name of an app that was removed for one", async () => {
    const { org, say, inputs } = await beside();
    await say("<@UBOT2> in private", at(1), undefined, { channel: "D1" });
    const asked = () => inSlack(org, (exec) => exec("SELECT ts FROM named UNION SELECT ts FROM whom"));
    expect(await asked()).toEqual([]);
    expect(await callsOf(logOf(await sessionIdFor(`T1:D1:${at(1)}`)))).toHaveLength(1);
    // Its app was removed: its name is a word like another.
    await inSlack(org, (exec) => exec("UPDATE bot_apps SET bot_token = NULL"));
    await say("<@UBOT> one", at(2));
    await say("<@UBOT2> two", at(3), at(2));
    expect(await inputs(at(2))).toHaveLength(2);
    expect(await asked()).toEqual([]);
  });

  it("a thread whose bot left Slack is the organization's app's again", async () => {
    const { org, say, inputs } = await beside();
    await say("<@UBOT> one", at(1));
    await say("<@UBOT2> two", at(2), at(1));
    await said(org, at(2), "sp_bot", true);
    await inSlack(org, (exec) => exec("INSERT INTO bot_apps (attempt, bot, name, state, started_by, since, bot_user, bot_token) SELECT 'a2', 'sp_other', name, state, started_by, since, 'UBOT3', 'sealed' FROM bot_apps"));
    await inSlack(org, (exec) => exec("UPDATE bot_apps SET bot_token = NULL WHERE bot = 'sp_bot'"));
    await say("three", at(3), at(1));
    expect(await inputs(at(1))).toEqual(["one", "three"]);
  });

  it("a naming it refused or could not run does not give it the thread", async () => {
    const { org, say, inputs } = await beside();
    await say("<@UBOT> one", at(1));
    await say("<@UBOT2> two", at(2), at(1));
    await said(org, at(2), "sp_bot", true);
    await say("<@UBOT>", at(3), at(1)); // a name alone is nothing to do
    await say("<@UBOT> three", at(3).replace("0100", "0200"), at(1), { user: "UGUEST" });
    expect(await inSlack(org, (exec) => exec("SELECT state FROM named WHERE app = '' AND ts > ?", at(3)))).toEqual([{ state: "not" }]);
    await say("four", at(4), at(1));
    expect(await inputs(at(1))).toEqual(["one"]);
  });

  it("forgets after a day what no thread needs, and keeps which bot has one until it has taken nothing there for long", async () => {
    const { org, say } = await beside();
    const old = (s: number) => `${began - 2 * 86_400 + s}.000100`;
    await inSlack(org, (exec) => {
      for (const [ts, app, state, key] of [[old(1), "sp_bot", "taken", "a"], [old(2), "sp_bot", "taken", "a"], [old(3), "sp_bot", "not", "a"], [old(4), "", "taken", "b"], [old(5), "sp_bot", "taken", "c"]]) exec("INSERT INTO named VALUES ('C1', ?, ?, ?, 0, ?, ?)", ts, app, key, state, key === "c" ? 1 : Date.now() + 60_000);
      for (const [s, missed] of [[1, 0], [2, 1]]) exec("INSERT INTO whom VALUES ('C1', ?, 'a', '[]', ?)", old(s!), missed);
    });
    await say("<@UBOT> now", at(1));
    expect(await inSlack(org, (exec) => exec("SELECT ts FROM named ORDER BY ts"))).toEqual([{ ts: old(2) }, { ts: at(1) }]);
    expect(await inSlack(org, (exec) => exec("SELECT ts FROM whom ORDER BY ts"))).toEqual([{ ts: old(2) }, { ts: at(1) }]);
  });
});
