import { useRef } from 'react'

/** What had focus when a dialog opened. A menu's item is gone by the time it closes: then the button of the menu. */
function openerNow(): HTMLElement | null {
  const el = document.activeElement
  const menu = el?.closest('[role=menu]')?.getAttribute('aria-labelledby')
  const opener = menu ? document.getElementById(menu) : el
  return opener instanceof HTMLElement && opener !== document.body
    ? opener
    : null
}

/**
 * Focus goes back to what opened a dialog. Radix does it for a dialog with a
 * trigger of its own, and most here are opened by state.
 */
export function useReturnFocus() {
  const opener = useRef<HTMLElement | null>(null)
  return {
    remember: () => {
      opener.current = openerNow()
    },
    giveBack: (event: Event) => {
      if (event.defaultPrevented) return
      // What was confirmed may have put the caret somewhere itself.
      const taken =
        document.activeElement && document.activeElement !== document.body
      if (taken || !opener.current?.isConnected) return
      event.preventDefault()
      opener.current.focus()
    },
  }
}
