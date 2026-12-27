import { describe, expect, it } from "vitest";

import { MUTATION_TABLE } from "../src/actors/org/mutations/table.js";
import { ACTOR_OPS, matchApiRoute } from "../src/http/api/route-table.js";

// By a name TypeScript does not follow: the edge is a package of its own, checked with its own settings.
const EDGE = new URL("../../../cloudflare-workers/api-edge/src/computer_api.ts", import.meta.url).href;
const { isComputerApiRoute } = (await import(/* @vite-ignore */ EDGE)) as { isComputerApiRoute(method: string, suffix: string): boolean };

/**
 * The edge keeps its own list of the routes it opens. A route served here and not opened there answers 404 to everyone,
 * and no test of either side alone sees it.
 */
const S = "/sessions/cs_01h";
const ROUTES: [op: string, method: string, path: string][] = [
  ["list", "GET", "/sessions"],
  ["create", "POST", "/sessions"],
  ["get", "GET", S],
  ["patch", "PATCH", S],
  ["aside.set", "PUT", `${S}/aside`],
  ["aside.clear", "DELETE", `${S}/aside`],
  ["sessions.interrupt", "POST", `${S}/interrupt`],
  ["sessions.compact", "POST", `${S}/compact`],
  ["sessions.suspend", "POST", `${S}/suspend`],
  ["sessions.resume", "POST", `${S}/resume`],
  ["turns.send", "POST", `${S}/turns`],
  ["turns.list", "GET", `${S}/turns`],
  ["turns.get", "GET", `${S}/turns/tn_1`],
  ["turns.cancel", "POST", `${S}/turns/tn_1/cancel`],
  ["events.list", "GET", `${S}/events`],
  ["usage.get", "GET", `${S}/usage`],
  ["asks.list", "GET", `${S}/asks`],
  ["asks.get", "GET", `${S}/asks/ak_1`],
  ["asks.answer", "POST", `${S}/asks/ak_1/answer`],
  ["asks.dismiss", "POST", `${S}/asks/ak_1/dismiss`],
  ["subagents.list", "GET", `${S}/subagents`],
  ["subagents.get", "GET", `${S}/subagents/toolu_1`],
  ["subagents.stop", "POST", `${S}/subagents/toolu_1/stop`],
  ["attachments.list", "GET", `${S}/attachments`],
  ["attachments.get", "GET", `${S}/attachments/at_1`],
  ["attachments.put", "PUT", `${S}/attachments/at_1`],
  ["attachments.delete", "DELETE", `${S}/attachments/at_1`],
  ["attachments.complete", "POST", `${S}/attachments/at_1/complete`],
  ["attachments.fail", "POST", `${S}/attachments/at_1/fail`],
  ["attachments.url", "GET", `${S}/attachments/at_1/url`],
  ["schedules.listAll", "GET", "/schedules"],
  ["schedules.list", "GET", `${S}/schedules`],
  ["schedules.create", "POST", `${S}/schedules`],
  ["schedules.get", "GET", `${S}/schedules/sch_1`],
  ["schedules.update", "PATCH", `${S}/schedules/sch_1`],
  ["schedules.end", "POST", `${S}/schedules/sch_1/end`],
  ["schedules.runs.list", "GET", `${S}/schedules/sch_1/runs`],
  ["schedules.runs.create", "POST", `${S}/schedules/sch_1/runs`],
  ["schedules.runs.get", "GET", `${S}/schedules/sch_1/runs/run_1`],
  ["feed", "GET", "/feed"],
  ["occurrences", "GET", "/occurrences"],
  ["live", "GET", "/live"],
  ["settings.get", "GET", "/settings"],
  ["settings.patch", "PATCH", "/settings"],
  ["ci.get", "GET", "/ci"],
  ["slack.post", "POST", "/slack/threads/C1:1.2/messages"],
  ["slack.post_channel", "POST", "/slack/channels/C1/messages"],
  ["work.threads", "GET", "/work/threads"],
  ["work.thread", "GET", "/work/threads/cs_01h"],
  ["work.page", "GET", "/work/threads/cs_01h/page"],
  ["work.start", "GET", "/work/threads/cs_01h/start"],
  ["work.links", "GET", "/work/threads/cs_01h/links"],
  ["work.doc", "GET", "/work/threads/cs_01h/doc"],
  ["work.doc.revisions", "GET", "/work/threads/cs_01h/doc/revisions/3"],
  ["work.overview", "GET", "/work/overview"],
  ["work.search", "GET", "/work/search"],
  ["work.repository.get", "GET", "/work/repository"],
  ["work.repository.put", "PUT", "/work/repository"],
  ["work.repositories", "GET", "/work/repositories"],
  ["work.review", "GET", "/work/results/res_1/review"],
  ["work.diff", "GET", "/work/results/res_1/diff"],
  ["work.file", "GET", "/work/results/res_1/file"],
  ["work.tell", "POST", "/work/tell-track"],
  ["work.device.start", "POST", "/work/devices"],
  ["work.device.stop", "DELETE", "/work/devices/dev_1"],
  ["work.device.stop_all", "DELETE", "/work/devices"],
  ["work.device.halt", "POST", "/work/results/res_1/stop"],
];
/** Mutations, listed from their own table. */
const FROM_TABLE = ["mutate", "work.merge", "work.revert"];

describe("the edge opens every route the API serves", () => {
  it("lists them all", () => {
    expect([...ROUTES.map(([op]) => op), ...FROM_TABLE].sort()).toEqual([...ACTOR_OPS].sort());
  });

  it.each(ROUTES)("%s: %s %s", (op, method, path) => {
    expect(matchApiRoute(method, path)?.op).toBe(op);
    expect(isComputerApiRoute(method, `/computer${path}`)).toBe(true);
  });

  it.each(MUTATION_TABLE.map((m) => [m.name, m.method, m.path.replace(/\{\w+\}/g, "x_1")] as const))("%s: %s %s", (_name, method, path) => {
    expect(isComputerApiRoute(method, `/computer${path}`)).toBe(true);
  });
});
