import { tinykeys } from 'tinykeys'
import { askButtons } from '../store/area-views'
import type { Areas } from '../store/areas-store'
import { focusBox } from './Box'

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
  // `1` to `4`: that button of the selected ask.
  const button = (n: number) =>
    plain(() => {
      const s = areas.get()
      if (s.sel?.kind !== 'ask' || s.held[s.sel.id]) return
      const ask = s.rows.ask.get(s.sel.id)
      const b = ask && askButtons(ask)[n]
      if (ask && b) areas.answer(ask.id, { choice: b.id }, b.label)
    })
  const stand = () => areas.get().loc.screen === 'area'
  return tinykeys(
    window,
    {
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
      z: plain(() => {
        if (!areas.undoAnswer()) areas.undoLast()
      }),
      '[': plain(() => areas.toggleRail()),
      'g n': plain(() => areas.go({ screen: 'needs' })),
      'g s': plain(() => {
        const s = areas.get()
        const work = s.sel?.kind === 'work' ? s.sel.id : s.sel?.kind === 'ask' ? s.rows.ask.get(s.sel.id)?.workId : undefined
        const area = s.loc.screen === 'area' ? s.loc.area : undefined
        areas.go({ screen: 'sessions', filter: work ? { work } : area ? { area } : {} })
      }),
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
