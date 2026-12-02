import { SELFHOST } from '@/lib/selfhost'
import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  CalendarClock,
  Check,
  Computer,
  CreditCard,
  KeyRound,
  LockKeyhole,
  LogOut,
  Moon,
  Plug,
  Settings,
  SquareKanban,
  Sun,
} from 'lucide-react'
import { logout } from '@/api/client'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useAuth } from '@/hooks/useAuth'
import { useTheme } from '@/hooks/useTheme'
import { cn } from '@/lib/utils'

// Everything that used to sit in the left nav, on the avatar. The work
// sidebar itself only lists threads and tracks.
export function AccountMenu({
  compact = false,
  side = 'top',
  onNavigate,
}: {
  /** Circle only, for a narrow rail. */
  compact?: boolean
  side?: 'top' | 'bottom' | 'right'
  onNavigate?: () => void
}) {
  const { user, switchOrg } = useAuth()
  const { dark, setDark } = useTheme()
  const navigate = useNavigate()
  const [switching, setSwitching] = useState(false)
  const orgs = user?.orgs ?? []
  const org = orgs.find((o) => o.isActive)
  const who = user?.email ?? ''
  const initial = ((org?.name ?? who) || '?').charAt(0).toUpperCase()
  const go = (path: string) => () => {
    void navigate(path)
    onNavigate?.()
  }
  const computer = user?.computerEnabled === true
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Open account menu"
          className={cn(
            'hover:bg-hover focus-visible:focus-ring flex min-h-11 min-w-11 items-center gap-2 rounded-md text-left outline-none',
            compact ? 'size-11 justify-center p-0' : '-ml-1 p-1',
          )}
        >
          <span className="bg-pressed text-foreground flex size-11 shrink-0 items-center justify-center rounded-full text-xs font-medium">
            {initial}
          </span>
          {compact ? null : (
            <span className="min-w-0 truncate">{who.split('@')[0]}</span>
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side={side} align="start" className="min-w-56">
        <DropdownMenuLabel className="truncate">
          {org?.name ?? 'Account'}
          <span className="text-muted-foreground block truncate text-xs font-normal">
            {who}
          </span>
        </DropdownMenuLabel>
        {orgs.length > 1 ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="text-muted-foreground text-xs font-normal">
              Organizations
            </DropdownMenuLabel>
            {orgs.map((item) => (
              <DropdownMenuItem
                key={item.id}
                className="min-h-11"
                disabled={switching}
                onClick={() => {
                  if (item.isActive || switching) return
                  setSwitching(true)
                  void switchOrg(item.id).finally(() => setSwitching(false))
                }}
              >
                <Check
                  className={cn(
                    'size-4 shrink-0',
                    item.isActive ? 'opacity-100' : 'opacity-0',
                  )}
                  aria-hidden
                />
                <span className="truncate">{item.name}</span>
                {item.isPersonal ? (
                  <span className="text-muted-foreground ml-auto text-xs">
                    personal
                  </span>
                ) : null}
              </DropdownMenuItem>
            ))}
          </>
        ) : null}
        <DropdownMenuSeparator />
        {computer ? (
          <>
            <DropdownMenuItem
              className="min-h-11"
              onClick={go('/computer/work')}
            >
              <SquareKanban className="size-4 opacity-60" aria-hidden />
              Work
            </DropdownMenuItem>
            <DropdownMenuItem
              className="min-h-11"
              onClick={go('/computer/status')}
            >
              <Computer className="size-4 opacity-60" aria-hidden />
              Computer
            </DropdownMenuItem>
          </>
        ) : null}
        <DropdownMenuItem className="min-h-11" onClick={go('/automations')}>
          <CalendarClock className="size-4 opacity-60" aria-hidden />
          Automations
        </DropdownMenuItem>
        {computer ? (
          <DropdownMenuItem
            className="min-h-11"
            onClick={go('/computer/secrets')}
          >
            <LockKeyhole className="size-4 opacity-60" aria-hidden />
            Secrets
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem
          className="min-h-11"
          onClick={go('/managed-agents/connections')}
        >
          <Plug className="size-4 opacity-60" aria-hidden />
          Connections
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem className="min-h-11" onClick={go('/settings')}>
          <Settings className="size-4 opacity-60" aria-hidden />
          Settings & members
        </DropdownMenuItem>
        <DropdownMenuItem className="min-h-11" onClick={go('/api-keys')}>
          <KeyRound className="size-4 opacity-60" aria-hidden />
          API keys
        </DropdownMenuItem>
        {!SELFHOST && (
          <DropdownMenuItem className="min-h-11" onClick={go('/billing')}>
            <CreditCard className="size-4 opacity-60" aria-hidden />
            Billing
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          className="min-h-11"
          onSelect={(event) => {
            event.preventDefault()
            setDark(!dark)
          }}
        >
          {dark ? (
            <Sun className="size-4 opacity-60" aria-hidden />
          ) : (
            <Moon className="size-4 opacity-60" aria-hidden />
          )}
          {dark ? 'Light theme' : 'Dark theme'}
        </DropdownMenuItem>
        {user?.capabilities?.signOut !== false && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="min-h-11"
              onClick={() => void logout()}
            >
              <LogOut className="size-4 opacity-60" aria-hidden />
              Sign out
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
