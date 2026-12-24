import { describe, expect, it } from "vitest";
import { cacheControl, contentType, handleDesktopRelease, parseRange, resolveRange } from "./desktop_releases";

// Enough of R2 for the handler: head, get with a range or an etag condition.
function bucket(files: Record<string, string>) {
  const obj = (key: string) => {
    const data = new TextEncoder().encode(files[key]);
    return { key, size: data.byteLength, httpEtag: `"e-${key}"`, uploaded: new Date(0), data };
  };
  return {
    async head(key: string) {
      return key in files ? obj(key) : null;
    },
    async get(key: string, opts?: { range?: { offset?: number; length?: number; suffix?: number }; onlyIf?: { etagDoesNotMatch?: string } }) {
      if (!(key in files)) return null;
      const o = obj(key);
      if (opts?.onlyIf?.etagDoesNotMatch === `e-${key}`) return o;
      let bytes = o.data;
      if (opts?.range) {
        if ((opts.range.offset ?? 0) >= o.size) throw new Error("range not satisfiable");
        const { offset, length } = resolveRange(opts.range as R2Range, o.size);
        bytes = bytes.slice(offset, offset + length);
      }
      return { ...o, body: new Blob([bytes]).stream(), json: async () => JSON.parse(files[key]) };
    },
  } as unknown as R2Bucket;
}

const files = {
  "updates/latest-mac.yml": "version: 0.2.0\n",
  "updates/OpenComputer-0.2.0-universal.dmg": "0123456789",
  "updates/downloads.json": JSON.stringify({ version: "0.2.0", files: { mac: "OpenComputer-0.2.0-universal.dmg", windows: "OpenComputer-Setup-0.2.0.exe" } }),
};
const env = { DESKTOP_RELEASES: bucket(files) };
const get = (path: string, headers: Record<string, string> = {}, method = "GET") =>
  handleDesktopRelease(new Request(`https://app.opencomputer.dev${path}`, { method, headers }), env, path);

describe("desktop releases", () => {
  it("serves the feed uncached, as YAML", async () => {
    const res = await get("/desktop/updates/latest-mac.yml");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/yaml; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-cache, max-age=0, must-revalidate");
    expect(await res.text()).toBe("version: 0.2.0\n");
  });

  it("serves an installer immutable, as a download", async () => {
    const res = await get("/desktop/updates/OpenComputer-0.2.0-universal.dmg");
    expect(res.headers.get("content-type")).toBe("application/x-apple-diskimage");
    expect(res.headers.get("cache-control")).toContain("immutable");
    expect(res.headers.get("content-disposition")).toContain("attachment");
    expect(res.headers.get("content-length")).toBe("10");
  });

  it("answers a byte range with 206, and a range past the end with 416", async () => {
    const res = await get("/desktop/updates/OpenComputer-0.2.0-universal.dmg", { range: "bytes=2-4" });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 2-4/10");
    expect(await res.text()).toBe("234");
    const tail = await get("/desktop/updates/OpenComputer-0.2.0-universal.dmg", { range: "bytes=-3" });
    expect(await tail.text()).toBe("789");
    expect((await get("/desktop/updates/OpenComputer-0.2.0-universal.dmg", { range: "bytes=20-" })).status).toBe(416);
  });

  it("answers a current etag with 304, and HEAD with no body", async () => {
    expect((await get("/desktop/updates/latest-mac.yml", { "if-none-match": '"e-updates/latest-mac.yml"' })).status).toBe(304);
    const head = await get("/desktop/updates/latest-mac.yml", {}, "HEAD");
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("15");
    expect(await head.text()).toBe("");
  });

  it("refuses other names, methods and missing files", async () => {
    expect((await get("/desktop/updates/..%2Fsecrets")).status).toBe(404);
    expect((await get("/desktop/updates/a/b.yml")).status).toBe(404);
    expect((await get("/desktop/updates/latest.yml")).status).toBe(404);
    expect((await get("/desktop/updates/latest-mac.yml", {}, "POST")).status).toBe(405);
    expect((await handleDesktopRelease(new Request("https://x/desktop/updates/latest-mac.yml"), {}, "/desktop/updates/latest-mac.yml")).status).toBe(404);
  });

  it("redirects a download link to the latest stable installer", async () => {
    const res = await get("/desktop/download/mac");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://app.opencomputer.dev/desktop/updates/OpenComputer-0.2.0-universal.dmg");
    expect(res.headers.get("cache-control")).toContain("no-cache");
    expect((await get("/desktop/download/linux-deb")).status).toBe(404);
    expect((await get("/desktop/download/beos")).status).toBe(404);
  });

  it("names types, cache lifetimes and ranges", () => {
    expect(contentType("OpenComputer-Setup-0.2.0.exe.blockmap")).toBe("application/octet-stream");
    expect(contentType("OpenComputer-0.2.0-x86_64.AppImage")).toBe("application/vnd.appimage");
    expect(cacheControl("beta-linux.yml")).toContain("no-cache");
    expect(parseRange("bytes=0-")).toEqual({ offset: 0 });
    expect(parseRange("bytes=0-1,4-5")).toBe("invalid");
    expect(parseRange("bytes=5-2")).toBe("invalid");
  });
});
