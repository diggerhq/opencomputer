import { useId, useState } from 'react'
import { SearchField } from '@/components/search-field'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { TickRow } from '@/components/tick-row'
import { useSurface } from '../../hooks'
import { audienceLine } from './bot-words'
import { useMembers } from './people'
import type { Who } from './publish-form'
import { RowsLoading } from './RowsLoading'
import { Step, Trouble } from './Trouble'

const ROW =
  'phone:min-h-12 hover:bg-hover flex min-h-9 items-center gap-3 rounded-md px-2 py-1 text-sm'
// Fewer than these are seen at a glance.
const FIND_FROM = 8

/** Who can talk to a bot: everyone in the organization, or the members chosen. Its owner always can. */
export function AudienceChoice({
  who,
  onChange,
}: {
  who: Who
  onChange: (who: Who) => void
}) {
  const id = useId()
  const { me, host } = useSurface()
  const { people, unread, again } = useMembers()
  const [find, setFind] = useState('')
  const others = people?.members.filter((m) => m.id !== me) ?? []
  const words = find.trim().toLowerCase()
  const shown = others.filter((m) => m.name.toLowerCase().includes(words))
  const alone = people && !others.length
  const choose = (member: string, on: boolean) => {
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
          <span className="min-w-0 truncate">
            {audienceLine('org', null, host.orgName)}
          </span>
        </label>
        {alone && who.everyone ? null : (
          <label htmlFor={`${id}-named`} className={ROW}>
            <RadioGroupItem id={`${id}-named`} value="named" />
            <span className="flex-1">Choose people</span>
            {!who.everyone && who.named.size ? (
              <span className="text-muted-foreground text-xs tabular-nums">
                {who.named.size} chosen
              </span>
            ) : null}
          </label>
        )}
      </RadioGroup>
      {who.everyone ? null : (
        <div className="pl-7">
          {unread ? (
            <div role="alert" className="px-2 py-1.5 text-sm">
              <Trouble steps={<Step onClick={again}>Try again</Step>}>
                The members could not be read.
              </Trouble>
            </div>
          ) : !people ? (
            <RowsLoading />
          ) : (
            <>
              {others.length >= FIND_FROM ? (
                <SearchField
                  className="mx-2 mt-1 mb-2"
                  label="Find someone"
                  value={find}
                  onChange={setFind}
                />
              ) : null}
              <div className="wide:max-h-60 wide:overflow-y-auto">
                {shown.map((m) => (
                  <TickRow
                    key={m.id}
                    checked={who.named.has(m.id)}
                    onChange={(on) => choose(m.id, on)}
                    title={<span className="min-w-0 truncate">{m.name}</span>}
                  />
                ))}
                {shown.length ? null : (
                  <p className="text-muted-foreground px-2 py-1.5 text-sm">
                    {alone
                      ? 'Nobody else is here yet.'
                      : 'Nobody by that name.'}
                  </p>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </>
  )
}
