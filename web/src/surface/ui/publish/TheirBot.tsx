import { useState, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronLeft } from 'lucide-react'
import {
  Refused,
  type BotCard,
  type SessionRow,
} from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { listed } from '@/managed-agents/connectors/accounts'
import { useRefused, useS, useSurface, useThread } from '../../hooks'
import { useIsPhone } from '../../phone/context'
import { Foot } from '../../phone/kit'
import { goBack } from '../../phone/nav'
import { isNone, whyNot } from '../../store/bot-calls'
import { nextStep } from '../../store/next-step'
import { talkWithTheirs } from '../../store/views'
import { Composer } from '../Composer'
import { Conversation } from '../Conversation'
import { I } from '../icons'
import { LiveStatus } from '../LiveStatus'
import { COMPOSER, HD, IN } from '../pane-classes'
import { Receipts } from '../Receipts'
import { Section } from '../SideSection'
import { SidePane } from '../SidePane'
import { replyTo } from '../thread-acts'
import { Tray } from '../Tray'
import { NoBox } from './NoBox'
import { BotLine } from './BotLine'
import { InSlack } from './InSlack'
import { usePeople } from './people'
import { iconOf } from './grant-icon'
import { rightsLine, sentence } from './publish-form'

const firstOf = (name: string) => name.split(' ')[0]
const nameOf = (card: BotCard) => card.name ?? 'This bot'
const makerOf = (card: BotCard) => card.maker.name ?? 'someone who left'
const usesOf = (card: BotCard) =>
  card.canUse.map((u) =>
    u.kind === 'repository' ? `GitHub: ${u.label}` : u.label,
  )

/** What the reader's chat says of its bot, to one the bot's card is no longer given to: they keep the chat. */
const cardFrom = (chat: SessionRow, bot: string): BotCard => ({
  id: bot,
  // The chat is called by what was said in it, not by its bot.
  name: null,
  summary: null,
  state: 'published',
  maker: { id: chat.owner.id, name: chat.owner.name },
  canUse: [],
  notice: `${chat.owner.name ?? 'Its maker'} can read this chat.`,
  slack: null,
  createdAt: chat.createdAt,
  endedAt: null,
})

/**
 * A teammate's published bot, to someone it talks to (design 031 7). The feed carries no row of it: its card and
 * the reader's own conversation with it are read here. `otherwise`: there is no such bot for them.
 */
export function TheirBot({
  bot,
  sheet,
  otherwise,
}: {
  bot: string
  sheet: boolean
  otherwise: ReactNode
}) {
  const surface = useSurface()
  const card = useQuery({
    queryKey: ['surface', 'bot-card', bot],
    queryFn: async () => {
      try {
        return await surface.bots.card(bot)
      } catch (e) {
        if (isNone(e)) return null
        throw e
      }
    },
    retry: false,
  })
  const talk = useQuery({
    queryKey: ['surface', 'bot-talk', bot],
    queryFn: () => surface.talkWith(bot),
    enabled: card.data !== undefined,
    retry: false,
  })
  const chat = useS((s) => talkWithTheirs(s.rows, s.me, bot))
  const failed = card.error ?? talk.error
  if (failed)
    return (
      <div className={cn(IN, 'items-center justify-center gap-3')}>
        <p className="text-muted-foreground px-4 text-center text-sm text-pretty">
          Could not open this. {sentence(whyNot(failed))}
        </p>
        <Button
          size="sm"
          variant="outline"
          onClick={() => void (card.isError ? card.refetch() : talk.refetch())}
        >
          Try again
        </Button>
      </div>
    )
  if (!talk.data) return <div className={IN} data-pane="thread" />
  const known = card.data ?? (chat && cardFrom(chat, bot))
  if (!known) return otherwise
  return (
    <div className="flex h-full min-w-0" data-pane-row="thread">
      <Page card={known} talk={talk.data} sheet={sheet} />
      <SidePane view="sections" title="In this bot" sheet={sheet}>
        <About card={known} />
      </SidePane>
    </div>
  )
}

function Page({
  card,
  talk: { sid, closed },
  sheet,
}: {
  card: BotCard
  talk: { sid: string | null; closed: string | null }
  sheet: boolean
}) {
  const surface = useSurface()
  const phone = useIsPhone()
  const why = card.endedAt
    ? 'bot_ended'
    : card.state === 'suspended'
      ? 'bot_suspended'
      : closed
  return (
    <div
      className={cn(IN, 'flex-1')}
      data-pane="thread"
      data-highlight={sid ?? undefined}
      inert={sheet}
    >
      <header className={phone ? 'flex h-12 flex-none items-center px-1' : HD}>
        {phone ? (
          <Button
            variant="ghost"
            size="icon-touch"
            aria-label="Back"
            onClick={() => goBack(surface)}
          >
            <ChevronLeft className="size-5" />
          </Button>
        ) : null}
        <h1 className="text-reading min-w-0 truncate font-semibold select-text">
          {nameOf(card)}
        </h1>
        <span className="text-muted-foreground text-meta phone:ml-2 min-w-0 flex-1 truncate">
          by {makerOf(card)}
        </span>
        <Button
          variant="ghost"
          size={phone ? 'icon-touch' : 'icon-sm'}
          className="wide:hidden"
          aria-label={`${nameOf(card)}: what is in it`}
          onClick={() => surface.openPane('side')}
        >
          {I.pane}
        </Button>
      </header>
      {sid ? (
        <Chat key={sid} card={card} sid={sid} why={why} />
      ) : (
        <First card={card} why={why} />
      )}
    </div>
  )
}

/** Before the first message: what it is, whose, and with what. Writing makes the conversation. */
function First({ card, why }: { card: BotCard; why: string | null }) {
  const surface = useSurface()
  const client = useQueryClient()
  const [sending, setSending] = useState(false)
  const [failed, setFailed] = useState<string>()
  const uses = usesOf(card)
  const draftKey = `t:${card.id}`
  const send = async (text: string, now: boolean) => {
    if (sending) return
    setSending(true)
    setFailed(undefined)
    try {
      const sid = await surface.startTalk(card.id)
      surface.send(sid, text, { now, draftKey })
      client.setQueryData(['surface', 'bot-talk', card.id], {
        sid,
        closed: null,
      })
    } catch (e) {
      setFailed(`Not sent: ${whyNot(e)}.`)
      setSending(false)
    }
  }
  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4">
        <div className="mx-auto my-auto max-w-100 py-6 text-center">
          <p className="text-reading font-medium">{nameOf(card)}</p>
          {card.summary ? (
            <p className="text-muted-foreground mt-1 text-pretty">
              {card.summary}
            </p>
          ) : null}
          <p className="text-muted-foreground text-meta mt-3 text-pretty">
            Made by {makerOf(card)}
            {uses.length ? ` · can use ${listed(uses)}` : ''}
          </p>
        </div>
      </div>
      <Under>
        {why ? (
          <Closed card={card} why={why} />
        ) : (
          <>
            {failed ? (
              <p role="alert" className={cn('text-destructive', NOTICE)}>
                {failed}
              </p>
            ) : null}
            <Notice card={card} />
            <Box
              card={card}
              draftKey={draftKey}
              onSend={(text, e) => void send(text, e.meta)}
              noFiles
            />
          </>
        )}
      </Under>
    </>
  )
}

function Chat({
  card,
  sid,
  why,
}: {
  card: BotCard
  sid: string
  why: string | null
}) {
  const surface = useSurface()
  const thread = useThread(sid)
  const refused = useRefused(sid)
  const [turned, setTurned] = useState<string | null>(null)
  if (!thread) return null
  const { status } = thread.session
  const working = status === 'running' || status === 'starting'
  const step = why ? null : nextStep(thread, turned, refused)
  return (
    <>
      <Conversation sid={sid} />
      <Under>
        <LiveStatus sid={sid} />
        {why ? (
          <Closed card={card} why={why} />
        ) : (
          <>
            <Receipts sid={sid} />
            <Notice card={card} />
            <Box
              card={card}
              draftKey={`t:${sid}`}
              above={
                <Tray
                  key={sid}
                  thread={thread}
                  step={step}
                  onTurn={setTurned}
                />
              }
              onSend={replyTo(
                surface,
                thread,
                step?.kind === 'need' ? step.need.id : null,
              )}
              onStop={working ? () => surface.stop(sid) : undefined}
            />
          </>
        )}
      </Under>
    </>
  )
}

function Under({ children }: { children: ReactNode }) {
  return useIsPhone() ? <Foot>{children}</Foot> : children
}

function Box({
  card,
  ...props
}: { card: BotCard } & Omit<
  Parameters<typeof Composer>[0],
  'placeholder' | 'className'
>) {
  const phone = useIsPhone()
  return (
    <Composer
      placeholder={`Ask ${nameOf(card)}…`}
      className={phone ? undefined : cn(COMPOSER, 'mt-0')}
      {...props}
    />
  )
}

const NOTICE =
  'text-meta phone:mx-1 phone:mb-2 mx-[max(1rem,calc(50%-22.5rem))] mt-2 mb-1.5 px-1 text-pretty'

/** Who reads what is written here, in the platform's words. */
function Notice({ card }: { card: BotCard }) {
  return <p className={cn('text-muted-foreground', NOTICE)}>{card.notice}</p>
}

function Closed({ card, why }: { card: BotCard; why: string }) {
  const name = nameOf(card)
  const maker = makerOf(card)
  if (why === 'not_in_audience')
    return (
      <NoBox title="You can read this chat but no longer write in it.">
        {maker} changed who can talk to {card.name ?? 'it'}. Ask{' '}
        {firstOf(maker)} if you need it back.
      </NoBox>
    )
  if (why === 'bot_ended')
    return (
      <NoBox title={`${name} is closed.`}>
        Nobody can talk to it any more. What was said here stays yours to read.
      </NoBox>
    )
  if (why === 'bot_suspended')
    return (
      <NoBox title={`${name} doesn’t answer now.`}>
        {maker} is no longer in the organization, and nobody else answers for
        it.
      </NoBox>
    )
  return (
    <NoBox title={`${name} can’t be written to now.`}>
      {sentence(whyNot(new Refused('refused', why)))}
    </NoBox>
  )
}

function About({ card }: { card: BotCard }) {
  const me = useS((s) => s.me)
  const maker = makerOf(card)
  const people = usePeople()
  return (
    <div className="flex-1 overflow-y-auto pr-3 pb-4 pl-1.5">
      {card.summary ? (
        <p className="text-muted-foreground px-2.5 pt-1 pb-3 text-pretty">
          {card.summary}
        </p>
      ) : null}
      <Section title="Made by">
        <BotLine
          icon={
            <span className="bg-muted text-3xs grid size-4 place-items-center rounded-full">
              {maker.charAt(0).toUpperCase()}
            </span>
          }
          title={maker}
        >
          {card.maker.id === me ? null : `${firstOf(maker)} can read this chat`}
        </BotLine>
      </Section>
      {card.canUse.length ? (
        <Section title="Can use">
          {card.canUse.map((u, i) => (
            <BotLine
              key={`${u.kind}:${u.label}`}
              icon={iconOf(u.kind)}
              title={usesOf(card)[i]}
            >
              {u.available
                ? u.kind === 'repository'
                  ? rightsLine(u.rights)
                  : null
                : 'Out of its reach now'}
            </BotLine>
          ))}
        </Section>
      ) : null}
      <InSlack
        bot={card.id}
        name={nameOf(card)}
        org={people?.org}
        open={!card.endedAt && card.state === 'published'}
        admin={people?.admin}
      />
    </div>
  )
}
