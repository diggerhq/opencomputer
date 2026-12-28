// What a tool that reaches the cloud works with (work 118, section 41): the
// API client, the session it speaks for, and the few shapes every such tool
// shares: a mutation with the tool call's id as its Idempotency-Key, a
// refusal said in a sentence. Ids are minted and checked by ../session-ids.ts.
//
// Invariants: `session()` is read when a tool runs, never when the list is
// built (a spare's tools exist before its session); a tool never throws, it
// answers a failed result.

import { randomUUID } from 'node:crypto';
import { CloudError, type CloudApi, type CloudCall } from './cloud.js';
import { type MutationArgs, type MutationName, mutationRequest } from './mutation-table.js';
import type { RoleSpec, SessionSpec } from '../protocol.js';
import { renderTarget } from './spec-view.js';
import type { ToolCall, ToolResult } from './tool.js';

export interface WorkSession {
  /** The session's public id (`cs_`). */
  id: string;
  role?: RoleSpec | null;
  /** The Slack thread it was started in, as `team:channel:ts`; absent for a session with no Slack surface. */
  slackThread?: string;
}

/** The session a runner is bound to, as its tools speak for it. */
export function workSession(s: SessionSpec | undefined): WorkSession {
  if (!s?.sessionId) throw new Error('this session has no id on the API yet');
  const to = renderTarget(s);
  return { id: s.sessionId, role: s.role, ...(to?.team && to.threadTs && { slackThread: `${to.team}:${to.channel}:${to.threadTs}` }) };
}

export interface Work {
  api: CloudApi;
  session(): WorkSession;
  /** The role this runner was bound with, known without an id: it never throws, so what is kept from a role is kept from the start. */
  role(): RoleSpec | null | undefined;
}

/**
 * One mutation of the work API (spec 39), sent by the table's route for its name: the runner's copy of Org's table
 * (mutation-table.ts), so no path is written by hand. Resolves with the reply's JSON.
 */
export function mutate<N extends MutationName>(w: Work, name: N, args: MutationArgs[N], o: Omit<CloudCall, 'body'> = {}) {
  const { method, path, body } = mutationRequest(name, args);
  return w.api.call(method as 'POST' | 'PUT' | 'DELETE', path, { ...o, body });
}

export const said = (text: string, isError = false): ToolResult => ({ content: [{ type: 'text', text }], ...(isError ? { isError } : {}) });

/** The Idempotency-Key of a tool call's write: the call's id, with `part` when one call writes twice. */
export const keyOf = (call: ToolCall | undefined, part = ''): string => `${call?.id ?? randomUUID()}${part && `:${part}`}`;

/** Why the API refused, for the model. */
export function refusal(e: unknown): string {
  if (e instanceof CloudError) return e.reason && e.reason !== e.code ? `${e.message} (${e.code}: ${e.reason})` : `${e.message} (${e.code})`;
  return e instanceof Error ? e.message : String(e);
}

/**
 * For a write's `catch`: a refusal whose reason `why` has words for is said in them, with the things it is about; anything
 * else stays as it was. Every refusal of Org's has a reason, a 404 for a route the server does not know has none.
 */
export const explain =
  (why: Record<string, string>) =>
  (e: unknown): never => {
    const words = e instanceof CloudError && e.reason ? why[e.reason] : undefined;
    if (!words) throw e;
    const { body } = e as CloudError;
    const items: unknown = body?.error?.items ?? body?.items;
    throw new Error(`${words}${Array.isArray(items) ? `: ${items.join(', ')}` : ''}. Nothing was changed.`);
  };

/** Runs a tool's body; a refusal or a failure is a failed result that says why. */
export async function answer(what: string, run: () => Promise<string>): Promise<ToolResult> {
  try {
    return said(await run());
  } catch (e) {
    return said(`${what}: ${refusal(e)}`, true);
  }
}
