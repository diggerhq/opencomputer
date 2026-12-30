import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { BotCard } from '@opencomputer/sdk/computer'
import { ArrowUpRight } from 'lucide-react'
import {
  SettingsAction,
  SettingsRow,
  SettingsSection,
} from '@/components/settings'
import { useSurface } from '../../hooks'
import { MenuButton } from '../MenuButton'
import { useConfirm } from '../use-confirm'
import { BotPage, Said, Value } from './BotPage'
import { InTheApp, Named, Rights } from './BotSettings'
import { usePeople } from './people'
import { askTakeOut, notTakenOut } from './slack-words'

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
  return (
    <BotPage name={name} summary={card.summary} maker={maker}>
      <SettingsSection title="Where to talk to it" description={card.notice}>
        <InTheApp bot={card.id} />
        <InSlack card={card} name={name} />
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

/** Where it is in Slack is all the card says of it; the rest is its owner's. An admin can take it out. */
function InSlack({ card, name }: { card: BotCard; name: string }) {
  const surface = useSurface()
  const client = useQueryClient()
  const slack = card.endedAt ? null : card.slack
  const admin = usePeople(!!slack)?.admin
  const [confirm, dialog] = useConfirm()
  const [told, setTold] = useState<{ gone: boolean; said: string } | null>(null)

  const remove = async () => {
    setTold(null)
    const key = ['surface', 'bot-card', card.id]
    try {
      const left = await surface.bots.slack.remove(card.id)
      // A read that began before the write would put back what was.
      await client.cancelQueries({ queryKey: key })
      client.setQueryData<BotCard | null>(
        key,
        (c) => c && { ...c, slack: null },
      )
      // The platform's sentence for this is to the app's owner.
      if (left)
        setTold({
          gone: true,
          said: `${name} no longer answers in Slack, but Slack didn’t let us delete its app. ${card.maker.name ?? 'Whoever made it'} can, at api.slack.com/apps.`,
        })
    } catch (e) {
      setTold({ gone: false, said: notTakenOut(e) })
      void client.invalidateQueries({ queryKey: key })
    }
    void client.invalidateQueries({ queryKey: ['surface', 'bot-cards'] })
  }

  return (
    <>
      {slack ? (
        <SettingsRow
          label="In Slack"
          action={
            <>
              <SettingsAction onClick={() => surface.openExternal(slack.url)}>
                Open
                <ArrowUpRight aria-hidden />
              </SettingsAction>
              {admin ? (
                <MenuButton
                  label="More about its Slack app"
                  className="-mr-1"
                  items={() => [
                    {
                      label: 'Remove from Slack…',
                      danger: true,
                      onSelect: () =>
                        confirm({
                          ...askTakeOut(name, `${slack.team.name}’s Slack`),
                          onConfirm: () => void remove(),
                        }),
                    },
                  ]}
                />
              ) : null}
            </>
          }
        >
          <Value>{`In ${slack.team.name}’s Slack`}</Value>
        </SettingsRow>
      ) : null}
      {dialog}
      {/* Read again without it, there is no doubt left to tell. */}
      {told && (told.gone || slack) ? (
        <Said failed={!told.gone}>{told.said}</Said>
      ) : null}
    </>
  )
}
