import { afterEach, describe, expect, it, vi } from "vitest";
import { isAreaId, isWorkId, makeId, productAskId, sessionIdOfWork, workIdOf } from "./ids.js";

const CROCKFORD = /^[0-9a-hjkmnp-tv-z]+$/;

describe("makeId", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is the prefix and lowercase Crockford base32: 12 for a turn, 16 otherwise", () => {
    for (const prefix of ["cs", "trk", "res", "prp", "op", "cl", "tr", "ib", "ar", "ask"] as const) {
      const id = makeId(prefix);
      expect(id.startsWith(`${prefix}_`)).toBe(true);
      expect(id.slice(prefix.length + 1)).toMatch(CROCKFORD);
      expect(id.length).toBe(prefix.length + 17);
    }
    expect(makeId("tn")).toMatch(/^tn_[0-9a-hjkmnp-tv-z]{12}$/);
  });

  it("draws from the platform's crypto, not Math.random", () => {
    const random = vi.spyOn(Math, "random");
    const ids = new Set(Array.from({ length: 500 }, () => makeId("cs")));
    expect(ids.size).toBe(500);
    expect(random).not.toHaveBeenCalled();
    const seen = new Set([...ids].flatMap((id) => [...id.slice(3)]));
    expect(seen.size).toBe(32);
  });

  it("takes an injected source", () => {
    expect(makeId("op", () => 0)).toBe("op_0000000000000000");
    expect(makeId("tn", () => 0.999999)).toBe("tn_zzzzzzzzzzzz");
  });
});

describe("the ids of areas and work", () => {
  it("makes a work's id from its session's, and back, with no lookup", () => {
    expect(workIdOf("cs_0123456789abcdef")).toBe("wk_0123456789abcdef");
    expect(sessionIdOfWork("wk_0123456789abcdef")).toBe("cs_0123456789abcdef");
    const sid = makeId("cs");
    expect(sessionIdOfWork(workIdOf(sid))).toBe(sid);
    expect(workIdOf(sid).length).toBe(sid.length);
  });

  it("refuses an id of another kind", () => {
    expect(() => workIdOf("wk_0123456789abcdef")).toThrow("not a cs_ id");
    expect(() => workIdOf("ar_0123456789abcdef")).toThrow("not a cs_ id");
    expect(() => workIdOf("cs_")).toThrow("not a cs_ id");
    expect(() => workIdOf("")).toThrow("not a cs_ id");
    expect(() => sessionIdOfWork("cs_0123456789abcdef")).toThrow("not a wk_ id");
    expect(() => sessionIdOfWork("wk_")).toThrow("not a wk_ id");
  });

  it("makes a product ask's id from its session and its cause", () => {
    expect(productAskId("cs_0123456789abcdef", "quiet")).toBe("ask_0123456789abcdef_quiet");
    expect(productAskId("cs_0123456789abcdef", "machine_gone")).toBe("ask_0123456789abcdef_machine_gone");
    expect(() => productAskId("wk_0123456789abcdef", "failed")).toThrow("not a cs_ id");
  });

  it("tells a seen row's subject: an area or a piece of work", () => {
    expect(isAreaId(makeId("ar"))).toBe(true);
    expect(isWorkId(workIdOf(makeId("cs")))).toBe(true);
    expect(isAreaId("wk_0123456789abcdef")).toBe(false);
    expect(isWorkId("ar_0123456789abcdef")).toBe(false);
    expect(isWorkId("cs_0123456789abcdef")).toBe(false);
  });
});
