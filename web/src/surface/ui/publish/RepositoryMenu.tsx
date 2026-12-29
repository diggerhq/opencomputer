import { Ellipsis } from 'lucide-react'
import type { BotGrant } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useIsPhone } from '../../phone/context'

/** What its owner can change about a repository a published bot has. */
export function RepositoryMenu({
  grant,
  onWrite,
  onRead,
  onTakeOff,
}: {
  grant: BotGrant
  onWrite: () => void
  onRead: () => void
  onTakeOff: () => void
}) {
  const phone = useIsPhone()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size={phone ? 'icon-touch' : 'icon-xs'}
          tone="faint"
          aria-label={`Change ${grant.label}`}
          className="phone:-my-1 phone:-mr-2 wide:opacity-0 group-hover/line:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
        >
          <Ellipsis />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {grant.rights === 'write' ? (
          <DropdownMenuItem onSelect={onRead}>
            Only let it read
          </DropdownMenuItem>
        ) : grant.available ? (
          <DropdownMenuItem onSelect={onWrite}>Let it write…</DropdownMenuItem>
        ) : null}
        <DropdownMenuItem variant="destructive" onSelect={onTakeOff}>
          Take it off…
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
