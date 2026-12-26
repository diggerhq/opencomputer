// What stands above the thread's text box, as the runner sees it (design 026
// 4.3; work 189): the summary the agent keeps there, and whether this turn
// left it behind. page-tools.ts writes it; the harness asks `reminder` when a
// turn is about to end (harness/claude/hooks.ts); role-notes.ts gives the
// agent its own summary back after a compaction.
//
// Work 204: a turn that said a lot is also asked for what it came to (`turn`
// on page_edit), which the app shows in place of the turn's messages once the
// turn is an older one. The same question carries both, so a turn is still
// asked once.
//
// Invariants: a turn is asked at most once, whether it worked or only talked,
// and not when it kept the summary after its last step of work; a message that
// was not for the agent is never asked about; a failed read asks nothing and holds a turn for LOAD_MS
// at most. A harness that cannot ask before a turn ends (Codex) lets the
// summary age, which the app shows.

import type { HarnessEvent } from './harness/types.js';
import { SILENT } from './system-prompt.js';
import type { Work } from './work.js';

/** The tools that keep the summary, as a harness names them: no step of the work, and not shown as one. */
export const PAGE_TOOLS = ['mcp__calvin__page_edit', 'mcp__calvin__page_read'] as const;
/** Calls that do not put a summary behind: what a turn says of its work as it ends, beside the summary. */
const NOT_WORK = new Set<string>([
  ...PAGE_TOOLS,
  'ToolSearch',
  ...['add_result', 'mark_ready', 'need_you', 'propose_done', 'review_summary', 'withdraw_need'].map((t) => `mcp__calvin__${t}`),
]);
const LOAD_MS = 3000;
/** A turn that wrote this much is one worth reading back in short (work 204); under it, its own words are short enough. */
export const TURN_LONG = 800;
const TURN_ASK =
  'this turn said a lot: call page_edit with `turn`, what the turn came to in a few sentences, for someone reading the thread back later';
const fresh = () => ({ spoke: false, worked: false, kept: false, asked: false, said: 0, summed: false });

export class Page {
  /** The summary on the thread; null when it has none, undefined until read. */
  private summary: string | null | undefined;
  private reading?: Promise<void>;
  private turn = fresh();

  constructor(private readonly work: Work) {}

  /** Every harness record: what the turn did. */
  event(e: HarnessEvent): void {
    if (e.t === 'turn_ended') this.turn = fresh();
    else if (e.t === 'text') (this.turn.spoke = true), (this.turn.said += e.delta.length);
    else if (e.t === 'tool' && !e.parent && !NOT_WORK.has(e.name)) (this.turn.worked = true), (this.turn.kept = false);
    if (e.t === 'session') void this.read();
  }

  /** The agent kept it: with a new summary, or by saying the old one holds. */
  wrote(summary?: string): void {
    this.turn.kept = true;
    if (summary !== undefined) this.summary = summary.trim();
  }

  /** The agent said what this turn came to (work 204). */
  summed(turn: string): void {
    if (turn.trim()) this.turn.summed = true;
  }

  /** What to ask a turn that is about to end with `last`; undefined to let it. */
  async reminder(last = ''): Promise<string | undefined> {
    const t = this.turn;
    if (t.asked || !(t.spoke || t.worked) || last.trim().startsWith(SILENT)) return undefined;
    // A person's actor (actor.ts) has no page, nor the tool to write one.
    if (this.work.session().role?.name === 'actor') return undefined;
    const sum = !t.summed && t.said >= TURN_LONG;
    if (t.kept && !sum) return undefined;
    if (!t.kept && this.summary === undefined) await Promise.race([this.read(), new Promise((r) => setTimeout(r, LOAD_MS).unref())]);
    const keep = !t.kept && this.summary !== undefined;
    if (!keep && !sum) return undefined;
    t.asked = true;
    const end = `The person has your reply already: after the call, answer exactly ${SILENT} and nothing else.`;
    if (!keep) return `${TURN_ASK[0].toUpperCase()}${TURN_ASK.slice(1)}. ${end}`;
    const now =
      this.summary === null
        ? 'This thread has no summary above the text box yet. Write one with page_edit'
        : `The summary above the text box says:\n\n${this.summary}\n\nWould someone who reads only this know what was last asked or decided, and where that stands now? If not, write it again with page_edit; if so, call page_edit with no arguments`;
    return `${now}. ${sum ? `Also, ${TURN_ASK}, in the same call. ` : ''}${end}`;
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
