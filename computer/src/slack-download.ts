// A Slack file downloaded with a bot token: one-machine mode's alone (`npm start`, main.ts), whose app and token are this
// process's own and which has no API to ask. On a computer a file comes by its pass (runner/slack-files.ts `byPass`),
// and no runner may import this.
//
// The token goes only to Slack's file hosts (contracts/slack/file-hosts.ts), whatever URL a file object carries.

import { slackHosted } from '../contracts/slack/file-hosts.js';
import type { Open, SlackFile } from './runner/attachments.js';

export const withBotToken = (token: string | undefined) => (f: SlackFile): Open => {
  const url = f.url_private_download ?? f.url_private;
  if (!url || !token) throw new Error('no download URL or token');
  if (!slackHosted(url)) throw new Error('not a Slack file URL');
  return async (signal) => {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    // Without files:read Slack answers with its HTML login page instead of the file.
    if ((r.headers.get('content-type') ?? '').startsWith('text/html') && f.mimetype !== 'text/html') throw new Error('got an HTML page (missing files:read scope?)');
    return r;
  };
};
