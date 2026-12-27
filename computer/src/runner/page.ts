// What stands above the thread's text box, as the runner sees it (design 026
// 4.3; work 189): the summary the agent keeps there, and whether this turn
// left it behind. page-tools.ts writes it; the harness asks `reminder` when a
// turn is about to end (harness/claude/hooks.ts); start-block.ts says what
// stands there before each turn, and gives the agent its own summary back
// after a compaction.
//
// Invariants: a turn is asked at most once, whether it worked or only talked,
// and not when it kept the summary after its last step of work; a message that
// was not for the agent is never asked about, nor a bot's conversation, which
// cannot write the summary it is shown; a failed read asks nothing and holds a turn for LOAD_MS
// at most. A harness that cannot ask before a turn ends (Codex) lets the
// summary age, which the app shows.

import type { HarnessEvent } from './harness/types.js';
import { SILENT } from './system-prompt.js';
import type { Role } from './start-block.js';
import type { Work } from './work.js';

/** The tools that keep the summary, as a harness names them: no step of the work, and not shown as one. */
export const PAGE_TOOLS = ['mcp__calvin__page_edit', 'mcp__calvin__page_read'] as const;
/** Calls that are no step of the work: what a turn says of it as it ends. They put no summary behind, and the words before them are still the reply (silence.ts). */
export const NOT_WORK = new Set<string>([
  ...PAGE_TOOLS,
  'ToolSearch',
  ...['add_result', 'mark_ready', 'need_you', 'propose_done', 'review_summary', 'withdraw_need'].map((t) => `mcp__calvin__${t}`),
]);
const LOAD_MS = 3000;

export class Page {
  /** The summary on the thread; null when it has none, undefined until read. */
  private summary: string | null | undefined;
  /** What the agent was last shown of it, or wrote. */
  private known: string | null | undefined;
  /** Whose summary it is: this thread's own, a bot's, or that of the bot this is a conversation of, which cannot write it. */
  private role: Role = 'thread';
  private reading?: Promise<void>;
  private turn = { spoke: false, worked: false, kept: false, asked: false };

  constructor(private readonly work: Work) {}

  /** Every harness record: what the turn did. */
  event(e: HarnessEvent): void {
    if (e.t === 'turn_ended') this.turn = { spoke: false, worked: false, kept: false, asked: false };
    else if (e.t === 'text') this.turn.spoke = true;
    else if (e.t === 'tool' && !e.parent && !NOT_WORK.has(e.name)) (this.turn.worked = true), (this.turn.kept = false);
  }

  /** The agent kept it: with a new summary, or by saying the old one holds. */
  wrote(summary?: string): void {
    this.turn.kept = true;
    if (summary !== undefined) this.known = this.summary = summary.trim();
  }

  /** Org's word on it (start-block.ts); undefined where only whose it is could be read. */
  stands(summary: string | null | undefined, role: Role): void {
    (this.summary = summary), (this.role = role);
  }

  /** It is not what the agent was last shown. */
  get moved(): boolean {
    return (this.summary ?? '').trim() !== (this.known ?? '').trim();
  }

  /** The agent is shown it as it stands. */
  shown(): void {
    this.known = this.summary;
  }

  /** What to ask a turn that is about to end with `last`; undefined to let it. */
  async reminder(last = ''): Promise<string | undefined> {
    const t = this.turn;
    if (t.asked || t.kept || !(t.spoke || t.worked) || last.trim().startsWith(SILENT)) return undefined;
    // A person's actor (actor.ts) has no page, nor the tool to write one; a conversation's is its bot's.
    if (this.work.session().role?.name === 'actor' || this.role === 'conversation') return undefined;
    if (this.summary === undefined) await Promise.race([this.read(), new Promise((r) => setTimeout(r, LOAD_MS).unref())]);
    if (this.summary === undefined || t.kept) return undefined;
    t.asked = true;
    const now =
      this.summary === null
        ? 'This thread has no summary above the text box yet. Write one with page_edit'
        : `The summary above the text box says:\n\n${this.summary}\n\nWould someone who reads only this know what was last asked or decided, and where that stands now? If not, write it again with page_edit; if so, call page_edit with no arguments`;
    return `${now}. ${this.role === 'self' ? 'After the call' : 'The person has your reply already: after the call'}, answer exactly ${SILENT} and nothing else.`;
  }

  /** The summary, for the note a session starts with and when it moved; empty when not known, as a message never waits for it. */
  note(role: Role): string {
    if (role === 'thread') return this.summary ? `\n\n[The summary you keep above the text box says now:\n${this.summary}]` : '';
    return this.summary?.trim() ? `Your summary, which the person reads first on your page:\n---\n${this.summary}\n---` : 'Your summary, which the person reads first on your page, is empty.';
  }

  /** Read once; a failure is read again when next asked. */
  private read(): Promise<void> {
    if (this.summary !== undefined) return Promise.resolve();
    this.reading ??= (async () => {
      try {
        const row = await this.work.api.call('GET', `/sessions/${this.work.session().id}`);
        const page = row?.session?.page;
        const said = page?.summary;
        if (page && this.summary === undefined) this.summary = typeof said === 'string' ? said : null;
      } catch {
        // No session id yet, or no answer: asked again later.
      } finally {
        this.reading = undefined;
      }
    })();
    return this.reading;
  }
}
