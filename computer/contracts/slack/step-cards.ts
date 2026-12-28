// What a step card says: the pure half of the runner's timeline
// (src/runner/timeline.ts), which owns the steps and writes the cards. Here so
// the platform's fold (thread-fold.ts) shows a run of steps as the runner does.
// No package import: it builds where the runner's dependencies are absent.

import type { Task } from './message-writer.js';

export const DETAILS_MAX = 250;


/** The opening card's title (`open`). */
export const OPENING = 'Started';

export const isThinking = (t: Task) => t.id.startsWith('think-');
const shortName = (t: Task) => t.name ?? t.title.replace(/\(.*$/s, '').replace(/…$/, '');
const mark = (t: Task) => (t.status === 'error' ? '✗' : '✓');

/** `✓ Read · ✓ Bash ×3 · ✗ Bash`: consecutive repeats merged. */
export function compact(steps: Task[]): string[] {
  const out: { label: string; n: number }[] = [];
  for (const s of steps) {
    const label = `${mark(s)} ${shortName(s)}`;
    const last = out.at(-1);
    if (last?.label === label) last.n++;
    else out.push({ label, n: 1 });
  }
  return out.map((x) => (x.n > 1 ? `${x.label} ×${x.n}` : x.label));
}

/** Join items into `budget` chars, dropping from the front when they don't fit. */
export function fitTail(items: string[], budget: number, sep = ' · ') {
  const out: string[] = [];
  let len = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    const add = item.length + (out.length ? sep.length : 0);
    if (len + add > budget - 2) return ['…', ...out].join(sep);
    out.unshift(item);
    len += add;
  }
  return out.join(sep);
}

/**
 * One card for a run of steps. While live: the latest step is the card (title,
 * timer, output), earlier steps fold into one line of details. Once closed:
 * "Ran N steps" with every step listed; a single step stays as itself. A
 * closed run is an error only if a step was interrupted: text or the end of
 * the turn followed every other failure, so the agent moved past it (a grep
 * with no match, a retried edit), and Slack's error badge would read as a
 * problem still going on. The failure still shows in the title.
 */
export function rollup(id: string, steps: Task[], closed: boolean): Task {
  const tools = steps.filter((s) => !isThinking(s));
  const running = steps.filter((s) => s.status === 'in_progress');
  if (!closed || running.length) {
    const cur = running.at(-1) ?? steps.at(-1)!;
    const earlier = tools.filter((s) => s !== cur && s.status !== 'in_progress');
    const others = running.length - (cur.status === 'in_progress' ? 1 : 0);
    const own = [cur.details, cur.elapsed].filter(Boolean).join(' · ');
    const extra = [others ? `+${others} running` : ''].filter(Boolean);
    const budget = DETAILS_MAX - own.length - 3 - extra.join(' · ').length - 14;
    const summary = earlier.length ? `${earlier.length} earlier: ${fitTail(compact(earlier), budget)}` : '';
    const details = [own, ...extra, summary].filter(Boolean).join(' · ');
    return {
      id,
      title: cur.title,
      status: running.length ? 'in_progress' : cur.status,
      details: details || undefined,
      output: cur.output,
    };
  }
  const status = tools.some((s) => s.interrupted) ? 'error' : 'complete';
  const one = tools[0];
  if (tools.length <= 1 && one?.status === 'error' && !one.interrupted)
    return { ...one, id, title: `${one.title} · failed`, status, final: true };
  if (tools.length <= 1) return { ...(one ?? steps.at(-1)!), id, final: true };
  const failed = tools.filter((s) => s.status === 'error');
  const full = tools.map((s) => `${mark(s)} ${s.title}`).join(' · ');
  return {
    id,
    title: `Ran ${tools.length} steps${failed.length ? ` · ${failed.length} failed` : ''}`,
    status,
    details: full.length <= DETAILS_MAX ? full : fitTail(compact(tools), DETAILS_MAX),
    output: failed.at(-1)?.output,
    final: true,
  };
}

/** The last `n` characters of a text on one line, for details and output tails. */
export function tail(s: string, n = 200) {
  const t = s.replace(/\s+/g, ' ').trim();
  return t ? (t.length > n ? '…' + t.slice(-n) : t) : undefined;
}

export function fmtDuration(ms: number) {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
}

/** A message sent mid-turn that still waits behind a running step after this long is told so. */
export const HELD_STEER_MS = 8_000;
/** What the thread says of a message held behind a step running for `ms`. */
export const stillIn = (title: string, ms: number) => `Still in \`${title}\` (${fmtDuration(ms)}). I'll read your message when it finishes; start a message with \`!!\` to stop it now.`;
