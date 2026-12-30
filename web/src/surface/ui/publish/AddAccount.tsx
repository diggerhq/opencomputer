import { useState } from 'react'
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

/** Gives a bot an account it has not used. `have`: the entries it has, by key. */
export function AddAccount({
  bot,
  have,
  onAdd,
}: {
  bot: string
  have: ReadonlySet<string>
  onAdd: (entry: Entry) => void
}) {
  const [open, setOpen] = useState(false)
  const accounts = useAccounts(bot, open)
  const left = accounts.data?.filter((a) => !have.has(keyOf(a))) ?? []
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <Button size="xs" variant="ghost" phone="act" className="-mr-2">
          {I.plus} Add
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-w-80 min-w-56">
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
                ? 'No other account to add. Connect one on Connections.'
                : 'Reading your accounts…'}
          </p>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
