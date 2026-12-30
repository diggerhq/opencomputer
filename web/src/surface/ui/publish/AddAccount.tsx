import { useState } from 'react'
import { Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { I } from '../icons'
import { keyOf, type Entry } from './publish-form'
import { useAccounts } from './use-accounts'

/** Gives a bot an account it has not used. `have`: the entries it has, by key. `small`: a plus on a section's label. */
export function AddAccount({
  bot,
  have,
  onAdd,
  small = false,
}: {
  bot: string
  have: ReadonlySet<string>
  onAdd: (entry: Entry) => void
  small?: boolean
}) {
  const [open, setOpen] = useState(false)
  const accounts = useAccounts(bot, open)
  const left = accounts.data?.filter((a) => !have.has(keyOf(a))) ?? []
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        {small ? (
          <Button
            variant="ghost"
            size="icon-xs"
            tone="faint"
            aria-label="Add something it can use"
          >
            {I.plus}
          </Button>
        ) : (
          <Button size="sm" variant="ghost">
            <Plus /> Add something else
          </Button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={small ? 'end' : 'start'}
        className="max-w-80 min-w-56"
      >
        {left.map((a) => (
          <DropdownMenuItem key={keyOf(a)} onSelect={() => onAdd(a)}>
            {I.connection}
            <span className="min-w-0 truncate">{a.label}</span>
          </DropdownMenuItem>
        ))}
        {left.length ? null : (
          <p
            role="status"
            className="text-muted-foreground px-2 py-1.5 text-xs text-pretty"
          >
            {accounts.isError
              ? 'Your accounts could not be read. Close this and try again.'
              : accounts.data
                ? 'No other account of yours to add. Connect one on Connections first.'
                : 'Reading your accounts…'}
          </p>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
