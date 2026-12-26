# Web dashboard — engineering principles

What we believe keeps this dashboard correct and maintainable, and why we hold
each one. Frameworks and versions will change; these shouldn't. This is about how
the frontend is engineered, not how it looks — specific visual choices live in
the tokens and components. Each principle names where it lives today so it's
findable, not so it's pinned to a library. The dashboard is a React SPA served at
the edge (`dev-edge-setup.md`). Reference, not runbook.

## Own as little as possible, and make every change earn its place

The best code is the code you don't maintain. Prefer a well-chosen library over a
bespoke version of the same thing, and periodically ask the inverse: what are we
hand-rolling that a standard tool does better and would let us delete? Adding a
capability you need is the point of a change; bumping a version for freshness is
not — a dependency change has to buy something. Do the smallest thing that's
correct: skip the abstraction, the gallery, the config you don't need yet. And
sequence the work — get the foundations right (a real styling system, shared
components, forms, a linter) before the nice-to-haves, because polish on a weak
foundation is rework.

## Keep the code honest: one current path

There is one live behavior, not a runtime fork between an old and a new one. No
version flags, no "if enabled" branches the running code chooses between — they
are a tax on every future change and the source of "which path am I even on"
bugs. Simplify toward a single linear path while the product is young enough to
afford it. Unused code may sit dead and removed features move to a clearly
dormant module, but neither should masquerade as a live alternative. The code in
front of you should describe what actually ships.

The narrow exception is administrator-selected onboarding experiences (Igor,
2026-10-27): existing customers can be directed into the current onboarding by
changing workspace data. This is presentation only, not a general feature-flag
system. See [workspace onboarding](workspace-onboarding.md) for the control.

## Preserve product contracts while rewriting internals

A dashboard rewrite can simplify the code without narrowing the product. Before
deleting a screen, route, API call, or integration path, compare against the
current shipped behavior and decide explicitly whether the behavior is gone,
dormant, or moved. Auth, billing, org switching, custom domains, API keys,
preview URLs, PTY, logs, and legacy routes are product contracts even when they
are not exercised by the happy-path demo. Keep compatibility redirects when
users may have bookmarked old routes, and keep dormant client code isolated
rather than half-wired through live navigation.

## Keep one source of truth for every shape and value

A fact lives in one place and everything else derives from it. Data shapes are
defined once and the types are inferred from that definition, so a type cannot
drift from the validator that enforces it (today: schemas in
`src/api/schemas.ts`). Visual values — color, spacing, scale, radii — come from
one set of tokens, not numbers typed at each call site, and elements align to a
shared grid rather than by eye. The cost of not doing this is concrete and we
paid it repeatedly: a color left over from a previous theme that nobody could
trace, a focus ring heavier in one place than another, a header and a row
"nearly the same size but not quite." When a value has one source you change it
once; when you can't tell where a value comes from, that is itself the bug.

## Validate data where it enters the app

Every response is parsed against its schema at the boundary, in one place
(`apiFetch`). A mismatch throws in development — including against the local mock,
which is what keeps the mock honest — and degrades in production rather than
taking a screen down, so a backend that's briefly ahead of the schema costs a log
line, not an outage. Data is untyped (`unknown`) until it has been validated;
nothing assumed-shaped flows inward. The boundary is the one place the backend's
reality meets the UI's assumptions, and checking it there means a failure points
at its cause instead of surfacing as a crash three components away.

## Treat the API client as a boundary, not a convenience drawer

The API layer should describe backend contracts, not page implementation detail.
Keep request construction, response parsing, error normalization, and preview
mock parity there; keep view-specific shaping in the page or a named hook. Query
keys include the real scope of the data, especially org and resource identity,
and mutations invalidate or update every affected query deliberately. Optimistic
updates need rollback or a clear reason they can safely be temporary. Do not call
endpoints that are inapplicable for the current state just because the page can
ignore the result.

## Don't let layout or behavior depend on transient state

Two instances of a component that differ only by their data should still align
and behave the same. Reserve space for a control only some rows have, so a table
doesn't change height row to row. Render a conditional panel once its data is
known, never show it mid-load and then take it away. Confirm an async action only
once it has actually succeeded — the clipboard says "Copied" after the write
resolves. Key lists by stable identity, never array index, or append and filter
reconcile onto the wrong rows. Clean up everything you start (timers, sockets,
subscriptions) and guard callbacks against firing after teardown. This is the
class of bug the happy path never reveals: jitter, flashes, leaks, false
confirmations.

## Give state one owner, and reset it deliberately when context changes

Server state lives in the query cache, transient UI state lives in the component,
and the two don't shadow each other. When the context changes — switching org —
reset both on purpose: clearing the cache does not refetch an already-mounted
query, and it does not touch a component's own drafts or filters, so the refetch
and the remount are made explicit. Treat the active org as a namespace for
org-scoped screens: local drafts, dialogs, selected tabs, filters, and pending
commands belong to that namespace too. State that quietly survives a context
switch is the whole class of "it's still showing the previous account" bugs.

## Make side effects scarce, named, and disposable

Use effects for synchronizing with systems outside React: sockets, event streams,
timers, browser APIs, and imperative libraries. Do not use them to derive state
that can be computed during render. A side effect starts once for the resource it
owns, has a clear cleanup path, and guards async callbacks after teardown.
WebSocket, EventSource, PTY, clipboard, resize, and prefetch code should all
make success, failure, cancellation, and unmount behavior explicit.

## Contain failures, and surface them once in human terms

A render error is caught at the route boundary, and at the top, so one screen
failing is not a blank app. Errors reach the user through a single path: a
readable message in the UI, the raw error in the console for whoever debugs it. A
dashboard renders live systems; something will eventually be missing or null, and
the only question is whether it costs a panel or the page.

## Let the type system and the linter carry load

Type-checking and type-aware linting are on, and findings are fixed at the cause
rather than silenced. Turning them on is what surfaced unhandled promises,
untyped data at fetch boundaries, and a navigation call whose return type had
quietly changed — a class of bug that costs nothing to catch if you let the tools
catch it. A suppression comment is a promise to owe that bug later; write one only
when you can say why.

## Keep the toolchain boring and deterministic

If the app requires a minimum Node, Vite, TypeScript, or package-manager version,
pin it where people and CI will both use it. `engines`, lockfiles, local version
files, and GitHub Actions setup are one contract; drifting between them makes a
valid branch fail only on someone else's machine. A dependency upgrade is not
done until lint, typecheck, format, and build run under the same version CI will
use.

## Fast by default, never load-bearing on the optimization

Split code by route and load the heaviest dependencies only when the screen that
needs them opens. Prefetch the likely-next code and data on intent, so a
navigation feels instant. But a prefetch is only ever an optimization: the
destination must behave identically if it never ran. The moment correctness
depends on the optimization having happened, it's a bug waiting for a slow
network.

## Craft: quiet, deliberate, from tokens

The interface should feel made with care, and most of that care is removal.
Values live in the tokens in `web/src/index.css` and in shared variants, never
as one-offs.

1. **Removal first.** A refinement says what it takes away before it says what
   it adds.
2. **One edge per shape.** Use a fill or a border, never both. Draw a line only
   where alignment and space cannot do the work.
3. **Weight follows importance, not the container.** A short message is a
   small shape; empty width is not emphasis.
4. **Align to the text edge.** Tables, rows and headings share the left edge of
   the text they sit in.
5. **Motion explains a change of place; a change of state is instant.**
   Toggles, hover-in and selection happen at once. Something that moves, like a
   sent message, travels from where it was.
6. **Only transform and opacity animate.** An animation lasts at most 300ms,
   never delays an action, and has a reduced-motion path.
7. **Sizes come from tokens, in rem.** One-off pixel sizes break text zoom and
   drift apart.
8. **Figures read as figures.** Numbers are tabular and right-aligned in
   columns.

### Parts, and the page that shows them

The parts are shadcn's, in `web/src/components/ui`, with its own names for
variants and sizes. In development, `/gallery.html` shows them all in every
state, for the work app and the dashboard, light and dark
(`web/src/gallery/Gallery.tsx`). Look there before writing a class, and add a
part there when you add one: a part it does not show is listed at its end,
under "Not shown yet". It is not in the production build.

| Button variant | When |
|---|---|
| `default` | It commits: a form, a dialog, Send |
| `secondary` | The one most likely wanted, at most one in a row |
| `outline` | The others beside it |
| `ghost` | Acts that should not draw the eye |
| `destructive` | It cannot be taken back |
| `link` | It goes somewhere, inside text |
| `chip` | A named thing that opens: a result, a pull request in a line |
| `field` | Among inputs, opens a list to pick from |
| `float` | It lies over what scrolls: Jump to latest, a count of more |

Beside the variant, a button can take a `tone` (another ink for a ghost or a
link: `muted`, `faint`, `strong`, `danger` which turns red under the pointer,
`destructive`, which on `default` is solid red: the commit of a dialog), a
`shape` (`pill`, `flush`) and `phone="act"`, which makes it the small
button of a phone at a phone's width. Phone is a mode of the part: do not ask
"am I on a phone?" to pick classes, only to pick a different variant.

`size="choice"` is for an answer that may be a sentence, and wraps.
Pass its act through `usePress()` (`surface/ui/press.ts`), so a thumb's bounce on a
phone is not a second answer.

Sizes run `xs`, `sm`, `default`, `lg`, and the same with `icon-` for a button
that is only an icon; `touch` and `icon-touch` are the ones under a thumb on a
phone, `meta` is the small act at the end of a line of a list, and `row` is one of
a list, across its whole width. `shape="flush"` fills a card edge to edge.
`ButtonGroup` joins two buttons into one shape (a result and its Merge).

Fields: `Input`, `Textarea` (with `bare` when what holds it draws the box),
`NativeSelect` for the browser's own select, `RadioGroup`, `Checkbox`, `Switch`; and
`components/form.tsx` for a labelled field and the styled `Select`.

**Waiting.** `Loading` (`components/loading.tsx`) is where content is on its way:
a spinner with or without words, `center` for a page or a pane. `Spinner`
(`components/ui/spinner.tsx`) is the turning icon alone, in a button or a line; it
takes the button's icon size, and `icon` with `active` turns another icon while it
works (Refresh). `Skeleton` is for rows whose shape is known, `EmptyState` for when
there is nothing.

`Pressable` (`components/ui/pressable.tsx`) is for what is pressed and is not a
button in look: a row, a chip, a fold's head, words in a line. It has no look of
its own, never submits a form, and shows the keyboard's focus.

**Colour, shadow and layer have names, and only those exist.** Tailwind's own
palette and shadows are taken out of the theme in `web/src/index.css`, so
`text-emerald-500` or `shadow-md` writes nothing.

- Colour: the names in the gallery's Colour section. How something went is
  `status-*`, never a green or a red picked by hand.
- Shadow, by how far a thing stands off the page: `control`, `primary`,
  `raised`, `float`, `overlay` (a menu), `modal` (a dialog). Each has a light
  and a dark value, the `--elevation-*` variables: change those.
- Layer: `z-chrome` (a bar over what scrolls), `z-sidebar`, `z-overlay` (menus
  and dialogs). `z-1` to `z-10` are for order inside one part.

**Lint holds this** (`web/eslint-design-system.js`). A bare `<button>`,
`<input>`, `<textarea>` or `<select>` outside `components/ui` fails, and so does
a `Button` whose `className` sets its look (colour, fill, radius, height,
padding, weight, shadow, edge), whether written there or kept in a constant in
the file: pick a variant and a size, or add the missing one to `button.tsx` and
the gallery. Classes where a button is used are for where it sits. A one-off
value fails too: a text size or a radius in px or rem (`text-[13px]`,
`rounded-[5px]`) or a hex colour in a class; use a step of the scale in
`index.css` (text runs `3xs`, `2xs`, `xs`, `meta`, `sm`, `reading`), or add the
step there; so does a class that is misspelt or unknown, and two classes that
set the same property; so does a colour of Tailwind's palette, a stock shadow or
a
layer without a name, or `animate-spin` outside `Spinner`. Classes kept in an ALL_CAPS constant are read too (these
are `eslint-plugin-better-tailwindcss`, set up in `eslint.config.js`). Nothing is
excused: there is no list of old cases to add to.

The work app and the dashboard share the parts and one look for them: the
`--button-*` variables in `:root` of `web/src/index.css`. To change how buttons
look, change the values there, not the classes where a button is used. What
still differs under `html:has(.surface)` is the work app's own type and accent
(Inter, the blue of `--live`), not its controls.

On a pull request that touches `web/`, the Gallery job pictures the gallery
before and after the change, with each menu and dialog opened, and says in its
summary whether any pixel moved, with the pictures attached. It never blocks a merge: a part that changed on
purpose is expected to differ.

## Separate mechanical change from behavioral change

A reskin is not a refactor and a refactor is not a feature. Bundling them hides
both: a diff that should be pure mechanics now also moves behavior, and the risky
change disappears inside the boring one. Sequence the work and keep each kind in
its own commit, so each can be read, reviewed, and reverted on its own.

## Verify against reality, and shift uncertainty left

Check a plan against the actual code before building it and write down what you
find; a wrong assumption is far cheaper to fix before it's been built on. Look at
the result instead of trusting it — run it, screenshot it, read the output.
Invite review, address findings worst-first, and fix the cause rather than the
symptom. Not everything suggested is worth doing now: say so and move it to an
explicit "later" rather than doing it reflexively or leaving it unsaid.
