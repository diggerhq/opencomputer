// The one read of Org that list_work and the note share (design 025 sections
// 8.9 and 8.10), said as text: by part, the work with its standing, the open
// asks, the helpers. Every title, line and name is an agent's or a person's
// writing, so the caller puts the whole of it inside one data block (wrap.ts).
//
// Invariants: a field Org did not send is left out, never invented; a time is
// said in the person's zone.

import type { PartSpec } from '../protocol.js';
import type { Overview, OverviewArea, OverviewHelper, OverviewWork, Wait } from './org.js';
import type { Parts } from './part.js';
import { short, zoneOf } from './times.js';
import { quoted } from './wrap.js';

export const MAX_LIST_CHARS = 60_000;

/** Reads the overview and keeps what it says of the person (their zone and name) for every later echo. */
export async function readOverview(p: Parts, q?: Parameters<Parts['org']['overview']>[0]): Promise<Overview> {
  const o = await p.org.overview(q);
  if (o.zone) p.person.zone = zoneOf(o.zone);
  if (o.person) p.person.name = o.person;
  return o;
}

const at = (iso: string | null | undefined, zone: string) => {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(ms) ? (iso ?? '') : short(ms, zone);
};

const waitOn = (w: Wait) => (w.on ? ` (${'ask' in w.on ? w.on.ask : 'work' in w.on ? w.on.work : `${w.on.result}${w.on.state ? ` reaches ${w.on.state}` : ''}`})` : '');

/** The standing the person sees, on one line; undefined when the work has none yet. */
export function standing(w: OverviewWork, zone: string): string | undefined {
  if (w.finishedAt) return `Finished, not confirmed${w.finishLine ? `: ${quoted(w.finishLine)}` : ''}.`;
  if (!w.stands && !w.aim && !w.next && !w.hearNextAt && !w.wait) return undefined;
  return [
    w.aim ? `Aim: ${quoted(w.aim)}.` : '',
    w.stands ? `Stands: ${quoted(w.stands)}.` : '',
    w.next ? `Next: ${quoted(w.next)}.` : '',
    w.hearNextAt ? `Hear next: ${at(w.hearNextAt, zone)}.` : '',
    w.wait ? `Waiting on: ${quoted(w.wait.line)}${waitOn(w.wait)}${w.wait.at ? `, until ${at(w.wait.at, zone)}` : ''}.` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

export const asks = (w: Pick<OverviewWork, 'asks'>): string => (w.asks ?? []).map((a) => `${a.id} ${quoted(a.line)}`).join('; ');

const firstLine = (s: string) => s.trim().split('\n', 1)[0].slice(0, 300);
export const helper = (h: OverviewHelper, words = false): string =>
  `${h.id} ${quoted(h.title)}${h.status ? ` (${h.status})` : ''}${words && h.lastWords ? `: ${quoted(firstLine(h.lastWords))}` : ''}`;
const area = (a: OverviewArea): string => `${a.id} ${quoted(a.name)}${a.heldTo ? `. Held to: ${quoted(a.heldTo)}` : ''}`;

function work(w: OverviewWork, zone: string, full: boolean): string[] {
  const n = w.helperCount ?? w.helpers?.length;
  return [
    `${w.id} ${quoted(w.title)}${w.state ? ` [${w.state}]` : ''}${w.sessionId ? ` (session ${w.sessionId})` : ''}. ${standing(w, zone) ?? 'No standing yet.'}${!full && n ? ` Helpers: ${n}.` : ''}`,
    ...(w.asks?.length ? [`  Open asks: ${asks(w)}.`] : []),
    ...(full ? (w.helpers ?? []).map((h) => `  Helper: ${helper(h, true)}.`) : []),
  ];
}

/** The overview as `list_work` answers it to a session of `spec.part`, uncut and unwrapped. */
export function overviewText(o: Overview, spec: PartSpec, zone: string): string {
  const lines: string[] = [];
  if (spec.part === 'helper') {
    if (o.self) lines.push(`You: ${helper(o.self)}.`);
    if (o.parent) lines.push(`Your parent: ${helper(o.parent)}.`);
    lines.push(o.helpers?.length ? 'Sessions you started:' : 'You started no sessions.', ...(o.helpers ?? []).map((h) => `  ${helper(h, true)}.`));
    return lines.join('\n');
  }
  if (o.area) lines.push(`Area: ${area(o.area)}.`);
  if (spec.part === 'work') {
    const mine = o.work?.find((w) => w.id === spec.workId) ?? o.work?.[0];
    lines.push(...(mine ? work({ ...mine, helpers: mine.helpers ?? o.helpers }, zone, true) : ['Org answered nothing about this work.']));
    return lines.join('\n');
  }
  if (typeof o.asksOpen === 'number') lines.push(`Asks open for the person: ${o.asksOpen}.`);
  lines.push(o.work?.length ? `Work, in the order the person sees it${o.openWork !== undefined && o.openWork > o.work.length ? ` (${o.work.length} of ${o.openWork} open)` : ''}:` : 'No work matches.');
  for (const w of o.work ?? []) lines.push(...work(w, zone, false));
  if (o.helpers?.length) lines.push('Your helpers:', ...o.helpers.map((h) => `  ${helper(h, true)}.`));
  if (o.areas?.length) lines.push("The person's other areas:", ...o.areas.map((a) => `  ${area(a)}.`));
  return lines.join('\n');
}
