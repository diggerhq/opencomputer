import { useState, type ReactNode } from 'react'
import { useInfiniteQuery } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { Pressable } from '@/components/ui/pressable'
import { SlackMark } from '@/components/slack-mark'
import { cn } from '@/lib/utils'
import { useS, useSurface } from '../../hooks'
import { agoInWords } from '../bot-uses'
import { I } from '../icons'
import { SIDE_ROW } from '../pane-classes'
import { Section } from '../SideSection'
import { memberName } from './bot-words'
import { usePeople, type People } from './people'

const CHATS = 5

/** Whose a chat is, by its key. A direct message in Slack goes by its person once its row says who that is; a thread there has several. */
function chatOf(
  key: string,
  holder: string | null | undefined,
  people: People | null,
) {
  const [, channel] = /^slack:[^:]+:([^:]+)/.exec(key) ?? []
  if (!channel) return memberName(people, key.replace(/^user:/, ''))
  if (!channel.startsWith('D')) return 'Thread in Slack'
  return holder ? memberName(people, holder) : 'Direct message in Slack'
}

/** On a published bot's page, to its owner: everyone's conversation with it but their own, which is the page. */
export function Chats({ bot }: { bot: string }) {
  const people = usePeople()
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

/** A line of text in the section, where it has no entry to show. */
function Note({ children }: { children: ReactNode }) {
  return (
    <p className="text-muted-foreground px-2 py-1 text-xs text-pretty">
      {children}
    </p>
  )
}
