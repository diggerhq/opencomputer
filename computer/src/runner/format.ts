// Claude Code-style one-line titles for tool calls, and result summarizing.

import { staleNote } from '../build.js';
import { fmtStatus as status } from '../../contracts/slack/tool-titles.js';

export { fmtDuration } from '../../contracts/slack/step-cards.js';
export { bashDetails, editStats, fmtTokens, HIDDEN_TOOLS, shortCommand, summarizeOutput, todoDetails, toolTitle } from '../../contracts/slack/tool-titles.js';


export function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content))
    return content
      .map((b: any) => (b?.type === 'text' ? b.text : b?.type === 'image' ? '[image]' : ''))
      .join('\n');
  return '';
}

/** A size for a person or the model: `812 B`, `3.4 KB`, `45 MB`, `1.2 GB` (1024s). */
export function fmtBytes(n: number) {
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  for (; n >= 1024 && i < units.length - 1; i++) n /= 1024;
  return `${i === 0 || n >= 100 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

/** A turn's footer and `!status`, with the runner's stale-build note. */
export const fmtStatus = (s: Parameters<typeof status>[0]) => status(s, staleNote());
