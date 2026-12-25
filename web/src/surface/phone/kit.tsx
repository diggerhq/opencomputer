import { createContext, useContext, useLayoutEffect, useRef, type ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { useS } from '../hooks'
import { ago } from '../ui/day-label'
import { ChevronLeft } from 'lucide-react'

// What the phone's screens share (work 195): the frame of a screen, its bar, and a list that keeps
// its place when the person comes back to it.

// True inside the phone's layout: a thread's back arrow goes back, rather than to a list beside it.
export const PhoneContext = createContext(false)
export const useIsPhone = () => useContext(PhoneContext)

// Where each list was scrolled to, for this page's life: coming back lands where the person left.
const kept = new Map<string, number>()

export function useKeptScroll(key: string) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.scrollTop = kept.get(key) ?? 0
    const on = () => kept.set(key, el.scrollTop)
    el.addEventListener('scroll', on, { passive: true })
    return () => el.removeEventListener('scroll', on)
  }, [key])
  return ref
}

// A screen that scrolls under its bar. `foot`: what stays at its foot (a box, the tabs' room).
export function Screen(props: {
  scrollKey: string
  bar: ReactNode
  children: ReactNode
  foot?: ReactNode
  className?: string
}) {
  const ref = useKeptScroll(props.scrollKey)
  return (
    <div className="absolute inset-0 flex flex-col">
      {props.bar}
      <div
        ref={ref}
        data-phone-scroll=""
        className={cn('min-h-0 flex-1 overflow-y-auto overscroll-contain', props.className)}
      >
        {props.children}
      </div>
      {props.foot}
    </div>
  )
}

// A tab's own bar: its name, large, and what stands at its right.
export function TabBar({ title, right }: { title: string; right?: ReactNode }) {
  return (
    <header className="flex h-14 flex-none items-center gap-2 px-4 pt-[env(safe-area-inset-top)] box-content">
      <h1 className="text-strong min-w-0 flex-1 truncate text-[1.375rem] font-semibold tracking-tight">
        {title}
      </h1>
      {right}
    </header>
  )
}

// A pushed screen's bar: back, what it is, a line under it.
export function BackBar(props: { title: string; sub?: ReactNode; onBack: () => void; right?: ReactNode }) {
  return (
    <header className="flex h-14 flex-none items-center gap-1 border-b border-border/60 pr-2 pl-1 pt-[env(safe-area-inset-top)] box-content">
      <button
        type="button"
        aria-label="Back"
        onClick={props.onBack}
        className="text-foreground active:bg-pressed flex size-11 flex-none items-center justify-center rounded-full outline-none "
      >
        <ChevronLeft className="size-6" strokeWidth={1.75} />
      </button>
      <div className="min-w-0 flex-1">
        <div className="text-strong truncate text-[0.9375rem] leading-5 font-semibold">{props.title}</div>
        {props.sub && <div className="text-muted-foreground truncate text-xs leading-4">{props.sub}</div>}
      </div>
      {props.right}
    </header>
  )
}

export function SectionHead({ children, count, first }: { children: ReactNode; count?: number; first?: boolean }) {
  return (
    <h2 className={cn('text-muted-foreground px-4 pb-1.5 text-meta font-medium', first ? 'pt-1' : 'pt-6')}>
      {children}
      {count ? <span className="text-faint ml-1.5 tabular-nums">{count}</span> : null}
    </h2>
  )
}

// "12m", "3h", then the day: how long ago, as a chat list says it.
export const short = (at: string | number | null | undefined) => ago(at)

// Where a row came from: its top-level thread, then the thread in it when that is another.
export function usePath(threadId: string, topId: string): string {
  return useS((s) => {
    const title = (id: string) => s.rows.session.get(id)?.title || 'New thread'
    return threadId === topId ? title(topId) : `${title(topId)} › ${title(threadId)}`
  })
}
