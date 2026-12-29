import { describe, expect, it, vi } from "vitest";

import { asSlackHasIt, botRefusal, decode, deliveryRefusal, encode, type BridgeRow, type BridgeRows } from "../src/actors/computer/host-bridge.js";
import type { CalvinGatewayToHost, CalvinHostToGateway } from "../src/host-protocol/frames.js";
import { bot, PLAIN_ID, SLACK_ID, SLACK_KEY, specs, surfaces, toGateway, toHost } from "./fixtures/host-protocol-9.js";

/** The socket's edge for a host at 9: a mistake here runs a session as another, or gives one person's rights to another. */

const slackRow: BridgeRow = { key: SLACK_KEY, sessionId: SLACK_ID, teamId: "T01ACME", channelId: "C0GENERAL1", threadTs: "1791000000.000100", ownerId: "U03ANA", ownerUserId: "usr_ana", surfaces: JSON.stringify(surfaces), storageDir: specs.slack.nine.storage.dir, codexName: specs.slack.nine.storage.codexName, runnerFeatures: null };
const plainRow: BridgeRow = { key: PLAIN_ID, sessionId: PLAIN_ID, teamId: "", channelId: "", threadTs: "", ownerId: "", ownerUserId: "usr_cy", surfaces: "", storageDir: specs.plain.nine.storage.dir, codexName: specs.plain.nine.storage.codexName, runnerFeatures: null };
const rowsOf = (...all: BridgeRow[]): BridgeRows => ({ byId: (id) => all.find((row) => row.sessionId === id), byKey: (key) => all.find((row) => row.key === key) });
const rows = rowsOf(slackRow, plainRow);
const none = rowsOf();
const wire = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;

const slackApi = toHost.api[1]!.eight;
const encoded = (frame: CalvinGatewayToHost, among = rows) => {
  const said = encode(frame, among);
  if ("refused" in said) throw new Error(said.refused);
  return said.frame as any;
};

describe("a frame to a host at 9", () => {
  it.each(Object.values(toHost).flat().map((pair) => [pair.eight.t, pair] as const))("says %s as the protocol does", (_t, { eight, nine }) => {
    expect(wire(encoded(eight))).toEqual(nine);
  });

  it("keeps the exact legacy bytes for all three ways a message can mention the agent", () => {
    for (const mention of [{ mentioned: true }, { mentioned: false }, { mentioned: true, mentionedInline: true }]) {
      const turn = { userId: "U03ANA", ts: "1.2", files: [], ...mention, context: [], linked: [] };
      const params = { sessionId: SLACK_ID, input: "look", slack: turn };
      const old = { ...slackApi, params } as CalvinGatewayToHost;
      const named = { people: { U03ANA: "Ana" }, where: "#general" };
      const next = { ...slackApi, params: { ...params, slack: { ...turn, named } } } as CalvinGatewayToHost;
      expect(JSON.stringify(asSlackHasIt(next))).toBe(JSON.stringify(old));
      expect(JSON.stringify(encoded(next).input)).toBe(JSON.stringify({ authority: "owner", as: "slack-turn", turn }));
    }
  });

  it("carries the passes to a Slack message's files beside its turn, and only there", () => {
    const turn = { userId: "U03ANA", ts: "1.2", files: [{ id: "F1" }], mentioned: true, context: [], linked: [] };
    const frame = { ...slackApi, params: { sessionId: SLACK_ID, input: "look", slack: turn }, filePasses: { F1: "sealed" } } as unknown as CalvinGatewayToHost;
    expect(encoded(frame).input).toEqual({ authority: "owner", as: "slack-turn", turn, passes: { F1: "sealed" } });
    expect(encoded(frame)).not.toHaveProperty("filePasses");
    expect(asSlackHasIt(frame)).not.toHaveProperty("filePasses");
  });

  it("is typed to a runner that takes it: by its own report when there is one, else by its host's", () => {
    const named = { people: { U03ANA: "Ana" }, where: "#general" };
    const frame = { ...slackApi, params: { sessionId: SLACK_ID, input: "look", slack: { userId: "U03ANA", ts: "1.2", files: [], mentioned: true, context: [], linked: [], named } } } as CalvinGatewayToHost;
    const as = (runnerFeatures: string | null, host?: string[], sent = frame) => {
      const said = encode(sent, rowsOf({ ...slackRow, runnerFeatures }), host);
      return "refused" in said ? said.refused : ((said.frame as any).input as { as: string } | undefined);
    };
    const typed = { authority: "owner", as: "typed", requestHash: expect.stringMatching(/^[a-f0-9]{64}$/), input: { kind: "message", original: "look", words: "look", text: "[Slack: from Ana (<@U03ANA>) in #general, mentions you]\nlook", sender: { id: "U03ANA", name: "Ana", addressed: true } } };
    expect(as('["typed-input"]')).toEqual(typed);
    expect(as(null, ["typed-input"])).toEqual(typed);
    const identity = (text: string, name: string, ts: string) => {
      const slack = { userId: "U03ANA", ts, files: [], mentioned: true, context: [], linked: [], named: { ...named, people: { U03ANA: name } } };
      const sent = { ...slackApi, params: { sessionId: SLACK_ID, input: text, slack } } as CalvinGatewayToHost;
      return (as('["typed-input"]', [], sent) as { requestHash?: string } | undefined)?.requestHash;
    };
    for (const text of ["look", "!status"]) {
      const id = identity(text, "Ana", "1.2");
      expect(id).toBeDefined();
      expect(identity(text, "Ann", "1.2")).toBe(id);
      expect(identity(text, "Ana", "1.3")).not.toBe(id);
    }
    // One kept from before its host was updated does not take what its host's next runner would.
    for (const old of [as("[]", ["typed-input"]), as(null, []), as(null)]) {
      expect(old).toMatchObject({ as: "slack-turn" });
      expect(old).not.toHaveProperty("turn.named");
    }
    // What a caller of the API writes in params is never its Slack message, typed or not.
    const { actor, ...rest } = frame as Extract<CalvinGatewayToHost, { t: "api" }>;
    expect(as('["typed-input"]', [], { ...rest, actor: { ...actor, via: "api" } } as CalvinGatewayToHost)).toBeUndefined();
  });

  it("is typed when a button is pressed too, with who pressed it; the old form has no name", () => {
    const frame = { ...slackApi, params: { sessionId: SLACK_ID, askId: "a1", slack: { userId: "U03ANA", value: "allow", name: "Ana" } } } as CalvinGatewayToHost;
    const as = (runnerFeatures: string) => (encode(frame, rowsOf({ ...slackRow, runnerFeatures })) as { frame: any }).frame.input;
    expect(as('["typed-input"]')).toEqual({ authority: "owner", as: "typed", input: { kind: "answer", askId: "a1", value: "allow", sender: { id: "U03ANA", name: "Ana" } } });
    expect(as("[]")).toEqual({ authority: "owner", as: "slack-press", press: { userId: "U03ANA", value: "allow" } });
    expect(asSlackHasIt(frame)).toEqual({ ...frame, params: { sessionId: SLACK_ID, askId: "a1", slack: { userId: "U03ANA", value: "allow" } } });
  });

  it("carries no names to a host below 9, whose runner would refuse the message", () => {
    const old = { userId: "U03ANA", ts: "1.2", files: [], mentioned: true, context: [], linked: [] };
    const params = { sessionId: SLACK_ID, input: "look" };
    expect(asSlackHasIt({ ...slackApi, params: { ...params, slack: { ...old, named: { people: {}, where: "a DM" } } } } as CalvinGatewayToHost)).toEqual({ ...slackApi, params: { ...params, slack: old } });
    expect(asSlackHasIt(toHost.start[0]!.eight)).toBe(toHost.start[0]!.eight);
  });

  it("runs a published bot only where the host names it, and never as a person", () => {
    const [start, api] = [toHost.start, toHost.api].map((pairs) => pairs.map(({ eight }) => eight).find((frame) => frame.bot)!) as [CalvinGatewayToHost, CalvinGatewayToHost];
    for (const frame of [start, api]) {
      expect(botRefusal(frame, ["published-bots"])).toBeUndefined();
      expect(botRefusal(frame, ["previews"])).toBe("this host runs no published bot");
      // Its folder with no bot, which a host would run as a person; and a bot in somebody else's folder.
      expect(botRefusal({ ...frame, bot: undefined } as CalvinGatewayToHost, ["published-bots"])).toMatch(/no bot named/);
      expect(botRefusal({ ...frame, session: specs.plain.eight } as CalvinGatewayToHost, ["published-bots"])).toMatch(/another's folder/);
      expect(botRefusal({ ...frame, bot: { ...bot, id: "cs_other" } } as CalvinGatewayToHost, ["published-bots"])).toMatch(/another's folder/);
      // The owner's id says the bot too: a person's, another bot's or none in its folder, and the bot's in a person's.
      const owned = (owner: object, named: unknown) => botRefusal({ ...frame, bot: named, session: { ...specs.bot.eight, owner: { ...specs.bot.eight.owner, ...owner } } } as CalvinGatewayToHost, ["published-bots"]);
      for (const userId of ["usr_cy", "bot:cs_other", undefined]) expect(owned({ userId }, bot)).toMatch(/another's session/);
      expect(owned({ dir: "user-usr_cy" }, undefined)).toMatch(/no bot named/);
      // An id becomes a folder's name: nothing but a string, and nothing that is a path. Its folder and owner agree here.
      for (const id of [{}, null, undefined, 7, ["cs_a"], "", "../x", "a/b", "a\n"]) expect(owned({ dir: `bot-${id}`, userId: `bot:${id}` }, { ...bot, id })).toBe("not the id of a bot");
    }
    for (const { eight } of [...toHost.start, ...toHost.api]) if (!eight.bot) expect(botRefusal(eight, [])).toBeUndefined();
  });

  it("is refused, not sent without its session, when no row has the key or id", () => {
    for (const { eight } of [...toHost.secrets, ...toHost["connection-granted"], ...toHost.model, ...toHost.start, ...toHost.api]) expect(encode(eight, none), eight.t).toHaveProperty("refused");
  });

  it("is refused when what it says of the session disagrees", () => {
    const start = toHost.start[0]!.eight;
    expect(encode({ ...start, role: null }, rows)).toHaveProperty("refused");
    expect(encode({ ...slackApi, params: { sessionId: PLAIN_ID } }, rows)).toHaveProperty("refused");
    expect(encode({ ...slackApi, session: specs.plain.eight }, rows)).toHaveProperty("refused");
  });

  it("names a session's files as its row does, whatever its key is, and refuses one whose row does not say", () => {
    const start = toHost.start.find(({ eight }) => eight.session.key === SLACK_KEY)!.eight;
    expect(encoded(start, rowsOf({ ...slackRow, storageDir: "kept", codexName: "kept-codex" })).session.storage).toEqual({ dir: "kept", codexName: "kept-codex" });
    for (const missing of [{ storageDir: null }, { codexName: null }]) {
      expect(encode(start, rowsOf({ ...slackRow, ...missing }))).toEqual({ refused: "its files have no stored names" });
      expect(deliveryRefusal(start.session, { ...slackRow, ...missing })).toBe("its files have no stored names");
    }
  });

  it("names the Slack workspace by the row or the thread's own key, and refuses one it would have to guess", () => {
    const spec = { ...specs.slack.eight, teamId: undefined };
    const of = (row: BridgeRow, key = row.key) => deliveryRefusal({ ...spec, key }, row);
    expect(of({ ...slackRow, teamId: "" })).toBeUndefined();
    expect(of({ ...slackRow, teamId: "T02OTHER" })).toMatch(/different Slack workspaces/);
    // A key that is not this thread's address says nothing of its workspace.
    expect(of({ ...slackRow, key: SLACK_ID, teamId: "" })).toMatch(/not known/);
    expect(of({ ...slackRow, key: SLACK_ID })).toBeUndefined();
  });

  it("gives the owner's rights only for the owner's own Slack message, and never by what the params claim", () => {
    const by = (userId: string, actor: Partial<typeof slackApi.actor>) =>
      encoded({ ...slackApi, params: { sessionId: SLACK_ID, input: "x", slack: { userId, ts: "1.2" } }, actor: { ...slackApi.actor, ...actor } });
    expect(by("U03ANA", {}).input.authority).toBe("owner");
    expect(by("U04BO", { id: "usr_bo" }).input.authority).toBe("driver");
    const claimed = by("U03ANA", { via: "app", id: "usr_bo" });
    expect(claimed).not.toHaveProperty("input");
    expect(claimed.params).not.toHaveProperty("slack");
  });

  it("sends no home for a folder two people claim differently", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const [ana, bo] = toHost.welcome[0]!.eight.people;
    expect(encoded({ t: "people", people: [ana!, bo!, { ...ana!, gitEmail: "other@example.com" }] }).people.map((p: { dir: string }) => p.dir)).toEqual([bo!.dir]);
  });
});

describe("a frame from a host at 9", () => {
  it.each(Object.values(toGateway).flat().map((pair) => [pair.nine.t, pair] as const))("is read from %s as today's", (_t, { eight, nine }) => {
    const said = decode(nine, rows) as { frame: CalvinHostToGateway };
    // A 9 host may say more than 8 can: it stays, unread.
    if (eight.t === "hello") expect(said.frame).toMatchObject({ ...eight, protocol: 9 });
    else if (eight.t === "session") expect(said.frame).toMatchObject(eight);
    else expect(wire(said.frame)).toEqual(eight);
  });

  it("answers a request for a session it does not know, and never takes it as one with no session", () => {
    const requests = [toGateway.token[0]!, ...toGateway.preview, ...toGateway.unpreview, ...toGateway["secret-request"], ...toGateway["connection-request"]];
    const answers = requests.map(({ nine }) => decode(nine, none) as any);
    expect(answers.map(({ answer }) => [answer.t, answer.id, !!answer.error])).toEqual([
      ["token", "r5", true], ["previewed", "r8", true], ["previewed", "r9", true], ["secret-asked", "r10", true], ["connection-asked", "r11", true],
    ]);
    expect(decode(toGateway.token[1]!.nine, none)).toHaveProperty("frame");
  });

  it("drops only the reports it does not know from a hello", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect((decode(toGateway.hello[0]!.nine, rowsOf(plainRow)) as any).frame.sessions.map((s: { key: string }) => s.key)).toEqual([PLAIN_ID]);
  });

  it("refuses what 8 has and 9 does not, and events of another session", () => {
    expect(decode({ t: "session-ended" }, rows)).toHaveProperty("refused");
    expect(decode({ t: "journal", sessionId: SLACK_ID, epoch: 1, events: [{ sessionId: PLAIN_ID }] } as never, rows)).toHaveProperty("refused");
    expect(decode({ ...toGateway.delta[0]!.nine, sessionId: SLACK_ID } as never, rows)).toHaveProperty("refused");
  });
});
