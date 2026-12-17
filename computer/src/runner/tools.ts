// Calvin's tools for a session: send_file and post_card always; the tools that
// reach the cloud (section 41: start_thread, read_thread, post_thread and the
// work tools, device), checkout_repo, request_secret, preview and unpreview when the
// process that hosts the session wires the hook that serves them (the runner
// does). `cwd` is read when a tool runs: a spare's tools (work 069) exist
// before its session has a folder. For the same reason the list is one for
// every session: a tool that is not for the session's role or part (design 025
// section 8.10) says so when it is called, and Org enforces the split whatever
// a runner offers.

import { askTools } from './ask-tools.js';
import { checkoutTool } from './checkout.js';
import { deviceTool } from './device.js';
import { notesTools } from './notes-tools.js';
import { partsOf } from './part.js';
import { switched } from './part-switch.js';
import { linkRepoSkills } from './repo-skills.js';
import { routingTools } from './routing-tools.js';
import { seenTools } from './seen-tools.js';
import { type CardSender, postCardTool } from './post-card.js';
import { type FileSender, sendFileTool } from './send-file.js';
import type { SessionHooks } from './session.js';
import { requestSecretTool } from './session-secrets.js';
import { startThreadTool } from './spawn.js';
import { standingTools } from './standing-tools.js';
import { previewTools } from './preview.js';
import { threadTools } from './threads.js';
import type { CalvinTool } from './tool.js';
import { trackTools } from './track-tools.js';
import { said, type Work } from './work.js';
import { workTools } from './work-tools.js';

/** The tools of tracks and threads and the tools of areas and work, as one list (part-switch.ts). */
function workList(cwd: () => string, w: Work): CalvinTool[] {
  const p = partsOf(w);
  const before = [startThreadTool(cwd, w), ...threadTools(w), ...workTools(w), ...trackTools(w)] as CalvinTool[];
  return switched(before, [...standingTools(p), ...askTools(p), ...routingTools(cwd, p), ...notesTools(p), ...seenTools(p)], p);
}

/** post_card as it was; a session with a part and no Slack surface is told so (design 025 section 8.10, refusals by part). */
function cardTool(card: CardSender, w: Work | undefined): CalvinTool {
  const t = postCardTool(card) as CalvinTool;
  if (!w) return t;
  const unconnected = () => {
    try {
      const s = w.session();
      return !!s.part && !s.slackThread;
    } catch {
      return false; // no session yet: as before
    }
  };
  return { ...t, handler: (args, call) => (unconnected() ? Promise.resolve(said('This session is not connected to Slack.', true)) : t.handler(args, call)) };
}

export function calvinTools(cwd: () => string, hooks: SessionHooks, send: FileSender, card: CardSender): CalvinTool[] {
  return [
    sendFileTool(send),
    cardTool(card, hooks.work),
    ...(hooks.work ? workList(cwd, hooks.work) : []),
    ...(hooks.work ? [deviceTool(hooks.work, hooks.secrets && ((layer, vars) => hooks.secrets!.layer(layer, vars)))] : []),
    ...(hooks.checkout ? [checkoutTool(hooks.checkout, () => linkRepoSkills(cwd()))] : []),
    ...(hooks.requestSecret ? [requestSecretTool(hooks.requestSecret, () => hooks.secrets?.names ?? [])] : []),
    ...(hooks.previews ? previewTools(hooks.previews) : []),
  ];
}
