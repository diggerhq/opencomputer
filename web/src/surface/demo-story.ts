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
  // Round 3: the summary, in whatever shape fits the turn; none for a turn that is already short.
  sum?: string
  // Tool steps that failed along the way.
  failed?: number
  // The turn itself ended in a failure, in its words.
  broke?: string
  // A passage the person highlighted in the original.
  mark?: string
  // What a later turn changed about this one.
  later?: string
}

const QUIET: StoryTurn[] = [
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

// A debugging thread: a pasted log, failed steps, a turn that broke, a highlight, an answer that is a list.
const FLAKY: StoryTurn[] = [
  {
    at: '2026-12-21T10:04:00Z',
    ask: `checkout e2e fails about 1 in 5 on main. last one:

\`\`\`
  1) checkout › pays with a saved card
     TimeoutError: page.click: Timeout 30000ms exceeded.
     waiting for locator('#pay')
       - locator resolved to <button id="pay" disabled>Pay</button>
       - element is not enabled
     at tests/checkout.spec.ts:48:16
\`\`\``,
    steps: 64,
    failed: 2,
    said: [
      'Reading `tests/checkout.spec.ts` and the last 20 runs of the `e2e` job on `main`.',
      'Four of the 20 failed, all in the same test at the same line. Pulling their traces.',
      'The traces agree: the button is on the page but disabled when the click times out. Looking at what enables it.',
      `It fails **4 runs in 20**, always in \`pays with a saved card\` at \`checkout.spec.ts:48\`, waiting for \`#pay\` to be enabled.

| Run | Result | Card frame ready | Click at |
|---|---|---|---|
| 8841 | failed | 31.2s | 1.1s |
| 8836 | failed | 30.8s | 0.9s |
| 8829 | passed | 2.4s | 1.0s |
| 8827 | failed | 33.0s | 1.2s |
| 8820 | passed | 1.9s | 1.1s |

\`#pay\` is enabled by \`onCardReady\`, which fires when the card frame posts \`ready\`. In the failing runs that message arrives after the 30s timeout. I think the frame is slow to load on a cold runner, but I haven't proven it: I couldn't make it fail here in 40 tries, and two of my trace downloads failed (expired artifacts).`,
    ],
    brief: '',
    sum: `Fails **4 runs in 20**, always at \`checkout.spec.ts:48\`: \`#pay\` is still disabled when the click times out, because the card frame's \`ready\` arrives after 30s. Likely a slow frame on a cold runner. Not proven: it would not fail locally in 40 tries.`,
  },
  {
    at: '2026-12-21T10:52:00Z',
    ask: 'try it with the network throttled',
    steps: 37,
    said: [
      'Running the test 20 times at Slow 3G in Chromium.',
      `Throttled to Slow 3G it fails **20 of 20**, the same way. So it is the frame's load time.

The test waits for the button, but the button only matters once the frame is ready. Waiting for the frame first fixes it:

\`\`\`ts
await page.frameLocator('#card').locator('[data-ready]').waitFor()
await page.click('#pay')
\`\`\`

With that, 20 of 20 pass throttled, in about 41s each. Want it as a pull request?`,
    ],
    brief: '',
    sum: `Throttled to Slow 3G it fails **20 of 20**, so it is the card frame's load time. Waiting for the frame before clicking fixes it (20 of 20 pass):

\`\`\`ts
await page.frameLocator('#card').locator('[data-ready]').waitFor()
\`\`\``,
  },
  {
    at: '2026-12-21T11:20:00Z',
    ask: 'yes. and run it 200 times on CI to be sure',
    steps: 52,
    said: ['Opened [shop #412](https://github.com/acme/shop/pull/412) with the wait. Starting 200 runs of the test on the PR\'s branch.'],
    broke: 'The machine ran out of disk after 131 runs. Nothing was lost: the 131 results are in the run log.',
    brief: '',
  },
  {
    at: '2026-12-21T13:05:00Z',
    ask: 'how many of the 131 passed?',
    steps: 4,
    said: ['All 131. The disk filled with traces, which I had left on for every run; with traces only on failure, the remaining 69 fit.'],
    brief: '',
  },
  {
    at: '2026-12-22T09:15:00Z',
    ask: 'merged. why did nobody catch this before?',
    steps: 45,
    said: [
      'Going through the history of `checkout.spec.ts` and the e2e job\'s config.',
      `It was caught, then hidden.

- **Oct 30**: the card form moved into a frame (#371). The test kept waiting for the button.
- **Nov 4**: the first timeouts on \`main\`, 3 that week.
- **Nov 6**: #388 wrapped every e2e test in \`retry(2)\` "to cut noise". From then on a first-try failure passed on retry and was never reported.
- **Dec 15**: #405 removed the wrapper for speed, and the failures came back into view.

So the retry wrapper added in #388 hid it for six weeks. In that time the test failed on a first try 97 times out of 512 runs. Nobody was told, because the job was green.

Two other things I noticed: the e2e job has no report of retries anywhere, and the cold runners are about 12 times slower to load third-party frames than the warm ones.`,
    ],
    brief: '',
    mark: 'the retry wrapper added in #388 hid it for six weeks',
    sum: `It was caught, then hidden. The card form moved into a frame on Oct 30; a week later #388 wrapped every e2e test in \`retry(2)\`, so first-try failures passed quietly: 97 of 512 runs, until #405 removed the wrapper on Dec 15.`,
  },
  {
    at: '2026-12-22T09:50:00Z',
    ask: 'ok. anything else flaky like this?',
    steps: 58,
    failed: 1,
    said: [
      'Looking for tests that click something a frame enables, and for first-try failures the wrapper would have hidden.',
      `Three more, by the same two signs (a click that depends on a frame, and first-try failures while the wrapper was on):

| Test | First-try failures, Nov 6 – Dec 15 | Waits on |
|---|---|---|
| \`signup › verifies by captcha\` | 61 of 512 | the submit button, not the captcha frame |
| \`settings › adds a card\` | 44 of 512 | the save button, not the card frame |
| \`support › opens the chat\` | 9 of 512 | the launcher, not the widget frame |

Everything else failed on a first try fewer than 3 times in those six weeks. One search of the artifact store failed and I redid it by run id.`,
    ],
    brief: '',
    sum: `Three more tests wait on a button that a frame enables:

- \`signup › verifies by captcha\`: 61 first-try failures in 512
- \`settings › adds a card\`: 44
- \`support › opens the chat\`: 9`,
  },
  {
    at: '2026-12-23T08:30:00Z',
    ask: 'fix those too, same way',
    steps: 33,
    said: [
      `Done: [shop #415](https://github.com/acme/shop/pull/415) makes all three wait for their frame.

- Each passes 50 of 50 throttled.
- I also made the e2e job print how many tests needed a retry, so a wrapper can't hide this again. It is off by default; say if you want it on.`,
    ],
    brief: '',
  },
]

// A data question: tables, a chart, and a first answer that a later turn overturns.
const DIP: StoryTurn[] = [
  {
    at: '2026-12-15T09:12:00Z',
    ask: 'signups dipped last week. why?',
    steps: 29,
    said: [
      'Pulling daily signups for the last four weeks from the warehouse, split by source.',
      `Signups fell **23%** week on week (1,412 → 1,087). Almost all of it is one source:

| Source | Dec 1–7 | Dec 8–14 | Change |
|---|---|---|---|
| Organic search | 604 | 598 | −1% |
| Direct | 371 | 362 | −2% |
| Paid | 289 | 31 | −89% |
| Referral | 148 | 96 | −35% |

Paid fell off on Dec 9, the day the new pricing page went out. My reading: the page converts paid visitors much worse than the old one. Spend was flat, so it isn't budget.`,
    ],
    files: ['signups-by-source.png'],
    brief: '',
    sum: `Signups fell **23%** week on week (1,412 → 1,087), nearly all of it paid: 289 → 31 from Dec 9, the day the new pricing page went out. Concluded the page converts paid visitors worse.`,
    later: 'Overturned two turns later: the signups happened but were not attributed to paid',
  },
  {
    at: '2026-12-15T09:40:00Z',
    ask: "that's a huge drop for a copy change. are the visits there?",
    steps: 22,
    said: [
      `The visits are there: 9,310 paid sessions against 9,480 the week before. But the pricing page's signup button records **no** \`utm_source\` since Dec 9.

The new page links to \`/signup\` without carrying the query string, so a paid visitor who signs up from it is counted as Direct or not counted in a source at all. That would make paid look empty without any real drop. Checking how many signups have no source.`,
    ],
    brief: '',
    sum: `The paid visits are there (9,310 sessions against 9,480). The new pricing page's signup link drops the query string, so its signups lose their source.`,
  },
  {
    at: '2026-12-15T10:05:00Z',
    ask: 'so how big is the real dip?',
    steps: 41,
    said: [
      'Matching signups without a source to paid sessions by click id.',
      `Most of the dip is not real.

| | Dec 1–7 | Dec 8–14 | Change |
|---|---|---|---|
| Signups, as reported | 1,412 | 1,087 | −23% |
| Signups, with unattributed ones counted | 1,412 | 1,351 | −4% |
| of which paid, re-attributed by click id | 289 | 268 | −7% |

264 signups in the week had no source at all and were left out of the dashboard's total, which only sums the four sources. 237 of them match a paid click.

What is left is a 4% dip, and Referral explains most of it: one partner's newsletter ran on Dec 3 and not the week after.

So my first answer was wrong: the pricing page did not hurt conversion.`,
    ],
    files: ['signups-corrected.png'],
    brief: '',
    mark: '264 signups in the week had no source at all and were left out of the dashboard\'s total',
    sum: `Most of the dip is not real: **−4%**, not −23%. 264 signups had no source and the dashboard left them out; 237 match a paid click. The pricing page did not hurt conversion. The rest is a partner newsletter that ran one week and not the next.`,
  },
  {
    at: '2026-12-15T10:31:00Z',
    ask: 'fix the link. and the dashboard?',
    steps: 36,
    said: [
      `Two pull requests:

- [site #88](https://github.com/acme/site/pull/88): the pricing page's signup link keeps the query string.
- [metrics #203](https://github.com/acme/metrics/pull/203): the dashboard's total counts signups with no source, in a row called "Unattributed".

I did not backfill Dec 9–14 in the warehouse: the re-attribution by click id is a guess for 27 of the 264. Say if you want it anyway.`,
    ],
    brief: '',
    sum: `[site #88](https://github.com/acme/site/pull/88) keeps the query string on the signup link; [metrics #203](https://github.com/acme/metrics/pull/203) adds an "Unattributed" row to the total. Dec 9–14 is not backfilled.`,
  },
  {
    at: '2026-12-15T11:02:00Z',
    ask: 'backfill only the sure ones',
    steps: 12,
    said: ['Done: 237 signups from Dec 9–14 now carry `paid` in the warehouse, each with the click id it was matched on. The other 27 stay unattributed.'],
    brief: '',
  },
  {
    at: '2026-12-22T09:03:00Z',
    ask: 'both merged last week. did paid come back?',
    steps: 18,
    said: [
      `Yes. Paid signups for Dec 15–21 are **281**, against 289 before the pricing page changed, and "Unattributed" is down to 6.

Total signups were 1,398. Nothing else looks off.`,
    ],
    brief: '',
  },
]

const QUIET_SUMS = [
  `Sketched five ways to fold a finished turn's work, after looking at how Codex, ChatGPT and Cursor do it.

Recommended **0 + C**: one line per turn at its end, opening to every step. About half the height. Folding the messages too (D) can wait.`,
  `Redrawn on the current app. **0 + C** still saves about half: −51% on desktop, −44% on a phone. Margin dots (A) are weaker now that the margin holds chevrons.`,
  `Built as [opencomputer #1571](https://github.com/diggerhq/opencomputer/pull/1571): one line per turn, above the answer. "Context compacted" and the lone "Thought" are off the page. Not tested in WebKit.`,
  `Pushed to #1571: one rule for the gap above every row (\`spacing.ts\`), the running line shaped like the finished one, and an opened fold holds its place. Safari and a real phone untested.`,
]
QUIET.forEach((t, i) => (t.sum = QUIET_SUMS[i]))

export const STORIES = {
  quiet: { title: 'Quiet transcript', last: 'Two small things, neither blocking.', summary: 'One line per turn is **live on the web** (#1571); compaction and lone thoughts are off the page.\n\n- **Desktop app** Ships with its next release\n- **Safari, phone** Not tried yet', turns: QUIET },
  flaky: { title: 'Flaky checkout test', last: 'Done: shop #415 makes all three wait for their frame.', summary: 'The checkout test and three like it now wait for their frame; the cause was a retry wrapper hiding first-try failures.\n\n- **shop #415** The three other tests wait for their frame\n- **Retry report** Built, off by default', turns: FLAKY },
  dip: { title: 'Signups dip', last: 'Yes. Paid signups for Dec 15–21 are 281.', summary: 'The dip was mostly a tracking gap, now fixed: paid signups are back to **281** a week and 6 are unattributed.', turns: DIP },
}
const which = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('story')
export const STORY_NAME = (which && which in STORIES ? which : 'quiet') as keyof typeof STORIES
export const STORY: StoryTurn[] = STORIES[STORY_NAME].turns
