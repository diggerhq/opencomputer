import type { BotCard } from '@opencomputer/sdk/computer'
import { SettingsRow, SettingsSection } from '@/components/settings'
import { BotPage } from './BotPage'
import { InTheApp, Named, Rights } from './BotSettings'
import { usePeople } from './people'
import { SlackRow } from './SlackRow'

/** A bot's About, to those who talk to it: what its Settings say, to read (design 033 4.3). */
export function BotAbout({
  card,
  name,
  maker,
}: {
  card: BotCard
  name: string
  maker: string
}) {
  const people = usePeople()
  const open = !card.endedAt && card.state === 'published'
  return (
    <BotPage
      name={name}
      summary={card.summary}
      maker={maker}
    >
      <SettingsSection title="Where to talk to it" description={card.notice}>
        <InTheApp bot={card.id} />
        <SlackRow
          bot={card.id}
          name={name}
          org={people?.org}
          open={open}
          admin={people?.admin}
        />
      </SettingsSection>
      {card.canUse.length ? (
        <SettingsSection title="What it can use">
          {card.canUse.map((u) => (
            <SettingsRow
              key={`${u.kind}:${u.label}`}
              action={
                u.kind === 'repository' && u.available ? (
                  <Rights rights={u.rights} />
                ) : null
              }
            >
              <Named
                kind={u.kind}
                under={u.available ? undefined : 'Out of its reach now'}
              >
                {u.label}
              </Named>
            </SettingsRow>
          ))}
        </SettingsSection>
      ) : null}
    </BotPage>
  )
}
