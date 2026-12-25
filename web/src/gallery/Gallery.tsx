import { useState, type ReactNode } from 'react'
import { cva } from 'class-variance-authority'
import { ArrowUp, Copy, Link2, MoreHorizontal } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { buttonVariants } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { Choice } from '@/surface/ui/Choice'
import { Mk } from '@/surface/ui/Mark'
import { cn } from '@/lib/utils'

// The app's parts on one page: today's beside the proposed small set (work 200).
// Demo data only. Dev only: this file is reached from gallery.html, never from index.html.

type State = 'rest' | 'hover' | 'focus' | 'disabled'
const STATES: State[] = ['rest', 'hover', 'focus', 'disabled']

const forced = (s: State) =>
  s === 'hover' || s === 'focus' ? { 'data-force': s } : {}

// ---- The proposed set ------------------------------------------------------------------------
// Ink tints and hairlines instead of slabs and shadows. Tokens it would add to index.css:
//   --color-tint          foreground 10%   (the one recommended action)
//   --color-tint-hover    foreground 15%
//   --color-hairline      foreground 12%   (every other action's edge)
//   --color-hairline-strong foreground 20%
//   --radius-soft         15px             (half a line: a wrapped label is a soft block)
//   --text-fine           12px / 16px      (replaces text-[10px], [11px], [12.5px])
const proposedCva = cva(
  'inline-flex shrink-0 items-center justify-center gap-1.5 border border-transparent font-normal whitespace-nowrap outline-none select-none transition-[color,background-color,border-color,scale] duration-150 ease-snappy focus-visible:focus-ring active:scale-[0.98] disabled:pointer-events-none disabled:opacity-45 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*=size-])]:size-3.5',
  {
    variants: {
      variant: {
        tint: 'bg-foreground/10 text-strong font-medium hover:bg-foreground/15 active:bg-foreground/20',
        hairline:
          'border-foreground/12 text-muted-foreground hover:border-foreground/20 hover:bg-hover hover:text-foreground active:bg-pressed',
        ghost:
          'text-muted-foreground hover:bg-hover hover:text-foreground active:bg-pressed',
        solid:
          'bg-primary text-primary-foreground font-medium hover:bg-primary/88 active:bg-primary/80',
        danger:
          'bg-destructive/10 text-destructive hover:bg-destructive/15 active:bg-destructive/20',
      },
      size: {
        sm: 'h-7 px-3 text-meta',
        default: 'h-8 px-3.5 text-meta',
        // An answer in the box: wraps, so it grows down rather than out.
        choice:
          'h-auto min-h-7.5 max-w-full px-3.5 py-1 text-left text-meta whitespace-normal',
        icon: 'size-8',
        'icon-sm': 'size-7',
      },
      shape: { soft: 'rounded-[15px]', square: 'rounded-md' },
    },
    defaultVariants: { variant: 'hairline', size: 'default', shape: 'soft' },
  },
)
const proposed = (...a: Parameters<typeof proposedCva>) => cn(proposedCva(...a))
type PVariant = 'tint' | 'hairline' | 'ghost' | 'solid' | 'danger'

// ---- Layout ----------------------------------------------------------------------------------

function Section({
  id,
  title,
  note,
  today,
  next,
}: {
  id: string
  title: string
  note?: ReactNode
  today: ReactNode
  next: ReactNode
}) {
  return (
    <section id={id} className="border-foreground/8 border-t py-10">
      <div className="mb-6 flex items-baseline gap-4">
        <h2 className="text-strong text-reading font-semibold">{title}</h2>
        {note && <p className="text-muted-foreground text-meta">{note}</p>}
      </div>
      <div className="grid grid-cols-1 gap-x-12 gap-y-8 lg:grid-cols-2">
        <div>
          <Col>Today</Col>
          {today}
        </div>
        <div>
          <Col>Proposed</Col>
          {next}
        </div>
      </div>
    </section>
  )
}
const Col = ({ children }: { children: ReactNode }) => (
  <div className="text-faint mb-4 text-xs font-medium tracking-wide uppercase">
    {children}
  </div>
)
function Line({
  label,
  children,
  wrap,
}: {
  label: ReactNode
  children: ReactNode
  wrap?: boolean
}) {
  return (
    <div className="grid grid-cols-[8.5rem_minmax(0,1fr)] items-center gap-4 py-2">
      <div className="text-muted-foreground text-meta">{label}</div>
      <div className={cn('flex items-center gap-2', wrap && 'flex-wrap')}>
        {children}
      </div>
    </div>
  )
}
const Note = ({ children }: { children: ReactNode }) => (
  <p className="text-muted-foreground text-meta mt-3 max-w-prose">{children}</p>
)

// ---- Sections --------------------------------------------------------------------------------

const TODAY_VARIANTS = [
  'default',
  'outline',
  'secondary',
  'ghost',
  'destructive',
  'link',
] as const
function TodayButtons() {
  return (
    <>
      {TODAY_VARIANTS.map((v) => (
        <Line key={v} label={v}>
          {STATES.map((s) => {
            const cls = buttonVariants({ variant: v, size: 'sm' })
            return (
              <button
                key={s}
                type="button"
                disabled={s === 'disabled'}
                className={cls}
                {...forced(s)}
              >
                {s === 'rest' ? 'Save' : s}
              </button>
            )
          })}
        </Line>
      ))}
      <Line label="sizes" wrap>
        {(['xs', 'sm', 'default', 'lg'] as const).map((z) => (
          <button
            key={z}
            type="button"
            className={buttonVariants({ variant: 'outline', size: z })}
          >
            {z}
          </button>
        ))}
      </Line>
      <Line label="one-offs" wrap>
        <button
          type="button"
          className={cn(buttonVariants({ size: 'sm' }), 'h-6 px-2 text-xs')}
        >
          Move
        </button>
        <button
          type="button"
          className={cn(buttonVariants({ size: 'sm' }), 'h-7 px-2.5 text-xs')}
        >
          Send
        </button>
        <button
          type="button"
          className={cn(
            buttonVariants({ variant: 'ghost', size: 'sm' }),
            'text-muted-foreground h-7 px-2 text-xs font-normal',
          )}
        >
          Undo
        </button>
      </Line>
      <Note>
        Six variants, eight sizes, and screens that resize them by hand
        (receipts, offers). Solid ink is the default, so it is what a new screen
        gets.
      </Note>
    </>
  )
}

function NextButtons({ shape }: { shape: 'soft' | 'square' }) {
  const rows: [PVariant, string, string][] = [
    ['tint', 'tint', 'Allow'],
    ['hairline', 'hairline', 'Not now'],
    ['ghost', 'ghost', 'Undo'],
    ['solid', 'solid', 'Save'],
    ['danger', 'danger', 'Delete'],
  ]
  return (
    <>
      {rows.map(([v, label, text]) => (
        <Line key={v} label={label}>
          {STATES.map((s) => {
            const cls = proposed({ variant: v, size: 'sm', shape })
            return (
              <button
                key={s}
                type="button"
                disabled={s === 'disabled'}
                className={cls}
                {...forced(s)}
              >
                {s === 'rest' ? text : s}
              </button>
            )
          })}
        </Line>
      ))}
      <Line label="sizes" wrap>
        <button
          type="button"
          data-slot="button"
          className={proposed({ size: 'sm', shape })}
        >
          sm · 28
        </button>
        <button
          type="button"
          data-slot="button"
          className={proposed({ size: 'default', shape })}
        >
          default · 32
        </button>
        <button
          type="button"
          aria-label="More"
          data-slot="button"
          className={proposed({ variant: 'ghost', size: 'icon-sm', shape })}
        >
          <MoreHorizontal />
        </button>
        <button
          type="button"
          aria-label="Copy"
          data-slot="button"
          className={proposed({ variant: 'ghost', size: 'icon', shape })}
        >
          <Copy />
        </button>
      </Line>
      <Line label="receipt" wrap>
        <span className="text-meta">Move it under “Billing”?</span>
        <button
          type="button"
          data-slot="button"
          className={proposed({ variant: 'tint', size: 'sm', shape })}
        >
          Move
        </button>
        <button
          type="button"
          data-slot="button"
          className={proposed({ variant: 'ghost', size: 'sm', shape })}
        >
          Undo
        </button>
      </Line>
      <Note>
        Five variants, two sizes.{' '}
        <b className="text-foreground font-medium">Tint</b> is the one thing to
        press, at most one per group;{' '}
        <b className="text-foreground font-medium">hairline</b> the rest.{' '}
        <b className="text-foreground font-medium">Solid</b> stays only where a
        form or dialog commits (Save, Connect, Delete account), so it means
        something. No shadows on buttons. The default becomes hairline.
      </Note>
    </>
  )
}

function TodayChoices() {
  return (
    <>
      <Line label="Choice (#1573)" wrap>
        <Choice lead>
          Allow <Kbd>⏎</Kbd>
        </Choice>
        <Choice>Always allow</Choice>
        <Choice>
          Don’t allow <Kbd>Esc</Kbd>
        </Choice>
      </Line>
      <Line label="wrapping" wrap>
        <Choice lead>
          Yes, restart the billing service now and check it came back healthy
        </Choice>
      </Line>
      <Line label="proposals" wrap>
        <button type="button" className={buttonVariants({ size: 'sm' })}>
          Accept
        </button>
        <button
          type="button"
          className={buttonVariants({ variant: 'ghost', size: 'sm' })}
        >
          Dismiss
        </button>
      </Line>
      <Note>
        The new look lives in surface/ui/Choice.tsx, overriding Button’s ghost
        variant with one-off values. Proposals elsewhere still use solid ink.
      </Note>
    </>
  )
}

function NextChoices({ shape }: { shape: 'soft' | 'square' }) {
  return (
    <>
      <Line label="choices" wrap>
        <button
          type="button"
          data-slot="button"
          className={proposed({ variant: 'tint', size: 'choice', shape })}
        >
          Allow <Kbd>⏎</Kbd>
        </button>
        <button
          type="button"
          data-slot="button"
          className={proposed({ variant: 'hairline', size: 'choice', shape })}
        >
          Always allow
        </button>
        <button
          type="button"
          data-slot="button"
          className={proposed({ variant: 'hairline', size: 'choice', shape })}
        >
          Don’t allow <Kbd>Esc</Kbd>
        </button>
      </Line>
      <Line label="wrapping" wrap>
        <button
          type="button"
          data-slot="button"
          className={proposed({ variant: 'tint', size: 'choice', shape })}
        >
          Yes, restart the billing service now and check it came back healthy
        </button>
      </Line>
      <Line label="proposals" wrap>
        <button
          type="button"
          data-slot="button"
          className={proposed({ variant: 'tint', size: 'sm', shape })}
        >
          Accept
        </button>
        <button
          type="button"
          data-slot="button"
          className={proposed({ variant: 'ghost', size: 'sm', shape })}
        >
          Dismiss
        </button>
      </Line>
      <Note>
        Choice becomes Button variant tint / hairline at size choice: the same
        look, now reachable from any screen.
      </Note>
    </>
  )
}

function Keys({ shape, next }: { shape: 'soft' | 'square'; next?: boolean }) {
  return (
    <>
      <Line label="alone">
        <Kbd>⌘K</Kbd>
        <Kbd>Esc</Kbd>
        <Kbd>⌘⇧M</Kbd>
      </Line>
      <Line label="in a button">
        <button
          type="button"
          data-slot="button"
          className={
            next
              ? proposed({ size: 'sm', shape })
              : buttonVariants({ variant: 'outline', size: 'sm' })
          }
        >
          Review changes <Kbd>Space</Kbd>
        </button>
      </Line>
      {next ? (
        <Note>
          Unchanged: #1573 already made a key inside a button only its letters,
          app-wide.
        </Note>
      ) : (
        <Note>
          A key alone is a small chip; inside a button or tooltip, only its
          letters.
        </Note>
      )}
    </>
  )
}

function Demo({
  title,
  body,
  children,
}: {
  title: string
  body: string
  children?: ReactNode
}) {
  return (
    <>
      <p className="text-meta text-strong font-medium">{title}</p>
      <p className="text-muted-foreground text-meta mt-1">{body}</p>
      {children && <div className="mt-3 flex flex-wrap gap-2">{children}</div>}
    </>
  )
}

function TodayBlocks() {
  return (
    <div className="space-y-4">
      <div className="text-muted-foreground text-meta">Card (ConnectCard)</div>
      <div className="border-border bg-card rounded-lg border px-4 py-3">
        <p className="text-sm font-medium">Connect GitHub to continue</p>
        <p className="text-muted-foreground mt-1 text-sm leading-6">
          This thread needs to read the acme/web repository.
        </p>
        <div className="mt-3 flex gap-2">
          <button type="button" className={buttonVariants({ size: 'sm' })}>
            Connect
          </button>
          <button
            type="button"
            className={buttonVariants({ variant: 'outline', size: 'sm' })}
          >
            Not now
          </button>
        </div>
      </div>
      <div className="text-muted-foreground text-meta">
        Box frame (Tray) and the box
      </div>
      <div className="bg-card shadow-raised rounded-xl border p-1.5">
        <div className="text-reading -mx-1.5 -mt-1.5 rounded-t-[11px] border-b bg-[color-mix(in_oklab,var(--card),var(--foreground)_2.5%)] px-4 py-3">
          Restart the billing service and check it came back
        </div>
        <div className="text-faint text-reading px-2.5 py-2">Reply…</div>
      </div>
      <Note>
        Cards are rounded-lg with a full border; the box rounded-xl with a
        shadow; the frame a one-off 11px.
      </Note>
    </div>
  )
}

function NextBlocks({ shape }: { shape: 'soft' | 'square' }) {
  const b = (v: PVariant) => proposed({ variant: v, size: 'sm', shape })
  return (
    <div className="space-y-4">
      <div className="text-muted-foreground text-meta">block</div>
      <div className="bg-card border-foreground/8 rounded-xl border px-4 py-3.5">
        <Demo
          title="Connect GitHub to continue"
          body="This thread needs to read the acme/web repository."
        >
          <button type="button" className={b('tint')}>
            Connect
          </button>
          <button type="button" className={b('hairline')}>
            Not now
          </button>
        </Demo>
      </div>
      <div className="text-muted-foreground text-meta">box, with its frame</div>
      <div className="bg-card shadow-raised rounded-xl border p-1.5">
        <div className="text-reading -mx-1.5 -mt-1.5 rounded-t-xl border-b bg-[color-mix(in_oklab,var(--card),var(--foreground)_2.5%)] px-4 py-3">
          Restart the billing service and check it came back
        </div>
        <div className="flex items-center justify-between px-2.5 py-1">
          <span className="text-faint text-reading">Reply…</span>
          <button
            type="button"
            aria-label="Send"
            className="bg-foreground/10 text-strong grid size-7 place-items-center rounded-full"
          >
            <ArrowUp className="size-4" />
          </button>
        </div>
      </div>
      <Note>
        One block: card, rounded-xl, hairline edge, no shadow. The box stays the
        only raised thing on a screen.
      </Note>
    </div>
  )
}

const ROWS = [
  { t: 'Stripe webhook retries', m: 'needs' as const, w: '2m' },
  { t: 'Fix login redirect loop', m: 'working' as const, w: '5m', sel: true },
  { t: 'Tidy sidebar by prompt', m: 'finished' as const, w: '1h' },
  { t: 'Nightly import failed', m: 'failed' as const, w: '3h' },
]
function TodayRows() {
  const LIST =
    'group/row relative flex w-full items-center gap-2.5 rounded-md px-2.5 text-left outline-none transition-colors duration-150 hover:duration-0 hover:bg-row-hover focus-visible:bg-row-hover data-sel:bg-row-selected h-7'
  const SIDE =
    'hover:bg-row-hover focus-visible:bg-row-hover flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-sm outline-none'
  return (
    <>
      <div className="text-muted-foreground text-meta mb-1">List</div>
      <div className="text-meta">
        {ROWS.map((r) => (
          <button
            key={r.t}
            type="button"
            className={LIST}
            data-sel={r.sel || undefined}
          >
            <Mk mark={r.m} small />
            <span className="min-w-0 flex-1 truncate">{r.t}</span>
            <span className="text-faint flex-none text-xs tabular-nums">
              {r.w}
            </span>
          </button>
        ))}
      </div>
      <div className="text-muted-foreground text-meta mt-4 mb-1">
        Thread side
      </div>
      {ROWS.slice(0, 2).map((r) => (
        <button key={r.t} type="button" className={SIDE}>
          <Link2 className="text-muted-foreground size-3.5" />
          <span className="truncate">{r.t}</span>
        </button>
      ))}
      <Note>
        Two row kinds with different height, padding and type (28 / 32, 10 / 8
        px, meta / sm). Raw buttons here are right; they are rows, not buttons.
      </Note>
    </>
  )
}
function NextRows() {
  const ROW =
    'flex w-full min-w-0 items-center gap-2.5 rounded-md px-2.5 h-8 text-meta text-left outline-none transition-colors duration-150 hover:duration-0 hover:bg-row-hover focus-visible:bg-row-hover data-sel:bg-row-selected pointer-coarse:h-11'
  return (
    <>
      <div className="text-muted-foreground text-meta mb-1">row</div>
      {ROWS.map((r) => (
        <button
          key={r.t}
          type="button"
          className={ROW}
          data-sel={r.sel || undefined}
        >
          <Mk mark={r.m} small />
          <span className="min-w-0 flex-1 truncate">{r.t}</span>
          <span className="text-faint flex-none text-xs tabular-nums">
            {r.w}
          </span>
        </button>
      ))}
      <div className="text-muted-foreground text-meta mt-4 mb-1">
        row, with an icon
      </div>
      {ROWS.slice(0, 2).map((r) => (
        <button key={r.t} type="button" className={ROW}>
          <Link2 className="text-muted-foreground size-3.5" />
          <span className="truncate">{r.t}</span>
        </button>
      ))}
      <Note>
        One row class in components/ui (32 px, 44 on touch, meta type). Lists
        may stay denser (28) by passing a size.
      </Note>
    </>
  )
}

function TodayMarks() {
  return (
    <>
      <Line label="dots">
        {(['needs', 'failed', 'finished', 'working'] as const).map((m) => (
          <span key={m} className="text-meta flex items-center gap-1.5">
            <Mk mark={m} />
            {m}
          </span>
        ))}
      </Line>
      <Line label="badges" wrap>
        {(['default', 'secondary', 'outline', 'destructive'] as const).map(
          (v) => (
            <Badge key={v} variant={v}>
              {v}
            </Badge>
          ),
        )}
      </Line>
      <Line label="status" wrap>
        <span className="bg-status-running-bg text-status-running rounded-full px-2 py-0.5 text-xs font-medium">
          running
        </span>
        <span className="bg-status-pending-bg text-status-pending rounded-full px-2 py-0.5 text-xs font-medium">
          pending
        </span>
        <span className="bg-status-error-bg text-status-error rounded-full px-2 py-0.5 text-xs font-medium">
          error
        </span>
      </Line>
    </>
  )
}
function NextMarks() {
  return (
    <>
      <Line label="dots">
        {(['needs', 'failed', 'finished', 'working'] as const).map((m) => (
          <span key={m} className="text-meta flex items-center gap-1.5">
            <Mk mark={m} />
            {m}
          </span>
        ))}
      </Line>
      <Line label="badges" wrap>
        <span className="bg-foreground/8 text-muted-foreground rounded-full px-2 py-px text-xs">
          draft
        </span>
        <span className="border-foreground/12 text-muted-foreground rounded-full border px-2 py-px text-xs">
          3 files
        </span>
        <span className="text-destructive bg-destructive/10 rounded-full px-2 py-px text-xs">
          failed
        </span>
      </Line>
      <Line label="status" wrap>
        <span className="text-meta text-muted-foreground flex items-center gap-1.5">
          <span className="bg-status-running size-1.5 rounded-full" />
          running
        </span>
        <span className="text-meta text-muted-foreground flex items-center gap-1.5">
          <span className="bg-status-pending size-1.5 rounded-full" />
          pending
        </span>
        <span className="text-meta text-muted-foreground flex items-center gap-1.5">
          <span className="bg-status-error size-1.5 rounded-full" />
          error
        </span>
      </Line>
      <Note>
        Dots unchanged. Badges lose the solid ink one; status says its colour
        with a dot, the word stays ink.
      </Note>
    </>
  )
}

const TYPE_TODAY: [string, string][] = [
  ['text-reading · 15', 'text-reading'],
  ['text-sm · 14', 'text-sm'],
  ['text-[13px]', 'text-[13px]'],
  ['text-meta · 13', 'text-meta'],
  ['text-[12.5px]', 'text-[12.5px]'],
  ['text-xs · 12', 'text-xs'],
  ['text-[11px]', 'text-[11px]'],
  ['text-[10px]', 'text-[10px]'],
]
const TYPE_NEXT: [string, string][] = [
  ['reading · 15/24', 'text-reading'],
  ['meta · 13/20', 'text-meta'],
  ['fine · 12/16', 'text-xs'],
]
function Type({ rows, note }: { rows: [string, string][]; note: string }) {
  return (
    <>
      {rows.map(([l, c]) => (
        <Line key={l} label={<code className="text-xs">{l}</code>}>
          <span className={cn(c, 'truncate')}>
            The billing service came back healthy
          </span>
        </Line>
      ))}
      <Note>{note}</Note>
    </>
  )
}

const SWATCH: [string, string][] = [
  ['background', 'bg-background'],
  ['card', 'bg-card'],
  ['muted', 'bg-muted'],
  ['border', 'bg-border'],
  ['faint', 'bg-faint'],
  ['muted-fg', 'bg-muted-foreground'],
  ['foreground', 'bg-foreground'],
  ['ring', 'bg-ring'],
  ['live', 'bg-live'],
  ['pending', 'bg-status-pending'],
  ['error', 'bg-status-error'],
  ['running', 'bg-status-running'],
]
const SWATCH_NEW: [string, string][] = [
  ['hover · 4%', 'bg-hover'],
  ['pressed · 7%', 'bg-pressed'],
  ['tint · 10%', 'bg-foreground/10'],
  ['tint-hover · 15%', 'bg-foreground/15'],
  ['hairline · 12%', 'border border-foreground/12 bg-card'],
  ['hairline-strong · 20%', 'border border-foreground/20 bg-card'],
]
function Swatches({ set }: { set: [string, string][] }) {
  return (
    <div className="grid grid-cols-3 gap-3 sm:grid-cols-4">
      {set.map(([l, c]) => (
        <div key={l}>
          <div className={cn('ring-foreground/8 h-10 rounded-md ring-1', c)} />
          <div className="text-muted-foreground mt-1 text-xs">{l}</div>
        </div>
      ))}
    </div>
  )
}

// ---- Page ------------------------------------------------------------------------------------

export function Gallery() {
  const [dark, setDark] = useState(() =>
    document.documentElement.classList.contains('dark'),
  )
  const [shape, setShape] = useState<'soft' | 'square'>(() =>
    new URLSearchParams(location.search).get('shape') === 'square'
      ? 'square'
      : 'soft',
  )
  const flip = () => {
    document.documentElement.classList.toggle('dark', !dark)
    setDark(!dark)
  }
  const seg = (on: boolean) =>
    cn(
      'text-meta h-7 rounded-[15px] px-3',
      on
        ? 'bg-foreground/10 text-strong font-medium'
        : 'text-muted-foreground hover:bg-hover',
    )
  return (
    <div className="bg-background text-foreground min-h-dvh font-sans antialiased">
      <div className="mx-auto max-w-6xl px-6 pt-12 pb-24 sm:px-10">
        <header className="flex flex-wrap items-end justify-between gap-6 pb-8">
          <div>
            <h1 className="text-strong text-2xl font-semibold tracking-tight">
              Parts
            </h1>
            <p className="text-muted-foreground text-reading mt-1 max-w-xl">
              What the app is built from today, and the small set proposed from
              #1573’s quieter box. Hover and press anything.
            </p>
          </div>
          <div className="flex items-center gap-4">
            <div className="flex items-center gap-1">
              <span className="text-faint text-meta mr-1">Shape</span>
              <button
                type="button"
                className={seg(shape === 'soft')}
                onClick={() => setShape('soft')}
              >
                soft
              </button>
              <button
                type="button"
                className={seg(shape === 'square')}
                onClick={() => setShape('square')}
              >
                square
              </button>
            </div>
            <button
              type="button"
              data-slot="button"
              className={proposed({ size: 'sm' })}
              onClick={flip}
            >
              {dark ? 'Light' : 'Dark'}
            </button>
          </div>
        </header>

        <Section
          id="buttons"
          title="Buttons"
          note="rest · hover · focus · disabled"
          today={<TodayButtons />}
          next={<NextButtons shape={shape} />}
        />
        <Section
          id="choices"
          title="Choices"
          note="answers in the box"
          today={<TodayChoices />}
          next={<NextChoices shape={shape} />}
        />
        <Section
          id="keys"
          title="Keys"
          today={<Keys shape={shape} />}
          next={<Keys shape={shape} next />}
        />
        <Section
          id="blocks"
          title="Blocks"
          today={<TodayBlocks />}
          next={<NextBlocks shape={shape} />}
        />
        <Section
          id="rows"
          title="Rows"
          today={<TodayRows />}
          next={<NextRows />}
        />
        <Section
          id="marks"
          title="Marks"
          today={<TodayMarks />}
          next={<NextMarks />}
        />
        <Section
          id="type"
          title="Type"
          today={
            <Type
              rows={TYPE_TODAY}
              note="Eight sizes in the work surface, four of them one-offs."
            />
          }
          next={
            <Type
              rows={TYPE_NEXT}
              note="Three. A one-off size is a lint warning."
            />
          }
        />
        <Section
          id="colour"
          title="Colour"
          today={<Swatches set={SWATCH} />}
          next={
            <>
              <Swatches set={SWATCH_NEW} />
              <Note>
                The palette stays. The new tokens name the ink tints #1573 wrote
                by hand, so the quiet look is <code>bg-tint</code>, not{' '}
                <code>bg-foreground/10</code>.
              </Note>
            </>
          }
        />
        <footer className="text-faint text-meta pt-6">
          Demo data only. Dev only: not in the production build.
        </footer>
      </div>
    </div>
  )
}
