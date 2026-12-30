import type { BotCard } from '@opencomputer/sdk/computer'
import { ArrowUpRight } from 'lucide-react'
import {
  SettingsAction,
  SettingsRow,
  SettingsSection,
} from '@/components/settings'
import { useSurface } from '../../hooks'
import { BotPage, Value } from './BotPage'
import { InTheApp, Named, Rights } from './BotSettings'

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
  const surface = useSurface()
  const slack = card.endedAt ? null : card.slack
  return (
    <BotPage name={name} summary={card.summary} maker={maker}>
      <SettingsSection title="Where to talk to it" description={card.notice}>
        <InTheApp bot={card.id} />
        {/* Where it is in Slack is all the card says of it; the rest is its owner's. */}
        {slack ? (
          <SettingsRow
            label="In Slack"
            action={
              <SettingsAction onClick={() => surface.openExternal(slack.url)}>
                Open
                <ArrowUpRight aria-hidden />
              </SettingsAction>
            }
          >
            <Value>{`In ${slack.team.name}’s Slack`}</Value>
          </SettingsRow>
        ) : null}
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
