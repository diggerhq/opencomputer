// post_card: the agent posts a card (metrics, a table, a chart, link buttons)
// built from a json-render spec (github.com/vercel-labs/json-render). The spec
// is validated against the catalog by @json-render/chat; the card is recorded
// as `card.posted` in the session's log, which the app draws from, then
// converted to Block Kit by Chat SDK's Slack adapter and posted to the Slack
// thread when there is one (design 022 5.2). Nothing else of either runs here.
//
// Invariants: a spec that is invalid, over 16 kB or exceeds Slack's limits is
// refused with one issue per problem, so the model can fix it, never degraded
// silently; one set of limits holds for every surface, so a card the tool
// accepts can be drawn everywhere. Cards are static: there is no Button (clicks
// are not routed back yet), only LinkButton. A card holding a secret's value is
// neither recorded nor posted. What Slack is sent comes from the card as the
// log stored it (`cardCalls`, design 022 8.1). A retried call posts nothing new,
// and claims Slack showed the card only when this runner saw it do so.

import { cardToBlockKit, cardToFallbackText, type SlackCardElement } from '@chat-adapter/slack/blocks';
import { type CardLimits, CardSpecError, schema, standardComponentDefinitions, toCard } from '@json-render/chat';
import { defineCatalog, type Spec } from '@json-render/core';
import type { KnownBlock } from '@slack/web-api';
import { z } from 'zod';
import type { Card } from '../api/schema-objects.js';
import { mintId } from '../session-ids.js';
import { tool } from './tool.js';

export const POST_CARD_TOOL = 'mcp__calvin__post_card';
/** Bounds cards per runner, as send_file bounds files. */
const MAX_CARDS = 50;

const { Button: _, ...components } = standardComponentDefinitions;

/** Slack's per-message caps (Chat SDK's Slack adapter degrades past them; we refuse instead). */
export const LIMITS: CardLimits = { tables: 1, charts: 2, fields: 10, tableRows: 100, tableColumns: 20, chartTitle: 50, chartLabel: 20, chartSeries: 12, chartPoints: 20 };

/** The catalog a card's spec is written against: changed when `components` or `LIMITS` change (post-card.test.ts pins both to it, and the web app's copy, web/src/surface/ui/card-spec.ts). */
export const CARD_CATALOG = '2026-11-30';
/** A spec rides the log, so it is small. */
export const SPEC_MAX = 16 * 1024;

/** The catalog's component list, cut from json-render's own prompt so it follows the package. */
export function componentList(): string {
  const prompt = defineCatalog(schema, { components }).prompt();
  const m = prompt.match(/^AVAILABLE COMPONENTS.*\n\n((?:- .*\n?)+)/m);
  return m ? m[1].trim() : Object.keys(components).join(', ');
}

/**
 * A card is a tree: each element is reached from the root once. json-render's Slack conversion visits an element once
 * and drops a repeat silently, but the app's renderer follows every reference, so a cycle never ends and shared
 * children grow exponentially. One issue per element reached again.
 */
export function treeIssues(spec: Spec): string[] {
  const elements = spec?.elements;
  if (!elements || typeof elements !== 'object' || !Object.hasOwn(elements, spec.root)) return [];
  const issues: string[] = [];
  const seen = new Set<string>([spec.root]);
  const path = new Set<string>();
  const walk = (id: string) => {
    path.add(id);
    const children = elements[id]?.children;
    for (const child of Array.isArray(children) ? children : []) {
      if (typeof child !== 'string' || !Object.hasOwn(elements, child)) continue;
      if (path.has(child)) issues.push(`element "${child}" contains itself; a card is a tree, so no element may be its own descendant`);
      else if (seen.has(child)) issues.push(`element "${child}" is a child of more than one element; give each place its own element`);
      else {
        seen.add(child);
        walk(child);
      }
    }
    path.delete(id);
  };
  walk(spec.root);
  return issues;
}

/** Spec → Slack blocks and fallback text; throws CardSpecError with the issues. */
export function toSlack(spec: Spec): { blocks: KnownBlock[]; text: string } {
  const tree = treeIssues(spec);
  if (tree.length) throw new CardSpecError(tree);
  // Chat SDK and its Slack adapter type the same card separately; the adapter converts what Chat SDK builds.
  const card = toCard(spec, { components, limits: LIMITS }) as unknown as SlackCardElement;
  const blocks = cardToBlockKit(card) as KnownBlock[];
  if (blocks.length > 50) throw new CardSpecError([`the card renders to ${blocks.length} Slack blocks; a message holds at most 50`]);
  return { blocks, text: cardToFallbackText(card) || ' ' };
}

/** A card as the tool makes it, before the log adds where it came from. */
export type CardDraft = Pick<Card, 'id' | 'catalog' | 'spec' | 'fallback' | 'callId'>;

/** The session's log of cards (the API tap). */
export interface CardLog {
  /** Appends `card.posted`: the card as stored (after the journal's redaction), or undefined when it could not be. */
  record(card: CardDraft): Card | undefined;
  /** The card a call already posted. */
  find(callId: string): Card | undefined;
}

/** A Slack call as the client makes it. */
export interface SlackCall {
  method: 'chat.postMessage';
  args: { channel: string; thread_ts?: string; text: string; blocks: KnownBlock[] };
}

/** The Slack message of a card as stored. */
const cardMessage = (card: Pick<Card, 'spec'>) => toSlack(card.spec as Spec);

/**
 * What Slack is sent for a card, from its log entry as stored (design 022 8.1): one message in the thread. Placing it
 * after the live message stays with the caller.
 */
export function cardCalls(card: Pick<Card, 'spec'>, target: { channel: string; threadTs?: string }): SlackCall[] {
  const { text, blocks } = cardMessage(card);
  return [{ method: 'chat.postMessage', args: { channel: target.channel, ...(target.threadTs ? { thread_ts: target.threadTs } : {}), text, blocks } }];
}

export interface CardSinks {
  /** Posts to the Slack thread; absent when the session has none. */
  slack?: (text: string, blocks: KnownBlock[]) => Promise<void>;
  /** The session's log, once the API is attached. */
  log?: () => CardLog | undefined;
  /** Names a secret the data holds. */
  leaks?: (data: Buffer) => string | undefined;
}

const slackError = (e: unknown) => {
  const err = e as { data?: { error?: string; response_metadata?: { messages?: string[] } }; message?: string };
  const why = err.data?.response_metadata?.messages?.join('; ');
  return `${err.data?.error ?? err.message ?? e}${why ? ` (${why})` : ''}`;
};

/**
 * Records one card in the log, then posts it to Slack. The answer names each surface it reached. Never throws: every
 * failure is a reason the model can read.
 */
export function cardSender(o: CardSinks) {
  let sent = 0;
  /** What each call's card reached, as this runner saw it. */
  const reached = new Map<string, string>();
  return async (spec: Spec, callId: string | null = null): Promise<{ ok: boolean; text: string }> => {
    const fail = (text: string) => ({ ok: false, text });
    const log = o.log?.();
    const done = callId ? log?.find(callId) : undefined;
    // A card found only in the log was recorded by a runner that may have stopped before Slack: the app is all that is known.
    if (done) return { ok: true, text: `This call already posted the card (${done.id}); nothing new was posted. ${reached.get(callId!) ?? 'App: shown.'}` };
    if (!o.slack && !log) return fail('this session has no surface that shows cards; nothing was posted');
    if (sent >= MAX_CARDS) return fail(`this session already posted ${MAX_CARDS} cards; ask the person before posting more`);
    const size = Buffer.byteLength(JSON.stringify(spec));
    if (size > SPEC_MAX) return fail(`invalid card spec:\n- the spec is ${(size / 1024).toFixed(1)} kB; a card holds at most 16 kB`);
    let msg: { blocks: KnownBlock[]; text: string };
    try {
      msg = toSlack(spec);
    } catch (e) {
      if (e instanceof CardSpecError) return fail(`invalid card spec:\n- ${e.issues.join('\n- ')}`);
      return fail(`could not build the card: ${(e as Error)?.message ?? e}`);
    }
    const leaked = o.leaks?.(Buffer.from(JSON.stringify([spec, msg.blocks])));
    if (leaked) return fail(`the card contains the value of the secret $${leaked}; not posted`);
    const card = log?.record({ id: mintId('cd'), catalog: CARD_CATALOG, spec, fallback: msg.text.trim(), callId });
    sent++;
    const said: string[] = [];
    if (o.slack) said.push(await toThread(o.slack, card, msg));
    if (log) said.push(card ? 'App: shown.' : 'App: not recorded.');
    if (!card && !said.includes('Slack: shown.')) {
      sent--;
      return fail(log ? `the card could not be recorded; nothing was posted.${o.slack ? ` ${said[0]}` : ''}` : `nothing was posted. ${said[0]}`);
    }
    if (card && callId) reached.set(callId, said.join(' '));
    return { ok: true, text: `Posted the card. ${said.join(' ')}` };
  };
}

/** Posts a card to the thread: what the log stored when it stored one (so the log and the thread hold one card), else `msg`. */
async function toThread(slack: NonNullable<CardSinks['slack']>, card: Card | undefined, msg: { blocks: KnownBlock[]; text: string }): Promise<string> {
  let m = msg;
  if (card) {
    try {
      m = cardMessage(card);
    } catch (e) {
      // The journal's redaction can leave a spec Slack's conversion refuses; that is not Slack refusing it.
      const why = e instanceof CardSpecError ? e.issues.join('; ') : ((e as Error)?.message ?? String(e));
      return `Slack: not posted (the card as recorded could not be built: ${why}).`;
    }
  }
  try {
    await slack(m.text, m.blocks);
    return 'Slack: shown.';
  } catch (e) {
    return `Slack: refused (${slackError(e)}).`;
  }
}

export type CardSender = ReturnType<typeof cardSender>;

const element = z.object({
  type: z.string(),
  props: z.record(z.string(), z.unknown()),
  children: z.array(z.string()),
  repeat: z.unknown().optional(),
  visible: z.unknown().optional(),
});

/** The tool over `send`. */
export function postCardTool(send: CardSender) {
  return tool(
    'post_card',
    'Post a card into the conversation: key numbers, a small table, a chart, link buttons. ' +
      'Use it when structured data reads better as a card than as markdown; prose stays in your reply. ' +
      'The spec is a json-render spec: `root` names the root element, `elements` maps keys to ' +
      '`{ type, props, children }` (leaf elements have `children: []`), optional `state` feeds `{ "$state": "/path" }` props and `repeat`. ' +
      'The root is a Card; group inside it with Section, never another Card. Field goes inside Fields, LinkButton inside Actions. ' +
      'Text is markdown without headings. Every series in a bar, line or area Chart has one value per category. ' +
      'At most one Table (100 rows) and two Charts per card. Components:\n' +
      componentList(),
    {
      spec: z
        .object({ root: z.string(), elements: z.record(z.string(), element), state: z.record(z.string(), z.unknown()).optional() })
        .describe('The json-render spec of the card'),
    },
    async ({ spec }, call) => {
      const r = await send(spec as Spec, call?.id ?? null);
      return { content: [{ type: 'text' as const, text: r.text }], ...(r.ok ? {} : { isError: true }) };
    },
  );
}
