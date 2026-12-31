import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { derive, type ResultRow } from '@opencomputer/sdk/computer'
import { ButtonGroup } from '@/components/ui/button-group'
import { Button } from '@/components/ui/button'
import { Pressable } from '@/components/ui/pressable'
import { Input } from '@/components/ui/input'
import { SlackMark } from '@/components/slack-mark'
import { cn } from '@/lib/utils'
import { useChat, useConversation, useRefused, useS, useSurface, useThread } from '../hooks'
import { takesBack } from '../store/transcript'
import { ixOf, nameIn, nameOf, theirBotOf, visitorOf, type ThreadView } from '../store/views'
import { I } from './icons'
import { COMPOSER, HD, IN } from './pane-classes'
import { editsFor } from '../store/doc-change'
import { nextStep } from '../store/next-step'
import { refusalOf } from '../store/pulls'
import { resultDetail, resultTitle } from './result-text'
import { useConfirm } from './use-confirm'
import { MergeButton } from './MergeButton'
import { ResultIcon } from './ResultIcon'
import { Mk } from './Mark'
import { Tip } from './Tip'
import { Composer } from './Composer'
import { CallPill, CallView, SideTabs } from '../voice/CallPanel'
import { startCall, useCall } from '../voice/call-store'
import { voiceEnabled } from '../voice/live'
import { SubscriptionNotice } from './SubscriptionNotice'
import { NewThread } from './NewThread'
import { HighlightBar } from './HighlightBar'
import { PassageMarks } from './PassageMarks'
import { Receipts } from './Receipts'
import type { MenuItem } from './MenuButton'
import { heldKey, useAnswerNeed, useHeld } from '../held'
import { useIsPhone } from '../phone/context'
import { Foot } from '../phone/kit'
import { atOnce } from '../phone/nav'
import { PhoneFaceHead } from '../phone/PhoneFaceHead'
import { PhoneThreadHead } from '../phone/PhoneThreadHead'
import type { State } from '../store/surface-state'
import { BackToList } from './BackToList'
import { ConnectCard } from './ConnectCard'
import { Conversation } from './Conversation'
import { LiveStatus } from './LiveStatus'
import { Delivered } from './Delivered'
import { BotAsks } from './publish/BotAsks'
import { BotSettings } from './publish/BotSettings'
import { BotSwitch } from './publish/BotSwitch'
import { Publish } from './publish/PublishButton'
import { appReturn, dropAppReturn } from './publish/app-return'
import { isOwnBot, mayPublish } from './publish/who-sees'
import { NoBox } from './publish/NoBox'
import { usePeople } from './publish/people'
import { TheirBot } from './publish/TheirBot'
import { Unfinished } from './publish/Unfinished'
import { isUnfinished } from '../store/bot-calls'
import { botItem, deleteAsk, doneLabel, forLife, keepItem, markDone, mayBeBot, replyTo } from './thread-acts'
import { InspectLink } from './InspectLink'
import { SettingsPickers } from './SettingsPickers'
import { agoInWords } from './bot-uses'
import { deviceOf } from './device-meta'
import { sideOf, sideTitle } from './side-of'
import { tellPlaceholder } from './start-thread'
import { SidePane } from './SidePane'
import { ThreadSide } from './ThreadSide'
import { NARROW, ThreadLine, WIDE } from './ThreadLine'
import { Tray } from './Tray'
import {
  trackFirstCompletedSessionOnce,
  trackShareOpened,
} from '@/lib/funnel-analytics'

// S3: the thread pane.

const landing = (a: State['arrive'], sid: string) => (a?.sid === sid ? a : null)

function Name({
  thread,
  beside = false,
  editing,
  setEditing,
}: {
  thread: ThreadView
  // Something stands right after it.
  beside?: boolean
  editing: boolean
  setEditing: (on: boolean) => void
}) {
  const surface = useSurface()
  if (!editing)
    return (
      <h1
        className={cn('text-reading min-w-0 truncate font-semibold select-text', !beside && 'flex-1')}
        onDoubleClick={() => setEditing(true)}
      >
        {thread.title}
      </h1>
    )
  return (
    <Input
      bare
      ref={(el) => el?.focus()}
      aria-label="Name"
      // The name's own type, so editing it does not move anything.
      className="text-reading min-w-20 flex-[0_1_320px] p-0 font-semibold"
      defaultValue={thread.title}
      onFocus={(e) => e.currentTarget.select()}
      onBlur={() => setEditing(false)}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Enter') {
          const title = e.currentTarget.value.trim()
          if (title && title !== thread.title) surface.rename(thread.id, title)
          setEditing(false)
        } else if (e.key === 'Escape') {
          // Escape here leaves the edit, not the pane.
          e.nativeEvent.stopPropagation()
          setEditing(false)
        }
      }}
    />
  )
}

// The thread's results, two rows of them; the rest behind "+N more".
export function Results({
  results,
  ring,
}: {
  results: ResultRow[]
  ring: string | null
}) {
  const surface = useSurface()
  const unmerged = useS((s) => s.unmerged)
  const ref = useRef<HTMLDivElement>(null)
  const [all, setAll] = useState(false)
  // How many sit below the two rows shown.
  const [hidden, setHidden] = useState(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const count = () => {
      const below = [
        ...el.querySelectorAll<HTMLElement>('[data-result]'),
      ].filter((b) => b.offsetTop >= el.clientHeight).length
      setHidden(below)
    }
    count()
    const seen = new ResizeObserver(count)
    seen.observe(el)
    return () => seen.disconnect()
  }, [results, all])
  return (
    <div className="relative flex-none border-b">
      <div
        ref={ref}
        className={cn(
          'relative flex flex-wrap gap-2 px-4 py-2',
          all ? 'max-h-60 overflow-y-auto' : 'max-h-[73px] overflow-hidden',
        )}
      >
        {results.map((r) => {
          const why = refusalOf(r, unmerged)
          const detail = why ? `not merged: ${why}` : resultDetail(r)
          return (
            // One chip: the result, and where it can merge, a segment that merges it (work 118).
            <ButtonGroup key={r.id} data-result>
              <Button
                variant="chip"
                size="xs"
                onClick={() => surface.openResult(r)}
              >
                <ResultIcon result={r} ring={ring === r.id} />
                <span className="truncate">{resultTitle(r)}</span>
                {detail && (
                  <small
                    className={cn(
                      'text-muted-foreground text-xs tabular-nums @max-[560px]:hidden',
                      why && 'text-status-pending',
                    )}
                  >
                    {detail}
                  </small>
                )}
              </Button>
              <MergeButton result={r} />
            </ButtonGroup>
          )
        })}
        {all && (
          <Button
            variant="ghost"
            size="xs"
            onClick={() => setAll(false)}
          >
            Less
          </Button>
        )}
      </div>
      {!all && hidden > 0 && (
        <Button
          variant="float"
          size="xs"
          data-more
          className="absolute right-4 bottom-2"
          onClick={() => setAll(true)}
        >
          +{hidden} more
        </Button>
      )}
    </div>
  )
}

// On a published bot's page before its owner has said anything to it.
function PublishedLine({ bot, at }: { bot: string; at: string }) {
  const from = useS((s) => s.rows.session.has(s.bots[bot]?.publishedFrom ?? ''))
  const when = agoInWords(at)
  return (
    <p className="text-muted-foreground text-meta mx-[max(1rem,calc(50%-22.5rem))] mb-2 px-1 text-pretty phone:mx-1">
      Published {when}{from && ' from your private bot'}. This is your own chat with it; it starts empty.
    </p>
  )
}

export function ThreadPane({ sid, settings: asSettings = false, sheet = false }: {
  sid: string
  // A bot's Settings, in place of its chat.
  settings?: boolean
  // On a phone, whether what is in the thread is slid in over the conversation.
  sheet?: boolean
}) {
  const surface = useSurface()
  const phone = useIsPhone()
  const seenHere = useThread(sid)
  // Another person's chat with the reader's bot: read, not written, and called by their name.
  const visitor = useS((s) => visitorOf(s.rows, s.me, sid))
  const people = usePeople(visitor !== null)
  const visitorName = visitor ? (people ? (people.members.find((m) => m.id === visitor)?.name ?? 'Someone who left') : 'A teammate') : null
  const seen = useMemo(() => (seenHere && visitorName ? { ...seenHere, title: visitorName } : seenHere), [seenHere, visitorName])
  // A bot's page is two sessions (design 028 8.3): the bot, which the page is of (its name, what it made,
  // what is under it), and the reader's conversation with it, which is what is read and written here.
  // Any other thread is both. `cid` is the one talked in: the bot itself until its conversation is known.
  const chat = useChat(sid)
  const seenTalk = useThread(chat && chat !== sid ? chat : null)
  // Less what has an answer, or a merge, that waits to go (a phone's Undo).
  const held = useHeld((s) => s.held)
  const [thread, talk] = useMemo(() => {
    const less = (t: ThreadView | undefined) =>
      t && held.length
        ? {
            ...t,
            needs: t.needs.filter((n) => !held.includes(heldKey('need', n.id))),
            ask: t.ask && held.includes(heldKey('ask', t.ask.id)) ? null : t.ask,
          }
        : t
    const page = less(seen)
    return [page, seenTalk ? less(seenTalk) : page]
  }, [seen, seenTalk, held])
  const cid = talk?.id ?? sid
  // The bot's own turns, in place of the conversation (the side column's entry).
  const own = useS((s) => s.own === sid) && chat !== sid
  // A bot the reader has no conversation with yet: there is nothing to act on, only a box, whose first message
  // makes the conversation. Nothing here reads or changes the bot's own thread (design 028 3.1).
  const lone = chat === null
  const half = useS((s) => isUnfinished(s.bots[sid]))
  const answerNeed = useAnswerNeed()
  const refused = useRefused(cid)
  // Whose name is being edited, so moving to another thread ends the edit.
  const [renaming, setRenaming] = useState<string | null>(null)
  // The conversation on a voice call (design 035), and whether calls are on in this browser.
  const calling = useCall()?.sid ?? null
  const callingName = useS((st) => (calling ? nameIn(st.rows, calling) : null))
  // On a call, which of its tabs the side column shows (design 035).
  const [callTab, setCallTab] = useState<'call' | 'side'>('call')
  const [voice] = useState(voiceEnabled)
  const [confirm, dialog] = useConfirm()
  // On a phone the summary and its suggested replies wait in the menu until asked (mock 3).
  const [summaryAsked, setSummaryAsked] = useState(false)
  // The question turned to above the box, when several are open (an id, so another thread's never matches).
  const [turned, setTurned] = useState<string | null>(() => (landing(surface.get().arrive, sid) ?? landing(surface.get().arrive, cid))?.need ?? null)
  // Pressed in the side column of this page, it is turned to as well.
  const landed = useS((s) => landing(s.arrive, sid) ?? landing(s.arrive, cid))
  const [landedAt, setLandedAt] = useState(landed?.n)
  if (landed && landed.n !== landedAt) {
    setLandedAt(landed.n)
    if (landed.need) setTurned(landed.need)
  }
  const missing = useS((s) => s.missing[sid] === true)
  const listHidden = useS((s) => s.listHidden)
  const sideHidden = useS((s) => s.sideHidden)
  const rows = useS((s) => s.rows)
  const me = useS((s) => s.me)
  const sideInfo = useMemo(
    () => (thread ? sideOf(rows, thread, deviceOf(thread.results) ?? null, me) : null),
    [rows, thread, me],
  )
  // Where it sits: the threads above it, the top one first.
  const path = useMemo(
    () => derive.ancestorsOf(ixOf(rows), sid).reverse().map((a) => ({ id: a.id, title: nameOf(rows.session.get(a.id)) })),
    [rows, sid],
  )
  const unopened = useS((s) => s.unopened[sid] === true)
  // Where the person arrived in this thread (a need's call, a note's line): Inspect opens there.
  const arrived = useS((s) => (s.arrive?.sid === sid ? s.arrive : null))
  const ownerId = thread?.session.owner.id
  const status = talk?.session.status
  // The open turn can be running before the feed's session row says so.
  const shown = useConversation(cid).items
  const liveTurn = shown.some((i) => i.kind === 'work' && !i.settled)
  // The last message the agent has not read yet: ↑ in an empty box takes it back to edit.
  const takeBack = useMemo(() => (lone ? null : ([...shown].reverse().find(takesBack) ?? null)), [shown, lone])
  const finished =
    !!thread &&
    status !== 'running' &&
    status !== 'starting' &&
    Boolean(thread.session.lastText || thread.session.lastTurn)

  useEffect(() => {
    if (!me || !ownerId) return
    if (ownerId === me) {
      if (finished) trackFirstCompletedSessionOnce({ sessionId: sid })
      return
    }
    trackShareOpened(sid)
  }, [finished, ownerId, me, sid])

  // A bot of the reader's own, which has a Settings beside its chat.
  const mine = isOwnBot(thread, me, visitor)
  const face = mine && asSettings
  // Slack's Allow page and GitHub come back to the bot's address: how it went is said in its Settings, once.
  const [back, setBack] = useState(appReturn)
  const backShown = useRef(false)
  useEffect(dropAppReturn, [])
  useEffect(() => {
    if (!back || !mine) return
    if (face) backShown.current = true
    else if (backShown.current) setBack(null)
    else surface.openSettings(sid, { replace: true })
  }, [back, mine, face, sid, surface])
  const publishable = useS((s) => mayPublish(thread, s.me, s.bots))

  // The reader's own chat with a teammate's bot, by its own link: the page is the bot's.
  const theirs = theirBotOf(rows, me, sid)
  // Any other thread has no Settings: their address becomes its own.
  const stray = asSettings && !!me && !!thread && !mine && !theirs
  useEffect(() => {
    if (stray) surface.leaveSettings(sid)
  }, [stray, sid, surface])
  if ((!thread && missing) || theirs) {
    const none = (
      <div
        className={cn(IN, 'items-center justify-center')}
        data-pane="thread"
        data-missing
      >
        <p className="text-muted-foreground text-sm">
          This thread was not found.
        </p>
      </div>
    )
    // A teammate's bot has no row in the feed: it is asked for by name.
    return <TheirBot key={theirs ?? sid} bot={theirs ?? sid} about={asSettings} otherwise={none} />
  }
  if (!thread && unopened)
    return (
      <div
        className={cn(IN, 'items-center justify-center gap-3')}
        data-pane="thread"
        data-unopened
      >
        <p className="text-muted-foreground text-sm">
          Could not open this thread.
        </p>
        <Button
          size="sm"
          variant="outline"
          onClick={() => surface.retryThread(sid)}
        >
          Try again
        </Button>
      </div>
    )
  if (!thread || !talk) return <div className={IN} data-pane="thread" />

  // A thread opened by link may be someone else's: say whose.
  const owner =
    thread.session.owner.id === me ? null : thread.session.owner.name
  const slack = thread.session.origin.slack
  const settings = thread.session.settings
  const working = !lone && (status === 'running' || status === 'starting' || liveTurn)

  // Asked on the bot's own thread, which is not the one read here (a schedule of it that failed), and proposed to it: a change to its instructions.
  const ofBot = thread.bot ? { needs: lone || talk !== thread ? thread.needs : [], proposals: editsFor(thread, me) } : undefined
  // With no conversation yet there is nothing else to act on, and no summary to stand over it.
  const above: ThreadView = lone ? { ...thread, needs: [], proposals: [], results: [], ask: null, session: { ...thread.session, page: undefined } } : talk
  const next = nextStep(above, turned, lone ? [] : refused, ofBot)
  const step = next?.kind === 'merge' && held.includes(heldKey('merge', next.pull.id)) ? null : next
  const reply = replyTo(
    surface,
    talk,
    step?.kind === 'need' ? step.need.id : null,
    phone && step?.kind === 'need'
      ? (_, text) => answerNeed(step.need, { text, box: `t:${cid}` })
      : undefined,
  )
  const side = sideInfo
  const proposed = !thread.done && !working && thread.proposals.some((p) => p.type === 'done')

  const final = forLife(thread)
  const closed = final && thread.done
  const fixed = closed || half || !!visitor

  const onDone = () => markDone(surface, thread, confirm)

  // The rest of the thread's actions; Done, Bring back and Stop are on the line (ThreadLine).
  // A voice call (design 035) with this thread.
  const call =
    !lone && voice
      ? () => {
          const begin = () => {
            startCall(cid)
            // A phone gives the call the screen (PhoneCall); wider, it stands in the side column.
            if (phone) return
            setCallTab('call')
            if (sideHidden) surface.toggleSide()
          }
          // One call at a time: one with another thread is ended only when the person says so.
          if (calling && calling !== cid)
            confirm({
              title: 'End the other call?',
              description: `You are on a call with ${callingName ?? 'another thread'}. It ends when this one starts.`,
              confirmLabel: 'End it and call',
              onConfirm: begin,
            })
          else begin()
        }
      : undefined
  const menu = (): MenuItem[] => {
    const items: MenuItem[] = [
      { label: 'Find in thread', onSelect: () => (phone ? atOnce(() => surface.openFind()) : surface.openFind()) },
    ]
    if (!visitor) items.push({ label: 'Rename', onSelect: () => setRenaming(sid) })
    // A top-level thread of one's own started here is the team's or personal (work 221); Slack sets its own in Slack.
    const s = thread.session
    if (!visitor && s.owner.id === surface.me && !thread.bot && !thread.parent && s.origin.type !== 'slack' && !thread.shared)
      items.push(
        s.access?.mode === 'org'
          ? { label: 'Make personal', onSelect: () => surface.setAccess(sid, 'owner') }
          : { label: 'Share with team', onSelect: () => surface.setAccess(sid, 'org') },
      )
    const targets = thread.bot || visitor ? [] : surface.targets(sid)
    if (targets.length)
      items.push({
        label: 'Move under',
        // A menu in a menu has no room on a phone, and moving threads about is desk work.
        className: WIDE,
        items: targets.map((t) => ({
          label: t.title,
          onSelect: () => surface.place(sid, t.id),
        })),
      })
    if (thread.parent && !visitor)
      items.push({
        label: 'Move out',
        onSelect: () => surface.place(sid, null),
      })
    // While it works, Stop is on the line and this stops it too.
    if (phone && call) items.unshift({ label: 'Call', onSelect: call })
    if (phone && thread.session.page?.summary)
      items.unshift({ label: summaryAsked ? 'Hide summary' : 'Summary', onSelect: () => setSummaryAsked(!summaryAsked) })
    // A phone's head has no Done of its own: it is here, as is Bring back.
    if (!thread.done && (working || half || (phone && !fixed)) && !visitor)
      items.push({ label: doneLabel(surface, thread), onSelect: onDone })
    if ((!thread.done && thread.earlier) || (phone && thread.done && !fixed))
      items.push({ label: 'Bring back', onSelect: () => surface.reopen(sid) })
    if (mayBeBot(surface, thread)) items.push(botItem(surface, thread))
    const keep = visitor ? null : keepItem(surface, thread)
    if (keep) items.push({ ...keep, className: NARROW })
    if (surface.canLink)
      items.push({
        label: 'Copy link',
        className: NARROW,
        onSelect: () => surface.copyLink({ thread: sid }),
      })
    if (surface.host.inspect)
      items.push({
        label: 'Open in Inspect',
        onSelect: () => surface.host.inspect?.(sid, { call: arrived?.call, seq: arrived?.at }),
      })
    if (!final && !visitor) items.push('sep', {
      label: 'Delete',
      danger: true,
      onSelect: () => confirm(deleteAsk(surface, thread)),
    })
    return items
  }

  const foot = (
    <>
      {final && !closed && !own && <BotAsks bot={thread} />}
      {final && !closed && !half && !own && !lone && !shown.length && <PublishedLine bot={sid} at={thread.session.createdAt} />}
      {(own || !lone) && <LiveStatus sid={own ? sid : cid} />}
      {!own && !lone && <Receipts sid={cid} {...(phone && { className: 'mb-2' })} />}
      {own ? (
        // No one writes in a bot's own thread (design 028 3.1): the way back to where they do.
        <div className={cn(!phone && COMPOSER, 'mb-0 flex items-center gap-3 rounded-xl border py-1.5 pr-1.5 pl-4')} data-slot="own">
          <p className="text-muted-foreground text-meta min-w-0 flex-1">What {thread.title} did on its own: schedules, reports from its threads.</p>
          <Button size="sm" variant="outline" onClick={() => surface.closeOwn()}>
            Back
          </Button>
        </div>
      ) : closed ? (
        <NoBox title={`${thread.title} is closed.`}>Nobody can talk to it any more. Everyone keeps their chats to read.</NoBox>
      ) : half ? (
        <Unfinished bot={thread} onRemove={onDone} />
      ) : visitor ? (
        <NoBox
          title={`${thread.title}’s chat with ${path[path.length - 1]?.title ?? 'your bot'}.`}
          end={
            phone && working ? (
              <Button variant="outline" size="choice" onClick={() => surface.stop(cid)}>
                Stop
              </Button>
            ) : null
          }
        >
          You can read it, not write in it.
        </NoBox>
      ) : thread.standIn ? (
        // Nothing runs it: a message here would have no one to read it. What waits on the person still shows.
        <div className={cn(!phone && COMPOSER, 'mb-0 rounded-xl border p-1.5')} data-slot="stand-in">
          <Tray key={cid} thread={talk} step={step} onTurn={setTurned} />
          <p className="text-muted-foreground text-meta px-2.5 py-2">
            This groups the threads of a track whose agent no longer exists. Nothing answers here; open a thread under it, or
            start a new one.
          </p>
        </div>
      ) : (
        <>
          {ownerId === me && <SubscriptionNotice className={phone ? undefined : cn(COMPOSER, 'mb-0')} />}
          <Composer
            draftKey={`t:${cid}`}
            placeholder={
              step?.kind === 'need'
                ? step.need.options?.length
                  ? 'Or answer in your own words…'
                  : 'Answer in your own words…'
                : working
                  ? phone
                    ? 'Add to this…'
                    : 'Reply · the agent reads it at its next step'
                  : thread.bot
                    ? tellPlaceholder(thread.title)
                    : phone
                      ? 'Reply…'
                      : 'Reply in this thread…'
            }
            above={
              lone && !step ? undefined : phone && !summaryAsked ? (
                // Only what waits on the person; a suggested reply is not that.
                step && step.kind !== 'replies' ? <Tray key={cid} thread={above} step={step} onTurn={setTurned} noSummary /> : undefined
              ) : (
                <Tray key={cid} thread={above} step={step} onTurn={setTurned} onDone={phone && proposed ? onDone : undefined} />
              )
            }
            noFiles={lone}
            onSend={reply}
            onUp={() => {
              if (!takeBack) return false
              void surface.withdraw(cid, takeBack, { edit: true })
              return true
            }}
            onElsewhere={
              lone
                ? undefined
                : (text) => {
                    surface.elsewhere(cid, text)
                    document.querySelector<HTMLElement>(`[data-draft="t:${cid}"]`)?.focus()
                  }
            }
            onStop={working ? () => surface.stop(cid) : undefined}
            // On a phone, Call is in the menu: the box keeps the mic only (mock 3).
            onCall={phone ? undefined : call}
            className={phone ? undefined : cn(COMPOSER, 'mb-0')}
            // A thread from Slack keeps the settings Slack gave it.
            tools={
              !slack && !lone && (
                <SettingsPickers
                  value={{
                    model: settings.model ?? undefined,
                    effort: settings.effort ?? undefined,
                  }}
                  // A bot's model and effort are set on the bot, which its conversations take (design 028 4.1).
                  onChange={(p) => surface.setSettings(sid, p)}
                />
              )
            }
          />
        </>
      )}
      {/* A phone has these at its head. */}
      {!phone && <ThreadLine thread={thread} working={working} menu={menu} onDone={onDone} onStop={() => surface.stop(cid)} fixed={fixed} />}
    </>
  )

  if (face && phone)
    return (
      <div className={IN} data-pane="thread">
        <PhoneFaceHead title="Settings" />
        <BotSettings bot={thread} back={back} />
      </div>
    )

  // The call is the side column on its own thread only; elsewhere the header's pill goes back to it (design 035).
  const inCall = calling === cid && !phone && !face
  const pane = (
    <div className={cn(IN, (side || inCall) && !face && 'flex-1')} data-pane="thread" data-highlight={face ? undefined : own ? sid : cid} inert={sheet}>
      {!face && <HighlightBar sid={own ? sid : cid} />}
      {!face && <PassageMarks sid={own ? sid : cid} />}
      {dialog}
      {phone && renaming !== sid ? (
        <PhoneThreadHead
          thread={thread}
          working={working}
          side={!!side}
          onSide={() => surface.openPane('side')}
          menu={menu}
          onDone={onDone}
          before={
            publishable ? (
              <Publish bot={thread}>
                {(open) => (
                  <Button variant="ghost" phone="act" onClick={() => atOnce(open)}>
                    Publish
                  </Button>
                )}
              </Publish>
            ) : null
          }
          fixed={fixed}
        />
      ) : (
      <div
        className={cn(
          HD,
          'h-auto min-h-12 flex-wrap whitespace-normal',
          // Room for the list's button and search, which a phone has elsewhere (BackToList stands in).
          'in-data-[list=hidden]:pl-22.5 phone:in-data-[list=hidden]:pl-4',
        )}
      >
        {phone && <BackToList />}
        {path.length > 0 && (
          // Part of: the threads above it, each a way back up.
          <nav aria-label="Part of" className="text-muted-foreground text-meta flex min-w-0 flex-none items-center gap-0.5 phone:hidden">
            {path.map((a) => (
              <span key={a.id} className="flex min-w-0 items-center gap-0.5">
                <Pressable
                  type="button"
                  className="hover:text-foreground focus-visible:focus-ring max-w-40 truncate rounded-sm outline-none"
                  onClick={() => surface.openThread(a.id)}
                >
                  {a.title}
                </Pressable>
                <span aria-hidden className="text-faint">›</span>
              </span>
            ))}
          </nav>
        )}
        <Name
          thread={thread}
          beside={mine}
          editing={renaming === sid}
          setEditing={(on) => setRenaming(on && !visitor ? sid : null)}
        />
        {mine && !phone && <BotSwitch bot={sid} own />}
        <span className="text-muted-foreground text-meta truncate select-text phone:hidden">
          {thread.done ? (
            <span className="inline-flex items-center gap-1">
              {I.check}
              {thread.outcome ?? 'done'}
            </span>
          ) : thread.waiting ? (
            thread.waiting
          ) : working ? (
            <span className="inline-flex items-center gap-1.5 text-[var(--live)]">
              <Mk mark="working" small />
              Running
            </span>
          ) : (
            ''
          )}
          {owner &&
            (thread.done ||
            thread.waiting ||
            working
              ? ` · ${owner}`
              : owner)}
        </span>
        <span className="flex-1 phone:hidden" />
        {slack?.url && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => surface.openExternal(slack.url!)}
          >
            <SlackMark className="size-3.5" />
            Open in Slack
          </Button>
        )}
        {side && !face && (
          <Tip label={side.device && !side.under && !side.doc ? 'Device' : 'Side column'}>
            <Button
              variant="ghost"
              size="icon-sm"
              className="wide:hidden"
              aria-label="Side column"
              onClick={() => surface.openPane('side')}
            >
              {side.device && !side.under && !side.doc ? I.device : I.pane}
            </Button>
          </Tip>
        )}
        {publishable && !phone && (
          <Publish bot={thread}>
            {(open) => (
              <Button variant="ghost" size="sm" onClick={open}>
                Publish
              </Button>
            )}
          </Publish>
        )}
        {/* A call on another thread shows here, at the top, where it is seen. */}
        {!phone && voice && <CallPill here={cid} className="max-w-56" />}
        {listHidden && !phone && <NewThread className="phone:h-9" />}
        {/* A phone has it in the menu, and New thread on its home. */}
        {!phone && <InspectLink sid={sid} call={arrived?.call} seq={arrived?.at} />}
      </div>
      )}
      {face ? (
        <BotSettings bot={thread} back={back} />
      ) : (
      <>
      {/* On a phone its name opens them. */}
      {!phone && thread.results.length > 0 && (
        // With the side column open, what it made is listed there.
        <div className={cn(side && !sideHidden && 'wide:hidden')}>
          <Results key={sid} results={thread.results} ring={thread.finish ? (thread.results[thread.results.length - 1]?.id ?? null) : null} />
        </div>
      )}
      <Delivered results={thread.results} />
      {own ? (
        <Conversation sid={sid} />
      ) : lone ? (
        <div className="min-h-0 flex-1" data-conversation-pending />
      ) : (
        <Conversation sid={cid} above={cid !== sid ? sid : undefined} />
      )}
      {/* Not on a bot's page: most of what a bot looks after needs no GitHub. A thread under it asks. Nor in a chat only read here. */}
      {!thread.bot && !visitor && <ConnectCard />}
      {phone ? <Foot>{foot}</Foot> : foot}
      </>
      )}
    </div>
  )
  if ((!side && !inCall) || face) return pane
  const tabs = <SideTabs tab={callTab} other={sideTitle(thread)} onTab={setCallTab} />
  return (
    <div className="flex h-full min-w-0" data-pane-row="thread">
      {pane}
      {/* On a call, the call is the side column (design 035). */}
      {inCall && (callTab === 'call' || !side) ? (
        <SidePane view="call" title={side ? tabs : 'Call'} sheet={sheet}>
          <CallView />
        </SidePane>
      ) : (
        side && <ThreadSide thread={thread} side={side} sheet={sheet} tabs={inCall ? tabs : undefined} />
      )}
    </div>
  )
}
