// Calvin's tools for a session: send_file and post_card always; the tools that
// reach the cloud (section 41: start_thread, read_thread, post_thread and the
// work, reach and Doc tools, device), checkout_repo, deps_add, request_secret, request_connection, preview and unpreview when the
// process that hosts the session wires the hook that serves them (the runner
// does). `cwd` is read when a tool runs: a spare's tools (work 069) exist
// before its session has a folder. The list is the same for every thread
// (design 026 8.1), and a person's actor, which is no thread, has its own (actor.ts): Org's reach check decides what a call may touch. Every handler
// runs as its call (anchor.ts inCall), whichever harness serves it, so what it
// sends to the cloud is anchored to that call.

import { actorTools, actorWork } from './actor.js';
import { inCall } from './anchor.js';
import { checkoutTool } from './checkout.js';
import { depsAddTool } from './deps-add.js';
import { deviceTool } from './device.js';
import { linkRepoSkills } from './repo-skills.js';
import { type CardSender, postCardTool } from './post-card.js';
import { type FileSender, sendFileTool } from './send-file.js';
import type { SessionHooks } from './session.js';
import { requestConnectionTool } from './request-connection.js';
import { requestSecretTool } from './session-secrets.js';
import { startThreadTool } from './spawn.js';
import { previewTools } from './preview.js';
import { threadTools } from './threads.js';
import type { CalvinTool } from './tool.js';
import { docTools } from './doc-tools.js';
import { pageTools } from './page-tools.js';
import { reachTools } from './reach-tools.js';
import { scheduleTools } from './schedule-tools.js';
import { workTools } from './work-tools.js';

export function calvinTools(cwd: () => string, hooks: SessionHooks, send: FileSender, card: CardSender): CalvinTool[] {
  return listed(cwd, hooks, send, card).map((t) => ({ ...t, handler: (args, call) => inCall(call, () => t.handler(args, call)) }));
}

function listed(cwd: () => string, hooks: SessionHooks, send: FileSender, card: CardSender): CalvinTool[] {
  const actor = actorWork(hooks);
  if (actor) return actorTools(actor);
  return [
    sendFileTool(send),
    postCardTool(card),
    ...(hooks.work ? [startThreadTool(cwd, hooks.work, hooks.start), ...threadTools(hooks.work), ...workTools(hooks.work), ...pageTools(hooks.work, hooks.page), ...reachTools(hooks.work, hooks.start), ...scheduleTools(hooks.work), ...docTools(hooks.work, hooks.start)] : []),
    ...(hooks.work ? [deviceTool(hooks.work, hooks.secrets && ((layer, vars) => hooks.secrets!.layer(layer, vars)))] : []),
    ...(hooks.checkout ? [checkoutTool(hooks.checkout, () => linkRepoSkills(cwd()))] : []),
    ...(hooks.depsAdd ? [depsAddTool(hooks.depsAdd)] : []),
    ...(hooks.requestSecret ? [requestSecretTool(hooks.requestSecret, () => hooks.secrets?.names ?? [], hooks.work)] : []),
    ...(hooks.requestConnection ? [requestConnectionTool(hooks.requestConnection, hooks.work)] : []),
    ...(hooks.previews ? previewTools(hooks.previews) : []),
  ];
}
