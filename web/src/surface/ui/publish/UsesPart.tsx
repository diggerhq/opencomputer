import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { SearchField } from '@/components/search-field'
import { TickRow } from '@/components/tick-row'
import type { Used } from '../bot-uses'
import { iconOf } from './grant-icon'
import { inOrder, keyOf, type Entry } from './publish-form'
import { RightsChoice } from './RightsChoice'
import { RowsLoading } from './RowsLoading'
import { WriteWarning } from './WriteWarning'

// More than these are folded, with a field to find in them once they are not.
const FEW = 8

/** What the new bot may use: what the private one has used and what was added, each ticked or not. */
export function UsesPart({
  used,
  added,
  unread,
  reading,
  ticked,
  onTick,
  writes,
  onWrite,
}: {
  used: Used[]
  added: Entry[]
  /** Reads again what could not be read; null when all that was asked for is here. */
  unread: (() => void) | null
  reading: boolean
  ticked: (e: Entry | Used) => boolean
  onTick: (e: Entry, on: boolean) => void
  /** The repositories it may write to, by key. */
  writes: ReadonlySet<string>
  onWrite: (e: Entry, on: boolean) => void
}) {
  const [find, setFind] = useState('')
  const [all, setAll] = useState(false)
  if (reading) return <RowsLoading />

  const entries: Entry[] = [...added, ...inOrder(used)]
  const words = find.trim().toLowerCase()
  const many = entries.length > FEW
  // What is ticked is never behind a line.
  const shown = entries.filter((e, i) =>
    words
      ? e.label.toLowerCase().includes(words)
      : all || !many || i < FEW || ticked(e),
  )
  const left = entries.length - shown.length

  return (
    <>
      {many && all ? (
        <SearchField
          className="mx-2 mb-2"
          label="Find what it has used"
          value={find}
          onChange={setFind}
        />
      ) : null}
      {shown.map((e) => {
        const key = keyOf(e)
        const on = ticked(e)
        return (
          <TickRow
            key={key}
            checked={on}
            onChange={(next) => onTick(e, next)}
            icon={iconOf(e.kind)}
            title={<span className="min-w-0 truncate">{e.label}</span>}
            end={
              !on ? null : e.kind === 'repository' ? (
                <RightsChoice
                  repository={e.label}
                  rights={writes.has(key) ? 'write' : 'read'}
                  onChange={(rights) => onWrite(e, rights === 'write')}
                />
              ) : (
                'Acts as you'
              )
            }
          />
        )
      })}
      {words && !shown.length ? (
        <p className="text-muted-foreground px-2 py-1.5 text-sm">
          Nothing by that name.
        </p>
      ) : null}
      {left && !words ? (
        <Button
          size="sm"
          variant="ghost"
          phone="act"
          className="phone:ml-2"
          onClick={() => setAll(true)}
        >
          Show {left} more
        </Button>
      ) : null}
      {entries.some((e) => ticked(e) && writes.has(keyOf(e))) ? (
        <p
          role="status"
          className="text-status-pending mt-1 px-2 text-xs text-pretty"
        >
          <WriteWarning />
        </p>
      ) : null}
      {unread ? (
        <p role="alert" className="px-2 py-1.5 text-sm">
          What it has used could not be read.{' '}
          <Button variant="link" size="xs" onClick={unread}>
            Try again
          </Button>
        </p>
      ) : entries.length ? null : (
        <p className="text-muted-foreground px-2 py-1.5 text-sm">
          Nothing yet. It will ask you.
        </p>
      )}
    </>
  )
}
