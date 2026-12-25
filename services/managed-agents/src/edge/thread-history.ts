// Work 183: each organization's Tigris bucket for its threads' history, the
// Claude transcript and what else a thread needs to come back once the
// computer pruned it. One bucket per organization (Mohamed): made by the
// gateway on first ask with its admin key, recorded in D1 (`thread_buckets`),
// then looked up, never derived again.
//
// Invariants:
// - The computer never holds a Tigris key: it gets presigned URLs, one PUT
//   and one GET of one object, for an hour.
// - The bucket is the one recorded for the computer's own organization, so a
//   computer reaches no other organization's threads; the object is
//   `<person>/<thread>/<name>`, every part a plain name.

import { createHash } from "node:crypto";
import { objectUrl, presignUrl, type S3Config } from "../attachments/s3-presign.js";

export interface ThreadHistoryEnv {
  SERVERLESS_AGENTS_DB: D1Database;
  /** Tigris's S3 endpoint, e.g. `https://t3.storage.dev`. */
  TIGRIS_ENDPOINT?: string;
  TIGRIS_ACCESS_KEY_ID?: string;
  TIGRIS_SECRET_ACCESS_KEY?: string;
  /** Default `oc-threads`; bucket names are global on Tigris, so each gateway stage may want its own. */
  TIGRIS_THREADS_BUCKET_PREFIX?: string;
}

export interface ThreadHistoryUrls {
  putUrl: string;
  getUrl: string;
  expiresAt: string;
}

const URL_TTL_S = 3600;
const PART = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

type Admin = Omit<S3Config, "bucket">;

function admin(env: ThreadHistoryEnv): Admin | null {
  const { TIGRIS_ENDPOINT: endpoint, TIGRIS_ACCESS_KEY_ID: accessKeyId, TIGRIS_SECRET_ACCESS_KEY: secretAccessKey } = env;
  return endpoint && accessKeyId && secretAccessKey ? { endpoint, accessKeyId, secretAccessKey, region: "auto" } : null;
}

/** `<prefix>-<readable account>-<hash>`: lower case, at most 63 characters, as S3 bucket names must be. */
export function threadBucketName(accountId: string, prefix = "oc-threads"): string {
  const readable = accountId.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24).replace(/-+$/, "");
  const hash = createHash("sha256").update(accountId).digest("hex").slice(0, 12);
  return [prefix, readable, hash].filter(Boolean).join("-").slice(0, 63);
}

export async function threadBucket(env: Pick<ThreadHistoryEnv, "SERVERLESS_AGENTS_DB">, accountId: string): Promise<string | null> {
  const row = await env.SERVERLESS_AGENTS_DB.prepare("SELECT bucket FROM thread_buckets WHERE account_id = ?").bind(accountId).first<{ bucket: string }>();
  return row?.bucket ?? null;
}

/** Make the bucket; one that is already ours is fine. */
async function createBucket(a: Admin, bucket: string, fetcher: typeof fetch): Promise<void> {
  const url = await presignUrl(objectUrl({ endpoint: a.endpoint, bucket }, "").replace(/\/$/, ""), a, { method: "PUT", expiresS: 60 });
  const res = await fetcher(url, { method: "PUT" });
  if (res.ok) return;
  const body = await res.text().catch(() => "");
  if (res.status === 409 && /BucketAlreadyOwnedByYou/.test(body)) return;
  throw new Error(`Tigris did not make the threads bucket ${bucket}: ${res.status} ${body.slice(0, 200)}`);
}

/**
 * Presigned URLs to write and read one object of a thread's history, `<person>/<thread>/<name>`, in the
 * organization's bucket, made and recorded on first ask.
 */
export async function threadHistoryUrls(
  env: ThreadHistoryEnv,
  input: { accountId: string; person: string; thread: string; name: string },
  fetcher: typeof fetch = fetch,
): Promise<ThreadHistoryUrls> {
  const a = admin(env);
  if (!a) throw new Error("Thread history is not configured on this gateway");
  for (const p of [input.person, input.thread, input.name]) if (!PART.test(p)) throw new Error("Thread history object names are plain names");
  let bucket = await threadBucket(env, input.accountId);
  if (!bucket) {
    bucket = threadBucketName(input.accountId, env.TIGRIS_THREADS_BUCKET_PREFIX || undefined);
    await createBucket(a, bucket, fetcher);
    await env.SERVERLESS_AGENTS_DB.prepare(
      `INSERT INTO thread_buckets (account_id, bucket, created_at) VALUES (?, ?, ?)
       ON CONFLICT(account_id) DO NOTHING`,
    )
      .bind(input.accountId, bucket, new Date().toISOString())
      .run();
    bucket = (await threadBucket(env, input.accountId)) ?? bucket;
  }
  const c: S3Config = { ...a, bucket };
  const key = `${input.person}/${input.thread}/${input.name}`;
  const url = objectUrl(c, key);
  const now = Date.now();
  return {
    putUrl: await presignUrl(url, c, { method: "PUT", expiresS: URL_TTL_S, now }),
    getUrl: await presignUrl(url, c, { method: "GET", expiresS: URL_TTL_S, now }),
    expiresAt: new Date(now + URL_TTL_S * 1000).toISOString(),
  };
}
