import { lazy, Suspense, useRef, type ReactNode, type RefObject } from 'react'
import { X } from 'lucide-react'
import type { NeedRow } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Pressable } from '@/components/ui/pressable'
import { cn } from '@/lib/utils'
import { useHome, useS, useSurface } from '../hooks'
import { Composer } from '../ui/Composer'
import { SubscriptionNotice } from '../ui/SubscriptionNotice'
import { usePath } from '../ui/home-row'
import { I } from '../ui/icons'
import { TRAY } from '../ui/pane-classes'
import { NeedAsk } from '../ui/NeedAsk'
import { atHome } from '../host'
import { Bots } from '../ui/Bots'
import { Scheduled } from '../ui/Scheduled'
import { SettingsPickers } from '../ui/SettingsPickers'
import { StartAs } from '../ui/StartAs'
import { BOT_PLACEHOLDER } from '../ui/start-thread'
import { ThreadPane } from '../ui/ThreadPane'
import { PhoneContext } from './context'
import { heldKey, useAnswerNeed, useHeld, useReply } from '../held'
import { Foot } from './kit'
import { useShown } from './nav'
import { PhoneCall } from './PhoneCall'
import { PhoneDrawer } from './PhoneDrawer'
import { PhoneHome } from './PhoneHome'
import { PhoneRowMenu } from './PhoneRowMenu'
import { useSwipes } from './swipe'
import { useViewport } from './viewport'

const Review = lazy(() => import('../ui/Review'))

// The surface at phone width (work 195): the wide layout with its sidebar tucked away. Home or a
// thread has the screen, the box at its foot; the list slides in over it from the left, and what is in
// a thread from the right. The same store, home, list and thread page; only the frame differs.

// The part of the window a keyboard leaves, in `root`, the surface's own element.
export function PhoneFrame({ root, children }: { root: RefObject<HTMLElement | null>; children: ReactNode }) {
  useViewport(root)
  return <div className="relative flex h-full flex-col">{children}</div>
}

export function PhoneApp({ me }: { me?: ReactNode }) {
  const surface = useSurface()
  const loc = useShown()
  const ready = useS((s) => s.ready)
  const { need, from } = useAnswering()
  const root = useRef<HTMLDivElement>(null)
  // Search is opened from the list, and back is to it.
  const list = loc.pane === 'threads' || loc.pane === 'search'
  useSwipes(root)
  return (
    <PhoneContext.Provider value={true}>
      <div ref={root} className="relative flex min-h-0 flex-1 flex-col overflow-clip">
      {loc.thread ? (
        <section className="@container flex min-h-0 flex-1 flex-col overflow-hidden pt-[env(safe-area-inset-top)]" id="thread" inert={list}>
          {ready && <ThreadPane key={loc.thread} sid={loc.thread} settings={loc.settings} sheet={loc.pane === 'side'} />}
        </section>
      ) : (
        <div className="contents" inert={list}>
          <header className="relative z-5 mt-[env(safe-area-inset-top)] flex h-12 flex-none items-center px-1">
            <Button variant="ghost" size="icon-touch" className="[&_svg]:size-[1.125rem]" aria-label="Threads" onClick={() => surface.openPane('threads')}>
              {I.side}
            </Button>
            {/* Whose app this is, at a glance: the mark and the name, centred over home. */}
            <span className="text-muted-foreground pointer-events-none absolute inset-x-0 mx-auto flex w-fit items-center gap-2 text-sm font-medium select-none">
              <img src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" className="size-5 rounded-sm" />
              OpenComputer
            </span>
          </header>
          <div className="relative min-h-0 flex-1">{ready && (loc.scheduled ? <Scheduled /> : loc.bots ? <Bots /> : <PhoneHome />)}</div>
          {/* Being answered, a question has the screen: the rest steps back, and a tap on it leaves. */}
          {need && <Pressable type="button" aria-label="Not now" className="bg-background/70 animate-in fade-in-0 absolute inset-0 z-6 duration-200" onClick={leave} />}
          {atHome(loc) && <Foot fade>{need ? <AnswerBox need={need} from={from} /> : <NewBox focus={loc.start} />}</Foot>}
        </div>
      )}
      {loc.result && (
        <Suspense fallback={null}>
          <Review key={loc.result} resultId={loc.result} />
        </Suspense>
      )}
      <PhoneDrawer open={list} me={me} />
      <PhoneRowMenu />
      {ready && <PhoneCall />}
      </div>
    </PhoneContext.Provider>
  )
}

// The question of home taken up in the box, while it is still open and not answered a moment ago.
function useAnswering() {
  const id = useReply((s) => s.need)
  const held = useHeld((s) => s.held)
  const row = useHome().needsYou.find((r) => r.kind === 'need' && r.id === id && !held.includes(heldKey('need', r.id)))
  const need = useS((s) => (row ? s.rows.need.get(row.id) : undefined))
  return { need, from: usePath(row?.threadId ?? '', row?.topId ?? '') }
}

const leave = () => {
  useReply.setState({ need: null })
  ;(document.activeElement as HTMLElement | null)?.blur()
}

function NewBox({ focus }: { focus: boolean }) {
  const surface = useSurface()
  const settings = useS((s) => s.startSettings)
  const bot = useS((s) => s.startBot)
  return (
    <>
      <SubscriptionNotice />
      <Composer
        draftKey="new"
        placeholder={bot ? BOT_PLACEHOLDER : 'A question or a fix…'}
        // eslint-disable-next-line jsx-a11y/no-autofocus
        autoFocus={focus}
        // Started from New, the thread takes its place: back is where the person was before.
        onSend={(text) => void (bot ? surface.startBot(text, { settings, replace: focus }) : surface.start(text, { open: true, draftKey: 'new', settings, replace: focus }))}
        tools={
          <div data-start-as className="flex min-w-0 items-center gap-1">
            <StartAs />
            <SettingsPickers value={settings} onChange={(p) => surface.setStartSettings(p)} />
          </div>
        }
      />
    </>
  )
}

// The box with a question over it, which it answers.
function AnswerBox({ need, from }: { need: NeedRow; from: string }) {
  const surface = useSurface()
  const answer = useAnswerNeed()
  const key = `need:${need.id}`
  return (
    <Composer
      key={key}
      draftKey={key}
      placeholder="Answer…"
      noFiles
      above={
        <section aria-label="Answering" data-tray="asks" className={cn(TRAY, 'max-h-[40dvh] overflow-y-auto overscroll-contain rounded-t-[calc(var(--radius-2xl)-1px)] py-2.5 pr-12 pl-3.5')}>
          <p className="text-muted-foreground text-meta truncate">{from}</p>
          <div className="text-pretty break-words font-medium">
            <NeedAsk need={need} />
          </div>
          <Button variant="ghost" size="icon-touch" className="absolute top-0 right-0" aria-label="Not now" onClick={leave}>
            <X />
          </Button>
        </section>
      }
      onSend={(text) => {
        // Undone, it is being written again.
        answer(need, { text, box: key }, () => useReply.setState({ need: need.id }))
        surface.setDraft(key, '')
        leave()
      }}
    />
  )
}
