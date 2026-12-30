import { useMemo, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { Bot, BotCard } from '@opencomputer/sdk/computer'
import { SlackMark } from '@/components/slack-mark'
import { Button } from '@/components/ui/button'
import { Pressable } from '@/components/ui/pressable'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { useHome, useList, useS, useSurface } from '../hooks'
import { useIsPhone } from '../phone/context'
import { isUnfinished } from '../store/bot-calls'
import { asksOf, botsByActivity, looksAfter, type ThreadView } from '../store/views'
import { LIST } from './home-row'
import { I } from './icons'
import { Monogram } from './Monogram'
import { NewBot } from './NewBot'
import { IN, MEASURE, PLACE } from './pane-classes'
import { PlaceHead } from './PlaceHead'
import { usePeople } from './publish/people'
import { A_BOT } from './start-thread'

// Bots (design 033 3): the person's own, from the feed, and the published ones of others they may talk to, which the
// feed has no rows of and the server lists as cards. A row opens the bot's chat.
export function Bots() {
  const surface = useSurface()
  const phone = useIsPhone()
  const [making, setMaking] = useState(false)
  const synced = useS((s) => s.synced)
  const me = useS((s) => s.me)
  const about = useS((s) => s.bots)
  const rows = useS((s) => s.rows)
  const mine = useList().bots
  const needs = useHome().needsYou
  const own = useMemo(() => botsByActivity(rows, mine, about), [rows, mine, about])
  const cards = useQuery({
    queryKey: ['surface', 'bot-cards'],
    queryFn: () => surface.readCards(),
    retry: false,
  })
  const theirs = cards.data?.filter((c) => c.maker.id !== me) ?? []
  const inSlack = new Set(cards.data?.filter((c) => c.slack).map((c) => c.id))
  const loading = !synced || (!own.length && cards.isPending)
  const none = !loading && !own.length && !theirs.length && !cards.isError
  const make = (
    <Button variant="outline" size={phone ? 'default' : 'sm'} onClick={() => setMaking(true)}>
      {I.plus}New bot
    </Button>
  )
  return (
    <div className={cn(IN, 'animate-in fade-in-0 duration-200 phone:animate-none')} data-pane="bots">
      <div className={cn(!phone && MEASURE, PLACE, 'gap-6')}>
        <PlaceHead title="Bots">{!loading && !none && make}</PlaceHead>
        {loading ? (
          <Loading />
        ) : (
          <>
            {own.length > 0 && (
              <Group title="Yours">
                {own.map((t) => (
                  <Own key={t.id} t={t} about={about[t.id]} asks={asksOf(needs, t.id)} slack={inSlack.has(t.id)} />
                ))}
              </Group>
            )}
            {theirs.length > 0 && (
              <Group title="From your team">
                {theirs.map((c) => (
                  <Theirs key={c.id} card={c} />
                ))}
              </Group>
            )}
            {cards.isError && (
              <div className="flex items-center justify-between gap-3 px-3.5" role="alert">
                <p className="text-muted-foreground text-sm text-pretty">Could not list your team’s bots.</p>
                <Button size="sm" variant="outline" className="flex-none" onClick={() => void cards.refetch()}>
                  Try again
                </Button>
              </div>
            )}
            {none && (
              <div className="flex flex-col items-start gap-3 px-3.5">
                <p className="text-muted-foreground text-sm">{A_BOT}</p>
                {make}
              </div>
            )}
          </>
        )}
      </div>
      {making && <NewBot close={() => setMaking(false)} />}
    </div>
  )
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <h2 className="text-muted-foreground text-meta px-3.5 pb-1 font-medium">{title}</h2>
      <div className={LIST}>{children}</div>
    </section>
  )
}

function Own({ t, about, asks, slack }: { t: ThreadView; about: Bot | undefined; asks: number; slack: boolean }) {
  const people = usePeople(about?.audience === 'org')
  return <Line id={t.id} name={t.title} summary={looksAfter(t.session)} says={whoFor(t, about, people?.org)} asks={asks} slack={slack} />
}

const Theirs = ({ card }: { card: BotCard }) => (
  <Line id={card.id} name={card.name ?? 'New bot'} summary={card.summary} says={`by ${card.maker.name ?? 'someone who left'}`} slack={!!card.slack} />
)

/** Who can talk to a bot of the person's own; nothing until the server has said, rather than a guess. */
function whoFor(t: ThreadView, about: Bot | undefined, org: string | undefined): string | null {
  if (!t.session.published) return 'Only you'
  if (!about) return null
  if (isUnfinished(about)) return 'Not finished'
  if (about.audience === 'org') return `Everyone at ${org ?? 'your organization'}`
  const n = about.audience?.people.length ?? 0
  return n ? `${n} ${n === 1 ? 'person' : 'people'}` : 'Only you'
}

// Focused as it is hovered, with the ring inside, so that it does not cross the lines between rows.
const ROW =
  'hover:bg-row-hover focus-visible:bg-row-hover focus-visible:-outline-offset-1 flex w-full items-center gap-3 rounded-md px-3.5 py-2.5 text-left'

// On a phone who it is for leads the summary's line, so a row is two lines at any width.
function Line({ id, name, summary, says, asks = 0, slack }: { id: string; name: string; summary: string | null; says: string | null; asks?: number; slack: boolean }) {
  const surface = useSurface()
  const phone = useIsPhone()
  const mark = slack && (
    <span role="img" aria-label="In Slack" title="In Slack" className="text-muted-foreground flex-none">
      <SlackMark className="size-3.5" />
    </span>
  )
  const waits = asks > 0 && (
    <span className="bg-status-pending-bg text-status-pending flex-none rounded-full px-2 text-xs leading-5 font-medium tabular-nums">
      {asks} {asks === 1 ? 'ask' : 'asks'}
    </span>
  )
  const under = (phone ? [says, summary] : [summary]).filter(Boolean).join(' · ')
  return (
    <div>
      <Pressable className={ROW} data-bot={id} onClick={() => surface.openThread(id)}>
        <Monogram name={name} />
        <span className="flex min-h-10 min-w-0 flex-1 flex-col justify-center">
          <span className="truncate text-sm font-medium">{name}</span>
          {under && <span className="text-muted-foreground text-meta truncate">{under}</span>}
        </span>
        {waits}
        {mark}
        {!phone && says && <span className="text-muted-foreground text-meta max-w-48 flex-none truncate">{says}</span>}
      </Pressable>
    </div>
  )
}

const Loading = () => (
  <div aria-label="Loading" role="status">
    <Skeleton className="mx-3.5 mb-2 h-4 w-12" />
    {[44, 60, 52].map((w) => (
      <div key={w} className="flex items-center gap-3 px-3.5 py-2.5">
        <Skeleton className="size-8 flex-none rounded-lg" />
        <span className="flex h-10 flex-1 flex-col justify-center gap-2">
          <Skeleton className="h-3.5 w-28" />
          <Skeleton className="h-3" style={{ width: `${w}%` }} />
        </span>
      </div>
    ))}
  </div>
)
