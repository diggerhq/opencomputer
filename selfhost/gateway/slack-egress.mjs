// The gateway Worker's outbound while SP_SLACK_API_URL is set (seams.mjs): a call to Slack's Web API goes to that
// address instead, and everything else to the internet as before. Not bound otherwise: the Worker then has no
// outbound service at all, as it never had.
//
// The address is the one the runner's Slack client takes under the same name, the Web API's base with its `/api/`
// (https://slack.com/api/ is Slack's own), so a method keeps its name under it. Only the host slack.com: a file's
// bytes (files.slack.com) and the OAuth pages are not the Web API.

export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (url.hostname !== "slack.com" || !url.pathname.startsWith("/api/")) return fetch(request);
    const base = env.SLACK_API_URL.endsWith("/") ? env.SLACK_API_URL : `${env.SLACK_API_URL}/`;
    return fetch(new Request(new URL(url.pathname.slice("/api/".length) + url.search, base), request));
  },
};
