import { useEffect, useState } from 'react'
import { ArrowUpRight } from 'lucide-react'
import { SettingsAction, SettingsRow } from '@/components/settings'
import { Button } from '@/components/ui/button'
import { useSurface } from '../../hooks'
import { MenuButton, type MenuItem } from '../MenuButton'
import { useConfirm } from '../use-confirm'
import { AddToSlack } from './AddToSlack'
import { Said, Value, ValueSkeleton } from './BotPage'
import { Waits } from './BotSwitch'
import { slackLine, slackWaits, type SlackStep } from './bot-words'
import { dropSlackReturn, SLACK_APPS, slackReturn } from './slack-words'
import { useBotSlack } from './use-bot-slack'

/** A published bot's own Slack app: where it stands, and the one next step. */
export function SlackRow({
  bot,
  name,
  org,
  open,
  owner = false,
  admin = false,
}: {
  bot: string
  name: string
  /** The organization's name, once read. */
  org: string | undefined
  /** It still answers. */
  open: boolean
  /** Its owner puts it in Slack; they and an organization admin take it out. */
  owner?: boolean
  admin?: boolean
}) {
  const surface = useSurface()
  const app = useBotSlack(bot)
  const { slack } = app
  const [confirm, dialog] = useConfirm()
  const [adding, setAdding] = useState(false)
  const [told, setTold] = useState<{ gone: boolean; said: string } | null>(null)
  // Slack's Allow page sends its reader back here. The link did nothing when it was used or too old.
  const [back, setBack] = useState(slackReturn)
  useEffect(dropSlackReturn, [])
  // The dialog has done its part, or can do no more.
  if (adding && (slack?.state === 'active' || slack?.state === 'unknown'))
    setAdding(false)

  // To one who can do nothing about it, only an app that is there.
  if (!owner && slack?.state !== 'active') return null
  // Nothing was ever added, and nothing can be.
  if (!open && slack?.state === 'none') return null
  if (!slack)
    return (
      <SettingsRow
        label="In Slack"
        action={
          app.read ? (
            <SettingsAction onClick={() => void app.again()}>
              Try again
            </SettingsAction>
          ) : null
        }
      >
        {app.read ? 'Could not be read' : <ValueSkeleton />}
      </SettingsRow>
    )

  const { installUrl: link } = slack
  const { connections } = surface.host
  const whose = slack.team?.name ?? org
  const where = whose ? `${whose}’s Slack` : 'your Slack'
  const line = slackLine(app.making ? { state: 'creating' } : slack, {
    org,
    open,
  })
  const start = () => {
    app.forget()
    setTold(null)
    setAdding(true)
  }
  const remove = async (then?: () => void) => {
    setTold(null)
    const { gone, said } = await app.remove()
    if (said) setTold({ gone, said })
    if (gone) then?.()
  }
  const allow = () => {
    if (!link) return
    setTold(null)
    setBack(null)
    app.allow(link)
  }

  const takeOut = () =>
    confirm({
      title: `Remove ${name} from Slack?`,
      description: `It stops answering in ${where} at once. Its Slack chats stay readable here.`,
      confirmLabel: 'Remove',
      destructive: true,
      onConfirm: () => void remove(),
    })
  // The app that was made stays in its owner's list at Slack, and counts there.
  const startAgain = () =>
    confirm({
      title: 'Remove this app and start again?',
      description: `We forget the app that was made. It stays in your list at api.slack.com/apps: delete it there, so there aren’t two. To add ${name} after that you paste a new token.`,
      confirmLabel: 'Remove it',
      onConfirm: () => void remove(),
    })
  const afterSilence = () =>
    confirm({
      title: 'Make the app again?',
      description: `Slack may have made one we never got the keys to. If “${name}” is in your list at api.slack.com/apps, delete it there first, so there aren’t two.`,
      confirmLabel: 'Start again',
      onConfirm: () => void remove(start),
    })

  const steps: Record<
    SlackStep,
    { label: string; run?: () => void; away?: boolean; waits?: boolean }
  > = {
    add: { label: 'Add to Slack', run: start },
    connect: {
      label: 'Connect Slack',
      run: connections ? () => surface.openExternal(connections) : undefined,
      away: true,
    },
    allow: {
      label: whose ? `Allow in ${whose}` : 'Allow in Slack',
      run: link ? allow : undefined,
      away: true,
      waits: true,
    },
    // Slack says nothing of an approval: its Allow page does.
    check: { label: 'Check again', run: link ? allow : undefined, away: true },
    reread: { label: 'Check again', run: () => void app.again() },
    open: {
      label: 'Open',
      run: () => slack.app?.url && surface.openExternal(slack.app.url),
      away: true,
    },
    again: { label: 'Try again', run: start },
    readd: { label: 'Add it again', run: allow, away: true },
  }
  const step = line.step && open ? steps[line.step] : null
  const items: MenuItem[] =
    slack.state === 'active' && (owner || admin)
      ? [{ label: 'Remove from Slack…', danger: true, onSelect: takeOut }]
      : slack.state === 'awaiting_consent'
        ? [{ label: 'Remove and start again…', onSelect: startAgain }]
        : slack.state === 'awaiting_approval'
          ? [{ label: 'Cancel the request…', onSelect: startAgain }]
          : slack.state === 'unknown'
            ? [
                {
                  label: 'Open my Slack apps',
                  onSelect: () => surface.openExternal(SLACK_APPS),
                },
                { label: 'Start again…', onSelect: afterSilence },
              ]
            : []
  const Act = step?.waits ? Button : SettingsAction
  const spent = back?.reason === 'invalid_state' && !!link

  return (
    <>
      <SettingsRow
        label="In Slack"
        action={
          <>
            {step?.run ? (
              <Act
                size="sm"
                variant={step.waits ? 'outline' : 'ghost'}
                className="max-w-44"
                onClick={step.run}
              >
                <span className="truncate">{step.label}</span>
                {step.away ? <ArrowUpRight aria-hidden /> : null}
              </Act>
            ) : null}
            {items.length ? (
              <MenuButton
                label="More about its Slack app"
                className="-mr-1"
                items={() => items}
              />
            ) : null}
          </>
        }
      >
        <Value
          lead={open && slackWaits(slack) && !app.making ? <Waits /> : null}
          under={
            spent
              ? 'That link was used already, or was over an hour old.'
              : line.why
          }
        >
          {line.value}
        </Value>
        {dialog}
        {adding ? (
          <AddToSlack
            name={name}
            org={{ name: whose ?? 'your workspace', slack: where }}
            app={app}
            onClose={() => setAdding(false)}
          />
        ) : null}
      </SettingsRow>
      {told ? <Said failed={!told.gone}>{told.said}</Said> : null}
    </>
  )
}
