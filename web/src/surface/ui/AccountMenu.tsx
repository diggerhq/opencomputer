import { MenuItems, type MenuItem } from './MenuButton'
import { useState } from 'react'
import {
  Check,
  CreditCard,
  KeyRound,
  LockKeyhole,
  Plug,
  Server,
  Settings,
  Workflow,
} from 'lucide-react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Pressable } from '@/components/ui/pressable'
import { SELFHOST } from '@/lib/selfhost'
import { cn } from '@/lib/utils'
import type { OrgChoice } from '../host'
import { useSurface } from '../hooks'

// The apps' account menu, on the person's name: their orgs, to move the app to
// another, and the web app's settings pages, opened in the browser on the org
// the app is in. The web tab has the dashboard's own menu. At the foot of the
// Mac app's sidebar it opens up; at the head of the phone's drawer, down.
const PAGES = [
  { path: '/computer/secrets', label: 'Secrets', icon: LockKeyhole },
  { path: '/managed-agents/connections', label: 'Connections', icon: Plug },
  { path: '/ci', label: 'CI', icon: Workflow, cloud: true },
  { path: '/machines', label: 'Machines', icon: Server, cloud: true },
  null,
  { path: '/settings', label: 'Settings & members', icon: Settings },
  { path: '/api-keys', label: 'API keys', icon: KeyRound },
  { path: '/billing', label: 'Billing', icon: CreditCard, cloud: true },
] as const

// `extra`: on a phone, what the list keeps behind the avatar (PhoneDrawer), and only the avatar shows.
export function AccountMenu({ name, side = 'top', extra }: { name: string; side?: 'top' | 'bottom'; extra?: MenuItem[] }) {
  const surface = useSurface()
  const account = surface.host.account!
  const [orgs, setOrgs] = useState<OrgChoice[] | null>(null)
  const [switching, setSwitching] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const current = orgs?.find((o) => o.current)

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (!open) return
        setError(null)
        void account.orgs().then((o) => {
          setOrgs(o)
          if (!o) setError('Could not load your organizations')
        })
      }}
    >
      <DropdownMenuTrigger asChild>
        <Pressable
          aria-label="Account and organizations"
          className="hover:bg-hover text-meta -ml-1 flex min-w-0 items-center rounded-md p-1 text-left"
        >
          {name && (
            <span className="bg-pressed text-foreground mr-1.5 flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-medium">
              {name[0].toUpperCase()}
            </span>
          )}
          {!extra && <span className="truncate">{name || 'Account'}</span>}
        </Pressable>
      </DropdownMenuTrigger>
      <DropdownMenuContent side={side} align="start" className="min-w-56">
        <DropdownMenuLabel className="truncate">
          {current?.name ?? 'Organization'}
          {name && (
            <span className="text-muted-foreground block truncate text-xs font-normal">
              {name}
            </span>
          )}
        </DropdownMenuLabel>
        {extra && (
          <>
            <DropdownMenuSeparator />
            <MenuItems items={extra} />
          </>
        )}
        {orgs && orgs.length > 1 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="text-muted-foreground text-xs font-normal">
              Organizations
            </DropdownMenuLabel>
            {orgs.map((o) => (
              <DropdownMenuItem
                key={o.id}
                disabled={switching !== null}
                onSelect={(event) => {
                  if (o.current) return
                  // Kept open: the app reloads in the new org, or says why not.
                  event.preventDefault()
                  setSwitching(o.id)
                  setError(null)
                  account.switchOrg(o.id).catch((e: Error) => {
                    setSwitching(null)
                    setError(e.message)
                  })
                }}
              >
                <Check
                  className={cn(
                    'size-4 shrink-0',
                    o.current ? 'opacity-100' : 'opacity-0',
                  )}
                  aria-hidden
                />
                <span className="truncate">{o.name}</span>
                <span className="text-muted-foreground ml-auto pl-2 text-xs">
                  {switching === o.id
                    ? 'Switching…'
                    : o.personal
                      ? 'personal'
                      : ''}
                </span>
              </DropdownMenuItem>
            ))}
          </>
        )}
        {error && (
          <p role="alert" className="text-destructive px-2 py-1.5 text-xs">
            {error}
          </p>
        )}
        <DropdownMenuSeparator />
        {PAGES.map((page, i) =>
          page === null ? (
            <DropdownMenuSeparator key={i} />
          ) : 'cloud' in page && SELFHOST ? null : (
            <DropdownMenuItem
              key={page.path}
              onSelect={() => surface.openExternal(account.web(page.path))}
            >
              <page.icon className="size-4 opacity-60" aria-hidden />
              {page.label}
            </DropdownMenuItem>
          ),
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
