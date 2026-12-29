import { describe, expect, it } from "vitest";
import { narrowestGrantedConnections, reachableGrantedConnections } from "../src/edge/computer-grants.js";
import type { ComputerGrantScope, ComputerServiceAttachment, Connection } from "../src/protocol.js";

function grant(
  id: string,
  label: string,
  scope: ComputerGrantScope,
  subject = "",
  service = "linear",
): ComputerServiceAttachment {
  return {
    service,
    provider: service,
    label,
    connectionId: id,
    connection: { id, label, provider: "linear" } as Connection,
    scope,
    subject,
    grantedBy: "user_1",
    createdAt: "",
    updatedAt: "",
  };
}

const audience = { sessionKey: "T1:C1:1.1", ownerId: "U1" };
const ids = (connections: Connection[]) => connections.map((c) => c.id);

describe("computer connection grants (work 080)", () => {
  const grants = [
    grant("everyone", "team", "everyone"),
    grant("mine", "personal", "user", "U1"),
    grant("theirs", "personal", "user", "U2"),
    grant("thread", "thread", "session", "T1:C1:1.1"),
    grant("other-thread", "thread", "session", "T1:C1:2.2"),
  ];

  it("uses the narrowest audience with a grant: this thread, then its owner, then everyone", () => {
    expect(ids(narrowestGrantedConnections(grants, audience))).toEqual(["thread"]);
    expect(ids(narrowestGrantedConnections(grants.filter((g) => g.scope !== "session"), audience))).toEqual(["mine"]);
    expect(ids(narrowestGrantedConnections(grants.filter((g) => g.scope === "everyone"), audience))).toEqual(["everyone"]);
  });

  it("reaches, for a scheduled run, what was granted for its schedule's thread: after its own, before its owner's", () => {
    const run = { sessionKey: "cs_run", scheduleKey: "T1:C1:1.1", ownerId: "U1" };
    expect(ids(narrowestGrantedConnections(grants, run))).toEqual(["thread"]);
    expect(ids(narrowestGrantedConnections([...grants, grant("own", "own", "session", "cs_run")], run))).toEqual(["own"]);
  });

  it("reaches a thread's grant by its runner key or its id, its own and its schedule's (design 029 4.2)", () => {
    const both = { sessionKey: "T1:C1:1.1", sessionId: "cs_a", scheduleKey: "T1:C1:5.5", scheduleId: "cs_s", ownerId: "U1" };
    const wide = [grant("everyone", "team", "everyone")];
    expect(ids(narrowestGrantedConnections([...wide, grant("own", "x", "session", "cs_a")], both))).toEqual(["own"]);
    expect(ids(narrowestGrantedConnections([...wide, grant("sched", "x", "session", "cs_s")], both))).toEqual(["sched"]);
    expect(ids(narrowestGrantedConnections([...wide, grant("other", "x", "session", "cs_b")], both))).toEqual(["everyone"]);
    // Under both names, the same connection: one, so no alias is asked for.
    const same = [grant("own", "x", "session", "cs_a"), grant("own", "x", "session", "T1:C1:1.1")];
    expect(ids(narrowestGrantedConnections(same, both))).toEqual(["own"]);
  });

  it("uses neither of two connections one thread has under its two names for one label, nor a wider grant instead", () => {
    const both = { sessionKey: "T1:C1:1.1", sessionId: "cs_a", ownerId: "U1" };
    const conflict = [grant("a", "x", "session", "cs_a"), grant("b", "x", "session", "T1:C1:1.1"), grant("wide", "x", "everyone")];
    expect(narrowestGrantedConnections(conflict, both, "x")).toEqual([]);
    expect(reachableGrantedConnections(conflict, both)).toEqual([]);
    expect(ids(narrowestGrantedConnections([...conflict, grant("c", "y", "session", "cs_a")], both))).toEqual(["c"]);
  });

  it("never reaches another thread's or another person's grants", () => {
    const others = grants.filter((g) => g.connectionId === "theirs" || g.connectionId === "other-thread");
    expect(narrowestGrantedConnections(others, audience)).toEqual([]);
  });

  it("finds a named connection in whichever audience has it", () => {
    expect(ids(narrowestGrantedConnections(grants, audience, "team"))).toEqual(["everyone"]);
    expect(ids(narrowestGrantedConnections(grants, audience, "personal"))).toEqual(["mine"]);
  });

  it("returns every match in the tier, so selection can ask for an alias", () => {
    const two = [grant("a", "a", "everyone"), grant("b", "b", "everyone")];
    expect(ids(narrowestGrantedConnections(two, audience))).toEqual(["a", "b"]);
  });

  it("without a live session reaches nothing, and without a known owner the grants for everyone", () => {
    expect(narrowestGrantedConnections(grants, null)).toEqual([]);
    expect(ids(narrowestGrantedConnections(grants, { sessionKey: "cs_x" }))).toEqual(["everyone"]);
  });

  it("beneath a published bot reaches what the bot was granted and nothing else; no other session reaches that", () => {
    const beneath = { ...audience, bot: "cs_bot" };
    const all = [...grants, grant("bots", "team", "bot", "cs_bot"), grant("other-bots", "other", "bot", "cs_other")];
    expect(ids(narrowestGrantedConnections(all, beneath))).toEqual(["bots"]);
    expect(ids(reachableGrantedConnections(all, beneath))).toEqual(["bots"]);
    expect(narrowestGrantedConnections(grants, beneath)).toEqual([]);
    expect(ids(reachableGrantedConnections(all, audience)).sort()).toEqual(["everyone", "mine", "thread"]);
  });

  it("lists what each service and label resolves to, and nothing out of reach", () => {
    const all = [...grants, grant("gh", "team", "everyone", "", "github"), grant("shadowed", "thread", "everyone")];
    expect(ids(reachableGrantedConnections(all, audience)).sort()).toEqual(["everyone", "gh", "mine", "thread"]);
    expect(reachableGrantedConnections(all, null)).toEqual([]);
  });
});
