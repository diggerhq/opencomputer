// The note in front of the first message a harness is sent (design 025
// sections 8.9 and 8.11): facts only. Its sentences hold ids, times and the
// platform's own words; every name and line an agent could have written sits
// in one data block beneath them, and the person's instructions sit in their
// own. The part rule itself is in the system prompt (part-rules.ts).
//
// The note is built from the `PartSpec` plus one read of Org, the read
// list_work makes. A `part` frame that changes the spec under a running
// session becomes one line (`changed`), sent with the next input.
//
// Invariants: the note is never part of what the event log records as the
// message; a failed or slow read still yields a note, from the spec alone,
// that says to call list_work; a session with no part has no note here.

import type { PartSpec } from '../protocol.js';
import type { Overview } from './org.js';
import { asks, helper, readOverview, standing } from './overview-text.js';
import type { Parts } from './part.js';
import { stamp, zoneOf } from './times.js';
import { block, cut, quoted } from './wrap.js';

const MAX_INSTRUCTIONS = 20_000;
/** How long a message waits for the note's read of Org; past it the note is the spec's facts alone. */
export const NOTE_READ_MS = 3_000;
const SLACK_LINE = 'The person talks to you in a Slack thread and your replies post there; the four lines are what they see in the app.';

const opening = (s: PartSpec, o: Overview | undefined): string => {
  if (s.part === 'area') return `You are the session of the area ${s.areaId} .`;
  if (s.part === 'work') return `You are the session of the work ${s.workId ?? '(its id was not sent)'} in the area ${s.areaId} .`;
  const by = s.parent ?? o?.parent?.id ?? 'another session';
  return s.workId ? `You are a helper started by ${by} for the work ${s.workId} in the area ${s.areaId} .` : `You are a helper started by ${by} , the session of the area ${s.areaId} .`;
};

function facts(s: PartSpec, o: Overview | undefined, zone: string): string[] {
  const areaName = o?.area?.name ?? s.areaName;
  if (s.part === 'area') return [`Area: ${quoted(areaName)}. Held to: ${quoted(o?.area?.heldTo ?? s.heldTo)}.`];
  const mine = o?.work?.find((w) => w.id === s.workId) ?? (s.part === 'work' ? o?.work?.[0] : undefined);
  const title = mine?.title ?? s.title;
  const head = `${s.workId ? `Work: ${quoted(title)}. ` : ''}Area: ${quoted(areaName)}.`;
  if (s.part === 'helper') return [`${head}${o?.parent?.title || s.workId ? ` Your parent: ${quoted(o?.parent?.title ?? title)}.` : ''}`];
  const lines = [head];
  if (!o) return lines;
  const stands = mine && standing(mine, zone);
  lines.push(stands ? `The standing the person sees. ${stands}` : 'No standing yet: report one before this turn ends.');
  if (mine?.asks?.length) lines.push(`Open asks: ${asks(mine)}.`);
  const helpers = mine?.helpers ?? o.helpers;
  if (helpers?.length) lines.push(`Helpers: ${helpers.map((h) => helper(h)).join('; ')}.`);
  return lines;
}

/** The note for `spec`, from `o` (undefined: the read failed). */
export function noteText(spec: PartSpec, o: Overview | undefined, c: { now: number; zone: string; slack: boolean; person?: string }): string {
  const now = o?.now ? Date.parse(o.now) : Number.NaN;
  const sentences = [`[About this session. ${opening(spec, o)} It is ${stamp(Number.isNaN(now) ? c.now : now, c.zone)}.`];
  if (!o) sentences.push('What stands now could not be read: call list_work before you rely on it.');
  else if (spec.part === 'area') {
    const open = o.openWork ?? o.work?.length ?? 0;
    sentences.push(`It has ${open} open ${open === 1 ? 'piece' : 'pieces'} of work; ${o.asksOpen ?? 0} ${o.asksOpen === 1 ? 'ask is' : 'asks are'} waiting on the person. list_work shows them.`);
  }
  if (c.slack) sentences.push(SLACK_LINE);
  const blocks = [block('data', facts(spec, o, c.zone).join('\n'))];
  if (spec.instructions?.trim()) blocks.push(block('said', cut(spec.instructions.trim(), MAX_INSTRUCTIONS), { by: c.person, what: 'instructions for this area' }));
  return `${[...sentences, ...blocks].join('\n')}]`;
}

/** The session's note now: one read of Org, or the spec alone when it fails. Undefined for a session with no part. */
export function partNote(p: Parts): Promise<string> | undefined {
  const spec = p.spec();
  if (!spec) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((done) => void (timer = setTimeout(() => done(undefined), NOTE_READ_MS)));
  return Promise.race([readOverview(p).catch(() => undefined), late])
    .finally(() => clearTimeout(timer))
    .then((o) => noteText(spec, o, { now: p.now(), zone: zoneOf(o?.zone ?? p.person.zone), slack: p.slack(), person: o?.person ?? p.person.name }));
}

/**
 * What a `part` frame changed, as the one line the model is told with its next input; undefined when
 * nothing it is told of changed. Ids are in the sentence; names and lines are in a data block under it.
 */
export function changed(was: PartSpec, now: PartSpec, person?: string): string | undefined {
  const said: string[] = [];
  const names: string[] = [];
  const what = now.part === 'area' ? 'this area' : 'this work';
  if (now.areaId !== was.areaId) said.push(`${what} is now in the area ${now.areaId}`), names.push(`Area: ${quoted(now.areaName)}.`);
  else if (now.areaName !== was.areaName) said.push(`the area ${now.areaId} was renamed`), names.push(`Area: ${quoted(now.areaName)}.`);
  if ((now.workId ?? null) !== (was.workId ?? null) && now.workId) said.push(`this session now belongs to the work ${now.workId}`);
  if ((now.title ?? null) !== (was.title ?? null) && now.title !== undefined) said.push('the work was renamed'), names.push(`Work: ${quoted(now.title)}.`);
  if ((now.heldTo ?? null) !== (was.heldTo ?? null)) said.push("the area's held-to line changed"), names.push(`Held to: ${quoted(now.heldTo)}.`);
  const told = (now.instructions ?? '') !== (was.instructions ?? '');
  if (told) said.push(now.instructions?.trim() ? 'the person changed the instructions for this area' : 'the person removed the instructions for this area');
  if (!said.length) return undefined;
  return [
    `[Changed since you were last told: ${said.join('; ')} .`,
    ...(names.length ? [block('data', names.join('\n'))] : []),
    ...(told && now.instructions?.trim() ? [block('said', cut(now.instructions.trim(), MAX_INSTRUCTIONS), { by: person, what: 'instructions for this area' })] : []),
  ].join('\n').concat(']');
}

/**
 * A `part` frame for a running session: the new spec is stored on `ss`, and what changed is handed to `tell` as one line.
 * A frame for another session, for a session with no part, or naming another part (a part is fixed for life) is dropped.
 */
export function refreshed(ss: { sessionId?: string; part?: PartSpec | null } | undefined, m: { sessionId: string; part: PartSpec }, tell: (line: string) => void, person?: string): void {
  if (!ss?.part || ss.sessionId !== m.sessionId || m.part?.part !== ss.part.part) return;
  const line = changed(ss.part, m.part, person);
  ss.part = m.part;
  if (line) tell(line);
}
