// Where a Slack bot token may go to fetch a file: Slack's file hosts, over https, and no other host of Slack's. The one
// list, for whoever fetches with a token: the platform's route (design 029, S5) and one-machine mode.
//
// The URL of a file object is not trusted to be one of them: an app can add a file whose address is any URL
// (`files.remote.add`), and on `slack.com/api/…` the token would call Slack's API for whoever shared that file and read
// the answer as the file.

const FILE_HOST = /^files(-[a-z0-9-]+)?\.(slack|slack-gov)\.com$|(^|\.)slack-files\.com$/;

export function slackHosted(url: string): boolean {
  const u = URL.canParse(url) ? new URL(url) : undefined;
  return u?.protocol === 'https:' && FILE_HOST.test(u.hostname);
}
