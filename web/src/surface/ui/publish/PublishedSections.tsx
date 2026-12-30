import { useState } from 'react'
import { useInfiniteQuery } from '@tanstack/react-query'
import type { BotAudience, BotGrant } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Pressable } from '@/components/ui/pressable'
import { SlackMark } from '@/components/slack-mark'
import { cn } from '@/lib/utils'
import { listed } from '@/managed-agents/connectors/accounts'
import { useS, useSurface } from '../../hooks'
import { useIsPhone } from '../../phone/context'
import { isUnfinished } from '../../store/bot-calls'
import type { ThreadView } from '../../store/views'
import { agoInWords } from '../bot-uses'
import { I } from '../icons'
import { SIDE_ROW } from '../pane-classes'
import { Section } from '../SideSection'
import { useConfirm } from '../use-confirm'
import { AddAccount } from './AddAccount'
import { RepositoryMenu } from './RepositoryMenu'
import { AudienceDialog } from './AudienceDialog'
import { BotLine, Note } from './BotLine'
import { InSlack } from './InSlack'
import { iconOf } from './grant-icon'
import { usePeople, type People } from './people'
import { keyOf, rightsLine } from './publish-form'
import { useAsks, useGrants, type Told } from './use-grants'
import { WriteWarning } from './WriteWarning'

// What a published bot's page tells its owner (design 031 7): who can talk to it, what it can use, who has.

const AT_LABEL = 'absolute right-1 bottom-0.5'
const NAMED = 3
const CHATS = 5

/** A name for a member: one who left is no longer listed, and none is until the list is read. */
const nameOf = (people: People | null, id: string) =>
  people
    ? (people.members.find((m) => m.id === id)?.name ?? 'Someone who left')
    : 'A teammate'

/** Whose a chat is, by its key. A direct message in Slack goes by its person once its row says who that is; a thread there has several. */
function chatOf(
  key: string,
  holder: string | null | undefined,
  people: People | null,
) {
  const [, channel] = /^slack:[^:]+:([^:]+)/.exec(key) ?? []
  if (!channel) return nameOf(people, key.replace(/^user:/, ''))
  if (!channel.startsWith('D')) return 'Thread in Slack'
  return holder ? nameOf(people, holder) : 'Direct message in Slack'
}

function whoLine(audience: BotAudience | null, people: People | null) {
  if (audience === 'org' || !audience)
    return `Everyone at ${people?.org ?? 'your organization'}`
  const ids = audience.people
  return people && ids.length <= NAMED
    ? listed(ids.map((id) => nameOf(people, id)))
    : `${ids.length} ${ids.length === 1 ? 'person' : 'people'}`
}

const aboutGrant = (g: BotGrant) =>
  g.available
    ? g.kind === 'repository'
      ? rightsLine(g.rights)
      : `Added ${agoInWords(g.addedAt)}`
    : g.kind === 'repository'
      ? 'Out of reach: OpenComputer’s GitHub App is not on it'
      : 'Disconnected, so it can’t use it now'

export function PublishedSections({ bot }: { bot: ThreadView }) {
  const surface = useSurface()
  const phone = useIsPhone()
  const people = usePeople()
  const about = useS((s) => s.bots[bot.id])
  const from = useS((s) =>
    about?.publishedFrom ? s.rows.session.get(about.publishedFrom) : undefined,
  )
  const { grants, failed, again, add, setRights, remove } = useGrants(bot.id)
  const asks = useAsks(bot.id)
  const [confirm, dialog] = useConfirm()
  const [changing, setChanging] = useState(false)
  const [notice, setNotice] = useState<Told | null>(null)
  if (!about) return null
  const half = isUnfinished(about)
  const open = !bot.done && !about.endedAt && !half
  const everyone = about.audience === 'org'

  const takeOff = (g: BotGrant) =>
    confirm({
      title: `Take ${g.label} off?`,
      description: `${
        g.kind === 'repository'
          ? `${bot.title} can’t reach ${g.label} any more. Commits it has not pushed to this repository will be lost.`
          : g.kind === 'secret'
            ? `${bot.title} has it no more from its next command on. Whoever copied it still has it: to end that, replace it where it came from.`
            : `${bot.title} stops acting through ${g.label} at once.`
      } What it already read stays in what it knows and in its chats. For a clean break, close this bot and publish afresh.`,
      confirmLabel: 'Take it off',
      destructive: true,
      onConfirm: () => void remove(g).then(setNotice),
    })

  const letWrite = (g: BotGrant) =>
    confirm({
      title: `Let ${bot.title} write to ${g.label}?`,
      description: <WriteWarning />,
      confirmLabel: 'Let it write',
      onConfirm: () => void setRights(g, 'write').then(setNotice),
    })

  return (
    <>
      {dialog}
      {changing ? (
        <AudienceDialog
          bot={about}
          name={bot.title}
          onClose={(changed) => {
            setChanging(false)
            // Its list moves with who can talk to it.
            if (changed) void again()
          }}
        />
      ) : null}
      <Section
        title="Who can talk to it"
        add={
          open ? (
            <Button
              variant="ghost"
              size="xs"
              className={AT_LABEL}
              onClick={() => setChanging(true)}
            >
              Change
            </Button>
          ) : undefined
        }
      >
        <BotLine
          icon={everyone ? I.org : I.people}
          title={
            open
              ? whoLine(about.audience, people)
              : half
                ? 'Nobody yet'
                : 'Nobody any more'
          }
        >
          {open && everyone && people
            ? `${people.members.length} ${people.members.length === 1 ? 'person' : 'people'}. `
            : null}
          {half
            ? 'Its publishing is not finished.'
            : 'You can read every chat.'}
        </BotLine>
      </Section>
      <Section
        title="Can use"
        add={
          open && grants ? (
            <span className={AT_LABEL}>
              <AddAccount
                small
                bot={bot.id}
                have={new Set(grants.map(keyOf))}
                onAdd={(e) => void add(e).then(setNotice)}
              />
            </span>
          ) : undefined
        }
      >
        {open
          ? asks.map(({ id, proposal }) => (
              <BotLine
                key={id}
                asked
                icon={iconOf(proposal.kind)}
                title={proposal.label}
              >
                {proposal.rights === 'write'
                  ? 'Asked to write to it, waiting for your yes'
                  : 'Asked for, waiting for your yes'}
              </BotLine>
            ))
          : null}
        {grants?.map((g) => (
          <BotLine
            key={keyOf(g)}
            icon={iconOf(g.kind)}
            title={g.label}
            end={
              !open ? undefined : g.kind === 'repository' ? (
                <RepositoryMenu
                  grant={g}
                  onWrite={() => letWrite(g)}
                  onRead={() => void setRights(g, 'read').then(setNotice)}
                  onTakeOff={() => takeOff(g)}
                />
              ) : (
                <Button
                  variant="ghost"
                  size={phone ? 'icon-touch' : 'icon-xs'}
                  tone="faint"
                  aria-label={`Take ${g.label} off`}
                  className="phone:-my-1 phone:-mr-2 wide:opacity-0 group-hover/line:opacity-100 focus-visible:opacity-100"
                  onClick={() => takeOff(g)}
                >
                  {I.x}
                </Button>
              )
            }
          >
            {aboutGrant(g)}
          </BotLine>
        ))}
        {grants?.length === 0 && !asks.length ? (
          <Note>
            {half
              ? 'Nothing yet.'
              : 'Nothing yet. It asks you when it needs something.'}
          </Note>
        ) : null}
        {failed ? (
          <Note>
            What it can use could not be read.{' '}
            <Button variant="link" size="xs" onClick={() => void again()}>
              Try again
            </Button>
          </Note>
        ) : null}
        {notice ? (
          <div role={notice.failed ? undefined : 'status'}>
            <Note alert={notice.failed}>{notice.text}</Note>
          </div>
        ) : null}
      </Section>
      {half ? null : (
        <>
          <InSlack
            bot={bot.id}
            name={bot.title}
            org={people?.org}
            open={open}
            owner
          />
          <Chats bot={bot.id} people={people} />
        </>
      )}
      {from ? (
        <Section title="Made from">
          <Pressable
            type="button"
            className={SIDE_ROW}
            onClick={() => surface.openThread(from.id)}
          >
            <span className="text-muted-foreground flex-none">{I.person}</span>
            <span className="min-w-0 flex-1">
              <span className="block truncate">
                {from.title ?? bot.title} · private
              </span>
              <span className="text-muted-foreground block truncate text-xs">
                Your own bot. It stays as it was.
              </span>
            </span>
          </Pressable>
        </Section>
      ) : null}
    </>
  )
}

// Everyone's conversation with it but the reader's own, which is the page.
function Chats({ bot, people }: { bot: string; people: People | null }) {
  const surface = useSurface()
  const me = useS((s) => s.me)
  const sessions = useS((s) => s.rows.session)
  const [all, setAll] = useState(false)
  // Read again once somebody has talked to it since.
  let last = ''
  for (const t of sessions.values())
    if (t.parentSession === bot && t.conversation && t.lastActiveAt > last)
      last = t.lastActiveAt
  const q = useInfiniteQuery({
    queryKey: ['surface', 'bot-chats', bot, last],
    queryFn: ({ pageParam }) =>
      surface.bots.conversations.list(bot, { cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    placeholderData: (held, was) =>
      was?.queryKey[2] === bot ? held : undefined,
    retry: false,
  })
  const chats = (q.data?.pages.flatMap((p) => p.conversations) ?? []).filter(
    (c) => c.key !== `user:${me}` && c.lastMessageAt,
  )
  const shown = all ? chats : chats.slice(0, CHATS)
  const folded = chats.length - shown.length
  return (
    <Section title="Chats">
      {shown.map((c) => {
        const row = sessions.get(c.sessionId)
        const line = row?.lastText
        return (
          <Pressable
            key={c.sessionId}
            type="button"
            className={SIDE_ROW}
            onClick={() => surface.openThread(c.sessionId)}
          >
            <span className="text-muted-foreground flex-none">
              {c.key.startsWith('slack:') ? (
                <SlackMark className="size-3.5" />
              ) : (
                I.chat
              )}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate">
                {chatOf(c.key, row?.holder, people)}
              </span>
              <span className="text-muted-foreground flex text-xs">
                {line ? <span className="truncate">{line}</span> : null}
                <span className="flex-none">
                  {line ? <>&nbsp;· </> : null}
                  {agoInWords(c.lastMessageAt)}
                </span>
              </span>
            </span>
          </Pressable>
        )
      })}
      {folded || q.hasNextPage ? (
        <Pressable
          type="button"
          className={cn(SIDE_ROW, 'text-muted-foreground text-xs')}
          disabled={q.isFetchingNextPage}
          onClick={() => (folded ? setAll(true) : void q.fetchNextPage())}
        >
          {folded && !q.hasNextPage ? `${folded} more` : 'Show more'}
        </Pressable>
      ) : null}
      {q.isError ? (
        <Note>
          Its chats could not be read.{' '}
          <Button variant="link" size="xs" onClick={() => void q.refetch()}>
            Try again
          </Button>
        </Note>
      ) : q.data && !chats.length ? (
        <Note>
          Nobody has talked to it yet. Chats show here; you can read each one.
        </Note>
      ) : null}
    </Section>
  )
}
