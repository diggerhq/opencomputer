// One message from a person to the gateway, as Slack sends it: a signed
// `app_mention` event (selfhost/replay/README.md).
//
//   node send.mjs <text> [thread_ts]      GATEWAY (http://localhost:8080), SIGNING_SECRET, CHANNEL (C1)
//
// Prints `{ at, ts, thread, status }`: `ts` is the message's Slack time, made
// from this machine's clock like every other time of a replay.

import { createHmac, randomUUID } from "node:crypto";

export async function send(text, thread, o = {}) {
  const base = o.gateway ?? process.env.GATEWAY ?? "http://localhost:8080";
  const secret = o.secret ?? process.env.SIGNING_SECRET ?? "";
  const channel = o.channel ?? process.env.CHANNEL ?? "C1";
  const now = Date.now();
  const ts = `${Math.floor(now / 1000)}.${String(now % 1000).padStart(3, "0")}${String(Math.floor(Math.random() * 1000)).padStart(3, "0")}`;
  const event = { type: "app_mention", user: "U1", text: `<@UBOT> ${text}`, ts, channel, event_ts: ts, team: "T1", ...(thread ? { thread_ts: thread } : {}) };
  const body = JSON.stringify({ token: "x", team_id: "T1", api_app_id: "A1", event, type: "event_callback", event_id: `Ev${randomUUID().replace(/-/g, "").slice(0, 12)}`, event_time: Math.floor(now / 1000), authorizations: [{ team_id: "T1", user_id: "UBOT", is_bot: true }] });
  const at = String(Math.floor(now / 1000));
  const signature = `v0=${createHmac("sha256", secret).update(`v0:${at}:${body}`).digest("hex")}`;
  const r = await fetch(`${base}/v1/webhooks/computer/slack/events`, { method: "POST", headers: { "content-type": "application/json", "x-slack-request-timestamp": at, "x-slack-signature": signature }, body });
  return { at: now, ts, thread: thread ?? ts, status: r.status };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [text, thread] = process.argv.slice(2);
  if (!text) (console.error("usage: send.mjs <text> [thread_ts]"), process.exit(2));
  console.log(JSON.stringify(await send(text, thread)));
}
