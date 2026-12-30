import type { BotCard } from '@opencomputer/sdk/computer'
import { SettingsRow, SettingsSection } from '@/components/settings'
import { BotPage } from './BotPage'
import { InTheApp, Named } from './BotSettings'
import { usePeople } from './people'
import { rightsLine } from './publish-form'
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
      summary={
        <>
          {card.summary ? <span className="block">{card.summary}</span> : null}
          <span className="block">by {maker}</span>
        </>
      }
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
                  <span className="text-muted-foreground text-meta">
                    {rightsLine(u.rights)}
                  </span>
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
