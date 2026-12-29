import { useRef, useState, type KeyboardEvent } from 'react'
import type { SettingsPatch } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { Kbd } from '@/components/ui/kbd'
import { Pressable } from '@/components/ui/pressable'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { useSurface } from '../hooks'
import { useIsPhone } from '../phone/context'
import { oneLayer } from './one-layer'
import { SettingsPickers } from './SettingsPickers'
import { BOT_PLACEHOLDER } from './start-thread'

// The list's "+" by Bots: what a bot is for, said where one is made. A kind fills the box with words to start from,
// which the person makes their own; what they send is the bot's first message, as from Home's box (design 028 8.1).

const BOT_KINDS: { label: string; hint: string; text: string }[] = [
  {
    label: 'Watch a repository',
    hint: 'Pull requests, CI and issues, fixed or flagged as they come',
    text: 'Look after the repository <owner/name>: keep an eye on its pull requests, CI and new issues, fix what you can and tell me what needs me.',
  },
  {
    label: 'A daily digest',
    hint: 'What happened, read for you and summed up each morning',
    text: 'Every weekday at 9, read what happened in <Slack channels, Linear, GitHub> since the day before and send me a short digest of what matters.',
  },
  {
    label: 'Triage what comes in',
    hint: 'New issues, alerts or requests sorted and answered',
    text: 'Triage new <issues, alerts, support requests> as they come in: sort them, answer or fix what you can, and raise the rest to me.',
  },
  {
    label: 'Keep an eye on something',
    hint: 'A metric, a page, a competitor: told when it changes',
    text: 'Check <a metric, a page, a competitor> every day and tell me when something changes that I should know about.',
  },
]

export function NewBot({ close }: { close: () => void }) {
  const surface = useSurface()
  const phone = useIsPhone()
  const [text, setText] = useState('')
  const [settings, setSettings] = useState<SettingsPatch>({})
  const box = useRef<HTMLTextAreaElement>(null)
  const ready = !!text.trim()
  const make = () => {
    if (!ready) return
    close()
    void surface.startBot(text.trim(), { settings })
  }
  // A kind's words, with its first <placeholder> selected to be written over.
  const pick = (kindText: string) => {
    setText(kindText)
    requestAnimationFrame(() => {
      const el = box.current
      if (!el) return
      el.focus()
      const from = kindText.indexOf('<')
      const to = kindText.indexOf('>', from)
      if (from >= 0 && to > from) el.setSelectionRange(from, to + 1)
      else el.setSelectionRange(kindText.length, kindText.length)
    })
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
      >
        <div className="flex-none px-5 pt-4 pb-3">
          <DialogTitle className="text-base font-medium">New bot</DialogTitle>
          <DialogDescription className="text-muted-foreground mt-1 text-sm">
            A bot looks after something for you, for as long as it matters: it keeps its own notes, runs on its own
            schedule and tells you when something needs you. What kind?
          </DialogDescription>
        </div>
        <div className="flex min-h-0 flex-col gap-1 overflow-y-auto px-3 phone:flex-1">
          {BOT_KINDS.map((k) => (
            <Pressable
              key={k.label}
              type="button"
              data-kind={k.label}
              className={cn(
                'hover:bg-hover flex flex-col items-start rounded-lg px-2.5 py-2 text-left',
                text === k.text && 'bg-row-selected',
              )}
              onClick={() => pick(k.text)}
            >
              <span className="text-sm">{k.label}</span>
              <span className="text-muted-foreground text-meta">{k.hint}</span>
            </Pressable>
          ))}
          <Textarea
            ref={box}
            aria-label="What the bot should look after"
            placeholder={`${BOT_PLACEHOLDER} Or pick a kind above.`}
            rows={4}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={keys}
            className="mt-2 min-h-24"
          />
        </div>
        <div className="flex flex-none flex-wrap items-center gap-1 pt-3 pr-3 pb-3 pl-3 phone:pb-[max(0.75rem,env(safe-area-inset-bottom))]">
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
