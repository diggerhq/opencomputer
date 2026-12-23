import { describe, expect, it } from "vitest";
import { announced, createCtx } from "./ctx.js";
import type { ClientOptions } from "./client-interface.js";

describe("announced: a read says the client reads threads with parents", () => {
  it("adds things=1 to the reads of the feed and of threads, and to nothing else", () => {
    expect(announced("/feed?kinds=session")).toBe("/feed?kinds=session&things=1");
    expect(announced("/feed")).toBe("/feed?things=1");
    expect(announced("/work/threads?earlier=1&limit=50")).toBe("/work/threads?earlier=1&limit=50&things=1");
    expect(announced("/work/threads/cs_0123456789abcdef")).toBe("/work/threads/cs_0123456789abcdef?things=1");
    expect(announced("/work/search?q=dock")).toBe("/work/search?q=dock&things=1");
    expect(announced("/feed?things=1")).toBe("/feed?things=1");
    for (const path of ["/feed/mismatch", "/work/threads/cs_0123456789abcdef/doc", "/sessions/cs_1/events?tailTurns=5", "/work/overview"]) expect(announced(path)).toBe(path);
    expect(announced("/work/threads/cs_0123456789abcdef", { method: "DELETE" })).toBe("/work/threads/cs_0123456789abcdef");
    expect(announced("/feed", { method: "GET" })).toBe("/feed?things=1");
  });

  it("only a client that set `things` says so on its reads", async () => {
    const paths = async (things?: boolean) => {
      const seen: string[] = [];
      const o = { fetch: async (path: string) => (seen.push(path), Response.json({})), ...(things === undefined ? {} : { things }) } as unknown as ClientOptions;
      await createCtx(o).request("/feed?kinds=session");
      return seen;
    };
    expect(await paths()).toEqual(["/feed?kinds=session"]);
    expect(await paths(false)).toEqual(["/feed?kinds=session"]);
    expect(await paths(true)).toEqual(["/feed?kinds=session&things=1"]);
  });
});
