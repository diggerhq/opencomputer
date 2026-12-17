import { tinykeys } from 'tinykeys'
import { askButtons } from '../store/area-views'
import type { Areas } from '../store/areas-store'
import { ASK_KEY } from './AskRow'
import { focusBox } from './box-focus'
import { harnessKeys } from './harness-keys'

// The keys of the view of areas and work (design 025 section 5.7). Two
// states: an editor has the keyboard, or it does not; letters act only when
// it does not. What the box takes for itself while it has the keyboard (the
// arrows in an empty box, Tab, Backspace, Enter) is in Box.tsx.

const typing = (e: KeyboardEvent) => {
  const t = e.target as HTMLElement | null
  return !!t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT' || t.isContentEditable)
}

// A menu or a dialog that is open has the keys.
const layered = () => !!document.querySelector('[role=menu],[role=dialog]')

export function bindAreasKeys(areas: Areas): () => void {
  const plain = (fn: (e: KeyboardEvent) => void) => (e: KeyboardEvent) => {
    if (typing(e) || e.metaKey || e.ctrlKey || e.altKey || layered()) return
    e.preventDefault()
    fn(e)
  }
  // `1` to `4`: that button of the selected ask. An approval of a session is
  // decided at once; what is answered in a field (`provide`, a plan, a
  // secret) is opened by its row, which listens for ASK_KEY.
  const button = (n: number) =>
    plain(() => {
      const s = areas.get()
      if (s.sel?.kind !== 'ask') return
      const id = s.sel.id
      const ask = s.rows.ask.get(id)
      const opens = () => window.dispatchEvent(new CustomEvent(ASK_KEY, { detail: { ask: id, n } }))
      if (ask) {
        const b = askButtons(ask)[n]
        if (b) areas.answer(ask.id, { choice: b.id }, b.label)
        else if (!ask.options.length && n === 0) opens()
        return
      }
      const item = s.needs.needs.find((x) => x.from === 'session' && x.ask.id === id)
      if (item?.from !== 'session') return
      const k = harnessKeys(item.ask)[n]
      if (k && 'decision' in k) void areas.answerSession(item.session.id, id, { decision: k.decision })
      else if (k) opens()
    })
  const stand = () => areas.get().loc.screen === 'area'
  return tinykeys(
    window,
    {
      // Sequences first: tinykeys fires the first binding that matches, so
      // `n` listed before `g n` would take its second key.
      'g n': plain(() => areas.go({ screen: 'needs' })),
      'g s': plain(() => {
        const s = areas.get()
        const askWork = (id: string) => {
          const item = s.needs.needs.find((x) => x.from === 'session' && x.ask.id === id)
          return s.rows.ask.get(id)?.workId ?? (item?.from === 'session' ? (item.session.workId ?? undefined) : undefined)
        }
        const work = s.sel?.kind === 'work' ? s.sel.id : s.sel?.kind === 'ask' ? askWork(s.sel.id) : undefined
        const area = s.loc.screen === 'area' ? s.loc.area : undefined
        areas.go({ screen: 'sessions', filter: work ? { work } : area ? { area } : {} })
      }),
      j: plain(() => areas.move(1)),
      k: plain(() => areas.move(-1)),
      ArrowDown: plain(() => areas.move(1)),
      ArrowUp: plain(() => areas.move(-1)),
      Enter: (e) => {
        // A button or a link under the cursor keeps its Enter.
        const t = e.target as HTMLElement | null
        if (t?.closest('button,a,[role=menuitem],[role=option]')) return
        plain(() => areas.focusSelected())(e)
      },
      o: plain(() => areas.focusSelected()),
      r: plain(() => focusBox()),
      n: plain(() => {
        if (!stand()) return
        areas.newWork()
        focusBox()
      }),
      e: plain(() => {
        const s = areas.get()
        if (s.sel?.kind === 'work') areas.done(s.sel.id)
      }),
      '1': button(0),
      '2': button(1),
      '3': button(2),
      '4': button(3),
      z: plain(() => void areas.undoLast()),
      '[': plain(() => areas.toggleRail()),
      'Shift+?': plain(() => areas.setKeysSheet(true)),
      Escape: (e) => {
        if (areas.get().keysSheet) return areas.setKeysSheet(false)
        // A menu closes itself; an editor blurs itself (the first Esc).
        if (layered()) return
        if (typing(e)) return (e.target as HTMLElement).blur()
        if (areas.esc()) e.preventDefault()
      },
    },
    { ignore: (e) => e.repeat || e.isComposing },
  )
}
