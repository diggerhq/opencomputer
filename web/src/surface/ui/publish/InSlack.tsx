import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowUpRight, TriangleAlert } from 'lucide-react'
import type { BotSlack } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { SlackMark } from '@/components/slack-mark'
import { useS, useSurface } from '../../hooks'
import { useIsPhone } from '../../phone/context'
import { Section } from '../SideSection'
import { useConfirm } from '../use-confirm'
import { AddToSlack } from './AddToSlack'
import { BotLine, Note } from './BotLine'
import {
  dropSlackReturn,
  failedTitle,
  SLACK_APPS,
  slackReturn,
  YOURS_IN_SLACK,
} from './slack-words'
import { useBotSlack } from './use-bot-slack'

const MARK = <SlackMark className="size-3.5" />
const PENDING = <TriangleAlert className="text-status-pending size-3.5" />
const FAILED = <TriangleAlert className="text-destructive size-3.5" />

interface Reader {
  bot: string
  name: string
  /** The organization's name, once read. */
  org: string | undefined
  /** It still answers. */
  open: boolean
  /** Its owner puts it in Slack; they and an organization admin take it out. */
  owner?: boolean
  admin?: boolean
}

/** A published bot's own Slack app: where it stands, and the one next step. */
export function InSlack({
  bot,
  name,
  org,
  open,
  owner = false,
  admin = false,
}: Reader) {
  const surface = useSurface()
  const app = useBotSlack(bot)
  const { slack } = app
  const [confirm, dialog] = useConfirm()
  const [adding, setAdding] = useState(false)
  const [notice, setNotice] = useState<{ gone: boolean; said: string } | null>(
    null,
  )
  const { place, spent, forget } = useSlackReturn(app.read)
  // The dialog has done its part, or can do no more.
  if (adding && (slack?.state === 'active' || slack?.state === 'unknown'))
    setAdding(false)

  if (!app.read) return null
  // To one who can do nothing about it, only an app that is there.
  if (!owner && slack?.state !== 'active') return null
  // Nothing was ever added, and nothing can be.
  if (!open && slack?.state === 'none') return null

  // A bot goes to the organization's own workspace, so there has to be one.
  const connectFirst =
    !!slack &&
    !slack.team &&
    (slack.state === 'none' || slack.state === 'failed')
  const { connections } = surface.host
  const whose = slack?.team?.name ?? org
  const where = whose ? `${whose}’s Slack` : 'your Slack'
  const start = () => {
    app.forget()
    setNotice(null)
    setAdding(true)
  }
  const remove = async (then?: () => void) => {
    setNotice(null)
    const { gone, said } = await app.remove()
    if (said) setNotice({ gone, said })
    if (gone) then?.()
  }
  const allow = (url: string) => {
    setNotice(null)
    forget()
    app.allow(url)
  }

  const takeOut = () =>
    confirm({
      title: `Take ${name} out of Slack?`,
      description: `It stops answering in ${where} at once. Its Slack chats stay readable here.`,
      confirmLabel: 'Take it out',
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
  const isThere = () =>
    confirm({
      title: 'Delete it in Slack first',
      description: `We never got the keys to that app, so ${name} can’t use it. Delete it at api.slack.com/apps, then make a new one here.`,
      confirmLabel: 'I’ve deleted it',
      onConfirm: () => void remove(start),
    })

  return (
    <div ref={place}>
      {dialog}
      {adding ? (
        <AddToSlack
          name={name}
          org={{ name: whose ?? 'your workspace', slack: where }}
          app={app}
          onClose={() => setAdding(false)}
        />
      ) : null}
      <Section title="In Slack">
        {slack ? (
          <State
            slack={app.making ? { state: 'creating' } : slack}
            {...{ name, where, open, owner, connectFirst }}
            mayRemove={owner || admin}
            act={{
              start,
              allow,
              takeOut,
              startAgain,
              isThere,
              isNot: () => void remove(start),
              see: (url) => surface.openExternal(url),
            }}
          />
        ) : (
          <Note>
            Whether it is in Slack could not be read.{' '}
            <Button variant="link" size="xs" onClick={() => void app.again()}>
              Try again
            </Button>
          </Note>
        )}
        {open && owner && connectFirst && !app.making ? (
          <>
            <Note>
              {org ? `${org}’s Slack` : 'Your organization’s Slack'} isn’t
              connected to OpenComputer. Connect it first, then add {name} here.
            </Note>
            {connections ? (
              <Acts>
                <Button
                  size="sm"
                  phone="act"
                  variant="outline"
                  onClick={() => surface.openExternal(connections)}
                >
                  {MARK} Connect Slack <ArrowUpRight />
                </Button>
              </Acts>
            ) : null}
          </>
        ) : null}
        {spent && slack?.installUrl ? (
          <Note alert>
            That link was used already, or was over an hour old. Press Allow in
            Slack for a new one.
          </Note>
        ) : null}
        {notice ? <Note alert={!notice.gone}>{notice.said}</Note> : null}
      </Section>
    </div>
  )
}

interface Act {
  start: () => void
  allow: (url: string) => void
  takeOut: () => void
  startAgain: () => void
  isThere: () => void
  isNot: () => void
  see: (url: string) => void
}

function State({
  slack,
  name,
  where,
  open,
  owner,
  connectFirst,
  mayRemove,
  act,
}: {
  slack: BotSlack
  name: string
  where: string
  open: boolean
  owner: boolean
  /** The organization has no Slack here, so nothing can be added. */
  connectFirst: boolean
  mayRemove: boolean
  act: Act
}) {
  const { installUrl: link, failure } = slack
  const allow = link ? (
    <Button size="sm" phone="act" onClick={() => act.allow(link)}>
      Allow in Slack <ArrowUpRight />
    </Button>
  ) : null
  switch (slack.state) {
    case 'none':
      return connectFirst ? null : (
        <Acts>
          <Button size="sm" phone="act" variant="outline" onClick={act.start}>
            {MARK} Add to Slack
          </Button>
        </Acts>
      )
    case 'creating':
      return (
        <BotLine
          icon={<Spinner className="size-3.5" />}
          title="Making its Slack app…"
        >
          A few seconds
        </BotLine>
      )
    case 'awaiting_consent':
      return (
        <>
          <BotLine icon={MARK} title="One click left">
            {failure?.message ?? `The app is made. Allow it in ${where}.`}
          </BotLine>
          <Acts>
            {allow}
            <Button
              size="sm"
              phone="act"
              variant="ghost"
              onClick={act.startAgain}
            >
              Remove and start again
            </Button>
          </Acts>
        </>
      )
    case 'awaiting_approval':
      return (
        <>
          <BotLine icon={MARK} title="Waiting for your Slack admin">
            An admin of {where} has to approve {name}. When they have, come back
            and press Allow again.
          </BotLine>
          <Acts>
            {allow}
            <Button
              size="sm"
              phone="act"
              variant="ghost"
              onClick={act.startAgain}
            >
              Cancel the request
            </Button>
          </Acts>
        </>
      )
    case 'active': {
      const url = slack.app?.url
      return (
        <>
          <BotLine icon={MARK} title={`@${slack.app?.name ?? name}`}>
            {open
              ? `In ${where}. Message it, or mention it in a public channel.`
              : `Still in ${where}, where it no longer answers.`}
          </BotLine>
          <Acts>
            {open && url ? (
              <Button
                size="sm"
                phone="act"
                variant="ghost"
                onClick={() => act.see(url)}
              >
                Open in Slack <ArrowUpRight />
              </Button>
            ) : null}
            {mayRemove ? (
              <Button
                size="sm"
                phone="act"
                variant="ghost"
                onClick={act.takeOut}
              >
                Remove
              </Button>
            ) : null}
          </Acts>
          {owner ? <Note>{YOURS_IN_SLACK}</Note> : null}
        </>
      )
    }
    case 'unknown':
      return (
        <>
          <BotLine icon={PENDING} title="We didn’t hear back from Slack">
            The app may have been made anyway. Check your Slack apps for “{name}
            ” before trying again, so there aren’t two.
          </BotLine>
          <Acts>
            <Button
              size="sm"
              phone="act"
              variant="outline"
              onClick={() => act.see(SLACK_APPS)}
            >
              Check my Slack apps <ArrowUpRight />
            </Button>
            <Button size="sm" phone="act" variant="ghost" onClick={act.isThere}>
              It’s there
            </Button>
            <Button size="sm" phone="act" variant="ghost" onClick={act.isNot}>
              It isn’t
            </Button>
          </Acts>
        </>
      )
    case 'failed': {
      const removed = failure?.code === 'removed_from_slack'
      return (
        <>
          <BotLine
            icon={removed ? MARK : FAILED}
            title={failedTitle(failure?.code)}
          >
            {failure?.message}
          </BotLine>
          {open && owner && !connectFirst ? (
            <Acts>
              {removed && link ? (
                <Button
                  size="sm"
                  phone="act"
                  variant="outline"
                  onClick={() => act.allow(link)}
                >
                  {MARK} Add it again
                </Button>
              ) : (
                <Button
                  size="sm"
                  phone="act"
                  variant="outline"
                  onClick={act.start}
                >
                  Try again
                </Button>
              )}
            </Acts>
          ) : null}
        </>
      )
    }
  }
}

const Acts = ({ children }: { children: ReactNode }) => (
  <div className="phone:gap-y-3 flex flex-wrap gap-1.5 px-2 pt-1 pb-0.5">
    {children}
  </div>
)

/**
 * Slack's Allow page sends its reader back to the bot's page: the section that says how it went is brought in sight,
 * once. `spent`: the link did nothing, as it was used or too old.
 */
function useSlackReturn(read: boolean) {
  const surface = useSurface()
  const phone = useIsPhone()
  const hidden = useS((s) => s.sideHidden)
  const place = useRef<HTMLDivElement>(null)
  const [back, setBack] = useState(slackReturn)
  const shown = useRef(false)
  useEffect(() => {
    if (!back || !read || shown.current) return
    shown.current = true
    dropSlackReturn()
    if (phone) surface.openPane('side')
    else if (hidden) surface.toggleSide()
    place.current?.scrollIntoView({ block: 'nearest' })
  }, [back, read, phone, hidden, surface])
  return {
    place,
    spent: back?.reason === 'invalid_state',
    forget: () => setBack(null),
  }
}
