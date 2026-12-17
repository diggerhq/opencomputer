import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { useTheme } from '@/hooks/useTheme'
import { cn } from '@/lib/utils'
import { useA, useAreas, useOpenArea } from '../areas-hooks'
import { I } from './icons'
import { MenuButton } from './MenuButton'
import { DRAG } from './pane-classes'
import { Tip } from './Tip'
import { Signal } from './WorkMark'

// The sidebar (design 025 section 5.1): "Needs you" with its number, the
// person's areas in their order with two strengths of signal, "+ New area",
// and the account at the foot. Nothing in it is a conversation or a session.
// `rail`: narrowed to two-letter marks with their counts.

const NAV =
  'group/nav text-muted-foreground hover:bg-row-hover relative mx-2 mb-0.5 flex min-h-8 items-center gap-2 rounded-md px-2 text-left outline-none transition-colors focus-visible:bg-row-hover data-sel:bg-row-selected data-sel:text-strong max-[700px]:min-h-11'

// "GTM" is GT, "Design partners" is DP.
const letters = (name: string) => {
  const words = name.trim().split(/\s+/)
  return (words.length > 1 ? words[0][0] + words[1][0] : name.slice(0, 2)).toUpperCase()
}

export function Sidebar({ rail, full }: { rail: boolean; full?: boolean }) {
  const areas = useAreas()
  const order = useA((s) => s.order)
  const views = useA((s) => s.areas)
  const needs = useA((s) => s.needs.count)
  const screen = useA((s) => s.loc.screen)
  const name = useA((s) => s.name)
  const status = useA((s) => s.status)
  const loaded = useA((s) => s.loaded)
  const open = useOpenArea()
  const { dark, setDark } = useTheme()
  const [naming, setNaming] = useState(false)
  // The area a screen is about is marked in the list on every screen but "Needs you" and the first screen of a phone.
  const here = screen === 'needs' || screen === 'home' ? null : open

  return (
    <aside
      data-slot="areas-sidebar"
      data-rail={rail ? '' : undefined}
      className={cn(
        'bg-sidebar relative flex flex-none flex-col border-r select-none',
        full ? 'w-full border-r-0' : rail ? 'w-14' : 'w-68',
      )}
    >
      <div className={cn('flex h-12 flex-none items-center gap-2 px-3', DRAG, rail && 'justify-center px-0')}>
        {!full && (
          <Tip
            label={
              <>
                {rail ? 'Widen' : 'Narrow'} <Kbd>[</Kbd>
              </>
            }
            side="right"
          >
            <Button
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground"
              aria-label={rail ? 'Widen the sidebar' : 'Narrow the sidebar'}
              onClick={() => areas.toggleRail()}
            >
              {I.side}
            </Button>
          </Tip>
        )}
      </div>

      <nav aria-label="Areas" className="flex min-h-0 flex-1 flex-col overflow-y-auto pb-2">
        <button
          type="button"
          className={cn(NAV, rail && 'mx-1.5 flex-col justify-center gap-0.5 px-0 py-1.5')}
          data-sel={screen === 'needs' ? '' : undefined}
          aria-current={screen === 'needs' ? 'page' : undefined}
          onClick={() => areas.go({ screen: 'needs' })}
        >
          {rail ? (
            <>
              <span className="text-xs font-medium">NY</span>
              <span className={cn('text-[11px] tabular-nums', needs ? 'text-status-pending font-medium' : 'text-faint')}>{needs}</span>
              <span className="sr-only">Needs you</span>
            </>
          ) : (
            <>
              {needs > 0 ? <Signal kind="needs" label="" /> : <span className="size-3 flex-none" />}
              <span className="text-foreground flex-1 truncate font-medium">Needs you</span>
              <span className={cn('tabular-nums', needs ? 'text-status-pending font-medium' : 'text-faint')}>{needs}</span>
            </>
          )}
        </button>

        {!rail && <div className="text-muted-foreground text-meta px-4 pt-5 pb-1 font-medium">Areas</div>}
        {rail && <div className="mx-3 my-2 border-t" />}

        {!loaded &&
          ['62%', '44%', '70%', '52%'].map((w) => (
            <div key={w} className={cn('mx-2 flex h-8 items-center px-2', rail && 'justify-center')}>
              <span className="bg-foreground/10 h-2.5 animate-pulse rounded-full" style={{ width: rail ? 20 : w }} />
            </div>
          ))}

        {order.map((id, i) => {
          const v = views[id]
          if (!v) return null
          const sel = here === id
          const count = v.counts.needs
          // The open area shows no soft mark: its rows carry the tints.
          const changed = !sel && v.counts.changed > 0
          const label = `${v.area.name}${count ? `, ${count} need you` : ''}${v.live ? ', working' : ''}${changed ? ', changed since you looked' : ''}`
          if (rail)
            return (
              <Tip key={id} label={v.area.name} side="right">
                <button
                  type="button"
                  className={cn(NAV, 'mx-1.5 flex-col justify-center gap-0.5 px-0 py-1.5')}
                  data-sel={sel ? '' : undefined}
                  aria-current={sel ? 'page' : undefined}
                  aria-label={label}
                  onClick={() => areas.openArea(id)}
                >
                  <span className="text-xs font-medium">{letters(v.area.name)}</span>
                  <span className="flex h-3.5 items-center gap-1 text-[11px] tabular-nums">
                    {count > 0 ? (
                      <span className="text-status-pending font-medium">{count}</span>
                    ) : v.live ? (
                      <Signal kind="live" label="" />
                    ) : changed ? (
                      <Signal kind="changed" label="" />
                    ) : null}
                  </span>
                </button>
              </Tip>
            )
          return (
            <div key={id} className={NAV} data-sel={sel ? '' : undefined}>
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-2 self-stretch text-left outline-none"
                aria-current={sel ? 'page' : undefined}
                aria-label={label}
                onClick={() => areas.openArea(id)}
              >
                {v.live ? <Signal kind="live" label="" /> : changed ? <Signal kind="changed" label="" /> : <span className="size-3 flex-none" />}
                <span className={cn('truncate', sel || count || changed ? 'text-foreground font-medium' : 'text-foreground')}>{v.area.name}</span>
                {v.area.isDefault && <span className="text-faint text-xs">default</span>}
              </button>
              {count > 0 && (
                <span className="text-status-pending flex items-center gap-1 font-medium tabular-nums group-focus-within/nav:hidden group-hover/nav:hidden">
                  {count}
                </span>
              )}
              <span className="-mr-1 hidden group-focus-within/nav:inline-flex group-hover/nav:inline-flex has-[[aria-expanded=true]]:inline-flex">
                <MenuButton
                  label={`${v.area.name}: more`}
                  items={() => [
                    ...(i > 0 ? [{ label: 'Move up', onSelect: () => areas.moveArea(id, -1) }] : []),
                    ...(i < order.length - 1 ? [{ label: 'Move down', onSelect: () => areas.moveArea(id, 1) }] : []),
                    'sep' as const,
                    { label: "Focus on this area's conversation", onSelect: () => areas.go({ screen: 'focus', area: id }) },
                    { label: 'Sessions', onSelect: () => areas.go({ screen: 'sessions', filter: { area: id } }) },
                    { label: 'Settings', onSelect: () => areas.go({ screen: 'settings', area: id }) },
                  ]}
                />
              </span>
            </div>
          )
        })}

        {loaded &&
          !rail &&
          (naming ? (
            <form
              className="mx-2 mt-0.5 flex h-8 items-center px-2"
              onSubmit={(e) => {
                e.preventDefault()
                const input = e.currentTarget.elements.namedItem('area') as HTMLInputElement
                areas.newArea(input.value)
                setNaming(false)
              }}
            >
              <span className="size-3 flex-none" />
              <input
                name="area"
                // New area lands in its name field, as the start box does.
                // eslint-disable-next-line jsx-a11y/no-autofocus
                autoFocus
                maxLength={80}
                placeholder="Name the area"
                aria-label="Name the area"
                className="placeholder:text-faint ml-2 min-w-0 flex-1 bg-transparent outline-none"
                onBlur={() => setNaming(false)}
                onKeyDown={(e) => {
                  if (e.key !== 'Escape') return
                  e.stopPropagation()
                  setNaming(false)
                }}
              />
            </form>
          ) : (
            <button type="button" className={cn(NAV, 'mt-0.5')} onClick={() => setNaming(true)}>
              <span className="flex size-3 flex-none items-center justify-center text-base leading-none">+</span>
              <span className="truncate">New area</span>
            </button>
          ))}
      </nav>

      <div className={cn('text-muted-foreground text-meta flex items-center gap-1 border-t px-2 py-2', rail && 'flex-col px-0')}>
        {name && (
          <Tip label={name} side="right">
            <span className="bg-secondary text-foreground flex size-6 flex-none items-center justify-center rounded-full text-xs font-medium">
              {name[0].toUpperCase()}
            </span>
          </Tip>
        )}
        {!rail && <span className="ml-1.5 truncate">{name}</span>}
        {!rail && status === 'offline' && <span className="text-faint ml-2">Offline</span>}
        {!rail && <span className="flex-1" />}
        <Tip label="Light or dark" side={rail ? 'right' : undefined}>
          <Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label="Theme" onClick={() => setDark(!dark)}>
            {I.theme}
          </Button>
        </Tip>
        {!rail && (
          <Tip
            label={
              <>
                Shortcuts <Kbd>?</Kbd>
              </>
            }
          >
            <Button
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground"
              aria-label="Shortcuts"
              onClick={() => areas.setKeysSheet(true)}
            >
              {I.help}
            </Button>
          </Tip>
        )}
      </div>
    </aside>
  )
}
