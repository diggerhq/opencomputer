// Work 183: the organization's threads bucket on Tigris, made and recorded once; presigned URLs for one object.
import { describe, expect, it } from "vitest";
import { threadBucketName, threadHistoryUrls } from "../src/edge/thread-history.js";

function db() {
  const rows = new Map<string, string>();
  return {
    rows,
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind: (...a: unknown[]) => ((args = a), stmt),
        first: async () => (rows.has(String(args[0])) ? { bucket: rows.get(String(args[0])) } : null),
        run: async () => {
          if (/INSERT/.test(sql) && !rows.has(String(args[0]))) rows.set(String(args[0]), String(args[1]));
          return {};
        },
      };
      return stmt;
    },
  };
}

const keys = { TIGRIS_ENDPOINT: "https://t3.storage.dev", TIGRIS_ACCESS_KEY_ID: "tid", TIGRIS_SECRET_ACCESS_KEY: "secret" };

describe("thread history (work 183)", () => {
  it("names a bucket per organization, valid for S3", () => {
    const a = threadBucketName("Acct_Very-Long:Organization/Name-1234567890-abcdefghij");
    expect(a).toMatch(/^oc-threads-[a-z0-9-]+-[0-9a-f]{12}$/);
    expect(a.length).toBeLessThanOrEqual(63);
    expect(threadBucketName("x")).not.toBe(threadBucketName("y"));
  });

  it("makes the bucket on first ask, records it, and presigns one object of it", async () => {
    const d = db();
    const made: string[] = [];
    const fetcher = (async (url: string, init: RequestInit) => (made.push(`${init.method} ${new URL(url).pathname}`), new Response("", { status: 200 }))) as typeof fetch;
    const env = { ...keys, SERVERLESS_AGENTS_DB: d as unknown as D1Database };
    const u = await threadHistoryUrls(env, { accountId: "acct1", person: "pat", thread: "T1-C1-1-1", name: "claude.tar.gz" }, fetcher);
    const bucket = threadBucketName("acct1");
    expect(made).toEqual([`PUT /${bucket}`]);
    expect(d.rows.get("acct1")).toBe(bucket);
    expect(new URL(u.putUrl).pathname).toBe(`/${bucket}/pat/T1-C1-1-1/claude.tar.gz`);
    expect(u.putUrl).toContain("X-Amz-Signature=");
    expect(u.getUrl).not.toBe(u.putUrl);
    await threadHistoryUrls(env, { accountId: "acct1", person: "pat", thread: "T2", name: "claude.tar.gz" }, fetcher);
    expect(made.length).toBe(1);
  });

  it("takes a bucket Tigris says is already ours, refuses paths and an unconfigured gateway", async () => {
    const env = { ...keys, SERVERLESS_AGENTS_DB: db() as unknown as D1Database };
    const mine = (async () => new Response("<Code>BucketAlreadyOwnedByYou</Code>", { status: 409 })) as typeof fetch;
    await expect(threadHistoryUrls(env, { accountId: "a", person: "p", thread: "t", name: "n" }, mine)).resolves.toMatchObject({ expiresAt: expect.any(String) });
    const taken = (async () => new Response("<Code>BucketAlreadyExists</Code>", { status: 409 })) as typeof fetch;
    await expect(threadHistoryUrls({ ...env, SERVERLESS_AGENTS_DB: db() as unknown as D1Database }, { accountId: "a", person: "p", thread: "t", name: "n" }, taken)).rejects.toThrow(/did not make/);
    await expect(threadHistoryUrls(env, { accountId: "a", person: "..", thread: "t", name: "n" })).rejects.toThrow(/plain names/);
    await expect(threadHistoryUrls({ SERVERLESS_AGENTS_DB: db() as unknown as D1Database }, { accountId: "a", person: "p", thread: "t", name: "n" })).rejects.toThrow(/not configured/);
  });
});
