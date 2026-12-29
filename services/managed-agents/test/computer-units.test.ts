import { describe, expect, it, vi } from "vitest";

import { personForBot } from "../src/host-protocol/person.js";
import { verifySlackSignature } from "../src/channels/slack-events.js";
import { type ComputerEdgeEnv, gatewayUrl, sizeFor } from "../src/actors/computer/config.js";
import { FAILURE_CODES, failureMessage, failureNotice } from "../src/actors/computer/machine/failure.js";
import { bytesToBase64Url, seal, unseal } from "../src/crypto/seal.js";
import { DEFINITION_REPO_LIMIT, EAGER_REPO_COUNT, botWorkspaceRepos, repositoryFolder, selectBotTokenTarget, selectTokenTarget, workspaceDefinition } from "../src/actors/computer/held-for-org/github.js";
import { constantTimeEqual, hostAuthorized, hostToken } from "../src/actors/computer/host-link/host-token.js";
import { takeHarnessPrefix } from "../src/actors/computer/held-for-org/model-access/harnesses.js";
import {
  IDLE_PARK_MS,
  TRIAL_RECHECK_MS,
  UNPAID_PARK_MS,
  UNPAID_WARN_MS,
  daysUnpaid,
  idleParkMs,
  parkingDecision,
  unpaidStage,
  unpaidWarning,
  unpaidWarningGiven,
} from "../src/actors/computer/machine/parking.js";
import { resolvePlan, sizeTier } from "../src/actors/computer/machine/plan.js";
import { decodeCalvinActionId, parseSessionKey } from "../src/host-protocol/session-key.js";
import {
  decodeInstallState,
  decodeSlack,
  encodeInstallState,
  joinRequestMessages,
  normalizeJob,
  parseInteraction,
  parseSlackEnvelope,
  slackThreadUrl,
} from "../src/slack-api/web-api.js";
import { TEAM_ORG_TTL_MS, TeamOrgCache } from "../src/http/slack/team-orgs.js";
import { decodeAccessId as decodeSlackAccessId, encodeAccessId as encodeSlackAccessId } from "../src/actors/slack/access.js";
import { ThreadAccess, findThreadLinks, forwardedLinked, neutralizeBroadcasts, stripAttribution, threadRefFor } from "../src/slack-api/threads.js";

describe("new-thread harness prefixes", () => {
  it.each([
    ["+claude +smart fix it", { harness: "claude", text: "+smart fix it" }],
    ["+codex +fast fix it", { harness: "codex", text: "+fast fix it" }],
    ["  +CLAUDE\n+default go", { harness: "claude", text: "+default go" }],
    ["+codex go", { harness: "codex", text: "go" }],
    ["+claude", { harness: "claude", text: "" }],
    ["+smart go", { text: "+smart go" }],
    ["use +claude here", { text: "use +claude here" }],
    ["+claude-code go", { text: "+claude-code go" }],
    ["`+codex` go", { text: "`+codex` go" }],
  ])("%s", (input, expected) => expect(takeHarnessPrefix(input)).toEqual(expected));
});

describe("Slack access button ids", () => {
  it("carry the session key base64url, UTF-8, as the runner's prompt ids do", () => {
    const key = "T1:C2:1791495325.000001:é";
    expect(encodeSlackAccessId(key, "allow", "U1")).toBe(`ac:${Buffer.from(key).toString("base64url")}:allow:U1`);
    expect(decodeSlackAccessId(encodeSlackAccessId(key, "deny", "U1"))).toEqual({ sessionKey: key, verb: "deny", userId: "U1" });
    expect(decodeSlackAccessId("ac:a:allow:U1")).toBeUndefined();
    expect(decodeSlackAccessId(`ac:${Buffer.from([0xff]).toString("base64url")}:allow:U1`)).toBeUndefined();
  });
});

describe("host tokens", () => {
  it("derives one token per organization with a gateway-only key", async () => {
    const a = await hostToken("key", "org_a");
    expect(a).toMatch(/^sph_[A-Za-z0-9_-]{43}$/);
    expect(await hostToken("key", "org_a")).toBe(a);
    expect(await hostToken("key", "org_b")).not.toBe(a);
    expect(await hostToken("other-key", "org_a")).not.toBe(a);
  });

  it("admits only the organization's own token; no key, no host", async () => {
    const token = await hostToken("key", "org_a");
    expect(await hostAuthorized(token, "org_a", "key")).toBe(true);
    expect(await hostAuthorized(token, "org_b", "key")).toBe(false);
    expect(await hostAuthorized(token, null, "key")).toBe(false);
    expect(await hostAuthorized(undefined, "org_a", "key")).toBe(false);
    expect(await hostAuthorized(token, "org_a", undefined)).toBe(false);
    expect(constantTimeEqual("abc", "abd")).toBe(false);
  });
});

describe("computer config and vocabulary", () => {
  it("sizes by plan", () => {
    const env = { ACCOUNTS: {} as DurableObjectNamespace } as ComputerEdgeEnv;
    expect(sizeFor(env, "default")).toBe("Standard_D2as_v7");
    expect(sizeFor({ ...env, COMPUTER_MAX_SIZE: "Standard_D8as_v7" }, "max")).toBe("Standard_D8as_v7");
    expect(sizeFor({ ...env, COMPUTER_MAX_SIZE: "Standard_D8as_v7" }, "default")).toBe("Standard_D2as_v7");
    // The former name still works; the new one wins.
    expect(sizeFor({ ...env, COMPUTER_PAID_SIZE: "Standard_D4as_v7" }, "max")).toBe("Standard_D4as_v7");
    expect(sizeFor({ ...env, COMPUTER_PAID_SIZE: "Standard_D4as_v7", COMPUTER_MAX_SIZE: "Standard_D8as_v7" }, "max")).toBe("Standard_D8as_v7");
    expect(sizeFor({ ...env, COMPUTER_MAX_SIZE: "" }, "max")).toBe("Standard_D2as_v7");
  });

  it("builds the gateway URL the host dials", () => {
    expect(gatewayUrl("wss://managedagents.opencomputer.dev", "org_01H")).toBe(
      "wss://managedagents.opencomputer.dev/v1/computer/host?organizationId=org_01H",
    );
    expect(gatewayUrl("https://x.dev/", "a:b")).toBe("wss://x.dev/v1/computer/host?organizationId=a%3Ab");
  });

  // Work 111: one catalog of sentences, for the dashboard and for Slack.
  it("says whose side a failure is on and that the files are safe, and names no cloud", () => {
    for (const code of FAILURE_CODES) {
      for (const text of [failureMessage(code), failureNotice(code, "https://app.opencomputer.dev")]) {
        expect(text).not.toMatch(/azure|eastus|Standard_|Microsoft|oc-org|zone|quota|\{page\}|undefined/i);
        if (code !== "not_configured") expect(text).toContain("This is on our side, not your plan or billing, and your files are safe.");
      }
    }
    expect(failureMessage("capacity")).toBe(
      "Our cloud provider has no machine free for your computer right now. This is on our side, not your plan or billing, and your files are safe. Try again later.",
    );
  });

  it("tells a thread why its message waits, and where to try again when that can help", () => {
    expect(failureNotice("capacity", "https://app.opencomputer.dev")).toBe(
      "Our cloud provider has no machine free for your computer right now. This is on our side, not your plan or billing, and your files are safe. Your message is waiting. Open the Computer page on app.opencomputer.dev to try again later.",
    );
    expect(failureNotice("inconsistent", "https://app.opencomputer.dev")).toMatch(/Your message is waiting\. Trying again will not fix it: contact support\.$/);
    expect(failureNotice("not_configured", "http://localhost:8787")).toBe("Computers are not available yet. Your message is waiting.");
  });

  it("gives a code it does not know the general sentence", () => {
    expect(failureMessage(null)).toBe(failureMessage("internal"));
    expect(failureMessage("from_a_newer_version")).toBe(failureMessage("internal"));
  });
});

describe("parking decision", () => {
  const base = { plan: "free" as const, state: "ready", hostConnected: true, busySessions: 0, lastActivityAt: 0, now: IDLE_PARK_MS };
  it("parks a free, idle, ready computer after two hours", () => {
    expect(parkingDecision(base)).toEqual({ park: true, recheckAt: null });
    expect(parkingDecision({ ...base, now: IDLE_PARK_MS - 1 })).toEqual({ park: false, recheckAt: IDLE_PARK_MS });
  });
  it("never parks paid, busy or non-ready computers", () => {
    expect(parkingDecision({ ...base, plan: "paid" }).park).toBe(false);
    expect(parkingDecision({ ...base, busySessions: 1 }).park).toBe(false);
    expect(parkingDecision({ ...base, state: "provisioning" })).toEqual({ park: false, recheckAt: null });
    // Free computers park after 30 idle minutes by default; configurable within bounds.
    expect(IDLE_PARK_MS).toBe(30 * 60_000);
    expect(parkingDecision({ ...base, now: 10 * 60_000, idleMs: 10 * 60_000 }).park).toBe(true);
  });
  it("never parks a warm pool computer", () => {
    expect(parkingDecision({ ...base, pool: true })).toEqual({ park: false, recheckAt: null });
  });
  it("does not trust session statuses while the host is away", () => {
    expect(parkingDecision({ ...base, hostConnected: false, busySessions: 3 }).park).toBe(true);
  });
  it("parks an unpaid paid computer like a free one, never mid-work", () => {
    expect(parkingDecision({ ...base, plan: "paid", unpaid: true })).toEqual({ park: true, recheckAt: null });
    expect(parkingDecision({ ...base, plan: "paid", unpaid: true, busySessions: 1 }).park).toBe(false);
    expect(parkingDecision({ ...base, plan: "paid", unpaid: true, pool: true }).park).toBe(false);
  });
  it("keeps a free computer on during its trial, and looks again when the trial ends", () => {
    const trialEndsAt = base.now + 60 * 60_000;
    expect(parkingDecision({ ...base, trialEndsAt })).toEqual({ park: false, recheckAt: base.now + TRIAL_RECHECK_MS });
    expect(parkingDecision({ ...base, trialEndsAt: base.now + 60_000 })).toEqual({ park: false, recheckAt: base.now + 60_000 });
    // Over by the clock but not yet halted (billing lags): parks when idle, as free does.
    expect(parkingDecision({ ...base, trialEndsAt: base.now })).toEqual({ park: true, recheckAt: null });
    expect(parkingDecision({ ...base, trialEndsAt: null })).toEqual({ park: true, recheckAt: null });
    // A warm pool computer is never in a trial's way.
    expect(parkingDecision({ ...base, pool: true, trialEndsAt })).toEqual({ park: false, recheckAt: null });
  });
  it("parks a free computer billing refuses without waiting to be idle, never mid-work", () => {
    const active = { ...base, lastActivityAt: base.now, trialEndsAt: base.now + 60 * 60_000, halted: true };
    expect(parkingDecision(active)).toEqual({ park: true, recheckAt: null });
    expect(parkingDecision({ ...active, busySessions: 1 })).toEqual({ park: false, recheckAt: active.now + TRIAL_RECHECK_MS });
    // `halted` is about free organizations; a paid one goes through the unpaid clock.
    expect(parkingDecision({ ...active, plan: "paid" }).park).toBe(false);
  });
  it("parks an unpaid computer without waiting to be idle: preview traffic does not keep it", () => {
    expect(parkingDecision({ ...base, plan: "paid", unpaid: true, lastActivityAt: base.now })).toEqual({ park: true, recheckAt: null });
    expect(parkingDecision({ ...base, plan: "paid", unpaid: true, lastActivityAt: base.now, busySessions: 1 }).park).toBe(false);
  });
});

describe("unpaid computers (work 086)", () => {
  const day = 24 * 60 * 60_000;
  const haltedAt = 1_000 * day;
  it("does nothing before day 6 or when billing admits the organization", () => {
    expect(unpaidStage({ haltedAt: null, warnedAt: null, now: haltedAt + 30 * day })).toBe("none");
    expect(unpaidStage({ haltedAt, warnedAt: null, now: haltedAt + UNPAID_WARN_MS - 1 })).toBe("none");
  });
  it("warns on day 6 and parks on day 7", () => {
    expect(UNPAID_WARN_MS).toBe(6 * day);
    expect(UNPAID_PARK_MS).toBe(7 * day);
    expect(unpaidStage({ haltedAt, warnedAt: null, now: haltedAt + 6 * day })).toBe("warn");
    const warnedAt = haltedAt + 6 * day;
    expect(unpaidStage({ haltedAt, warnedAt, now: haltedAt + 7 * day - 1 })).toBe("wait");
    expect(unpaidStage({ haltedAt, warnedAt, now: haltedAt + 7 * day })).toBe("park");
  });
  it("parks no sooner than a day after the warning", () => {
    // First seen on day 9: warned now, parked tomorrow.
    expect(unpaidStage({ haltedAt, warnedAt: null, now: haltedAt + 9 * day })).toBe("warn");
    expect(unpaidStage({ haltedAt, warnedAt: haltedAt + 9 * day, now: haltedAt + 10 * day - 1 })).toBe("wait");
    expect(unpaidStage({ haltedAt, warnedAt: haltedAt + 9 * day, now: haltedAt + 10 * day })).toBe("park");
  });
  it("does not count a warning for an earlier halt", () => {
    expect(unpaidStage({ haltedAt, warnedAt: haltedAt - day, now: haltedAt + 7 * day })).toBe("warn");
  });
  it("counts a warning given only once delivered, or when nobody can be reached", () => {
    expect(unpaidWarningGiven({ reachable: true, sent: true })).toBe(true);
    expect(unpaidWarningGiven({ reachable: true, sent: false })).toBe(false);
    expect(unpaidWarningGiven({ reachable: false, sent: false })).toBe(true);
  });
  it("counts whole days and links billing", () => {
    expect(daysUnpaid(haltedAt, haltedAt + 7 * day + 5)).toBe(7);
    expect(unpaidWarning("https://app.opencomputer.dev")).toContain("https://app.opencomputer.dev/billing");
  });
});

describe("plan resolution", () => {
  const billing = (fields: { paid?: boolean; usagePlan?: "base" | "pro" | "max" | null }) => ({
    checkAdmission: async () => ({ allowed: true, isHalted: false, haltedAt: null, reason: null as null, ...fields }),
  });
  it("reads `paid` from the billing service and defaults to paid when it cannot tell", async () => {
    expect(await resolvePlan(billing({ paid: false }), "o")).toEqual({ plan: "free", known: true, usagePlan: null, haltedAt: null, trialEndsAt: null });
    expect(await resolvePlan(billing({ paid: true }), "o")).toEqual({ plan: "paid", known: true, usagePlan: null, haltedAt: null, trialEndsAt: null });
    expect(await resolvePlan(billing({}), "o")).toEqual({ plan: "paid", known: false, usagePlan: null, haltedAt: null, trialEndsAt: null });
    expect(await resolvePlan(undefined, "o")).toEqual({ plan: "paid", known: false, usagePlan: null, haltedAt: null, trialEndsAt: null });
    expect(await resolvePlan({ checkAdmission: async () => Promise.reject(new Error("down")) }, "o")).toEqual({ plan: "paid", known: false, usagePlan: null, haltedAt: null, trialEndsAt: null });
  });
  it("reads since when billing refuses the organization, in ms; admitted (the fallback) is not refused", async () => {
    const halted = (allowed: boolean) => ({
      checkAdmission: async () => ({ allowed, isHalted: true, haltedAt: 1_700_000_000, reason: null as null, paid: true }),
    });
    expect((await resolvePlan(halted(false), "o")).haltedAt).toBe(1_700_000_000_000);
    expect((await resolvePlan(halted(true), "o")).haltedAt).toBeNull();
  });
  it("reads when a free organization's trial ends, in ms; a service that predates it says none", async () => {
    const trial = { checkAdmission: async () => ({ allowed: true, isHalted: false, haltedAt: null, reason: null as null, paid: false, trialEndsAt: 1_793_500_000 }) };
    expect((await resolvePlan(trial, "o")).trialEndsAt).toBe(1_793_500_000_000);
    expect((await resolvePlan(billing({ paid: false }), "o")).trialEndsAt).toBeNull();
  });
  it("reads the usage plan: only max gets the bigger size, and an absent one resizes nothing", async () => {
    expect(await resolvePlan(billing({ paid: true, usagePlan: "max" }), "o")).toEqual({ plan: "paid", known: true, usagePlan: "max", haltedAt: null, trialEndsAt: null });
    expect(await resolvePlan(billing({ paid: true, usagePlan: "pro" }), "o")).toEqual({ plan: "paid", known: true, usagePlan: "pro", haltedAt: null, trialEndsAt: null });
    // null from a service that knows the field: no plan, the default size.
    expect(await resolvePlan(billing({ paid: false, usagePlan: null }), "o")).toEqual({ plan: "free", known: true, usagePlan: "base", haltedAt: null, trialEndsAt: null });
    expect(sizeTier("max")).toBe("max");
    expect(sizeTier("pro")).toBe("default");
    expect(sizeTier("base")).toBe("default");
    expect(sizeTier(null)).toBeNull();
  });
});

async function sign(secret: string, timestamp: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${timestamp}:${body}`)));
  return `v0=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

describe("Slack", () => {
  it("verifies v0 signatures within five minutes", async () => {
    const now = 1_800_000_000_000;
    const ts = String(now / 1000);
    const headers = (signature: string, timestamp = ts) => new Headers({ "x-slack-signature": signature, "x-slack-request-timestamp": timestamp });
    const good = await sign("secret", ts, "{}");
    expect(await verifySlackSignature("{}", headers(good), "secret", now)).toBe(true);
    expect(await verifySlackSignature("{ }", headers(good), "secret", now)).toBe(false);
    expect(await verifySlackSignature("{}", headers(good), "other", now)).toBe(false);
    expect(await verifySlackSignature("{}", headers(good), "secret", now + 6 * 60_000)).toBe(false);
  });

  it("keeps a forwarded message's copy, which Slack sends in attachments, and skips link previews", () => {
    const event = (text: string) => ({
      type: "event_callback",
      event_id: "Ev2",
      team_id: "T1",
      event: {
        type: "app_mention",
        channel: "C1",
        user: "U1",
        text,
        ts: "2.2",
        attachments: [
          {
            // Slack's shape for a forward: both flags.
            is_share: true,
            is_msg_unfurl: true,
            from_url: "https://acme.slack.com/archives/C9/p1793394313352819",
            author_name: "Alec Watts",
            channel_name: "autumn-kino",
            ts: "1793394313.352819",
            text: "Checkout succeeded &amp; still on Free",
          },
          { is_msg_unfurl: true, text: "a link preview" },
        ],
      },
    });
    const parsed = parseSlackEnvelope(event("<@UBOT> check please"));
    if (parsed.kind !== "message") throw new Error(parsed.kind);
    expect(parsed.job.forwarded).toEqual([
      { url: "https://acme.slack.com/archives/C9/p1793394313352819", author: "Alec Watts", channel: "autumn-kino", ts: "1793394313.352819", text: "Checkout succeeded &amp; still on Free" },
    ]);
    expect(normalizeJob(parsed.job, "UBOT")?.text).toBe("check please");
    expect(forwardedLinked(parsed.job.forwarded)).toEqual([
      {
        url: "https://acme.slack.com/archives/C9/p1793394313352819",
        ok: true,
        forwarded: true,
        where: "#autumn-kino",
        messages: [{ name: "Alec Watts", ts: "1793394313.352819", text: "Checkout succeeded & still on Free" }],
      },
    ]);
    // A forward with no comment still reaches the session.
    const bare = parseSlackEnvelope(event(""));
    expect(bare.kind).toBe("message");
    if (bare.kind === "message") expect(normalizeJob(bare.job, "UBOT")).not.toBeNull();
  });

  it("parses challenges, messages, stops and ignores bots", () => {
    expect(parseSlackEnvelope({ type: "url_verification", challenge: "c" })).toEqual({ kind: "challenge", challenge: "c" });
    const parsed = parseSlackEnvelope(
      {
        type: "event_callback",
        event_id: "Ev1",
        team_id: "T1",
        event: {
          type: "app_mention",
          channel: "C1",
          user: "U1",
          text: "<@UBOT> hi",
          ts: "1.1",
          files: [{ id: "F1", name: "a.png", url_private: "https://files.slack.com/a", preview: "nope" }],
        },
      },
      5,
    );
    expect(parsed).toEqual({
      kind: "message",
      job: {
        eventId: "Ev1",
        teamId: "T1",
        channelId: "C1",
        threadTs: "1.1",
        messageTs: "1.1",
        userId: "U1",
        text: "<@UBOT> hi",
        files: [{ id: "F1", name: "a.png", url_private: "https://files.slack.com/a" }],
        mentioned: true,
        receivedAt: 5,
      },
    });
    expect(parseSlackEnvelope({ type: "event_callback", event_id: "E", team_id: "T", event: { type: "message", bot_id: "B", channel: "C", user: "U", text: "x", ts: "1" } }).kind).toBe("ignored");
    expect(parseSlackEnvelope({ type: "event_callback", event_id: "E", team_id: "T", event: { type: "app_uninstalled" } })).toEqual({ kind: "revoked", teamId: "T" });
    expect(parseSlackEnvelope({ type: "event_callback", event_id: "E", team_id: "T", event: { type: "tokens_revoked", tokens: { bot: ["UBOT"] } } })).toEqual({ kind: "revoked", teamId: "T" });
    // Only people's tokens revoked: the bot still works.
    expect(parseSlackEnvelope({ type: "event_callback", event_id: "E", team_id: "T", event: { type: "tokens_revoked", tokens: { oauth: ["U1"] } } }).kind).toBe("ignored");
    expect(parseSlackEnvelope({ type: "event_callback", event_id: "E", team_id: "T", event: { type: "agent_session_stopped", channel: "C", thread_ts: "1.1" } })).toEqual({
      kind: "stop",
      teamId: "T",
      channelId: "C",
      threadTs: "1.1",
      eventId: "E",
    });
    // Work 112: who pressed stop.
    expect(parseSlackEnvelope({ type: "event_callback", event_id: "E", team_id: "T", event: { type: "agent_session_stopped", channel: "C", thread_ts: "1.1", user: "U1" } })).toEqual({
      kind: "stop",
      teamId: "T",
      channelId: "C",
      threadTs: "1.1",
      userId: "U1",
      eventId: "E",
    });
  });

  it("normalizes text: strips this app's mention, decodes, notices other mentions", () => {
    const job = { eventId: "E", teamId: "T", channelId: "C", threadTs: "1", messageTs: "2", userId: "U", text: "", mentioned: false, receivedAt: 0 };
    expect(normalizeJob({ ...job, text: "<@UBOT> run a &amp;&amp; b" }, "UBOT")).toMatchObject({ text: "run a && b", mentioned: true, mentionsOthers: false });
    expect(normalizeJob({ ...job, text: "<@U2> can you look" }, "UBOT")).toMatchObject({ mentioned: false, mentionsOthers: true });
    expect(normalizeJob({ ...job, text: "<@UBOT>" }, "UBOT")).toBeNull();
    expect(decodeSlack("<https://x.dev|x.dev> <#C1|general>")).toBe("x.dev #general");
  });

  it("round-trips the install state and refuses forgeries", () => {
    const state = encodeInstallState("org_01H", "n".repeat(43));
    expect(decodeInstallState(state)).toEqual({ accountId: "org_01H", nonce: "n".repeat(43) });
    expect(decodeInstallState("garbage")).toBeNull();
    expect(decodeInstallState(`${state}.extra`)).toBeNull();
    expect(decodeInstallState("b3JnXzAxSA.short")).toBeNull();
  });

  it("parses interactions, prompt buttons, session keys and thread links", () => {
    const body = new URLSearchParams({ payload: JSON.stringify({ type: "block_actions", team: { id: "T1" } }) }).toString();
    expect(parseInteraction(body)).toMatchObject({ type: "block_actions", team: { id: "T1" } });
    expect(parseInteraction("x=1")).toBeNull();
    const key = "T1:C1:1.1";
    const id = `p:${btoa(key).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")}:prompt1:yes`;
    expect(decodeCalvinActionId(id)).toEqual({ sessionKey: key, promptId: "prompt1", value: "yes" });
    // As the runner encodes it (computer/src/action-ids.ts): UTF-8, base64url.
    const unicode = "T1:C1:1.1:é";
    expect(decodeCalvinActionId(`p:${Buffer.from(unicode).toString("base64url")}:p2:no`)).toEqual({ sessionKey: unicode, promptId: "p2", value: "no" });
    expect(decodeCalvinActionId("p:a:p2:no")).toBeNull();
    expect(parseSessionKey(key)).toEqual({ teamId: "T1", channelId: "C1", threadTs: "1.1" });
    expect(slackThreadUrl("T1", "C1", "1.1")).toBe("https://app.slack.com/client/T1/C1/thread/C1-1.1");
    expect(slackThreadUrl(null, "C1", "1.1")).toBeNull();
  });

  it("words join requests without naming an organization", () => {
    const settingsUrl = "https://app.example/settings";
    const both = joinRequestMessages({ requesterUserId: "U2", installerUserId: "U1", settingsUrl });
    expect(both.requester).toContain("set up by <@U1>");
    expect(both.installer).toContain("<@U2> just tried");
    expect(both.installer).toContain(settingsUrl);
    expect(joinRequestMessages({ requesterUserId: "U2", installerUserId: null, settingsUrl })).toEqual({
      requester: "This Slack workspace already works with OpenComputer. Ask a teammate who uses it to invite you.",
      installer: null,
    });
    // The installer trying again from another organization: nobody to invite.
    const self = joinRequestMessages({ requesterUserId: "U1", installerUserId: "U1", settingsUrl });
    expect(self.installer).toBeNull();
    expect(self.requester).toContain("another organization you set it up for");
  });
});

describe("GitHub for the computer", () => {
  const installations = [
    { id: "gh_acme", accountLogin: "Acme" },
    { id: "gh_bob", accountLogin: "bob" },
  ];
  const repositories = [
    { installationId: "gh_acme", fullName: "Acme/api", defaultBranch: "main", archived: false },
    { installationId: "gh_acme", fullName: "Acme/web", defaultBranch: "trunk", archived: false },
    { installationId: "gh_bob", fullName: "bob/web", defaultBranch: "main", archived: false },
    { installationId: "gh_bob", fullName: "bob/old", defaultBranch: "main", archived: true },
  ];

  it("mints from the installation that owns the repositories, narrowed to them", () => {
    expect(selectTokenTarget(["acme/api", "Acme/web.git"], installations, repositories)).toEqual({
      ok: true,
      installationId: "gh_acme",
      repositories: ["api", "web"],
    });
    expect(selectTokenTarget(["api"], installations, repositories)).toEqual({ ok: true, installationId: "gh_acme", repositories: ["api"] });
    expect(selectTokenTarget(["web"], installations, repositories)).toMatchObject({ ok: false, error: expect.stringMatching(/ambiguous/) });
    expect(selectTokenTarget(["acme/api", "bob/web"], installations, repositories)).toMatchObject({ ok: false, error: expect.stringMatching(/different GitHub accounts/) });
    expect(selectTokenTarget(["stranger/x"], installations, repositories)).toMatchObject({ ok: false, error: expect.stringMatching(/not in a GitHub account connected/) });
    expect(selectTokenTarget(undefined, installations, repositories)).toEqual({ ok: true, installationId: "gh_acme" });
    expect(selectTokenTarget(["a/b"], [], [])).toMatchObject({ ok: false, error: expect.stringMatching(/not connected/) });
  });

  it("gives a published bot those of its own repositories it asks for, by id, and never an installation", () => {
    const listed = [
      { id: 1, installationId: "gh_acme", fullName: "Acme/api", defaultBranch: "main", archived: false },
      { id: 2, installationId: "gh_acme", fullName: "Acme/web", defaultBranch: "main", archived: false },
      { id: 3, installationId: "gh_bob", fullName: "bob/web", defaultBranch: "main", archived: false },
      // Another repository has since taken the name the bot's row 4 was seen by.
      { id: 4, installationId: "gh_acme", fullName: "Acme/renamed", defaultBranch: "main", archived: false },
      { id: 5, installationId: "gh_acme", fullName: "Acme/old-name", defaultBranch: "main", archived: false },
      { id: 6, installationId: "gh_gone", fullName: "gone/x", defaultBranch: "main", archived: false },
    ];
    type Row = [number, string, "write"?];
    const pick = (repos: string[] | undefined, ...rows: Row[]) => selectBotTokenTarget(repos, rows.map(([id, fullName, rights]) => ({ id, fullName, rights: rights ?? "read" as const })), installations, listed);
    const [api, web, bobs, renamed, gone] = [[1, "Acme/api"], [2, "Acme/web"], [3, "bob/web"], [4, "Acme/old-name"], [6, "gone/x"]] as [Row, Row, Row, Row, Row];
    const given = (...repositoryIds: number[]) => ({ ok: true, installationId: "gh_acme", repositoryIds, rights: "read" });
    const refusedFor = (error: RegExp) => ({ ok: false, error: expect.stringMatching(error) });

    expect(pick(["acme/api"], api, web)).toEqual(given(1));
    expect(pick(["acme/api", "Acme/web.git"], api)).toEqual(given(1));
    expect(pick(["Acme/web"], api)).toEqual(refusedFor(/not given acme\/web/));
    for (const none of [undefined, [], [" "]]) {
      expect(pick(none, api, web)).toEqual(given(1, 2));
      expect(pick(none)).toEqual(refusedFor(/no repository/));
    }
    expect(pick(["old-name"], renamed)).toEqual(given(4));
    expect(pick(["acme/old-name"], renamed, api)).toEqual(given(4));
    expect(pick(["web"], web, bobs)).toEqual(refusedFor(/ambiguous/));
    expect(pick(["acme/api", "bob/web"], api, bobs)).toEqual(refusedFor(/different GitHub accounts/));
    expect(pick(undefined, bobs, api)).toEqual(given(1));
    expect(pick(undefined, gone)).toEqual(refusedFor(/no repository/));

    // One token has the same rights to all it covers.
    const writes: Row = [1, "Acme/api", "write"];
    expect(pick(["acme/api"], writes, web)).toEqual({ ...given(1), rights: "write" });
    expect(pick(["acme/api", "acme/web"], writes, web)).toEqual(given(1, 2));
    expect(pick(["acme/web"], writes, web)).toEqual(given(2));
    expect(pick(undefined, web, bobs, writes)).toEqual({ ...given(1), rights: "write" });
  });

  // The host removes a clone whose name or remote changes, and what only it had is lost.
  it("lists a bot's repositories by the folder each was given and the name its id has now, and none that is not listed", () => {
    const listed = (...of: [number, string][]) => of.map(([id, fullName]) => ({ id, fullName, installationId: "gh", defaultBranch: "main", archived: false }));
    const rows = [{ id: 1, fullName: "Acme/api", folder: "api", rights: "read" as const }];
    const at = (fullName: string) => [{ name: "api", remote: `https://github.com/${fullName}`, branch: "main" }];

    expect(botWorkspaceRepos(rows, listed([1, "Acme/api"]))).toEqual(at("Acme/api"));
    // Renamed, and its old name another repository's or nobody's.
    expect(botWorkspaceRepos(rows, listed([1, "Acme/core"]))).toEqual(at("Acme/core"));
    expect(botWorkspaceRepos(rows, listed([2, "Acme/api"], [1, "Acme/core"]))).toEqual(at("Acme/core"));
    // Not listed: never by its name, which may be another's.
    expect(botWorkspaceRepos(rows, listed([2, "Acme/api"]))).toEqual([]);
    expect(botWorkspaceRepos(rows, [])).toEqual([]);

    // The host refuses a session with more. Which are listed is by the rows alone, so one that comes back moves no other.
    const many = Array.from({ length: 502 }, (_, n) => ({ id: n + 1, fullName: `Acme/r${n + 1}`, folder: `r${n + 1}`, rights: "read" as const }));
    const all = listed(...many.map(({ id, fullName }) => [id, fullName] as [number, string]));
    expect(botWorkspaceRepos(many, all).map(({ name }) => name)).toEqual(many.slice(0, 500).map(({ folder }) => folder));
    expect(botWorkspaceRepos(many, all.slice(1))).toHaveLength(499);
  });

  it("names a bot's folder as the host takes it, and as no other of the bot's is named", () => {
    const folder = (fullName: string, ...taken: string[]) => repositoryFolder({ id: 7, fullName }, new Set(taken));
    expect([folder("Acme/web"), folder("Acme/.github"), folder("Acme/a.b_c-d")]).toEqual(["web", "github", "a.b_c-d"]);
    for (const none of ["_", "-", "__", "."]) expect(folder(`Acme/${none}`)).toBe(`Acme-${none}`);
    expect(folder("_/_")).toBe("repository-7");
    expect(folder("Acme/WEB", "web")).toBe("Acme-WEB");
    expect(folder("Acme/web", "web", "acme-web")).toBe("repository-7");
    expect(folder("Acme/web", "web", "acme-web", "repository-7", "repository-7-2")).toBe("repository-7-3");
  });

  it("signs a published bot's commits by its own name, as far as git would take it", () => {
    const names = (["Triage", "Ann's <bot>\n", " .: ", "", null] as const).map((name) => personForBot("cs_1", name).gitName);
    expect(names).toEqual(["Triage", "Ann's  bot", "Computer", "Computer", "Computer"]);
  });

  it("builds the welcome definition in Calvin's shape", () => {
    const definition = workspaceDefinition("organization", repositories);
    expect(definition).toEqual({
      name: "organization",
      about: expect.any(String),
      repos: [
        { name: "api", remote: "https://github.com/Acme/api", branch: "main" },
        { name: "Acme-web", remote: "https://github.com/Acme/web", branch: "trunk" },
        { name: "bob-web", remote: "https://github.com/bob/web", branch: "main" },
      ],
      rootFiles: { "AGENTS.md": "computer/AGENTS.md" },
    });
    const many = Array.from({ length: DEFINITION_REPO_LIMIT + 5 }, (_, i) => ({ installationId: "x", fullName: `o/r${i}`, defaultBranch: "", archived: false }));
    expect(workspaceDefinition("organization", many).repos).toHaveLength(DEFINITION_REPO_LIMIT);
  });

  it("clones the most recently pushed eagerly, the rest lazily, and carries index metadata", () => {
    const pushed = (fullName: string, day: number, extra = {}) => ({
      installationId: "x",
      fullName,
      defaultBranch: "main",
      archived: false,
      pushedAt: `2026-10-${String(day).padStart(2, "0")}T12:34:56Z`,
      ...extra,
    });
    const repos = workspaceDefinition("organization", [
      pushed("o/a", 1),
      pushed("o/b", 9, { description: "The API", language: "Go" }),
      pushed("o/c", 5),
      pushed("o/d", 7),
      pushed("o/e", 3),
    ]).repos;
    expect(repos.map((r) => [r.name, r.clone ?? "eager"])).toEqual([["a", "lazy"], ["b", "eager"], ["c", "eager"], ["d", "eager"], ["e", "lazy"]]);
    expect(repos[1]).toMatchObject({ description: "The API", language: "Go", pushedAt: "2026-10-09" });
    expect(EAGER_REPO_COUNT).toBe(3);
    // Pushes within a day do not reorder the eager set (each change would re-send the definition).
    const sameDay = (hour: string) => workspaceDefinition("organization", [pushed("o/a", 12), pushed("o/b", 12), pushed("o/c", 12), { ...pushed("o/d", 12), pushedAt: `2026-10-12T${hour}:00:00Z` }]);
    expect(sameDay("23")).toEqual(sameDay("01"));
    expect(sameDay("23").repos.find((r) => r.name === "d")?.clone).toBe("lazy");
    // Over the limit, the most recently pushed are kept.
    const many = Array.from({ length: DEFINITION_REPO_LIMIT + 1 }, (_, i) => pushed(`o/r${i}`, i === 0 ? 1 : 2));
    expect(workspaceDefinition("organization", many).repos.map((r) => r.name)).not.toContain("r0");
  });

  it("marks the knowledge repository, eager and outside the cut", () => {
    const pushed = (fullName: string, day: number) => ({
      installationId: "x",
      fullName,
      defaultBranch: "main",
      archived: false,
      pushedAt: `2026-10-${String(day).padStart(2, "0")}T12:00:00Z`,
    });
    // The oldest push of all: without the role it would be cut and, kept, lazy.
    const many = [pushed("o/notes", 1), ...Array.from({ length: DEFINITION_REPO_LIMIT + 1 }, (_, i) => pushed(`o/r${i}`, 2))];
    const repos = workspaceDefinition("organization", many, "O/Notes").repos;
    expect(repos).toHaveLength(DEFINITION_REPO_LIMIT + 1);
    expect(repos.find((r) => r.name === "notes")).toEqual({
      name: "notes",
      remote: "https://github.com/o/notes",
      branch: "main",
      role: "knowledge",
      pushedAt: "2026-10-01",
    });
    expect(repos.filter((r) => r.role === "knowledge")).toHaveLength(1);
    expect(repos.filter((r) => r.clone !== "lazy")).toHaveLength(EAGER_REPO_COUNT + 1);
    // Without one, or naming a repository the connection does not reach, nothing is marked.
    expect(workspaceDefinition("organization", many).repos.some((r) => r.role)).toBe(false);
    expect(workspaceDefinition("organization", many, "o/elsewhere").repos.some((r) => r.role)).toBe(false);
  });

  it("lists the organization's memory repository last, eager, out of a GitHub repository's way", () => {
    const repo = (fullName: string) => ({ installationId: "x", fullName, defaultBranch: "main", archived: false });
    const remote = "https://acme.code.storage/memory-acct.git";
    const repos = workspaceDefinition("organization", [repo("o/api")], undefined, remote).repos;
    expect(repos.at(-1)).toEqual({ name: "memory", remote, branch: "main", role: "memory" });
    const clash = workspaceDefinition("organization", [repo("o/memory")], undefined, remote).repos;
    expect(clash.map((r) => r.name)).toEqual(["memory", "opencomputer-memory"]);
    expect(workspaceDefinition("organization", [repo("o/api")]).repos.some((r) => r.role === "memory")).toBe(false);
  });
});

describe("idle park setting", () => {
  it("accepts whole minutes from 5 to 1440 and falls back otherwise", () => {
    expect(idleParkMs("45")).toBe(45 * 60_000);
    expect(idleParkMs(undefined)).toBe(IDLE_PARK_MS);
    expect(idleParkMs("2")).toBe(IDLE_PARK_MS);
    expect(idleParkMs("abc")).toBe(IDLE_PARK_MS);
  });
});

describe("Slack workspace → organization cache", () => {
  it("asks the team router once per minute per workspace in an isolate, and never remembers an unlinked one", async () => {
    let now = 1_000;
    const cache = new TeamOrgCache(TEAM_ORG_TTL_MS, () => now);
    const asked: string[] = [];
    const links: Record<string, string | null> = { T1: "org_a", T2: null };
    const lookup = (teamId: string) => () => {
      asked.push(teamId);
      return Promise.resolve(links[teamId] ?? null);
    };

    expect(await cache.get("T1", lookup("T1"))).toEqual({ org: "org_a", cached: null });
    now += TEAM_ORG_TTL_MS - 1;
    expect(await cache.get("T1", lookup("T1"))).toEqual({ org: "org_a", cached: "memory" });
    expect(asked).toEqual(["T1"]);
    // Past the minute: asked again, and a relink is seen.
    links.T1 = "org_b";
    now += 1;
    expect((await cache.get("T1", lookup("T1"))).org).toBe("org_b");
    expect(asked).toEqual(["T1", "T1"]);

    // Unlinked: asked every time, so an install links at once.
    expect((await cache.get("T2", lookup("T2"))).org).toBeNull();
    links.T2 = "org_c";
    expect((await cache.get("T2", lookup("T2"))).org).toBe("org_c");
    expect(asked).toEqual(["T1", "T1", "T2", "T2"]);

    // Forgotten (a release here): the next event asks.
    await cache.forget("T2");
    links.T2 = null;
    expect((await cache.get("T2", lookup("T2"))).org).toBeNull();
    // Remembered (an install here): no lookup.
    await cache.remember("T3", "org_d");
    expect(await cache.get("T3", lookup("T3"))).toEqual({ org: "org_d", cached: "memory" });
    expect(asked).toEqual(["T1", "T1", "T2", "T2", "T2"]);
  });

  it("shares links between isolates through the colo layer, and survives its failures", async () => {
    const colo = new Map<string, string>();
    const shared = {
      get: async (teamId: string) => colo.get(teamId) ?? null,
      put: async (teamId: string, org: string) => void colo.set(teamId, org),
      delete: async (teamId: string) => void colo.delete(teamId),
    };
    const asked: string[] = [];
    const lookup = (teamId: string) => async () => (asked.push(teamId), "org_a");
    const first = new TeamOrgCache(TEAM_ORG_TTL_MS, Date.now, () => shared);
    const second = new TeamOrgCache(TEAM_ORG_TTL_MS, Date.now, () => shared);

    expect(await first.get("T1", lookup("T1"))).toEqual({ org: "org_a", cached: null });
    // Another isolate in the colo: no link-object call, then its own memory.
    expect(await second.get("T1", lookup("T1"))).toEqual({ org: "org_a", cached: "colo" });
    expect(await second.get("T1", lookup("T1"))).toEqual({ org: "org_a", cached: "memory" });
    expect(asked).toEqual(["T1"]);
    // A release forgets it in the colo too.
    await first.forget("T1");
    expect(colo.has("T1")).toBe(false);

    // A failing colo layer is a miss, never an error.
    const broken = new TeamOrgCache(TEAM_ORG_TTL_MS, Date.now, () => ({
      get: () => Promise.reject(new Error("cache down")),
      put: () => Promise.reject(new Error("cache down")),
      delete: () => Promise.reject(new Error("cache down")),
    }));
    expect(await broken.get("T9", lookup("T9"))).toEqual({ org: "org_a", cached: null });
    await broken.forget("T9");
  });
});

describe("sealing keys (work 068 §3d)", () => {
  it("derives each (master key, purpose) key once, and a new one for another purpose or master key", async () => {
    const master = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const other = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const derive = vi.spyOn(crypto.subtle, "deriveKey");
    try {
      const sealed = await seal("xoxb-memo", master, "slack-bot-token", "org\0T1");
      for (let i = 0; i < 5; i += 1) expect(await unseal(sealed, master, "slack-bot-token", "org\0T1")).toBe("xoxb-memo");
      expect(derive).toHaveBeenCalledTimes(1);
      await seal("sk-memo", master, "managed-model-key", "org\0openrouter");
      expect(derive).toHaveBeenCalledTimes(2);
      // Another master key (a rotation) neither reuses the memo nor opens the old ciphertext.
      await expect(unseal(sealed, other, "slack-bot-token", "org\0T1")).rejects.toThrow();
      expect(derive).toHaveBeenCalledTimes(3);
      // The context still binds the value: the memo is the key, not the plaintext.
      await expect(unseal(sealed, master, "slack-bot-token", "org\0T2")).rejects.toThrow();
      expect(derive).toHaveBeenCalledTimes(3);
    } finally {
      derive.mockRestore();
    }
  });

  it("does not remember a missing or malformed master key", async () => {
    await expect(seal("x", undefined, "session-secret", "c")).rejects.toThrow(/not configured/);
    await expect(seal("x", bytesToBase64Url(new Uint8Array(16)), "session-secret", "c")).rejects.toThrow(/32 bytes/);
    await expect(seal("x", bytesToBase64Url(new Uint8Array(16)), "session-secret", "c")).rejects.toThrow(/32 bytes/);
  });
});

describe("thread links (work 049 L3)", () => {
  const archives = "https://acme.slack.com/archives/C0PUB/p1700000001000100";
  const client = "https://app.slack.com/client/T0ACME/C0PUB/thread/C0PUB-1700000001.000200";

  it("finds both link forms in order, de-duplicated, three at most", () => {
    const reply = "https://Acme.slack.com/archives/c0pub/p1700000001000300?thread_ts=1700000001.000100&cid=C0PUB";
    const found = findThreadLinks(`see ${client} and ${archives}, ${archives} again, ${reply} and https://acme.slack.com/archives/C0PUB/p1700000001000400`);
    expect(found).toEqual([
      { url: client, teamId: "T0ACME", channel: "C0PUB", ts: "1700000001.000200" },
      { url: archives, host: "acme.slack.com", channel: "C0PUB", ts: "1700000001.000100" },
      { url: reply, host: "acme.slack.com", channel: "C0PUB", ts: "1700000001.000300", threadTs: "1700000001.000100" },
    ]);
    // A client link whose thread is in another channel than its path is not a thread link.
    expect(findThreadLinks("https://app.slack.com/client/T0ACME/C0PUB/thread/C0OTHER-1700000001.000200")).toEqual([]);
  });

  it("takes a tool's link, or a channel and ts", () => {
    expect(threadRefFor({ url: archives })).toMatchObject({ channel: "C0PUB", ts: "1700000001.000100" });
    expect(threadRefFor({ channel: "c0pub", ts: "1700000001.000100" })).toEqual({ url: "", channel: "C0PUB", ts: "1700000001.000100" });
    expect(threadRefFor({ url: "https://example.com" })).toBeNull();
    expect(threadRefFor({ channel: "C0PUB" })).toBeNull();
    expect(threadRefFor(undefined)).toBeNull();
  });

  it("neutralizes channel-wide mentions and keeps people's", () => {
    expect(neutralizeBroadcasts("<!channel> <!here|here> <!everyone> <!subteam^S123|@eng> <!subteam^S9> <@U1> <!date^1|x>")).toBe(
      "@channel here @everyone @eng @subteam <@U1> <!date^1|x>",
    );
  });

  it("leaves no broadcast behind when one pass would assemble another", () => {
    for (const nested of ["<<!x|!channel>>", "<!channel|<!here>>", "<!everyone|<!everyone>>", "<!here|<!here|<!here>>>", "<!channel|<!channel|"]) {
      expect(neutralizeBroadcasts(nested)).not.toMatch(/<!(?!date\^)/);
    }
    expect(neutralizeBroadcasts("<<!x|!channel>>")).toBe("@channel");
    expect(neutralizeBroadcasts("a <!channel|<!here> b")).toBe("a &lt;!channel|@here b");
  });

  it("drops a forged 'Posted for' line from a post", () => {
    expect(stripAttribution("Done.\n_Posted for <@UBOB> from <https://x|this thread>._\nMore.")).toBe("Done.\nMore.");
    expect(stripAttribution("  posted for <@UBOB> as well\nok")).toBe("ok");
    expect(stripAttribution("Posted for you earlier.")).toBe("Posted for you earlier.");
  });

  it("stops paging past the deadline, and treats a channel whose membership is unknown as not joined", async () => {
    let pages = 0;
    const slack = vi.fn(async (method: string, body: Record<string, unknown>) => {
      if (method === "auth.test") return { ok: true, url: "https://acme.slack.com/", team_id: "T0ACME" };
      if (method === "conversations.info") return { ok: true, channel: { name: "general", is_channel: true, ...(body.channel === "C0PUB" ? { is_member: true } : {}) } };
      if (method === "users.info") return { ok: true, user: { name: "ada" } };
      if (method === "conversations.replies") {
        pages++;
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { ok: true, messages: [{ ts: "1700000001.000100", user: "U1", text: "root" }, { ts: `1700000001.0002${pages}`, user: "U1", text: "r" }], response_metadata: { next_cursor: "more" } };
      }
      return { ok: false, error: "unexpected" };
    });
    const access = new ThreadAccess(slack as never, "T0ACME");
    const ref = { url: "u", host: "acme.slack.com", channel: "C0PUB", ts: "1700000001.000100" };
    const slow = await access.read(ref, { owner: "U1", destination: "C0PUB", deadline: Date.now() + 50 });
    expect(slow).toMatchObject({ ok: false, reason: "reading it took too long; ask again to retry" });
    expect(pages).toBeLessThan(5);
    const unknown = await access.read({ ...ref, channel: "C0MAYBE" }, { owner: "U1", destination: "C0PUB" });
    expect(unknown).toMatchObject({ ok: false, reason: "the app is not in that channel; someone can invite it there" });
  });

  it("keeps the root, the linked reply and the latest 40 replies, and says what it left out", async () => {
    const replies = Array.from({ length: 100 }, (_, i) => ({ ts: `1700000001.${String(200 + i).padStart(6, "0")}`, user: "U1", text: `reply ${i}` }));
    const slack = vi.fn(async (method: string, body: Record<string, unknown>) => {
      if (method === "auth.test") return { ok: true, url: "https://acme.slack.com/", team_id: "T0ACME" };
      if (method === "conversations.info") return { ok: true, channel: { name: "general", is_channel: true, is_member: true } };
      if (method === "users.info") return { ok: true, user: { name: "ada" } };
      if (method === "conversations.replies") {
        expect(body).toMatchObject({ channel: "C0PUB", ts: "1700000001.000100" });
        return { ok: true, messages: [{ ts: "1700000001.000100", user: "U1", text: "x".repeat(5000), reply_count: 100 }, ...replies] };
      }
      return { ok: false, error: "unexpected" };
    });
    const access = new ThreadAccess(slack as never, "T0ACME");
    const linked = await access.read(
      { url: "u", host: "acme.slack.com", channel: "C0PUB", ts: "1700000001.000205", threadTs: "1700000001.000100" },
      { owner: "U1", destination: "C0PUB" },
    );
    if (!linked.ok) throw new Error(linked.reason);
    expect(linked.messages[0]!.text).toBe(`${"x".repeat(4000)} …[cut]`);
    expect(linked.messages[1]).toMatchObject({ text: "reply 5", linked: true, skipped: 5 });
    expect(linked.messages[2]).toMatchObject({ text: "reply 60", skipped: 54 });
    expect(linked.messages).toHaveLength(42);
    expect(linked.omitted).toBe(59);
    // The destination is the source: one channel lookup, and people are cached.
    expect(slack.mock.calls.filter(([method]) => method === "conversations.info")).toHaveLength(1);
    // Asked again, the channel is looked at again: its state is never cached.
    await access.read({ url: "u", host: "acme.slack.com", channel: "C0PUB", ts: "1700000001.000100" }, { owner: "U1", destination: "C0PUB" });
    expect(slack.mock.calls.filter(([method]) => method === "conversations.info")).toHaveLength(2);
    expect(slack.mock.calls.filter(([method]) => method === "users.info")).toHaveLength(1);
  });
  it("posts at a channel's top level only in a public, unshared channel the app is in, for someone who can see it", async () => {
    const channels: Record<string, Record<string, unknown>> = {
      C0PUB: { name: "general", is_channel: true, is_member: true },
      C0OUT: { name: "outside", is_channel: true, is_member: false },
      C0PRIV: { name: "secret", is_channel: false, is_group: true, is_private: true, is_member: true },
      C0EXT: { name: "shared", is_channel: true, is_member: true, is_ext_shared: true },
    };
    const posts: Record<string, unknown>[] = [];
    const slack = vi.fn(async (method: string, body: Record<string, unknown>) => {
      if (method === "auth.test") return { ok: true, url: "https://acme.slack.com/", team_id: "T0ACME" };
      if (method === "conversations.info") return channels[body.channel as string] ? { ok: true, channel: channels[body.channel as string] } : { ok: false, error: "channel_not_found" };
      if (method === "users.info") return { ok: true, user: body.user === "UGUEST" ? { name: "g", is_restricted: true } : { name: "ada" } };
      if (method === "conversations.members") return { ok: true, members: ["U1"] };
      if (method === "chat.postMessage") return (posts.push(body), { ok: true, ts: "1700000009.000100" });
      return { ok: false, error: "unexpected" };
    });
    const access = new ThreadAccess(slack as never, "T0ACME");
    const audience = (owner: string, channel: string) => ({ owner, destination: channel });
    const posted = await access.postInChannel("C0PUB", audience("U1", "C0PUB"), { text: "news <!channel>", sessionUrl: "https://x/t" });
    expect(posted).toEqual({ ts: "1700000009.000100", url: "https://acme.slack.com/archives/C0PUB/p1700000009000100" });
    expect(posts).toEqual([expect.objectContaining({ channel: "C0PUB", text: "news @channel\n_Posted for <@U1> from <https://x/t|this thread>._" })]);
    expect(posts[0]).not.toHaveProperty("thread_ts");
    for (const [channel, reason] of [["C0OUT", "the app is not in that channel"], ["C0PRIV", "not a public channel"], ["C0EXT", "shared with another organization"], ["C0GONE", "not found"]] as const) {
      await expect(access.postInChannel(channel, audience("U1", channel), { text: "x", sessionUrl: null })).rejects.toThrow(reason);
    }
    await expect(access.postInChannel("C0PUB", audience("UGUEST", "C0PUB"), { text: "x", sessionUrl: null })).rejects.toThrow("a guest who asked is not in that channel");
    expect(posts).toHaveLength(1);
  });

  it("with `before`, keeps only the messages above it, and does not call the rest unread", async () => {
    const slack = vi.fn(async (method: string) => {
      if (method === "auth.test") return { ok: true, url: "https://acme.slack.com/", team_id: "T0ACME" };
      if (method === "conversations.info") return { ok: true, channel: { name: "general", is_channel: true, is_member: true } };
      if (method === "users.info") return { ok: true, user: { name: "ada" } };
      if (method === "conversations.replies")
        return {
          ok: true,
          messages: ["100", "200", "300", "400"].map((n, i) => ({ ts: `1700000001.000${n}`, user: "U1", text: `m${i}`, ...(i ? {} : { reply_count: 3 }) })),
          response_metadata: { next_cursor: "more" },
        };
      return { ok: false, error: "unexpected" };
    });
    const access = new ThreadAccess(slack as never, "T0ACME");
    const ref = { url: "", channel: "C0PUB", ts: "1700000001.000300", threadTs: "1700000001.000100" };
    const linked = await access.read(ref, { owner: "U1", destination: "C0PUB" }, ref.ts);
    if (!linked.ok) throw new Error(linked.reason);
    expect(linked.messages.map((m) => m.text)).toEqual(["m0", "m1"]);
    expect(linked.unread).toBeUndefined();
    expect(linked.omitted).toBeUndefined();
  });
});
