// node --test seal.test.mjs : what a machine can and cannot do with a seal it holds.
import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { open, pass, seal, slackHosted } from "./seal.js";

const secret = "edge-only";
const TOKEN = "xoxb-the-bot-token";
const url = "https://files.slack.com/files-pri/T1-F1/download/a.png";
const file = (o) => ({ url, token: TOKEN, exp: Date.now() + 300_000, maxBytes: 1000, ...o });
const make = (o, session = "cs_a") => seal(secret, session, file(o), slackHosted);
/** A Slack that keeps what it was sent. */
const slack = (answer = () => new Response("bytes", { headers: { "content-type": "image/png", "set-cookie": "d=slack", "x-slack-req-id": "r" } })) => {
  const calls = [];
  return { calls, send: async (u, init) => (calls.push({ url: u, ...init }), answer(u)) };
};
const ask = (text, session, s, o) => pass({ secret, session, text, send: s.send, ...o });

test("opens for its session: the bytes, and none of Slack's own headers", async () => {
  const s = slack();
  const r = await ask(await make(), "cs_a", s);
  assert.equal(await r.text(), "bytes");
  assert.equal(s.calls[0].headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(r.headers.get("set-cookie"), null);
  assert.equal(r.headers.get("x-slack-req-id"), null);
});

test("again within its time: the same file again, nothing more", async () => {
  const s = slack();
  const t = await make();
  for (let i = 0; i < 2; i++) assert.equal((await ask(t, "cs_a", s)).status, 200);
  assert.deepEqual(s.calls.map((c) => c.url), [url, url]);
});

test("refused without a call to Slack: another session, past its time, another secret, no seal", async () => {
  const s = slack();
  assert.equal((await ask(await make(), "cs_b", s)).status, 403);
  assert.equal((await ask(await make({ exp: Date.now() - 1 }), "cs_a", s)).status, 403);
  assert.equal((await ask(await seal("other", "cs_a", file(), slackHosted), "cs_a", s)).status, 403);
  for (const t of [undefined, "", "fs1_", "fs1_" + "A".repeat(60)]) assert.equal((await ask(t, "cs_a", s)).status, 403);
  assert.equal(s.calls.length, 0);
});

test("no byte of it can be changed to reach another file", async () => {
  const t = await make();
  const bytes = Buffer.from(t.slice(4), "base64url");
  for (let i = 0; i < bytes.length; i++) {
    const b = Buffer.from(bytes);
    b[i] ^= 1;
    assert.equal(await open(secret, "cs_a", `fs1_${b.toString("base64url")}`), null, `byte ${i}`);
  }
});

test("neither the token nor the address can be read from it, and two of the same file differ", async () => {
  const [a, b] = [await make(), await make()];
  const raw = Buffer.from(a.slice(4), "base64url").toString("latin1");
  assert.ok(!raw.includes("xoxb") && !raw.includes("slack.com"));
  assert.notEqual(a, b);
});

test("only Slack's file hosts are sealed, and the host is checked again when opened", async () => {
  for (const u of ["http://files.slack.com/x", "https://slack.com.evil.test/x", "https://evilslack.com/x", "https://files.slack.com@evil.test/x", "https://files.slack.com:8443/x", "https://169.254.169.254/x", "nope"]) await assert.rejects(make({ url: u }), /not a file host/, u);
  const s = slack();
  const t = await seal(secret, "cs_a", file({ url: "https://evil.test/x" }), () => true);
  assert.equal((await ask(t, "cs_a", s)).status, 403);
  assert.equal(s.calls.length, 0);
});

test("a redirect is not followed and its address is not told, by a real fetch", async () => {
  let reached = 0;
  const server = http.createServer((q, a) => (q.url === "/file" ? a.writeHead(302, { location: "/elsewhere" }).end() : (reached++, a.end("secret page"))));
  await new Promise((r) => server.listen(0, r));
  const u = `http://127.0.0.1:${server.address().port}/file`;
  const r = await pass({ secret, session: "cs_a", text: await seal(secret, "cs_a", file({ url: u }), () => true), allowed: () => true });
  assert.equal(r.status, 502);
  assert.equal(await r.text(), '{"error":{"code":"file_source_302"}}');
  assert.equal(r.headers.get("location"), null);
  assert.equal(reached, 0);
  server.close();
});

test("a file over the limit is not passed on", async () => {
  const s = slack(() => new Response("x", { headers: { "content-length": "1001" } }));
  assert.equal((await ask(await make(), "cs_a", s)).status, 413);
});
