// MOCK for work 204 (not for merge): a real thread's conversation, rebuilt
// from work 187's doc (serverless-agents-ws/work/187-quiet-transcript.md).
// The person's words are from the doc where it quotes them; the agent's are
// reconstructed from its findings and log. `?fake=story&fold=…` plays it.

export type StoryTurn = {
  at: string
  ask: string
  steps: number
  // The agent's messages in order; the last is the turn's answer.
  said: string[]
  files?: string[]
  need?: { question: string; options: string[]; answer?: string }
  // Direction A: the short form the agent wrote when the turn ended.
  brief: string
}

export const STORY: StoryTurn[] = [
  {
    at: '2026-12-24T13:52:00Z',
    ask: 'Fold past tool and status lines in threads; prior art and sketches first\n\nBrief: serverless-agents-ws/work/187-quiet-transcript.md',
    steps: 64,
    said: [
      'Reading the brief and the screenshot first, then `transcript.ts` and `Conversation.tsx` for why each rule exists.',
      'The lone "Thought" is explained: `session.compacted` is a line item, so the run ends there and the reasoning after it becomes a row of its own. Now prior art.',
      `Most current tools fold a finished turn's work into **one line per turn** that opens the detail, and keep it live only while running.

- **Codex CLI**: a live \`Working (1m 05s)\` row, one \`Worked for 4m 54s\` separator per turn.
- **ChatGPT**: \`Thought for Xs\` collapses when the answer starts; agent mode shows \`Worked for 18 minutes\`.
- **Cursor**: a compact activity view, with a Compact/Balanced/Detailed setting.
- **Claude Code**: users ask for exactly this, \`Worked for 4m 12s · 23 tool calls\`.
- **GitHub Actions** opens a failed step by itself; **Gmail** folds read mail into "N older messages".

Five sketches, on the screenshot's own screen, finished and running, desktop and phone:

| | Sketch | Height |
|---|---|---|
| 0 | Compaction and lone "Thought" go to Inspect | −19% |
| A | No row; a dot in the margin | −51% |
| B | Duration trails the message before it | −49% |
| C | One line per turn, at its end | −47% |
| D | As C, and progress messages fold too | −86% |

I'd ship **0 + C** together: one line per turn at its end, \`Worked for 7m 12s · 68 steps · 1 failed\`, opening to every step with the messages as dividers. A failure stays on the line in words. D hides the progress messages, which reverses #1483; decide it later, after living with C.`,
    ],
    files: ['desktop-finished.png', 'phone-finished.png'],
    need: { question: 'Which way should a finished turn fold?', options: ['One line per turn (0 + C)', 'Margin dots (A)', 'Fold messages too (D)'] },
    brief: `Five ways to fold a finished turn's work, sketched on the screenshot's screen.

- **Found** Most agent tools fold a finished turn into one line (Codex, ChatGPT, Cursor); the lone "Thought" comes from compaction ending the run
- **Proposed** 0 + C: one line per turn at its end, −47% height; D (fold messages too) later
- **Asked** Which way should a finished turn fold`,
  },
  {
    at: '2026-12-25T08:10:00Z',
    ask: "what's the latest? the app changed a lot yesterday",
    steps: 41,
    said: [
      'Redrawing on `main` at 1189713c through the demo host, with the variants patched into a scratch copy.',
      `Redrawn on today's app, desktop and phone. The hand-drawn "today" was too tall, so the savings are a bit smaller:

| | Desktop, done | Phone, done |
|---|---|---|
| Today | 948px | 1092px |
| 0 | 756 (−20%) | 900 (−18%) |
| 0 + C | 468 (−51%) | 612 (−44%) |
| D | 76 (−92%) | 124 (−89%) |

- \`main\` still draws every work row, "Context compacted" and the lone "Thought".
- A is weaker now: the margin already holds bullets, numbers and chevrons, so a dot there says less.

Recommendation unchanged: **0 + C**.`,
    ],
    files: ['latest-desktop.png', 'latest-phone.png'],
    brief: `Redrawn on the current app; 0 + C still saves about half the height.

- **Found** A is weaker now that the margin holds chevrons
- **Proposed** 0 + C, unchanged`,
  },
  {
    at: '2026-12-25T09:02:00Z',
    ask: 'One line per turn (0 + C)',
    steps: 118,
    said: [
      'Building it in `opencomputer`. While a turn runs its block stays last; when it ends, the line goes above the answer.',
      'Tests pass in Chromium. WebKit lacks its system libraries on this computer, and `web.yml` does not run `web/e2e`.',
      `Built: [opencomputer #1571](https://github.com/diggerhq/opencomputer/pull/1571).

- One line per turn, **above the answer** when the turn ends, or above an open question.
- "Context compacted" and the lone "Thought" are off the page; Inspect has them.
- Heights in the real build match the sketch's 0 + C row.

The browser tests were not run in WebKit.`,
    ],
    brief: `Built one line per turn.

- **Made** [opencomputer #1571](https://github.com/diggerhq/opencomputer/pull/1571): the line sits above the answer, compaction off the page
- **Open** Not tested in WebKit`,
  },
  {
    at: '2026-12-25T14:31:00Z',
    ask: 'works. needs more care with type and vertical spacing across the states though - running, done, opened',
    steps: 86,
    said: [
      'Looking at every gap between rows in all three states, to find one rule instead of a gap per pair.',
      `Pushed to #1571:

- **One rule** for the gap above each row, in \`web/src/surface/ui/spacing.ts\`.
- The running line is shaped like the finished one, and failures have one colour.
- An opened fold holds its place.

The roomier spacing changes the heights to 516 / 561px on desktop and 644 / 641px on a phone (done / running). Safari and a real phone are untested.`,
    ],
    brief: `One spacing rule for every row, pushed to #1571.

- **Made** \`spacing.ts\`: one gap rule; the running line shaped like the finished one
- **Open** Safari and a real phone untested`,
  },
  {
    at: '2026-12-25T23:20:00Z',
    ask: 'merged. is it live?',
    steps: 9,
    said: [
      `Live: merged as a9ed6031 at 23:12 UTC, and the code app.opencomputer.dev serves has it.

The desktop workflow skipped its publish step for this commit, so the desktop app gets it with the next release. Safari and a real phone are still untested.`,
    ],
    brief: `Live on the web at a9ed6031.

- **Open** Desktop app waits for its next release; Safari and a phone untested`,
  },
  {
    at: '2026-12-26T09:40:00Z',
    ask: "nice. what's left?",
    steps: 3,
    said: [
      `Two small things, neither blocking:

- **Desktop app**: the publish step was skipped for a9ed6031, so it ships with the next desktop release. Nothing to do unless you want it sooner.
- **Safari and a real phone**: never tried. I can run it on an iOS simulator through the device tool if you want a check before calling it done.`,
    ],
    brief: '',
  },
]

// Direction B: episodes, written later by a reader of the whole thread.
export const CHAPTERS: { turns: [number, number]; text: string }[] = [
  {
    turns: [0, 1],
    text: `**Explored and sketched.** Prior art says one line per turn; five sketches, redrawn on the current app. Recommended 0 + C (about half the height).`,
  },
  {
    turns: [2, 4],
    text: `**Built and shipped one line per turn** in [opencomputer #1571](https://github.com/diggerhq/opencomputer/pull/1571), with one spacing rule. Live on the web; desktop waits for its next release; Safari and a phone untested.`,
  },
]
