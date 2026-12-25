// What stands above the thread's text box, as the runner sees it (design 026
// 4.3; work 189): the summary the agent keeps there, and whether this turn
// left it behind. page-tools.ts writes it; the harness asks `reminder` when a
// turn is about to end (harness/claude/hooks.ts); role-notes.ts gives the
// agent its own summary back after a compaction.
//
// Invariants: a turn is asked at most once, and only one that did some work,
// or a thread that has no summary yet; a message that was not for the agent
// is never asked about; a failed read asks nothing and holds a turn for LOAD_MS
// at most. A harness that cannot ask before a turn ends (Codex) lets the
// summary age, which the app shows.

import type { HarnessEvent } from './harness/types.js';
import { SILENT } from './system-prompt.js';
import type { Work } from './work.js';

/** The tools that keep the summary, as a harness names them: no step of the work, and not shown as one. */
export const PAGE_TOOLS = ['mcp__calvin__page_edit', 'mcp__calvin__page_read'] as const;
/** Calls that say nothing of whether the thread moved on. */
const NOT_WORK = new Set<string>([...PAGE_TOOLS, 'ToolSearch']);
const LOAD_MS = 3000;

export class Page {
  /** The summary on the thread; null when it has none, undefined until read. */
  private summary: string | null | undefined;
  private reading?: Promise<void>;
  private turn = { spoke: false, worked: false, kept: false, asked: false };

  constructor(private readonly work: Work) {}

  /** Every harness record: what the turn did. */
  event(e: HarnessEvent): void {
    if (e.t === 'turn_ended') this.turn = { spoke: false, worked: false, kept: false, asked: false };
    else if (e.t === 'text') this.turn.spoke = true;
    else if (e.t === 'tool' && !e.parent && !NOT_WORK.has(e.name)) this.turn.worked = true;
    if (e.t === 'session') void this.read();
  }

  /** The agent kept it: with a new summary, or by saying the old one holds. */
  wrote(summary?: string): void {
    this.turn.kept = true;
    if (summary !== undefined) this.summary = summary.trim();
  }

  /** What to ask a turn that is about to end with `last`; undefined to let it. */
  async reminder(last = ''): Promise<string | undefined> {
    const t = this.turn;
    if (t.asked || t.kept || !(t.spoke || t.worked) || last.trim().startsWith(SILENT)) return undefined;
    // A person's actor (actor.ts) has no page, nor the tool to write one.
    if (this.work.session().role?.name === 'actor') return undefined;
    if (this.summary === undefined) await Promise.race([this.read(), new Promise((r) => setTimeout(r, LOAD_MS).unref())]);
    if (this.summary === undefined || (this.summary !== null && !t.worked) || t.kept) return undefined;
    t.asked = true;
    const now =
      this.summary === null
        ? 'This thread has no summary above the text box yet. Write one with page_edit'
        : `The summary above the text box says:\n\n${this.summary}\n\nWrite it again with page_edit if this turn changed what it says, or call page_edit with no arguments if it still holds`;
    return `${now}. The person has your reply already: after the call, answer exactly ${SILENT} and nothing else.`;
  }

  /** The summary as the agent left it, for the note after a compaction; empty when not known, as a message never waits for it. */
  note(): string {
    return this.summary ? `\n\n[The summary you keep above the text box says now:\n${this.summary}]` : '';
  }

  /** Read once; a failure is read again when next asked. */
  private read(): Promise<void> {
    if (this.summary !== undefined) return Promise.resolve();
    this.reading ??= (async () => {
      try {
        const row = await this.work.api.call('GET', `/sessions/${this.work.session().id}`);
        const said = row?.page?.summary;
        if (row?.page && this.summary === undefined) this.summary = typeof said === 'string' ? said : null;
      } catch {
        // No session id yet, or no answer: asked again later.
      } finally {
        this.reading = undefined;
      }
    })();
    return this.reading;
  }
}
