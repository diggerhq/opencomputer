// node --test selfhost/gateway/
import assert from "node:assert/strict";
import { test } from "node:test";
import { seams } from "./seams.mjs";
import egress from "./slack-egress.mjs";

test("unset, or blank as compose passes an unset variable: nothing is added to the gateway Worker", () => {
  const nothing = { bindings: {}, workers: [] };
  assert.deepEqual(seams({}), nothing);
  assert.deepEqual(seams({ SP_SLACK_API_URL: "", TINYBIRD_API_URL: " ", TINYBIRD_APPEND_TOKEN: "" }), nothing);
  assert.equal("outboundService" in seams({}), false);
});

test("the telemetry settings are passed as the Worker reads them, and one alone is refused", () => {
  const s = seams({ TINYBIRD_API_URL: "http://sink:1", TINYBIRD_APPEND_TOKEN: "t" });
  assert.deepEqual(s, { bindings: { TINYBIRD_API_URL: "http://sink:1", TINYBIRD_APPEND_TOKEN: "t" }, workers: [] });
  assert.throws(() => seams({ TINYBIRD_API_URL: "http://sink:1" }), /set both or neither/);
  assert.throws(() => seams({ TINYBIRD_APPEND_TOKEN: "t" }), /set both or neither/);
});

test("a Slack address gives the gateway Worker an outbound service that holds it, and no binding of its own", () => {
  const s = seams({ SP_SLACK_API_URL: "http://127.0.0.1:9/api/" });
  assert.deepEqual(s.bindings, {});
  assert.equal(s.outboundService, "slack-egress");
  assert.equal(s.slack, "http://127.0.0.1:9/api/");
  assert.deepEqual(s.workers.map((w) => [w.name, w.bindings]), [["slack-egress", { SLACK_API_URL: "http://127.0.0.1:9/api/" }]]);
  // Without its "/", the same base: a method keeps its name under it.
  assert.equal(seams({ SP_SLACK_API_URL: " http://stand.in/slack/api " }).workers[0].bindings.SLACK_API_URL, "http://stand.in/slack/api/");
  // What would fail every call, or carry something on each, stops the launcher at start.
  for (const bad of ["127.0.0.1:9", "http://", "https:// slack", "ftp://stand.in/api/", "http://stand.in/api/?x=1", "http://stand.in/api/#x", "http://u:p@stand.in/api/"])
    assert.throws(() => seams({ SP_SLACK_API_URL: bad }), /http\(s\) address/, bad);
});

test("the outbound sends Slack's Web API to the address, method, query, headers and body kept, and nothing else", async (t) => {
  const seen = [];
  t.mock.method(globalThis, "fetch", async (request) => {
    seen.push({ url: request.url, method: request.method, auth: request.headers.get("authorization"), body: request.body ? await request.text() : null });
    return new Response("{}");
  });
  const call = (url, init, to = "http://127.0.0.1:9/api/") =>
    egress.fetch(new Request(url, init), seams({ SP_SLACK_API_URL: to }).workers[0].bindings);
  await call("https://slack.com/api/chat.postMessage", { method: "POST", headers: { authorization: "Bearer x" }, body: '{"a":1}' });
  await call("https://slack.com/api/users.info?user=U1", {}, "http://stand.in/slack/api");
  await call("https://files.slack.com/files-pri/T1-F1/a.png");
  await call("https://slack.com/oauth/v2/authorize?x=1");
  await call("https://api.example.test/api/chat.postMessage");
  assert.deepEqual(seen, [
    { url: "http://127.0.0.1:9/api/chat.postMessage", method: "POST", auth: "Bearer x", body: '{"a":1}' },
    { url: "http://stand.in/slack/api/users.info?user=U1", method: "GET", auth: null, body: null },
    { url: "https://files.slack.com/files-pri/T1-F1/a.png", method: "GET", auth: null, body: null },
    { url: "https://slack.com/oauth/v2/authorize?x=1", method: "GET", auth: null, body: null },
    { url: "https://api.example.test/api/chat.postMessage", method: "GET", auth: null, body: null },
  ]);
});
