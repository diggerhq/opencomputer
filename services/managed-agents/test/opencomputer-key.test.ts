import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { hmacSha256Hex } from "../src/edge/runtime-usage.js";
import { COMPUTER_KEYS_PATH, mintOpenComputerKey } from "../src/actors/computer/held-for-org/keys/opencomputer-key.js";

const SESSION = "cs_0123456789abcdef";
const env = { OPENCOMPUTER_APP_URL: "https://app.example.dev/", OC_MANAGED_CRED_HMAC_SECRET: "secret" };

describe("mintOpenComputerKey", () => {
  it("asks the edge with a signed request and returns the key with its API URL", async () => {
    let seen: Request | undefined;
    const fetcher = (async (input: URL, init: RequestInit) => {
      seen = new Request(input, init);
      return Response.json({ key: "osb_abc", expiresAt: "2026-10-16T01:00:00.000Z" });
    }) as unknown as typeof fetch;
    const key = await mintOpenComputerKey(env, "org-1", SESSION, false, fetcher);
    expect(key).toEqual({ token: "osb_abc", expiresAt: "2026-10-16T01:00:00.000Z", apiUrl: "https://app.example.dev" });
    expect(new URL(seen!.url).pathname).toBe(COMPUTER_KEYS_PATH);
    const body = await seen!.text();
    expect(JSON.parse(body)).toEqual({ org_id: "org-1", session_key: SESSION });
    const ts = seen!.headers.get("X-Timestamp")!;
    expect(seen!.headers.get("X-Signature")).toBe(await hmacSha256Hex("secret", `${ts}.${body}`));
    // A person's thread is said to be one, in what is signed.
    await mintOpenComputerKey(env, "org-1", SESSION, true, fetcher);
    expect(await seen!.json()).toEqual({ org_id: "org-1", session_key: SESSION, person: true });
  });

  it("mints only for a session: never an organization-wide key", async () => {
    let asked = 0;
    const fetcher = (async () => {
      asked += 1;
      return Response.json({ key: "osb_abc", expiresAt: "2026-10-16T01:00:00.000Z" });
    }) as unknown as typeof fetch;
    await expect(mintOpenComputerKey(env, "org-1", undefined, true, fetcher)).rejects.toThrow(/session/);
    await expect(mintOpenComputerKey(env, "org-1", "T1:C1:100.1", true, fetcher)).rejects.toThrow(/session/);
    expect(asked).toBe(0);
  });

  it("fails when unconfigured or refused", async () => {
    await expect(mintOpenComputerKey({}, "org-1", SESSION, false)).rejects.toThrow(/not configured/);
    const refused = (async () => new Response("org not found", { status: 404 })) as unknown as typeof fetch;
    await expect(mintOpenComputerKey(env, "org-1", SESSION, false, refused)).rejects.toThrow(/404/);
  });
});

/**
 * A session's key says "person" when its Computer's row has no `bot`, and both doors believe it without asking
 * (edge/session-key-door.ts, api-edge session_door.ts; design 031 guarantee 2). The Computer copies `bot` from Org's
 * `subject` at each start and at no other time. So the word is true only while a subject is given in the transaction
 * that makes the session: given later, to a session that has started, its key would say "person" for up to its hour.
 *
 * If this fails because you write `subject` somewhere else: before that write lands, the session's Computer must
 * forget its key and start again, and the doors must stop believing a key minted before it.
 *
 * It reads the source as text, so it does not see SQL joined from separate strings, or a write by hand in production.
 */
it("is believed because a session is given its subject in one place, where the session is made", () => {
  // All of the source, as any of it can run in Org. A name may be quoted.
  const src = fileURLToPath(new URL("../src", import.meta.url).href);
  const files = (readdirSync(src, { recursive: true }) as string[]).filter((path) => path.endsWith(".ts") && !path.includes("node_modules"));
  const text = (path: string) => readFileSync(join(src, path), "utf8");
  const writers = (write: RegExp) => files.flatMap((path) => (text(path).match(write) ?? []).map(() => path)).sort();
  expect(writers(/\bSET\b[^"`]*["']?\bsubject\b["']?\s*=|\bINTO\s+["']?session\b[^"`]*["']?\bsubject\b/gi)).toEqual(["actors/org/tx.ts"]);

  // What writes a session by column names it is given: a new one is added here with where its names are, and none is `subject`.
  const named: Record<string, RegExp> = {
    "actors/org/conversations.ts": /const ended = .*/,
    "actors/org/mutations/changes.ts": /const COLUMNS\b[^=]*= \{\s*session: .*/,
  };
  expect(writers(/\bUPDATE\s+(?:session|\$\{\w+\})\s+SET\s+\$\{/gi)).toEqual(Object.keys(named));
  for (const [path, names] of Object.entries(named)) {
    const listed = names.exec(text(path))?.[0];
    expect(listed).toContain("done_at");
    expect(listed).not.toMatch(/\bsubject\b/);
  }
});
