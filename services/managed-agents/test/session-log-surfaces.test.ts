// The surface each inbox entry came from (design 022 3.1, X19): the principal's own, or the thread the Slack
// actor names; none for an agent or the platform. A surface first seen here other than `app` is owed to Org.

import { describe, expect, it } from "vitest";

import { INBOX_MAX_WAITING } from "../src/actors/session-log/durable-object.js";
import { surfaceIdFor } from "../src/ids/surface-ids.js";
import { member, openLog, platform } from "./session-log-kit.js";

const turn = (id: string, surfaceId?: string) => ({ id, kind: "turn" as const, body: { input: "hello" }, ...(surfaceId ? { surfaceId } : {}) });

describe("an inbox entry's surface", () => {
  it("stamps each entry with the surface it came from, and null when none sent it", async () => {
    const log = await openLog();
    const sid = log.sessionId;
    const slack = await surfaceIdFor(sid, "slack", "T1:C1:1.1");
    await log.stub.accept(member(), turn("tn_app"));
    await log.stub.accept(member(undefined, { via: "dashboard" }), turn("tn_dash"));
    await log.stub.accept(member(undefined, { via: "opc" }), turn("tn_opc"));
    await log.stub.accept(member(undefined, { kind: "key", via: "api", credential: { id: "key_1", expiresAt: null } }), turn("tn_api"));
    await log.stub.accept(member(undefined, { via: "slack" }), turn("tn_slack", slack));
    await log.stub.accept(member(undefined, { via: "slack" }), turn("tn_slack_none"));
    // Only the Slack actor names a surface: another principal's claim is not taken.
    await log.stub.accept(member(), turn("tn_claim", slack));
    await log.stub.accept(platform, { id: "in_p", kind: "interrupt", body: {} });
    const inbox = await log.stub.inbox();
    expect(Object.fromEntries(inbox.entries.map((e) => [e.id, e.surfaceId]))).toEqual({
      tn_app: await surfaceIdFor(sid, "app"),
      tn_dash: await surfaceIdFor(sid, "app"),
      tn_opc: await surfaceIdFor(sid, "opc"),
      tn_api: await surfaceIdFor(sid, "api", "key_1"),
      tn_slack: slack,
      tn_slack_none: null,
      tn_claim: await surfaceIdFor(sid, "app"),
      in_p: null,
    });
  });

  it("owes Org the row of a surface first seen here, once; app and Slack are never owed", async () => {
    const log = await openLog();
    const sid = log.sessionId;
    const key = member(undefined, { kind: "key", via: "api", credential: { id: "key_1", expiresAt: null } });
    await log.stub.accept(member(), turn("tn_1"));
    await log.stub.accept(member(undefined, { via: "slack" }), turn("tn_2", await surfaceIdFor(sid, "slack", "T1:C1:1.1")));
    await log.stub.accept(key, turn("tn_3"));
    await log.stub.accept(key, turn("tn_4"));
    // A duplicate entry owes nothing more.
    await log.stub.accept(key, turn("tn_3"));
    await log.stub.accept(member(undefined, { via: "opc" }), turn("tn_5"));
    await log.flush();
    expect(log.fakes.surfaces).toEqual([
      [sid, { id: await surfaceIdFor(sid, "api", "key_1"), kind: "api", link: { slack: null, client: "key_1" } }],
      [sid, { id: await surfaceIdFor(sid, "opc"), kind: "opc", link: { slack: null, client: null } }],
    ]);
  });

  it("takes from the Slack actor only an id of the surface form", async () => {
    const log = await openLog();
    await log.stub.accept(member(undefined, { via: "slack" }), turn("tn_bad", "sf_NOT-AN-ID"));
    expect((await log.stub.inbox()).entries.map((e) => e.surfaceId)).toEqual([null]);
  });

  it("a refused message connects no surface", async () => {
    const log = await openLog();
    for (let i = 0; i < INBOX_MAX_WAITING; i++) await log.stub.accept(member(), turn(`tn_${i}`));
    const key = member(undefined, { kind: "key", via: "api", credential: { id: "key_1", expiresAt: null } });
    expect(await log.stub.accept(key, turn("tn_more"))).toEqual({ ok: false, code: "inbox_full" });
    await log.flush();
    expect(log.fakes.surfaces).toEqual([]);
  });

  it("a queued turn from the web reads as from `app`, as it will once journalled", async () => {
    const log = await openLog();
    await log.stub.accept(member(undefined, { via: "dashboard" }), turn("tn_web"));
    const answer = await log.stub.turn("tn_web", {}, member());
    expect(answer).toMatchObject({ ok: true, turn: { status: "queued", author: { via: "app" } } });
  });
});
