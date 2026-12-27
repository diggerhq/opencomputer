// Work 168 PR 4: the Computer's CI link to the host (src/actors/computer/ci-link.ts): ci-* frames
// only to a host at protocol 7, every ask settled, and the agreed protocol.

import { describe, expect, it, vi } from "vitest";

import { actorRefusal, ComputerCiLink, agreedProtocol, socketProtocol, staleProtocol } from "../src/actors/computer/ci-link.js";
import { CALVIN_PROTOCOL_VERSION } from "../src/host-protocol/frames.js";

function socket(attachment: Record<string, unknown> | null) {
  const sent: Record<string, unknown>[] = [];
  return {
    sent,
    ws: { send: (s: string) => sent.push(JSON.parse(s) as Record<string, unknown>), deserializeAttachment: () => attachment } as unknown as WebSocket,
  };
}

describe("ComputerCiLink", () => {
  it("agrees on min(host, ours); what nothing says is no protocol, not the minimum", () => {
    expect(agreedProtocol(6)).toBe(6);
    expect(agreedProtocol(9)).toBe(8);
    expect(socketProtocol(socket({ welcomed: true }).ws)).toBe(0);
    expect(socketProtocol(socket({ welcomed: true, protocol: 7 }).ws)).toBe(7);
  });

  it("works out what is agreed when it is read, so a socket welcomed by an older gateway gains what this one speaks", () => {
    expect(socketProtocol(socket({ welcomed: true, hostProtocol: 8 }).ws)).toBe(8);
    expect(socketProtocol(socket({ welcomed: true, hostProtocol: 99 }).ws)).toBe(CALVIN_PROTOCOL_VERSION);
    expect(staleProtocol(socket({ welcomed: true, hostProtocol: 7 }).ws)).toBe(false);
    // Only what was agreed then is known: the host is asked again, and the actor's turn waits rather than fails.
    expect(staleProtocol(socket({ welcomed: true, protocol: 7 }).ws)).toBe(true);
    expect(actorRefusal({ role: { name: "actor" } }, 7, true)).toMatchObject({ code: "computer_unavailable" });
    expect(actorRefusal({ role: { name: "actor" } }, 8, true)).toBeUndefined();
    expect(actorRefusal({ role: null }, 6, true)).toBeUndefined();
  });

  it("gives a person's actor only to a host at 8, which knows the role", () => {
    const actor = { role: { name: "actor" as const } };
    expect(actorRefusal(actor, 7)).toMatchObject({ code: "computer_outdated" });
    expect(actorRefusal(actor, 8)).toBeUndefined();
    expect(actorRefusal(actor, undefined)).toBeUndefined();
    expect(actorRefusal({ role: null }, 6)).toBeUndefined();
  });

  it("sends nothing to a host below 7, or one not welcomed", async () => {
    for (const attachment of [{ welcomed: true, protocol: 6 }, { welcomed: false, protocol: 7 }]) {
      const s = socket(attachment);
      const link = new ComputerCiLink({ socket: () => s.ws });
      expect(link.speaksCi()).toBe(false);
      expect(link.marker(true)).toBe(false);
      expect(await link.ask({ t: "ci-status" })).toMatchObject({ ok: false, code: "unavailable" });
      expect(s.sent).toEqual([]);
    }
  });

  it("an ask is answered by its ci-result; a stray answer is dropped", async () => {
    const s = socket({ welcomed: true, protocol: 7 });
    const link = new ComputerCiLink({ socket: () => s.ws, newId: () => "q1" });
    const asked = link.ask({ t: "ci-assign", jobId: "5", size: "2x8", jitConfig: "jit" });
    expect(s.sent).toEqual([{ t: "ci-assign", jobId: "5", size: "2x8", jitConfig: "jit", id: "q1" }]);
    link.answered({ t: "ci-result", id: "other", ok: true });
    link.answered({ t: "ci-result", id: "q1", ok: true, index: 3 });
    expect(await asked).toEqual({ ok: true, index: 3 });
    expect(link.marker(false)).toBe(true);
    expect(s.sent.at(-1)).toEqual({ t: "ci-marker", enabled: false });
  });

  it("settles on a close or a timeout", async () => {
    vi.useFakeTimers();
    try {
      const s = socket({ welcomed: true, protocol: 7 });
      let n = 0;
      const link = new ComputerCiLink({ socket: () => s.ws, timeoutMs: 1_000, newId: () => `q${String(++n)}` });
      const closed = link.ask({ t: "ci-status" });
      link.closed();
      expect(await closed).toMatchObject({ ok: false, code: "unavailable" });
      const late = link.ask({ t: "ci-drain" });
      vi.advanceTimersByTime(1_000);
      expect(await late).toMatchObject({ ok: false, code: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });
});
