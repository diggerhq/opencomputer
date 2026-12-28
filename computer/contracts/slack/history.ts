// Earlier messages of a long turn, folded into one compact grey block: what
// the block says. Pure, so the runner's History (src/runner/segment.ts) and
// the thread fold (thread-fold.ts) write the same lines.

import { clip } from './message-render.js';
import { type Block, isOpened, type Item } from './message-writer.js';

const HISTORY_CHARS = 1200;
const HISTORY_LINES = 6;

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * One line per narration with a count of the steps that followed it:
 * `text · 3 steps`. Step titles stay out; the narration says what happened,
 * and commands are noise once the turn has moved on.
 */
export function summarize(items: readonly Item[]): string[] {
  const lines: string[] = [];
  let steps = 0;
  let failed = 0;
  const flush = () => {
    if (!steps) return;
    const tag = `${steps} step${steps > 1 ? 's' : ''}${failed ? ` (${failed} failed)` : ''}`;
    if (lines.length) lines[lines.length - 1] += ` · ${tag}`;
    else lines.push(tag);
    steps = failed = 0;
  };
  for (const i of items) {
    if (i.kind === 'text') {
      const t = i.text.replace(/\s+/g, ' ').trim();
      if (!t) continue;
      flush();
      lines.push(esc(clip(t, 160)!));
      continue;
    }
    const t = i.task;
    if (isOpened(t)) continue;
    // A closed multi-step run is "Ran N steps · K failed".
    const m = /^Ran (\d+) steps(?: · (\d+) failed)?/.exec(t.title);
    steps += m ? Number(m[1]) : 1;
    failed += m ? Number(m[2] ?? 0) : t.status === 'error' || t.title.endsWith(' · failed') ? 1 : 0;
  }
  flush();
  return lines;
}

/** The history's one block: its last lines that fit, and how many came before them. */
export function historyBlocks(lines: readonly string[]): Block[] {
  const kept: string[] = [];
  let len = 0;
  for (let i = lines.length - 1; i >= 0 && kept.length < HISTORY_LINES; i--) {
    const line = lines[i]!;
    if (len + line.length + 1 > HISTORY_CHARS) break;
    kept.unshift(line);
    len += line.length + 1;
  }
  const dropped = lines.length - kept.length;
  if (dropped) kept.unshift(`_… ${dropped} earlier_`);
  return [{ type: 'context', elements: [{ type: 'mrkdwn', text: kept.join('\n') }] } as Block];
}
