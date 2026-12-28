// What serve.mjs adds to the gateway Worker from two optional settings. Unset, it adds nothing: no binding, no
// Worker, no outbound service (seams.test.mjs holds that).
//
// - SP_SLACK_API_URL: where Slack's Web API is, the same setting the host passes to the runner's Slack client. Set in
//   both the gateway's .env and the host's selfhost.env, the whole stack talks to that address, a stand-in for a
//   test; set in one only, half of it still talks to Slack.
// - TINYBIRD_API_URL with TINYBIRD_APPEND_TOKEN: the Worker's own telemetry settings (src/telemetry/gateway.ts), as
//   the hosted deploy has them. Both or neither: the Worker sends nothing with one alone, so one alone is refused.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

// The Slack address as a base that ends in "/", or a refusal: it is checked here, at start, so that a bad one stops
// the launcher and does not fail every Slack call later. No query, fragment or credentials: they would be dropped
// or sent on each call.
function slackBase(value) {
  let url;
  try { url = new URL(value); } catch { url = undefined; }
  if (!url || !/^https?:$/.test(url.protocol) || url.search || url.hash || url.username || url.password)
    throw new Error("SP_SLACK_API_URL is an http(s) address with no query, fragment or credentials, as https://slack.com/api/ is");
  return url.href.endsWith("/") ? url.href : `${url.href}/`;
}

/** @returns {{ bindings: Record<string, string>, workers: object[], outboundService?: string, slack?: string }} */
export function seams(env) {
  const given = (k) => env[k]?.trim() || undefined;
  const slack = given("SP_SLACK_API_URL") && slackBase(given("SP_SLACK_API_URL"));
  const url = given("TINYBIRD_API_URL");
  const token = given("TINYBIRD_APPEND_TOKEN");
  if (Boolean(url) !== Boolean(token)) throw new Error("TINYBIRD_API_URL and TINYBIRD_APPEND_TOKEN go together: set both or neither");
  return {
    bindings: url && token ? { TINYBIRD_API_URL: url, TINYBIRD_APPEND_TOKEN: token } : {},
    workers: slack
      ? [{ name: "slack-egress", modules: true, script: readFileSync(join(here, "slack-egress.mjs"), "utf8"), compatibilityDate: "2026-07-24", bindings: { SLACK_API_URL: slack } }]
      : [],
    ...(slack ? { outboundService: "slack-egress", slack } : {}),
  };
}
