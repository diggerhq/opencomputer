// What request_connection and request_secret do beneath a published bot (design 031 5): the bot's owner is asked, on the
// bot, and the person here is told so in a line. Nobody here is shown a button: what the bot can use is its owner's to say.
//
// Invariant: a thread the server does not call a published bot's asks its person as it always has. Should the server not
// have answered, that way is safe to take too: the gateway refuses it beneath a published bot.

import { CloudError } from './cloud.js';
import { CONNECTION_SERVICES } from './services.js';
import type { MutationArgs } from './mutation-table.js';
import type { ToolCall, ToolResult } from './tool.js';
import { keyOf, mutate, refusal, said, type Work } from './work.js';

const TELL = 'Tell the person here in one line that you cannot reach it';

const REFUSED: Record<string, string> = {
  declined: `This bot's owner already said no to this. ${TELL}, and do not ask again.`,
  already_given: 'This bot can already use it. Try the call again; a connector\'s tools are those of the connectors server, and `opencomputer connection grants` shows the other connections.',
  owner_cannot_give: `This bot cannot be given a connection, and its owner was not asked. ${TELL}, and do not ask again.`,
  not_a_service: `A bot's owner can be asked here for ${CONNECTION_SERVICES.join(', ')}, for a connector the organization added, by its exact name or id, or for a GitHub repository; nothing is called what you asked for. If you need a repository, call this again with service github and repository as owner/name. Anything else only its owner can add, on the bot: tell the person here so in one line.`,
  too_many_asks: `This bot has asked its owner for as many secrets as it may in a day. ${TELL}, and never ask for a secret in the chat.`,
};

/** The tool's answer beneath a published bot; null for every other thread. */
export async function askOwner(w: Work, ask: Omit<MutationArgs['grant.ask'], 'sid'>, call: ToolCall | undefined): Promise<ToolResult | null> {
  try {
    const { value } = await mutate(w, 'grant.ask', { sid: w.session().id, ...ask }, { key: keyOf(call) });
    const owner = value.owner ?? "this bot's owner";
    if (ask.kind === 'secret')
      return said(`Asked ${owner} to give this bot ${value.label}. Tell the person here in one line that you cannot go on without it yet and have asked ${owner}, and never ask for it in the chat. Then end your turn; you get a message when they answer.`);
    return said(`Asked ${owner} to let this bot ${ask.rights === 'write' ? 'write to' : 'use'} ${value.label}. Tell the person here in one line that you cannot reach it yet and have asked ${owner}, then end your turn; you get a message when they answer.`);
  } catch (e) {
    if (!(e instanceof CloudError) || !e.reason || e.reason === 'not_published') return null;
    if (ask.kind === 'secret' && e.reason === 'already_given') return said(`This bot has $${ask.id}: it is in the environment of your Bash commands. If it does not work, only the bot's owner can replace it: tell the person here so in one line, and never ask for it in the chat.`, true);
    return said(REFUSED[e.reason] ?? `could not ask: ${refusal(e)}`, true);
  }
}
