import { useState, type ComponentProps } from 'react'
import { ChevronDown, Copy, MoreHorizontal, RefreshCw } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ButtonGroup } from '@/components/ui/button-group'
import { Spinner } from '@/components/ui/spinner'
import { Pressable } from '@/components/ui/pressable'
import { Input } from '@/components/ui/input'
import { NativeSelect } from '@/components/ui/native-select'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Textarea } from '@/components/ui/textarea'
import { Kbd } from '@/components/ui/kbd'
import { Mk } from '@/surface/ui/Mark'
import { cn } from '@/lib/utils'
import { Line, Section } from './kit'
import { MISSING } from './missing'
import { Overlays } from './Overlays'
import { Content, Forms } from './Parts'

// The parts screens are built from, on one page: the real components, so it cannot fall behind
// them. Demo data only, and dev only: reached from gallery.html, never from index.html.

type ButtonProps = ComponentProps<typeof Button>

const STATES = ['rest', 'hover', 'focus', 'disabled'] as const
const VARIANTS: [NonNullable<ButtonProps['variant']>, string, string][] = [
  ['default', 'Save', 'Commits: a form, a dialog, Send.'],
  ['secondary', 'Allow', 'The one most likely wanted, at most one in a row.'],
  ['outline', 'Not now', 'The others beside it.'],
  ['ghost', 'Undo', 'Acts that should not draw the eye.'],
  ['destructive', 'Delete', 'Cannot be taken back.'],
  ['link', 'Learn more', 'Goes somewhere, inside text.'],
  ['float', 'Jump to latest', 'Lies over what scrolls.'],
  ['chip', 'Fix login #42', 'A named thing that opens.'],
]
const TYPE = [
  ['text-reading', '15 / 24', 'What is read: messages, documents'],
  ['text-sm', '14 / 20', 'The default of a screen'],
  ['text-meta', '13 / 20', 'Beside what is read: rows, choices'],
  ['text-xs', '12 / 16', 'Times, counts, section labels'],
  ['text-2xs', '11', 'Badges and dense tables'],
  ['text-3xs', '10', 'The smallest: tags, counts in a corner'],
]
const COLOURS = [
  ['background', 'bg-background'],
  ['card', 'bg-card'],
  ['popover', 'bg-popover'],
  ['muted', 'bg-muted'],
  ['border', 'bg-border'],
  ['faint', 'bg-faint'],
  ['muted-foreground', 'bg-muted-foreground'],
  ['foreground', 'bg-foreground'],
  ['hover', 'bg-hover'],
  ['pressed', 'bg-pressed'],
  ['button-tint', 'bg-button-tint'],
  ['button-edge', 'bg-button-edge'],
  ['ring', 'bg-ring'],
  ['status-running', 'bg-status-running'],
  ['status-pending', 'bg-status-pending'],
  ['status-error', 'bg-status-error'],
  ['status-stopped', 'bg-status-stopped'],
  ['status-hibernated', 'bg-status-hibernated'],
]

const SHADOWS = [
  ['control', 'shadow-control', 'A switch, a chosen segment'],
  ['raised', 'shadow-raised', 'Cards, the composer'],
  ['float', 'shadow-float', 'The bar over selected text'],
  ['overlay', 'shadow-overlay', 'Menus, popovers'],
  ['modal', 'shadow-modal', 'Dialogs, sheets'],
]
const LAYERS = [
  ['z-1 … z-10', 'The pieces inside one part'],
  ['z-chrome', 'A page’s bars'],
  ['z-sidebar', 'The sidebar'],
  ['z-overlay', 'What opens over everything'],
]

export function Gallery() {
  const [dark, setDark] = useState(() =>
    document.documentElement.classList.contains('dark'),
  )
  const [app, setApp] = useState(
    () => !new URLSearchParams(location.search).has('dashboard'),
  )
  return (
    // `surface` is what gives a page the work app's look (index.css).
    <div
      className={cn(
        'bg-background text-foreground min-h-dvh text-sm antialiased',
        app && 'surface',
      )}
    >
      <div className="mx-auto max-w-4xl px-6 py-10">
        <header className="flex flex-wrap items-center gap-2 pb-6">
          <h1 className="mr-auto text-xl font-semibold tracking-tight">
            Parts
          </h1>
          <Button
            size="sm"
            variant={app ? 'secondary' : 'ghost'}
            aria-pressed={app}
            onClick={() => setApp(true)}
          >
            Work app
          </Button>
          <Button
            size="sm"
            variant={app ? 'ghost' : 'secondary'}
            aria-pressed={!app}
            onClick={() => setApp(false)}
          >
            Dashboard
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="ml-4"
            onClick={() => {
              document.documentElement.classList.toggle('dark', !dark)
              setDark(!dark)
            }}
          >
            {dark ? 'Light' : 'Dark'}
          </Button>
        </header>

        <Section title="Buttons">
          {VARIANTS.map(([variant, text, note]) => (
            <Line key={variant} label={variant} note={note}>
              {STATES.map((s) => (
                <Button
                  key={s}
                  size="sm"
                  variant={variant}
                  disabled={s === 'disabled'}
                  data-force={s === 'hover' || s === 'focus' ? s : undefined}
                >
                  {s === 'rest' ? text : s}
                </Button>
              ))}
            </Line>
          ))}
          <Line label="tone" note="A ghost or a link in another ink.">
            {(
              ['muted', 'faint', 'strong', 'danger', 'destructive'] as const
            ).map((tone) => (
              <Button key={tone} size="sm" variant="ghost" tone={tone}>
                {tone}
              </Button>
            ))}
          </Line>
          <Line
            label="solid red"
            note="default with the destructive tone: the commit of a dialog."
          >
            <Button size="sm" tone="destructive">
              Delete thread
            </Button>
          </Line>
          <Line label="shape">
            <Button size="sm" variant="outline" shape="pill">
              pill
            </Button>
            <Button size="xs" variant="float" shape="pill">
              +3 more
            </Button>
          </Line>
          <Line label="flush" note="Fills a card from edge to edge.">
            <div className="bg-card w-64 overflow-hidden rounded-lg border pt-4">
              <Button
                size="sm"
                variant="ghost"
                shape="flush"
                className="w-full justify-start"
              >
                Show 4 more
              </Button>
            </div>
          </Line>
          <Line label="row" note="A size: one of a list, over its whole width.">
            <div className="bg-popover w-64 rounded-lg border p-1">
              <Button
                size="row"
                variant="ghost"
                className="justify-start"
                aria-current="page"
              >
                Home
              </Button>
              <Button
                size="row"
                variant="ghost"
                className="flex-col items-start gap-0"
              >
                Send later
                <span className="text-muted-foreground text-meta">
                  Pick a time
                </span>
              </Button>
            </div>
          </Line>
          <Line label="group" note="ButtonGroup: two that are one shape.">
            <ButtonGroup>
              <Button size="xs" variant="chip">
                Fix login #42
              </Button>
              <Button size="xs" variant="secondary">
                Merge
              </Button>
            </ButtonGroup>
          </Line>
          <Line
            label="busy"
            note="A Spinner takes the size of the button’s icons."
          >
            <Button size="sm" disabled>
              <Spinner /> Saving
            </Button>
            <Button size="xs" variant="outline">
              <Spinner icon={RefreshCw} active={false} /> Refresh
            </Button>
          </Line>
          <Line
            label="phone"
            note="On a phone it becomes the small button there; narrow the window."
          >
            <Button size="sm" variant="secondary" phone="act">
              Merge
            </Button>
            <Button size="sm" variant="outline" phone="act">
              Review
            </Button>
            <Button size="sm" variant="ghost" phone="act">
              Dismiss
            </Button>
          </Line>
          <Line label="size">
            {(['meta', 'xs', 'sm', 'default', 'lg', 'touch'] as const).map(
              (size) => (
                <Button key={size} size={size} variant="outline">
                  {size}
                </Button>
              ),
            )}
            {(
              ['icon-xs', 'icon-sm', 'icon', 'icon-lg', 'icon-touch'] as const
            ).map((size, i) => (
              <Button
                key={size}
                size={size}
                variant="ghost"
                aria-label={size}
                title={size}
              >
                {i % 2 ? <Copy /> : <MoreHorizontal />}
              </Button>
            ))}
          </Line>
        </Section>

        <Section title="Pressable">
          <Line label="its own look">
            <Pressable className="hover:bg-row-hover text-meta rounded-md px-2 py-1 text-left">
              A row that is pressed
            </Pressable>
            <Pressable className="text-muted-foreground hover:text-foreground text-meta">
              Words that are pressed
            </Pressable>
          </Line>
        </Section>

        <Section title="Choices">
          <Line label="choice">
            <Button size="choice" variant="secondary">
              Allow <Kbd>⏎</Kbd>
            </Button>
            <Button size="choice" variant="outline">
              Always allow
            </Button>
            <Button size="choice" variant="outline">
              Don’t allow <Kbd>Esc</Kbd>
            </Button>
          </Line>
          <div className="max-w-xs">
            <Button size="choice" variant="outline">
              Restart the billing service now, and check that it came back
              healthy
            </Button>
          </div>
        </Section>

        <Section title="Keys">
          <Line
            label="Kbd"
            note="Inside a button or a tooltip, only its letters."
          >
            <Kbd>⌘K</Kbd>
            <Kbd>Esc</Kbd>
          </Line>
        </Section>

        <Section title="Field">
          <Line label="Input">
            <Input
              className="h-8 w-56"
              placeholder="Or type an answer"
              aria-label="Answer"
            />
            <Button>Send</Button>
          </Line>
          <Line label="bare" note="When what holds it draws the box.">
            <div className="border-input flex w-56 items-center rounded-md border px-2.5 py-1.5">
              <Input
                bare
                className="flex-1"
                placeholder="Find"
                aria-label="Find"
              />
            </div>
            <div className="border-input w-56 rounded-md border px-2.5 py-1.5">
              <Textarea
                bare
                rows={2}
                className="w-full"
                placeholder="Say what you need"
                aria-label="Message"
              />
            </div>
          </Line>
          <Line label="NativeSelect">
            <NativeSelect aria-label="Region" defaultValue="eu">
              <option value="eu">Europe</option>
              <option value="us">United States</option>
            </NativeSelect>
            <NativeSelect size="sm" aria-label="Role" defaultValue="member">
              <option value="member">Member</option>
              <option value="admin">Admin</option>
            </NativeSelect>
            <NativeSelect bare aria-label="Team" defaultValue="a">
              <option value="a">Acme</option>
              <option value="b">Globex</option>
            </NativeSelect>
          </Line>
          <Line
            label="field"
            note="A Button beside inputs that opens a list to pick from."
          >
            <Button variant="field" className="w-64" aria-haspopup="listbox">
              acme/website <ChevronDown />
            </Button>
          </Line>
          <Line label="RadioGroup">
            <RadioGroup
              aria-label="Grant to"
              defaultValue="session"
              className="flex w-auto gap-4"
            >
              <label className="flex cursor-pointer items-center gap-2">
                <RadioGroupItem value="session" /> This thread
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <RadioGroupItem value="user" /> All my threads
              </label>
            </RadioGroup>
          </Line>
        </Section>

        <Forms />
        <Overlays />
        <Content />

        <Section title="Marks">
          <Line label="Mk">
            {(['needs', 'failed', 'finished', 'working'] as const).map(
              (mark) => (
                <span
                  key={mark}
                  className="text-meta mr-2 flex items-center gap-1.5"
                >
                  <Mk mark={mark} />
                  {mark}
                </span>
              ),
            )}
          </Line>
          <Line label="Badge">
            {(['default', 'secondary', 'outline', 'destructive'] as const).map(
              (variant) => (
                <Badge key={variant} variant={variant}>
                  {variant}
                </Badge>
              ),
            )}
          </Line>
        </Section>

        <Section title="Type">
          {TYPE.map(([size, px, use]) => (
            <div key={size} className="flex flex-wrap items-baseline gap-x-4">
              <code className="text-muted-foreground w-24 flex-none text-xs">
                {size}
              </code>
              <span className="text-muted-foreground w-14 flex-none text-xs tabular-nums">
                {px}
              </span>
              <span className={size}>{use}</span>
            </div>
          ))}
        </Section>

        <Section title="Colour">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {COLOURS.map(([name, bg]) => (
              <div key={name}>
                <div className={cn('ring-border h-9 rounded-md ring-1', bg)} />
                <code className="text-muted-foreground mt-1 block text-xs">
                  {name}
                </code>
              </div>
            ))}
          </div>
        </Section>

        <Section title="Shadow">
          <div className="grid grid-cols-2 gap-6 sm:grid-cols-3">
            {SHADOWS.map(([name, shadow, use]) => (
              <div key={name}>
                <div className={cn('bg-card h-14 rounded-lg', shadow)} />
                <code className="text-muted-foreground mt-2 block text-xs">
                  {name}
                </code>
                <span className="text-muted-foreground text-xs">{use}</span>
              </div>
            ))}
          </div>
        </Section>

        <Section title="Layers">
          {LAYERS.map(([name, use]) => (
            <Line key={name} label={name}>
              {use}
            </Line>
          ))}
        </Section>

        {MISSING.length > 0 && (
          <Section title="Not shown yet">
            <p className="text-status-error">{MISSING.join(', ')}</p>
          </Section>
        )}
      </div>
    </div>
  )
}
