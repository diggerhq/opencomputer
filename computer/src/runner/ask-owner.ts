// What request_connection and request_secret do beneath a published bot (design 031 5): the bot's owner is asked, on the
// bot, and the person here is told so in a line. Nobody here is shown a button: what the bot can use is its owner's to say.
//
// Invariant: a thread the server does not call a published bot's asks its person as it always has. Should the server not
// have answered, that way is safe to take too: the gateway refuses it beneath a published bot.

import { CloudError } from './cloud.js';
import type { MutationArgs } from './mutation-table.js';
import type { ToolCall, ToolResult } from './tool.js';
import { keyOf, mutate, refusal, said, type Work } from './work.js';

const TELL = 'Tell the person here in one line that you cannot reach it';

const REFUSED: Record<string, string> = {
  declined: `This bot's owner already said no to this. ${TELL}, and do not ask again.`,
  owner_has_none: `This bot's owner has no connection of that kind to give it. ${TELL}.`,
  already_given: 'This bot can already use it. Try again; `opencomputer connection grants` shows its connections.',
  not_reached: `The organization's GitHub App does not reach that repository, or it is not named owner/name. ${TELL}.`,
  owner_cannot_give: `Only an organization admin can let a bot for everyone use a connection, and this bot's owner is not one. ${TELL}.`,
  no_secrets: `A published bot cannot be given secrets. ${TELL}, and never ask for a secret in the chat.`,
};

/** The tool's answer beneath a published bot; null for every other thread. */
export async function askOwner(w: Work, ask: Omit<MutationArgs['grant.ask'], 'sid'>, call: ToolCall | undefined): Promise<ToolResult | null> {
  try {
    const { value } = await mutate(w, 'grant.ask', { sid: w.session().id, ...ask }, { key: keyOf(call) });
    const owner = value.owner ?? "this bot's owner";
    return said(`Asked ${owner} to let this bot use ${value.label}. Tell the person here in one line that you cannot reach it yet and have asked ${owner}, then end your turn; you get a message when they answer.`);
  } catch (e) {
    if (!(e instanceof CloudError) || !e.reason || e.reason === 'not_published') return null;
    return said(REFUSED[e.reason] ?? `could not ask: ${refusal(e)}`, true);
  }
}
