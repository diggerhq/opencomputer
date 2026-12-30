import { afterEach, describe, expect, it, vi } from "vitest";
import { listOrKeys } from "./openrouter";

const env = { OPENROUTER_PROVISIONING_KEY: "k", OPENROUTER_BASE_URL: "https://or.test" };
const k = (hash: string) => ({ hash, name: hash, disabled: false, limit: 1, limit_remaining: 1, limit_reset: null, usage: 0 });

afterEach(() => vi.unstubAllGlobals());

describe("listOrKeys", () => {
  it("pages by offset, with disabled keys, until a page comes back empty", async () => {
    const pages: Record<string, unknown[]> = { "0": [k("a"), k("b")], "2": [k("c")], "3": [] };
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      urls.push(url);
      const offset = new URL(url).searchParams.get("offset")!;
      return new Response(JSON.stringify({ data: pages[offset] ?? [] }));
    }));

    const keys = await listOrKeys(env);
    expect(keys.map((x) => x.hash)).toEqual(["a", "b", "c"]);
    expect(urls).toEqual([
      "https://or.test/keys?include_disabled=true&offset=0",
      "https://or.test/keys?include_disabled=true&offset=2",
      "https://or.test/keys?include_disabled=true&offset=3",
    ]);
  });

  it("stops when the offset is ignored and the same page comes back", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [k("a"), k("b")] })));
    vi.stubGlobal("fetch", fetchMock);

    expect((await listOrKeys(env)).map((x) => x.hash)).toEqual(["a", "b"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("throws the OR error, so the meter can fall back", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("rate limited", { status: 429 })));
    await expect(listOrKeys(env)).rejects.toThrow("openrouter list_keys 429");
  });
});
