// Org's attachment rows of an agent's files (design 022, 5.1, 5.3, 7.2, 9): create by the session's
// own agent naming the event, `complete` to `attached`, `fail` and `failed`, the sweep's rules for a row
// tied to an event, retract, `author`, `external` and the Slack ids, and the list of such rows.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Principal } from "../src/auth/principal.js";
import type { OrgDurableObject } from "../src/actors/org/durable-object.js";
import { ATTACHMENT_DELETED_KEEP_MS, ATTACHMENT_LATE_UPLOAD_MS, ATTACHMENT_SESSION_BYTES_MAX, ATTACHMENT_UPLOADING_TTL_MS } from "../src/actors/org/limits.js";
import { bytesOf, fail, removeForSession, rowsOfSlack, sweep, urlRefused } from "../src/actors/org/attachments.js";
import { member, seedThread, withActor, type Fakes } from "./org.test.js";
import type { Attachments } from "../src/attachments/store.js";

/** A fresh organization, so a fresh actor, for each test. */
let ORG = "";
let n = 0;
beforeEach(() => void (ORG = `at-agent-${++n}`));
const SID = "cs_0000000000000201";
const PARENT = "cs_0000000000000202";
const TRACK_AGENT = "cs_0000000000000203";
const OTHER = "cs_0000000000000204";
const TRK = "trk_0000000000000001";
const AT1 = "at_0000000000000011";
const AT2 = "at_0000000000000012";
const AT3 = "at_0000000000000013";
const EV = "ev_0000000000000001";
const TURN = "tn_000000000001";
const SURFACE = "sf_0000000000000001";
const file = (over: Record<string, unknown> = {}) => ({ name: "chart.png", mimetype: "image/png", bytes: 1000, eventId: EV, turnId: TURN, ...over });
const slackFile = (over: Record<string, unknown> = {}) =>
  file({ name: "photo.jpg", mimetype: "image/jpeg", author: "user:usr_p", external: { surfaceId: SURFACE, url: "https://acme.slack.com/files/U1/F1/photo.jpg" }, slack: { fileId: "F0123ABC", messageTs: "1764500000.000100" }, ...over });
const failure = (over: Record<string, unknown> = {}) => ({ reason: "The store refused it: this session's 5 GiB is used.", name: "chart.png", mimetype: "image/png", bytes: 1000, eventId: EV, turnId: TURN, ...over });

const agentOf = (session: string): Principal => ({ ...member(session, ORG), subject: session, session, kind: "agent", via: "agent", audiences: [] });
const platform = (): Principal => ({ ...member("platform", ORG), kind: "platform", audiences: ["org"] });
const own = (): Principal => agentOf(SID);

function store(): Attachments & { deleted: string[]; removed: string[] } {
  const s = {
    deleted: [] as string[],
    removed: [] as string[],
    uploadUrl: vi.fn(async () => ({ url: "https://store.test/put", headers: {} })),
    downloadUrl: vi.fn(async () => "https://store.test/get"),
    head: vi.fn(async () => null),
    read: async () => null,
    delete: async (key: string) => void s.deleted.push(key),
    removeAll: async (prefix: string) => void s.removed.push(prefix),
  };
  return s;
}
const fakes = (): Fakes & { attachments: ReturnType<typeof store> } => ({ calls: [], attachments: store() });
type Sql = { exec: <T>(q: string, ...a: unknown[]) => T[] };
const owedCalls = (sql: Sql) => sql.exec<{ call: string; key: string }>("SELECT call, key FROM _owed WHERE call LIKE 'Attachments.%' ORDER BY key");

/**
 * SID, owned by usr_a and open to the organization: PARENT started it, and it is placed on TRK, whose
 * track agent is TRACK_AGENT. Each of those agents sees SID (who-may.ts `seesSession`).
 */
async function seeded(org: OrgDurableObject, sql: Sql): Promise<Principal> {
  const a = member("usr_a", ORG);
  await org.feed(a, {}); // the actor migrates on its first use
  for (const id of [SID, PARENT, TRACK_AGENT, OTHER]) seedThread(sql as never, id, "usr_a");
  sql.exec(
    "INSERT INTO track (id, owner, agent_session, position, created_by, version, audience) VALUES (?, 'usr_a', ?, 0, 'user:usr_a', 1, 'org')",
    TRK,
    TRACK_AGENT,
  );
  sql.exec("UPDATE session SET parent_session = ? WHERE id = ?", PARENT, SID);
  return a;
}

describe("an agent's files: who creates them (design 022, 9)", () => {
  it("under slackFiles: link no row of a person's Slack file is made; the agent's own files still are (design 022 5.3)", async () => {
    await withActor(ORG, async (org, _f, sql) => {
      const a = await seeded(org, sql);
      const admin = { ...member("usr_boss", ORG), admin: true };
      expect(await org.settings(a)).toMatchObject({ slackFiles: "copy" });
      expect(await org.setSettings(a, { slackFiles: "link" })).toMatchObject({ ok: false, code: "admin_required" });
      expect(await org.setSettings(admin, { slackFiles: "keep" as never })).toMatchObject({ ok: false, field: "slackFiles" });
      expect(await org.setSettings(admin, { slackFiles: "link" })).toMatchObject({ ok: true, settings: { slackFiles: "link" } });
      expect(await org.attachmentCreate(own(), SID, AT1, slackFile())).toMatchObject({ ok: false, code: "forbidden", status: 403, reason: "slack_files_link" });
      expect(await org.attachmentCreate(own(), SID, AT2, file())).toMatchObject({ ok: true, created: true });
      expect(sql.exec("SELECT id FROM attachment")).toEqual([{ id: AT2 }]);
      expect(await org.setSettings(admin, { slackFiles: "copy" })).toMatchObject({ ok: true, settings: { slackFiles: "copy" } });
      expect(await org.attachmentCreate(own(), SID, AT1, slackFile())).toMatchObject({ ok: true, created: true });
    });
  });

  it("the session's own agent creates a row tied to its event; a parent's, a track's and another session's agent are refused", async () => {
    await withActor(ORG, async (org, _f, sql) => {
      await seeded(org, sql);
      // Each of them sees SID: the refusal is the create's own rule, not the read rule.
      for (const seer of [PARENT, TRACK_AGENT]) expect(await org.attachmentList(agentOf(seer), SID)).toMatchObject({ ok: true });
      for (const other of [PARENT, TRACK_AGENT, OTHER]) {
        expect(await org.attachmentCreate(agentOf(other), SID, AT1, file())).toMatchObject({ ok: false, code: "forbidden", status: 403, reason: "not_own_session" });
      }
      const made = await org.attachmentCreate(own(), SID, AT1, file());
      expect(made).toMatchObject({
        ok: true,
        created: true,
        attachment: { id: AT1, by: `agent:${SID}`, author: `agent:${SID}`, external: null, note: null, state: "uploading", attachedTo: { turnId: TURN, messageId: null, eventId: EV } },
      });
      // `turnId` is null for a file sent outside a turn.
      expect(await org.attachmentCreate(own(), SID, AT2, file({ turnId: null }))).toMatchObject({ ok: true, attachment: { attachedTo: { turnId: null, messageId: null, eventId: EV } } });
      // Its own session only, and one Org holds.
      expect(await org.attachmentCreate(own(), OTHER, AT3, file())).toMatchObject({ ok: false, code: "forbidden", reason: "not_own_session" });
      expect(await org.attachmentCreate(agentOf("cs_0000000000000299"), "cs_0000000000000299", AT3, file())).toMatchObject({ ok: false, code: "session_not_found", status: 404 });
    });
  });

  it("the agent's fields are checked, and are the agent's alone", async () => {
    await withActor(ORG, async (org, _f, sql) => {
      const a = await seeded(org, sql);
      expect(await org.attachmentCreate(own(), SID, AT1, file({ eventId: undefined }))).toMatchObject({ ok: false, code: "invalid_request", field: "eventId" });
      expect(await org.attachmentCreate(own(), SID, AT1, file({ eventId: "evt_1" }))).toMatchObject({ ok: false, code: "invalid_request", field: "eventId" });
      expect(await org.attachmentCreate(own(), SID, AT1, file({ turnId: "turn-1" }))).toMatchObject({ ok: false, code: "invalid_request", field: "turnId" });
      expect(await org.attachmentCreate(own(), SID, AT1, slackFile({ external: { surfaceId: "slack", url: "https://x" } }))).toMatchObject({ ok: false, field: "external.surfaceId" });
      expect(await org.attachmentCreate(own(), SID, AT1, slackFile({ external: { surfaceId: SURFACE, url: "http://x" } }))).toMatchObject({ ok: false, field: "external.url" });
      // `author` names a Slack file's poster: given only with `external`.
      expect(await org.attachmentCreate(own(), SID, AT1, file({ author: "user:usr_p" }))).toMatchObject({ ok: false, field: "author" });
      expect(await org.attachmentCreate(own(), SID, AT1, slackFile({ author: "someone" }))).toMatchObject({ ok: false, field: "author" });
      expect(await org.attachmentCreate(own(), SID, AT1, slackFile({ slack: { fileId: "f/1", messageTs: "1.2" } }))).toMatchObject({ ok: false, field: "slack.fileId" });
      // A person's client keeps 126's body.
      expect(await org.attachmentCreate(a, SID, AT1, file())).toMatchObject({ ok: false, code: "invalid_request", status: 400, field: "eventId" });
      expect(await org.attachmentCreate(platform(), SID, AT1, file())).toMatchObject({ ok: false, code: "forbidden" });
      expect(sql.exec("SELECT id FROM attachment")).toEqual([]);
    });
  });

  it("a Slack file's row holds its author, external and private Slack ids, indexed", async () => {
    await withActor(ORG, async (org, _f, sql) => {
      await seeded(org, sql);
      const made = await org.attachmentCreate(own(), SID, AT1, slackFile());
      expect(made).toMatchObject({ ok: true, attachment: { by: `agent:${SID}`, author: "user:usr_p", external: { surfaceId: SURFACE, url: "https://acme.slack.com/files/U1/F1/photo.jpg" } } });
      // The Slack ids are private: not on the API's object.
      expect(JSON.stringify(made)).not.toContain("F0123ABC");
      // A held message's poster we cannot name.
      expect(await org.attachmentCreate(own(), SID, AT2, slackFile({ author: null, slack: { fileId: "F0999", messageTs: "1764500000.000100" } }))).toMatchObject({ ok: true, attachment: { author: null } });
      expect(rowsOfSlack(sql as never, { fileId: "F0123ABC" }).map((r) => r.id)).toEqual([AT1]);
      expect(rowsOfSlack(sql as never, { messageTs: "1764500000.000100" }).map((r) => r.id).sort()).toEqual([AT1, AT2]);
      const plans = sql.exec<{ detail: string }>("EXPLAIN QUERY PLAN SELECT * FROM attachment WHERE slack_file_id = 'F0123ABC'").map((r) => r.detail).join(" ");
      expect(plans).toContain("attachment_slack_file");
      const byTs = sql.exec<{ detail: string }>("EXPLAIN QUERY PLAN SELECT * FROM attachment WHERE slack_message_ts = '1'").map((r) => r.detail).join(" ");
      expect(byTs).toContain("attachment_slack_message");
    });
  });

  it("a Slack poster not linked to a member is an author, in `user:slack:<team>:<user>`", async () => {
    await withActor(ORG, async (org, _f, sql) => {
      await seeded(org, sql);
      expect(await org.attachmentCreate(own(), SID, AT1, slackFile({ author: "user:slack:T0123:U0456" }))).toMatchObject({ ok: true, attachment: { author: "user:slack:T0123:U0456" } });
      expect(await org.attachmentCreate(own(), SID, AT2, slackFile({ author: "user:slack:T0123:u-1" }))).toMatchObject({ ok: false, field: "author" });
    });
  });

  it("a replayed create with another turn, author, external or Slack ids is content_mismatch, not the old row", async () => {
    await withActor(ORG, async (org, _f, sql) => {
      await seeded(org, sql);
      await org.attachmentCreate(own(), SID, AT1, slackFile());
      expect(await org.attachmentCreate(own(), SID, AT1, slackFile())).toMatchObject({ ok: true, created: false });
      for (const over of [
        { turnId: "tn_000000000002" },
        { author: "user:usr_q" },
        { external: { surfaceId: SURFACE, url: "https://acme.slack.com/files/U1/F2/photo.jpg" } },
        { slack: { fileId: "F0999", messageTs: "1764500000.000100" } },
        { slack: null },
      ]) {
        expect(await org.attachmentCreate(own(), SID, AT1, slackFile(over))).toMatchObject({ ok: false, code: "content_mismatch", status: 400 });
      }
    });
  });
});

describe("an agent's files: complete, fail, upload again (design 022, 5.1)", () => {
  it("complete makes a row tied to an event attached, not ready", async () => {
    await withActor(ORG, async (org, _f, sql) => {
      await seeded(org, sql);
      await org.attachmentCreate(own(), SID, AT1, file());
      expect(await org.attachmentReady(own(), AT1, '"e1"')).toMatchObject({ ok: true, attachment: { state: "attached", etag: '"e1"', attachedTo: { turnId: TURN, eventId: EV } } });
      expect(await org.attachmentCreate(own(), SID, AT1, file())).toMatchObject({ ok: true, created: false, attachment: { state: "attached" } });
    });
  });

  it("only its creator completes a row tied to an event; a composer row keeps 126's rule", async () => {
    await withActor(ORG, async (org, _f, sql) => {
      const a = await seeded(org, sql);
      await org.attachmentCreate(own(), SID, AT1, file());
      for (const p of [agentOf(PARENT), agentOf(TRACK_AGENT), a]) {
        expect(await org.attachmentReady(p, AT1, '"x"')).toMatchObject({ ok: false, code: "forbidden", status: 403, reason: "not_creator" });
      }
      expect(await org.attachmentRead(a, SID, AT1)).toMatchObject({ ok: true, attachment: { state: "uploading", etag: null } });
      expect(await org.attachmentReady(own(), AT1, '"e"')).toMatchObject({ ok: true, attachment: { state: "attached" } });
      await org.attachmentCreate(a, SID, AT2, { name: "n.txt", mimetype: "text/plain", bytes: 1 });
      expect(await org.attachmentReady(agentOf(PARENT), AT2, '"c"')).toMatchObject({ ok: true, attachment: { state: "ready" } });
    });
  });

  it("fail moves an uploading row to failed, makes one from the body when there is none, answers a failed one as it is and refuses the rest", async () => {
    await withActor(ORG, async (org, _f, sql) => {
      await seeded(org, sql);
      await org.attachmentCreate(own(), SID, AT1, file());
      expect(bytesOf(sql as never, SID)).toBe(1000);
      const failed = await org.attachmentFail(own(), SID, AT1, failure({ reason: "x".repeat(300) }));
      expect(failed).toMatchObject({ ok: true, attachment: { state: "failed", note: "x".repeat(200), attachedTo: { eventId: EV } } });
      // A failed row counts no bytes.
      expect(bytesOf(sql as never, SID)).toBe(0);
      expect(await org.attachmentFail(own(), SID, AT1, failure({ reason: "again" }))).toMatchObject({ ok: true, attachment: { state: "failed", note: "x".repeat(200) } });
      // No row (the store refused it): made from the body, over a limit.
      const big = ATTACHMENT_SESSION_BYTES_MAX + 1;
      expect(await org.attachmentFail(own(), SID, AT2, failure({ name: "demo.mp4", mimetype: "video/mp4", bytes: big, turnId: null }))).toMatchObject({
        ok: true,
        attachment: { id: AT2, by: `agent:${SID}`, author: `agent:${SID}`, state: "failed", bytes: big, name: "demo.mp4", note: failure().reason, attachedTo: { turnId: null, eventId: EV } },
      });
      expect(bytesOf(sql as never, SID)).toBe(0);
      // Ready, attached or deleted: 409.
      await org.attachmentCreate(own(), SID, AT3, file());
      await org.attachmentReady(own(), AT3, '"e"');
      expect(await org.attachmentFail(own(), SID, AT3, failure())).toMatchObject({ ok: false, code: "invalid_state", status: 409, state: "attached" });
      await org.attachmentDelete(member("usr_a", ORG), SID, AT3);
      expect(await org.attachmentFail(own(), SID, AT3, failure())).toMatchObject({ ok: false, status: 409, state: "deleted" });
      // A member's ready row.
      const a = member("usr_a", ORG);
      await org.attachmentCreate(a, SID, "at_0000000000000014", { name: "n.txt", mimetype: "text/plain", bytes: 1 });
      await org.attachmentReady(a, "at_0000000000000014", '"m"');
      expect(await org.attachmentFail(own(), SID, "at_0000000000000014", failure())).toMatchObject({ ok: false, status: 404 });
    });
  });

  it("fail is the session's own agent's only", async () => {
    await withActor(ORG, async (org, _f, sql) => {
      const a = await seeded(org, sql);
      for (const p of [a, platform(), agentOf(PARENT), agentOf(TRACK_AGENT)]) expect(await org.attachmentFail(p, SID, AT1, failure())).toMatchObject({ ok: false, status: 403 });
      expect(await org.attachmentFail(own(), SID, AT1, failure({ eventId: "nope" }))).toMatchObject({ ok: false, code: "invalid_request", field: "eventId" });
      expect(sql.exec("SELECT id FROM attachment")).toEqual([]);
    });
  });

  it("a failed row can be uploaded again by its creator: uploading, the quota taken anew", async () => {
    await withActor(ORG, async (org, _f, sql) => {
      await seeded(org, sql);
      await org.attachmentFail(own(), SID, AT1, failure());
      expect(bytesOf(sql as never, SID)).toBe(0);
      // Another agent may not.
      expect(await org.attachmentCreate(agentOf(PARENT), SID, AT1, file())).toMatchObject({ ok: false, status: 403 });
      const again = await org.attachmentCreate(own(), SID, AT1, file());
      expect(again).toMatchObject({ ok: true, created: false, attachment: { state: "uploading", note: null, attachedTo: { eventId: EV } } });
      expect(bytesOf(sql as never, SID)).toBe(1000);
      expect(await org.attachmentReady(own(), AT1, '"e2"')).toMatchObject({ ok: true, attachment: { state: "attached" } });
      // Over the quota, the failed row stays failed.
      await org.attachmentFail(own(), SID, AT2, failure({ bytes: ATTACHMENT_SESSION_BYTES_MAX }));
      expect(await org.attachmentCreate(own(), SID, AT2, file({ bytes: ATTACHMENT_SESSION_BYTES_MAX }))).toMatchObject({ ok: false, code: "attachment_quota", status: 429 });
      expect(await org.attachmentRead(own(), SID, AT2)).toMatchObject({ ok: true, attachment: { state: "failed" } });
      // Another event is not the same row.
      expect(await org.attachmentCreate(own(), SID, AT2, file({ eventId: "ev_0000000000000002" }))).toMatchObject({ ok: false, code: "content_mismatch" });      // What the row was created with is kept: another turn is refused on the first call, not on its retry.
      await org.attachmentFail(own(), SID, AT3, failure());
      expect(await org.attachmentCreate(own(), SID, AT3, file({ turnId: "tn_000000000002" }))).toMatchObject({ ok: false, code: "content_mismatch", status: 400 });
      expect(await org.attachmentRead(own(), SID, AT3)).toMatchObject({ ok: true, attachment: { state: "failed", attachedTo: { turnId: TURN } } });
    });
  });

  it("a failed row keeps no bytes: its object's delete is owed when it fails, twice, and dropped when it is uploaded again", async () => {
    const f = fakes();
    await withActor(
      ORG,
      async (org, _f, sql) => {
        await seeded(org, sql);
        await org.attachmentCreate(own(), SID, AT1, file());
        // Org's own functions where an owed call is looked at: the DO drains its outbox after each.
        expect(fail(sql as never, Date.now(), own(), SID, AT1, failure())).toMatchObject({ ok: true, attachment: { state: "failed" } });
        expect(owedCalls(sql)).toEqual([{ call: "Attachments.delete", key: `attachment:${AT1}` }]);
        // A URL made before it failed may still land: a second delete, as for a deleted row.
        const purge = sql.exec<{ purge_at: number }>("SELECT purge_at FROM attachment WHERE id = ?", AT1)[0]!.purge_at;
        expect(purge).toBeGreaterThan(Date.now() + ATTACHMENT_LATE_UPLOAD_MS - 60_000);
        await org.drain();
        sql.exec("UPDATE attachment SET purge_at = 1 WHERE id = ?", AT1);
        sql.exec("UPDATE _alarm SET at = 0 WHERE purpose = 'attachments'");
        await org.alarm();
        await org.drain();
        expect(f.attachments.deleted.filter((k) => k.endsWith(AT1))).toHaveLength(2);
        // Failed again, then uploaded again before the delete was sent: it is not sent.
        await org.attachmentCreate(own(), SID, AT1, file());
        fail(sql as never, Date.now(), own(), SID, AT1, failure());
        expect(owedCalls(sql)).toEqual([{ call: "Attachments.delete", key: `attachment:${AT1}` }]);
        expect(await org.attachmentCreate(own(), SID, AT1, file())).toMatchObject({ ok: true, attachment: { state: "uploading" } });
        expect(owedCalls(sql)).toEqual([]);
        expect(sql.exec<{ purge_at: number | null }>("SELECT purge_at FROM attachment WHERE id = ?", AT1)[0]!.purge_at).toBeNull();
        // The sweep's failed row owes its delete too.
        sql.exec("UPDATE attachment SET state_at = ? WHERE id = ?", Date.now() - ATTACHMENT_UPLOADING_TTL_MS - 1, AT1);
        sweep(sql as never, Date.now());
        expect(await org.attachmentRead(own(), SID, AT1)).toMatchObject({ ok: true, attachment: { state: "failed" } });
        expect(owedCalls(sql)).toEqual([{ call: "Attachments.delete", key: `attachment:${AT1}` }]);
        // A replayed PUT may have signed a URL that lands after the sweep: a second delete once it has run out.
        const swept = sql.exec<{ purge_at: number }>("SELECT purge_at FROM attachment WHERE id = ?", AT1)[0]!.purge_at;
        expect(swept).toBeGreaterThan(Date.now() + ATTACHMENT_LATE_UPLOAD_MS - 60_000);
        await org.drain();
        const before = f.attachments.deleted.filter((k) => k.endsWith(AT1)).length;
        sql.exec("UPDATE attachment SET purge_at = 1 WHERE id = ?", AT1);
        sql.exec("UPDATE _alarm SET at = 0 WHERE purpose = 'attachments'");
        await org.alarm();
        await org.drain();
        expect(f.attachments.deleted.filter((k) => k.endsWith(AT1))).toHaveLength(before + 1);
      },
      f,
    );
  });

  it("a Slack file failed before it had a row, then uploaded, keeps what a Slack file's row holds", async () => {
    await withActor(ORG, async (org, _f, sql) => {
      await seeded(org, sql);
      await org.attachmentFail(own(), SID, AT1, failure({ name: "photo.jpg", mimetype: "image/jpeg" }));
      const again = await org.attachmentCreate(own(), SID, AT1, slackFile());
      expect(again).toMatchObject({ ok: true, attachment: { state: "uploading", author: "user:usr_p", external: { surfaceId: SURFACE }, attachedTo: { turnId: TURN, eventId: EV } } });
      // Another session's agent gets no URL, and a deletion in Slack finds it.
      if (!again.ok) throw new Error("not made");
      expect(urlRefused(agentOf(PARENT), again.attachment)).toBe(true);
      expect(rowsOfSlack(sql as never, { fileId: "F0123ABC" }).map((r) => r.id)).toEqual([AT1]);
    });
  });

  it("a turn may not carry a failed row", async () => {
    await withActor(ORG, async (org, _f, sql) => {
      const a = await seeded(org, sql);
      await org.attachmentFail(own(), SID, AT1, failure());
      expect(await org.attachmentReserve(a, SID, TURN, null, [AT1])).toMatchObject({ ok: false, code: "attachment_failed", status: 409 });
    });
  });
});

describe("an agent's files: the sweep (design 022, 5.1)", () => {
  it("a row tied to an event survives both sweeps: unfinished it becomes failed, deleted it stays", async () => {
    const f = fakes();
    await withActor(
      ORG,
      async (org, _f, sql) => {
        const a = await seeded(org, sql);
        await org.attachmentCreate(own(), SID, AT1, file()); // stays uploading
        await org.attachmentCreate(own(), SID, AT2, file()); // retracted below
        await org.attachmentReady(own(), AT2, '"e"');
        expect(await org.attachmentDelete(a, SID, AT2)).toMatchObject({ ok: true });
        // A composer file, for comparison: swept to deleted, then dropped.
        await org.attachmentCreate(a, SID, AT3, { name: "n.txt", mimetype: "text/plain", bytes: 1 });
        const sweep = async () => {
          sql.exec("UPDATE _alarm SET at = 0 WHERE purpose = 'attachments'");
          await org.alarm();
        };
        // The first sweep: past the uploading TTL, and past the retracted row's late-upload window.
        const past = Date.now() - ATTACHMENT_UPLOADING_TTL_MS - 1;
        sql.exec("UPDATE attachment SET state_at = ?, created_at = ? WHERE state = 'uploading'", past, past);
        sql.exec("UPDATE attachment SET purge_at = 1 WHERE id = ?", AT2);
        await sweep();
        expect(await org.attachmentRead(a, SID, AT1)).toMatchObject({ ok: true, attachment: { state: "failed", note: "The upload did not finish.", attachedTo: { eventId: EV } } });
        expect(await org.attachmentRead(a, SID, AT3)).toMatchObject({ ok: false, code: "attachment_deleted" });
        // The retracted row's second delete was owed once no upload could land.
        expect(sql.exec<{ purge_at: number | null }>("SELECT purge_at FROM attachment WHERE id = ?", AT2)[0]!.purge_at).toBeNull();
        await org.drain();
        expect(f.attachments.deleted.filter((k) => k.endsWith(AT2))).toHaveLength(2);
        // The second sweep: every deleted row past its keep, and the failed row's second delete.
        const long = Date.now() - ATTACHMENT_DELETED_KEEP_MS - 1;
        sql.exec("UPDATE attachment SET state_at = ?, purge_at = NULL WHERE state = 'deleted'", long);
        sql.exec("UPDATE attachment SET purge_at = 1 WHERE id = ?", AT1);
        await sweep();
        expect(sql.exec<{ id: string; state: string }>("SELECT id, state FROM attachment ORDER BY id")).toEqual([
          { id: AT1, state: "failed" },
          { id: AT2, state: "deleted" },
        ]);
        expect(await org.attachmentRead(a, SID, AT2)).toMatchObject({ ok: true, attachment: { state: "deleted", attachedTo: { turnId: TURN, eventId: EV } } });
        // Nothing is left due: a purged failed row and a purged deleted one arm no alarm.
        expect(sql.exec("SELECT at FROM _alarm WHERE purpose = 'attachments'")).toEqual([]);
      },
      f,
    );
  });

  it("the list includes the failed and deleted rows tied to an event, and still leaves out a deleted composer file", async () => {
    await withActor(ORG, async (org, _f, sql) => {
      const a = await seeded(org, sql);
      await org.attachmentFail(own(), SID, AT1, failure());
      await org.attachmentCreate(own(), SID, AT2, file());
      await org.attachmentDelete(a, SID, AT2);
      await org.attachmentCreate(a, SID, AT3, { name: "n.txt", mimetype: "text/plain", bytes: 1 });
      await org.attachmentDelete(a, SID, AT3);
      const listed = await org.attachmentList(a, SID);
      expect(listed.ok && listed.attachments.map((x) => [x.id, x.state]).sort()).toEqual([
        [AT1, "failed"],
        [AT2, "deleted"],
      ]);
    });
  });
});

describe("an agent's files: retract (design 022, 5.1, 9)", () => {
  it("DELETE retracts a row tied to an event in any state, and still refuses a composer file attached to a message", async () => {
    const f = fakes();
    await withActor(
      ORG,
      async (org, _f, sql) => {
        const a = await seeded(org, sql);
        await org.attachmentCreate(own(), SID, AT1, file());
        await org.attachmentReady(own(), AT1, '"e"');
        expect(await org.attachmentDelete(a, SID, AT1)).toMatchObject({ ok: true });
        expect(await org.attachmentRead(a, SID, AT1)).toMatchObject({ ok: true, attachment: { state: "deleted", attachedTo: { eventId: EV } } });
        expect(owedCalls(sql)).toContainEqual({ call: "Attachments.delete", key: `attachment:${AT1}` });
        // Again: answered, nothing new.
        expect(await org.attachmentDelete(a, SID, AT1)).toMatchObject({ ok: true });
        // Uploading and failed rows too.
        await org.attachmentCreate(own(), SID, AT2, file());
        expect(await org.attachmentDelete(a, SID, AT2)).toMatchObject({ ok: true });
        await org.attachmentFail(own(), SID, AT3, failure());
        expect(await org.attachmentDelete(a, SID, AT3)).toMatchObject({ ok: true });
        expect(await org.attachmentRead(a, SID, AT3)).toMatchObject({ ok: true, attachment: { state: "deleted", note: null } });
        // A composer file attached to a message: refused as before.
        const composer = "at_0000000000000015";
        await org.attachmentCreate(a, SID, composer, { name: "n.txt", mimetype: "text/plain", bytes: 1 });
        await org.attachmentReady(a, composer, '"c"');
        expect(await org.attachmentReserve(a, SID, TURN, "msg_1", [composer])).toMatchObject({ ok: true });
        expect(await org.attachmentDelete(a, SID, composer)).toMatchObject({ ok: false, code: "attachment_in_use", status: 409 });
      },
      f,
    );
  });

  it("a person who writes to the session, or the platform, retracts; the agent and a reader may not", async () => {
    await withActor(ORG, async (org, _f, sql) => {
      const a = await seeded(org, sql);
      const reader = member("usr_r", ORG);
      await org.mutate(a, { name: "thread.writers", args: { sid: SID, writers: ["user:usr_a"] } });
      await org.attachmentCreate(own(), SID, AT1, slackFile());
      await org.attachmentReady(own(), AT1, '"e"');
      for (const p of [own(), agentOf(PARENT), reader]) expect(await org.attachmentDelete(p, SID, AT1)).toMatchObject({ ok: false, code: "forbidden", status: 403 });
      // A deletion in Slack: the platform, by the row its index finds.
      const [row] = rowsOfSlack(sql as never, { fileId: "F0123ABC" });
      expect(await org.attachmentDelete(platform(), row!.session_id, row!.id)).toMatchObject({ ok: true });
      expect(await org.attachmentRead(a, SID, AT1)).toMatchObject({ ok: true, attachment: { state: "deleted", external: { surfaceId: SURFACE } } });
    });
  });
});

describe("an agent's files: the read rule for a row with external (design 022, 5.3)", () => {
  it("another session's agent gets the row and is refused its URL; the session's people and its own agent are not", async () => {
    await withActor(ORG, async (org, _f, sql) => {
      const a = await seeded(org, sql);
      await org.attachmentCreate(own(), SID, AT1, slackFile());
      await org.attachmentCreate(own(), SID, AT2, file());
      const copy = await org.attachmentRead(agentOf(PARENT), SID, AT1);
      expect(copy).toMatchObject({ ok: true, attachment: { external: { surfaceId: SURFACE } } });
      const sent = await org.attachmentRead(agentOf(PARENT), SID, AT2);
      if (!copy.ok || !sent.ok) throw new Error("unread");
      for (const other of [PARENT, TRACK_AGENT]) expect(urlRefused(agentOf(other), copy.attachment)).toBe(true);
      expect(urlRefused(own(), copy.attachment)).toBe(false);
      expect(urlRefused(a, copy.attachment)).toBe(false);
      expect(urlRefused({ ...a, kind: "key", via: "api" }, copy.attachment)).toBe(false);
      // An agent's own file, without external: as today, whoever sees the session.
      expect(urlRefused(agentOf(PARENT), sent.attachment)).toBe(false);
    });
  });
});

describe("an agent's files: a session's removal (design 022, 5.1)", () => {
  it("rows tied to an event go with their session: a recent one is kept until its second delete, then dropped past its keep", async () => {
    await withActor(ORG, async (org, _f, sql) => {
      await seeded(org, sql);
      await org.attachmentCreate(own(), SID, AT1, file());
      await org.attachmentReady(own(), AT1, '"e"');
      await org.attachmentFail(own(), SID, AT2, failure());
      removeForSession(sql as never, Date.now(), SID);
      sql.exec("DELETE FROM session WHERE id = ?", SID);
      expect(sql.exec<{ id: string; state: string }>("SELECT id, state FROM attachment ORDER BY id")).toEqual([
        { id: AT1, state: "deleted" },
        { id: AT2, state: "deleted" },
      ]);
      const sweep = async () => {
        sql.exec("UPDATE _alarm SET at = 0 WHERE purpose = 'attachments'");
        await org.alarm();
      };
      sql.exec("UPDATE attachment SET purge_at = 1");
      await sweep();
      // Due again: past the keep, as a composer file's deleted row is.
      expect(sql.exec("SELECT at FROM _alarm WHERE purpose = 'attachments'")).toHaveLength(1);
      sql.exec("UPDATE attachment SET state_at = ?", Date.now() - ATTACHMENT_DELETED_KEEP_MS - 1);
      await sweep();
      expect(sql.exec("SELECT id FROM attachment")).toEqual([]);
      expect(sql.exec("SELECT at FROM _alarm WHERE purpose = 'attachments'")).toEqual([]);
    });
  });
});

describe("an agent's files: the late upload of a retracted row", () => {
  it("keeps 126's second delete for a row tied to an event", async () => {
    await withActor(ORG, async (org, _f, sql) => {
      const a = await seeded(org, sql);
      await org.attachmentCreate(own(), SID, AT1, file());
      await org.attachmentDelete(a, SID, AT1);
      const purge = sql.exec<{ purge_at: number }>("SELECT purge_at FROM attachment WHERE id = ?", AT1)[0]!.purge_at;
      expect(purge).toBeGreaterThan(Date.now() + ATTACHMENT_LATE_UPLOAD_MS - 60_000);
      expect(sql.exec<{ at: number }>("SELECT at FROM _alarm WHERE purpose = 'attachments'")[0]?.at).toBe(purge);
    });
  });
});
