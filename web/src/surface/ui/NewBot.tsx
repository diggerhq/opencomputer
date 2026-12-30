import { useState, type KeyboardEvent } from 'react'
import type { SettingsPatch } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { Kbd } from '@/components/ui/kbd'
import { Textarea } from '@/components/ui/textarea'
import { useSurface } from '../hooks'
import { useIsPhone } from '../phone/context'
import { oneLayer } from './one-layer'
import { SettingsPickers } from './SettingsPickers'

// The list's "+" by Bots: what a bot is for, said where one is made, and a sentence to finish. It is open ended on
// purpose, as what people make bots for is not known yet. What they send is the bot's first message, as from Home's
// box (design 028 8.1).

const START = 'I want a bot to '

export function NewBot({ close }: { close: () => void }) {
  const surface = useSurface()
  const phone = useIsPhone()
  const [from] = useState(() => document.activeElement)
  const [text, setText] = useState(START)
  const [settings, setSettings] = useState<SettingsPatch>({})
  const ready = !!text.trim() && text.trim() !== START.trim()
  const make = () => {
    if (!ready) return
    close()
    void surface.startBot(text.trim(), { settings })
  }
  const keys = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      make()
    }
  }
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent
        showCloseButton={false}
        className="top-[12vh] flex max-h-[76vh] translate-y-0 flex-col gap-0 overflow-hidden rounded-xl p-0 sm:max-w-140 phone:inset-0 phone:h-dvh phone:max-h-none phone:max-w-none phone:translate-x-0 phone:rounded-none phone:border-0 phone:pt-[env(safe-area-inset-top)]"
        onEscapeKeyDown={oneLayer}
        // Closed without a bot, the keyboard is back where it was; a bot made has put it in its own box.
        onCloseAutoFocus={() => document.activeElement === document.body && from instanceof HTMLElement && from.focus()}
      >
        <div className="flex-none px-5 pt-4 pb-3">
          <DialogTitle className="text-base font-medium">New bot</DialogTitle>
          <DialogDescription className="text-muted-foreground mt-1 text-sm">
            A bot looks after something for you, for as long as it matters: it keeps its own notes, runs on its own
            schedule and tells you when something needs you.
          </DialogDescription>
        </div>
        <div className="flex min-h-0 flex-col px-3 phone:flex-1">
          <Textarea
            aria-label="What the bot should do"
            rows={4}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={keys}
            // Written on from the end of the sentence.
            // eslint-disable-next-line jsx-a11y/no-autofocus
            autoFocus
            onFocus={(e) => e.currentTarget.setSelectionRange(e.currentTarget.value.length, e.currentTarget.value.length)}
            className="min-h-24"
          />
        </div>
        <div className="flex flex-none flex-wrap items-center gap-1 p-3 phone:pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
            <SettingsPickers value={settings} onChange={(p) => setSettings((s) => ({ ...s, ...p }))} />
          </div>
          <Button size="choice" variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button size="choice" variant={ready ? 'default' : 'secondary'} disabled={!ready} onClick={make}>
            Make the bot
            {!phone && <Kbd className="pointer-coarse:hidden">⌘↵</Kbd>}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
