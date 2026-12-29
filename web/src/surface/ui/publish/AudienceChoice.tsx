import { useId, useState } from 'react'
import { SearchField } from '@/components/search-field'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Button } from '@/components/ui/button'
import { TickRow } from '@/components/tick-row'
import { useSurface } from '../../hooks'
import { I } from '../icons'
import { useMembers } from './people'
import type { Who } from './publish-form'

const ROW =
  'phone:min-h-12 hover:bg-hover flex min-h-9 items-center gap-3 rounded-md px-2 py-1 [&_svg]:size-3.5'
// Fewer than these are seen at a glance.
const FIND_FROM = 8

/** Who can talk to a bot: everyone in the organization, or the members named. Its owner always can. */
export function AudienceChoice({
  who,
  onChange,
}: {
  who: Who
  onChange: (who: Who) => void
}) {
  const id = useId()
  const { me } = useSurface()
  const { people, unread, again } = useMembers()
  const [find, setFind] = useState('')
  const others = people?.members.filter((m) => m.id !== me) ?? []
  const words = find.trim().toLowerCase()
  const shown = others.filter((m) => m.name.toLowerCase().includes(words))
  const name = (member: string, on: boolean) => {
    const named = new Set(who.named)
    if (on) named.add(member)
    else named.delete(member)
    onChange({ ...who, named })
  }
  return (
    <>
      <RadioGroup
        aria-label="Who can talk to it"
        value={who.everyone ? 'everyone' : 'named'}
        onValueChange={(v) => onChange({ ...who, everyone: v === 'everyone' })}
        className="gap-0"
      >
        <label htmlFor={`${id}-everyone`} className={ROW}>
          <RadioGroupItem id={`${id}-everyone`} value="everyone" />
          <span className="text-muted-foreground">{I.org}</span>
          <span className="text-sm">
            Everyone at {people?.org ?? 'your organization'}
          </span>
          {people ? (
            <span className="text-muted-foreground text-xs">
              {people.members.length === 1
                ? 'Only you so far'
                : `${people.members.length} people`}
            </span>
          ) : null}
        </label>
        {others.length || !who.everyone ? (
          <label htmlFor={`${id}-named`} className={ROW}>
            <RadioGroupItem id={`${id}-named`} value="named" />
            <span className="text-muted-foreground">{I.people}</span>
            <span className="text-sm">Only people I name</span>
            {!who.everyone && who.named.size ? (
              <span className="text-muted-foreground text-xs">
                {who.named.size} named
              </span>
            ) : null}
          </label>
        ) : null}
      </RadioGroup>
      {unread ? (
        <p role="status" className="text-muted-foreground px-2 py-1 text-xs">
          Your organization’s members could not be read, so nobody can be named
          now.{' '}
          <Button variant="link" size="xs" onClick={again}>
            Try again
          </Button>
        </p>
      ) : null}
      {who.everyone || !people ? null : (
        <div className="phone:pl-2 pl-7">
          {others.length >= FIND_FROM ? (
            <SearchField
              className="mx-2 my-1"
              label="Find someone"
              value={find}
              onChange={setFind}
            />
          ) : null}
          <div className="max-h-60 overflow-y-auto">
            {shown.map((m) => (
              <TickRow
                key={m.id}
                checked={who.named.has(m.id)}
                onChange={(on) => name(m.id, on)}
                title={m.name}
              />
            ))}
            {shown.length ? null : (
              <p className="text-muted-foreground px-2 py-1.5 text-xs">
                {words
                  ? `Nobody by that name is in ${people.org}.`
                  : `Nobody else is in ${people.org} yet.`}
              </p>
            )}
          </div>
        </div>
      )}
    </>
  )
}
