// Whether a Claude conversation can be resumed here, or forked, asked before the harness starts.
//
// Invariants:
// - Claude Code exits on a `resume` it has no transcript for, at every message; the id stays
//   reported, so nothing would replace it. A session whose id names no transcript in this home
//   (a Codex thread's id after a change of harness, a home made anew) starts a new conversation.
// - Only a transcript known to be absent starts over. A lookup that fails says nothing about the
//   transcript, so the id is kept: a conversation is never dropped on a doubt.
// - A fork (work 196) has an id of its own and ends where its source's last turn did: a turn still at work
//   is the source's to finish. Where none has ended since the last compaction, it has all there is. One
//   that cannot be made is a new conversation: Org has told its agent where to read the source.

import { forkSession, getSessionInfo, getSessionMessages, type SessionMessage, tagSession } from '@anthropic-ai/claude-agent-sdk';
import { log } from '../../../log.js';

type Lookup = (sdkSessionId: string, o: { dir: string }) => Promise<unknown>;

/** `sdkSessionId` when its transcript is under `cwd`'s project (or could not be looked up); undefined when there is none. */
export async function resumable(sdkSessionId: string | undefined, cwd: string, lookup: Lookup = getSessionInfo): Promise<string | undefined> {
  if (!sdkSessionId) return undefined;
  try {
    if (await lookup(sdkSessionId, { dir: cwd })) return sdkSessionId;
  } catch (e) {
    log.warn(`claude: session ${sdkSessionId} not looked up (${(e as Error).message}); resuming it`);
    return sdkSessionId;
  }
  log.warn(`claude: session ${sdkSessionId} has no transcript here; starting a new conversation`);
  return undefined;
}

/** The session tag of a fork: what follows it is the last message it has from its source, so it is named by its own (title.ts). */
export const FORKED = 'calvin-forked:';
const INTERRUPTED = '[Request interrupted by user';

/** Whether a turn ended at `m`: the agent said its last, or the person stopped it. */
function ended(m: SessionMessage): boolean {
  if (m.parent_tool_use_id) return false;
  const { stop_reason, content } = (m.message ?? {}) as { stop_reason?: string; content?: string | { text?: string }[] };
  if (m.type === 'assistant') return stop_reason === 'end_turn';
  const text = typeof content === 'string' ? content : content?.[0]?.text;
  return m.type === 'user' && !!text?.startsWith(INTERRUPTED);
}

/** The id of a new conversation with all that was said in `source` up to its last finished turn; undefined when it cannot be made. */
export async function forked(source: string, cwd: string): Promise<string | undefined> {
  try {
    const messages = await getSessionMessages(source, { dir: cwd });
    if (!messages.length) throw new Error('no transcript here');
    const last = messages.findLast(ended);
    const { sessionId } = await forkSession(source, { dir: cwd, ...(last && { upToMessageId: last.uuid }) });
    const own = (await getSessionMessages(sessionId, { dir: cwd })).at(-1);
    if (own) await tagSession(sessionId, FORKED + own.uuid, { dir: cwd });
    log.info(`claude: session ${sessionId} forked from ${source}${last ? '' : ', whole'}`);
    return sessionId;
  } catch (e) {
    log.warn(`claude: session ${source} not forked (${(e as Error).message}); starting a new conversation`);
    return undefined;
  }
}
