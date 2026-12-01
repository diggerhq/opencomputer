# Draft. Proposals only. Do not merge.

Visual directions and a declutter study for the dashboard (`web/`). Nothing here
is the shipping theme. The default look is unchanged unless a preview URL opts
in. This page is not in the docs navigation.

Captured from `VITE_PREVIEW=1` at 1440×900 (and 390×844 for two mobile shots)
against the local mock. The task page in this study is the **track**: a goal,
a doc, and the threads doing that work (`/computer/work/k/…`). Opening one of
those threads is the session detail. Both are covered. There is no separate
“task” route.

Open PR #1346 (streaming turn, top-aligned thread, “Start a track”) is not in
this branch. Notes below say where it already answers a finding.

## How to look

```bash
cd web && VITE_PREVIEW=1 npm run dev
```

| Flag | What it does |
| --- | --- |
| `?direction=a` | A. Quiet tool. Warm paper, ink buttons, blue only as focus. |
| `?direction=b` | B. Crisp pro. Cool stone, brand blue on the primary action. |
| `?direction=c` | C. Dark-first terminal. Add `?light=1` for its day shift. |
| `?layout=column` | Decluttered track: one column. |
| `?layout=doc` | Decluttered track: doc, threads in a rail. |
| `?layout=activity` | Decluttered track: the conversation is the page. |
| `?ia=1` | Sidebar footer is only the account menu. |
| `?prompt=connection` | Inline “Connect GitHub” card in the open thread. |
| `?gate=loading` or `?gate=error` | Work-surface spinner or the unreachable state. |
| `?computer=setup` | Onboarding step 1. `?computer=first` is the last step. |
| `?fake` / `?fake=empty` | Recorded work, or an empty computer. |
| `?billing=trial` | Plans. `halted_credits_empty` halts. |

Direction C forces dark. A and B force light unless `?dark=1`.

## Recommendation

**Ship direction B, and make the track a single column.**

B is the one that looks like something a developer pays $20 a month for, and it
still uses the brand blue (`#1264A3`) so it belongs to OpenComputer rather than
to Linear. A is the refined version of what we have; it is calm and on-brand,
and the primary actions stay near-black, so the app still doesn’t match the
blue a person just saw on opencomputer.dev. C is a strong dark theme for people
who live in a terminal. It is the wrong default for a first session, a trial
pill, and a credit card.

The track should open as **one column**: title, one-line stand, the goal as a
sentence, threads as rows, one composer. Opening a thread replaces that column.
The doc-first and activity-first layouts stay as alternates, not the default.

After setup, a returning person lands on `/computer/work` (the composer and the
list). Settings, secrets, and connections stay in the account menu at the
bottom of that sidebar. They leave the icon rail. A missing GitHub connection
is asked inside the thread, the way a missing secret already is.

## Audit

Health, from the implementation and the screenshots. Scores are 0–4.

| # | Dimension | Score | Finding |
| --- | --- | --- | --- |
| 1 | Accessibility | 3 | Body text on the paper is about 17:1. Focus rings exist. `prefers-reduced-motion` sets every animation to 0.01ms, which also kills the streaming caret. Several labels are 11px. |
| 2 | Performance | 3 | Routes are split and the thread list is virtualized. The first paths (computer, work host, route fallback) are a spinner with no skeleton. |
| 3 | Theming | 2 | Tokens exist and are careful. Two shells don’t share them. Primary actions are ink, not the brand blue. The face is Geist. |
| 4 | Responsive | 2 | `/work` collapses under 960px. The icon rail targets are 36px. Onboarding at 390px stacks the promo cards under the steps. |
| 5 | Integrity | 2 | `/work` is one product. Onboarding, settings, and billing are another. |
| | **Total** | **12/20** | Acceptable. The empty composer is ahead of the rest. |

### Ranked by first-run trust

1. **Two shells.** Setup, settings, and billing use the wordmark, the icon groups (Computer, Work, Secrets, Automations), and the trial pill. `/work` is a different frame: no wordmark, no pill, a list and a composer. The first click after setup changes products. `web/src/components/app-shell.tsx`, `rail-layout.tsx`, `web/src/surface/Surface.tsx`.
2. **The sell sits on step 1.** “Trial · 412 min · Upgrade · 50% off”, a “Get $5 / Star on GitHub” card, and (once the page has settled) a Black Friday card cover “Use OpenComputer credits”. #1345 holds the deal back in intent. The pill and the welcome card still sell before the person has a task. `billing-surfaces.tsx`, `promo-surfaces.tsx`.
3. **A thread inside a track is two pages.** The track keeps its title, stand, four tabs, thread cards, “1 thread waits on you”, a composer, and model pickers. The thread adds a second title, a result chip, three layout toggles, Merge / Done / Review changes, a second composer, and the same model pickers. See `audit/thread-result.png`.
4. **Brand blue is not on the action.** `#1264A3` is the site’s blue. Buttons are near-black. A person who just left opencomputer.dev cannot see that blue on the thing they are about to trust with a card.
5. **The face is Geist, not Inter.** The site is Inter 400/500. The app is Geist. Close, and still a different object.
6. **First load is a spinner.** Computer setup, the work host, and lazy routes use a 20px `Loader2`. Billing and settings have skeletons. A spinner with no shape reads as stuck. #1346 adds a running clock and steps; that is the right idea for an in-flight turn, and it is not on main yet.
7. **The track gives four things the same weight.** Activity, Threads, Doc, and Results are one tab bar. The stand is a full-width band. The work of a short track is pinned to the bottom under a blank field (`audit/track-activity.png`).
8. **Empty `/work` is the best screen, and it is not home.** “What do you want done?” plus four concrete prompts is the buyable moment. A finished setup still lands on `/computer` (overview, ideas, agent card), via `Home.tsx`.
9. **Settings, secrets, and connections are a second navigation.** The icon rail leads with them. The `/work` account menu already contains them. The left rail of the product a person lives in should be Tracks and Threads.
10. **Results are said three times.** `#42` is a chip on the track row, a chip on the thread, and Merge #42 / Done / Review changes with key hints. The action is merge. The rest is chrome.
11. **11px type on the money page.** Billing meta is `text-[11px]` mono. The rail badge is 10px. Body contrast is fine (about 17:1 for `#161513` on `#faf8f5`). The small size is the failure, not the hue.
12. **“Digger” is still the name in the chrome.** The preview org is Digger, and Stripe checkout is already known to say Digger. The switcher repeats it on every first screen. The checkout string is outside this repo.
13. **Reduced motion deletes feedback.** `index.css` sets `animation-duration: 0.01ms` on everything. State changes that were carried by the caret disappear with the decoration.
14. **Mobile keeps the chrome and drops the work.** At 390px the track is one column, which is right, and the model picker, the New row, and the icon rail’s 36px targets stay. Onboarding puts the promo cards under the fold.
15. **Errors are honest and visually homeless.** “Could not reach your computer.” and “Could not open this thread.” are the right sentences. They sit on a blank field with a small outline button, in neither shell’s language.

What is already good, and should survive a reskin: the empty-composer copy, the one-sentence track stand, status that is an icon plus a word, the secret form that asks inside the thread, and the account menu on `/work`.

### Screen notes

**Onboarding (`/computer?computer=setup`).** Step “1 of 3” above “Set up your computer” is a numbered eyebrow the heading does not need. The credits choice is clear. The right column (agent blurb, star-for-$5) and the trial pill compete with the only button that matters. GitHub as step 2 is quiet. The last step (`?computer=first`) is the right handoff and then the page becomes the overview instead of `/work`.

**Empty `/work`.** The strongest screen in the product. One question, one field, four prompts, a quiet sidebar. “Nothing here yet.” is slightly cold next to that. The model and effort pickers are secondary and sit in the field, which is acceptable on an empty page and noisy once a track is open.

**Work with history.** The list (Tracks, then Threads) is the right rail. The main pane on `/computer/work?fake` is still the new-task composer, so a returning person sees prompts instead of the work they have. Landing here is right only when the list is the navigation and the open track or the composer is chosen on purpose.

**Running thread.** Sending “Check the cache key in ci.yml” shows the message immediately and a “Thinking” row. That is the right optimistic send. The row is easy to miss under a long answer, and there is no elapsed time. #1346 is the in-flight fix. Do not rebuild it here.

**Finished thread with a result.** The answer, the table, and `#42` are the product. The split with the track pane is the clutter. See the declutter study.

**Settings, billing, secrets, connections.** Billing’s plan cards are the closest thing to a price page and they are competent. The Black Friday banner, three “50% off” chips, and an 11px clock make the trial look like a store. The upgrade dialog itself (“Pro — $10/mo”, Cancel) is calm. Secrets empty state is fine. Connections is another settings page reached from a rail icon.

**Loading, error, missing, toast.** `?gate=loading` is a centered spinner. `?gate=error` is one sentence and Try again. A missing thread is the same shape. Toasts exist (`sonner` on the dashboard, a small custom toast on `/work`) and are not a visual system.

**Sign-in.** WorkOS hosts it. Out of scope. It will keep looking unlike the app until it is a branded hosted screen or a thin page we own.

**Mobile.** Empty `/work` at 390px holds together. The track becomes one pane. The icon rail does not become the account menu; it stays a 56px strip of 36px targets.

## Directions

All three use Inter (the pinned brand face; the detector’s “overused font” warning is declined). Mono stays Geist Mono, for code and for C’s meta lines. Radii, shadows, and motion below are the tokens in `web/src/design/directions.css`. Contrast is WCAG against the named ground. Body and UI text need 4.5:1. White on `#1264A3` is 6.2:1.

### A — Quiet tool

The current paper, refined. Ink does the work. Blue is the focus ring and the selection, not the button.

| | Light | Dark |
| --- | --- | --- |
| Ground | `#F6F4EF` | `#1A1916` |
| Ink | `#1C1B16` (15.7:1) | `#E7E2D6` (13.6:1) |
| Secondary | `#5C564C` (6.6:1) | `#B3AC9E` (7.8:1) |
| Meta | `#625C52` (6.0:1) | `#9C9588` (5.9:1) |
| Card | `#FCFAF6` | `#221F1B` |
| Line | `#E3DDD2` | `#34302A` |
| Action | `#1C1B16` ink, paper label | `#E7E2D6` paper, ink label |
| Focus | `#1264A3` (5.7:1 on paper) | `#7EB6E6` (8.1:1) |

Type: Inter. 20px title / 15px reading / 13px meta. Radius 5px. Shadow is a warm 16px blur, low opacity. Motion: the existing 2.4s breathe on the caret. Easing `cubic-bezier(0.2, 0, 0, 1)`, 160ms.

Loading: a warm shimmer on skeletons (1.2s, once), the breathe caret while a reply streams, and one live status line under the thread (below). The mark is the muted dot we already use, breathing slowly. Optimistic send stays: the person’s message is on screen before the agent speaks.

What changes on screen: setup’s button stays ink. `/work` gets Inter and a slightly cooler paper. Billing cards match the paper. It looks like a careful version of today.

Risk: it still reads as “the warm draft” next to Linear, Vercel, and Cursor, because the action color never leaves near-black.

### B — Crisp pro

Cool stone, one blue. This is the recommendation.

| | Light | Dark |
| --- | --- | --- |
| Ground | `#F6F7F9` | `#0F1218` |
| Ink | `#16181D` (16.6:1) | `#E7E9EE` (15.4:1) |
| Secondary | `#5A6270` (5.7:1, 6.2:1 on white) | `#A8B0BD` (8.6:1) |
| Meta | `#5E6674` (5.4:1) | `#9AA3B2` (7.4:1) |
| Card | `#FFFFFF` | `#171B22` |
| Line | `#E4E7EC` | `#2A3140` |
| Action | `#1264A3`, white label (6.2:1) | `#1264A3`, white label (6.2:1) |
| Focus / links on dark | `#1264A3` | `#7EB6E6` (8.7:1) |

Sidebar `#F0F2F5` / `#0C0F14`. Radius 7px. Shadow: a 1px ring plus a short cool drop, not a warm glow. Motion: 120ms, same ease. Skeletons shimmer 1.15s. The streaming caret is a 2px blue bar.

Loading: the list and the plan cards reserve their shape (skeleton bars, not a spinner). A running turn is the live status line: a blue dot, the current step in one line, a clock that does not reset. Send is optimistic. No progress ring.

What changes: “Use OpenComputer credits”, “Upgrade to Pro”, Merge, and Allow are blue. The paper cools. The trial pill can be blue without inventing a second brand color. Setup, `/work`, and billing finally match.

Risk: cool gray is the category default. The blue has to stay `#1264A3`, not a generic indigo, or it becomes “a Linear skin”.

### C — Dark-first terminal

Near-black `#141311` (the brand’s `#161513`, a step darker so cards can lift). Paper buttons. Mono for meta. Amber only for “working”.

| | Dark (default) | Light |
| --- | --- | --- |
| Ground | `#141311` | `#F3F1EC` |
| Ink | `#E6E1D6` (14.2:1) | `#161513` (16.2:1) |
| Secondary | `#A9A396` (7.4:1) | `#5E5A52` (6.1:1) |
| Card | `#1C1B18` | `#FBFAF7` |
| Line | `#2E2C28` | `#E0DCD4` |
| Action | `#E6E1D6` paper button | `#161513` ink button |
| Working | `#D7B15A` (9.1:1) | the same hue, darkened for paper |
| Link | `#7EB6E6` (8.6:1) | `#1264A3` |

Radius 4px. Elevation is a 1px top line, not a drop shadow. No skeleton shimmer: a flat block. The caret is an 8px block in the link blue, not a pulse. Meta (`text-meta`) is 12px mono.

Loading: no shimmer. A running turn is the live status line in mono, with a block mark in the link blue and the same clock. Optimistic send is the same. Long work is that elapsed time, not a bar.

What changes: the whole app opens dark. Empty `/work` looks like a tool someone already lives in. Billing in the dark is legible and feels less like a place you enter a card. The light shift exists so a bright room is not punished.

Risk: first-run trust. A new person configuring a paid computer in a dark terminal reads as “not ready” next to the warm marketing site. Offer C as the dark theme of B, not as the default.

![Onboarding in A, B, and C](../../artifacts/compare/onboarding-abc.png)

![Empty /work in A, B, and C](../../artifacts/compare/empty-abc.png)

![A running reply in A, B, and C](../../artifacts/compare/running-abc.png)

![The live line, close, in A, B, and C](../../artifacts/compare/live-line-abc.png)

## Live status line

While a turn runs, the thread keeps **one line** directly above the composer. It does not add a row each time the agent picks up a tool.

What it is:

- A small mark, the working dot the list already uses. It breathes. It is not a mascot and not a spinner.
- One muted sentence in the present tense, the current step in plain words: “Reading .github/workflows/ci.yml”, “Running tests”.
- When nothing is in flight between steps, the same line says “Thinking”. The slot never goes blank and never freezes on the previous tool.
- The words change in place. A 140–200ms opacity crossfade. The line does not grow, and the transcript does not gain a row.
- An elapsed clock for the **turn**, at the right, in tabular figures. It does not reset when the step changes, so a gap cannot look like a stall.
- When the turn ends, the line leaves. The transcript keeps the settled “Worked for …” fold as history.

Why this, and not a copy of another product’s status row: the useful idea is continuity. The eye has one place to look, the sentence is the work, and time keeps moving. OpenComputer already has those words (the step titles) and that dot. Today they live in a collapsible row that appears, collapses, and can say nothing between tools. The line is furniture of the composer, in the thread’s measure, in the same type as meta. Direction only changes the mark: A breathes in muted ink, B is the brand blue and a shorter fade (140ms), C is a mono line with a small block in the link blue and no pulse.

`?live=reading` pins the line in these shots (the clock is seeded at 0:14 so a still reads as a real turn, then ticks). `?live=1` cycles Thinking → the file → Running tests. `?live=thinking` is the idle word. The in-transcript “Thinking” fold hides while the line is up, which is the behavior to ship, not an extra row beside it.

![Running thread with the line, direction B](../../artifacts/direction-b/thread-running.png)

![A finished thread in A, B, and C](../../artifacts/compare/result-abc.png)

![Billing in A, B, and C](../../artifacts/compare/billing-abc.png)

![The track in A, B, and C](../../artifacts/compare/track-abc.png)

## Declutter: the track

### What is on the page today

| Element | Where | Verdict |
| --- | --- | --- |
| Sidebar: New, Tracks, Threads | Left | Essential. This is the rail. |
| Org switcher, account menu | Sidebar header and footer | Essential. Settings live in the menu. |
| Theme and shortcut icon buttons | Sidebar footer | Secondary. Theme moves into the menu. |
| Track title | Pane header | Essential. |
| Stand (“Layout drafted…”) | Band under the title | Essential, as one quiet line, not a band with its own border. |
| Overflow (rename, done, delete) | `…` | Essential. Secondary actions stay here. |
| Tabs: Activity, Threads, Doc, Results | Under the stand | Remove as equal tabs. |
| Thread cards, Allow / Don’t allow, Merge | Activity body | Essential. They are the work. |
| “1 thread waits on you” pill | Above the composer | Secondary. The row already says it. |
| Track composer + model + effort | Bottom of the track | One composer. Model and effort move to the overflow. |
| Thread title, layout toggles, Slack, Track it | Thread header | Title essential. Toggles and Track it leave. |
| Result chip row | Under the thread title | Secondary. One chip, or the merge button, not both plus a third button row. |
| Merge #42, Done, Review changes, key hints | Proposal card | Merge is the primary. Done and Review sit in the overflow or as text buttons. |
| Second composer + model picker | Bottom of the thread | The only composer once the thread is open. |

### Three layouts (drawn in direction B)

**1. Single column. Recommended.** Title, stand, the goal as one sentence (“A billing page: plan, invoices, card.”) with “Read the doc” to open it, then the threads. One composer: “Ask this track to start a thread or update the doc”. Opening a thread replaces the column. A back control is the track name, not a second pane.

**2. Doc first.** The goal document is the page. Threads sit in a right rail. Right when the doc is the artifact (a spec, a plan). The rail is tight for Merge and the timestamp; it is the wrong default for a track whose value is the running threads.

**3. Activity first.** The conversation is the page. The stand and the goal are two lines under the title. Threads appear as the cards the conversation already has. No tab bar. A short track looks sparse, because the history is short and the composer stays at the bottom. Better once a track has a long log than on day one.

![Before, and the single column](../../artifacts/compare/track-before-column.png)

![Column, doc, and activity](../../artifacts/compare/layouts.png)

### Landing, rail, and the inline ask

**Landing.** `Home.tsx` sends a computer org to `/computer`. After the three setup steps, the next screen should be `/computer/work`: the composer if there is no thread, the list if there is. Setup itself stays. The overview (ideas, agent card, Slack nudge) becomes a page you open, not the front door. The screenshot of that door is `artifacts/declutter/proposed-landing.png` (empty, in direction B).

**Rail.** Tracks and Threads only, which `/work` already is. Settings, secrets, connections, API keys, billing, and automations are in the account menu anchored on the avatar. That menu already has those items (`AccountMenu.tsx`). The icon rail on settings and secrets (`rail-layout.tsx`) is the duplicate. The prototype’s `?ia=1` hides the extra theme and shortcut buttons so the footer is the menu. Theme joins the menu in the real change; the rail’s menu already has it, the work menu does not.

![Account menu on /work, direction B](../../artifacts/declutter/account-menu.png)

**Inline connection.** A secret is already asked in the thread (`SecretForm`: “This needs a secret”, save, continue). GitHub and other connections still send a person to settings or back through onboarding. The proposal is the same pattern: one card in the thread, “Connect GitHub to continue”, Connect and Not now. No navigation. The button in the prototype does not start OAuth.

![Inline GitHub prompt in the open thread](../../artifacts/declutter/column-thread-prompt.png)

**Which layout.** Single column. It is the only one that removes the second header, the second composer, and the four tabs without hiding the threads or the goal. Doc-first is a view of the Doc. Activity-first is what a long track feels like once you are in it; it can be the Activity a person scrolls, inside the same column, rather than a separate structure.

## Phased plan

### Quick wins

- After setup, route a computer org to `/computer/work` instead of `/computer`.
- Do not show the trial pill’s Upgrade chip, the star-for-$5 card, or the Black Friday welcome card on the three setup steps. Show them on billing, and on `/work` only after a first task exists.
- Drop Automations and Secrets from the icon rail. They are in the account menu. Add Theme to that menu on `/work`.
- Move billing’s 11px meta up to the 13px meta size.
- Replace the work-host spinner with the list skeleton the sidebar already has.
- Put the live status line above the composer on the current theme. It does not depend on direction B. Hide the in-transcript “Thinking” fold while it is up.

### The system

- Adopt direction B’s tokens in `index.css`: Inter, the cool stone scale, `#1264A3` as `--primary` in light and dark, the 7px radius, the cool shadow. Keep C’s dark values as the `.dark` theme only if we want a terminal dark; otherwise B’s dark is the dark theme.
- Make the single-column track the layout. Keep the thread’s conversation component. Delete the split (L1/L2/L3) once the column is the page.
- Add the connection card next to `SecretForm`, for GitHub first.
- One shell. Computer, settings, and billing open inside the `/work` frame, or settings opens as a page with the same account menu and no icon rail.

### Out of scope

- The WorkOS sign-in screen.
- The Stripe checkout product name (“Digger”). That is the Stripe account, not this CSS.
- Rebuilding automations, projects, or the CVE swarm.
- #1346’s streaming clock and steps. Land that PR; don’t redraw it.
- A new illustration system, a new icon set, or a marketing-site redesign.
- Making dark the default.

## Screenshot index

Audit (current theme): `artifacts/audit/`. Directions: `artifacts/direction-a|b|c/`. Declutter: `artifacts/declutter/`. Comparisons: `artifacts/compare/`.

The twelve to look at first:

1. `artifacts/compare/onboarding-abc.png`
2. `artifacts/compare/empty-abc.png`
3. `artifacts/compare/running-abc.png`
4. `artifacts/compare/result-abc.png`
5. `artifacts/compare/billing-abc.png`
6. `artifacts/compare/track-abc.png`
7. `artifacts/compare/track-before-column.png`
8. `artifacts/compare/layouts.png`
9. `artifacts/audit/onboarding-step-1.png`
10. `artifacts/audit/thread-result.png`
11. `artifacts/declutter/account-menu.png`
12. `artifacts/declutter/column-thread-prompt.png`
13. `artifacts/compare/live-line-abc.png` — the status line, close, in A, B, and C.
