import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { useMutation } from '@tanstack/react-query'
import type { Ask } from '@opencomputer/sdk/computer'
import {
  Check,
  Eye,
  EyeOff,
  FileUp,
  KeyRound,
  Lock,
  ShieldCheck,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group'
import { cn } from '@/lib/utils'
import { useSurface } from '../hooks'

// A secret the agent asked for: typed or uploaded, put straight in the
// session's sealed store, then the agent is told to continue. The value lives
// only in this form's state until it is sent; it is never logged or kept.

const MAX_FILE = 64 * 1024

// A raised card on the conversation's measure while it waits on the person;
// once settled, one quiet line.
const CARD = 'bg-card max-w-180 rounded-xl border'
const TILE = 'grid size-8 flex-none place-items-center rounded-lg'
// Keep password managers, autofill and cloud spellcheck away from the value.
const PRIVATE = {
  autoComplete: 'off',
  autoCorrect: 'off',
  autoCapitalize: 'off',
  spellCheck: false,
  'data-1p-ignore': true,
  'data-lpignore': 'true',
  'data-bwignore': true,
  'data-form-type': 'other',
} as const

const Name = ({ name, id }: { name: string; id?: string }) => (
  <code
    id={id}
    className="bg-muted text-foreground/85 min-w-0 truncate rounded px-1.5 py-px font-mono text-xs"
  >
    {name}
  </code>
)

export function SecretForm({ ask }: { ask: Ask }) {
  const surface = useSurface()
  const id = useId()
  const req = ask.secret ?? {}
  const name = typeof req.name === 'string' ? req.name : null
  const purpose = typeof req.purpose === 'string' ? req.purpose : null
  const file = req.file === true
  const [value, setValue] = useState('')
  const [shown, setShown] = useState(false)
  const [fileName, setFileName] = useState<string | null>(null)
  const [fileError, setFileError] = useState(false)
  // A file read that finishes after another was chosen, or after unmount, is dropped.
  const fileRead = useRef(0)
  useEffect(
    () => () => {
      fileRead.current++
    },
    [],
  )
  const save = useMutation({
    mutationFn: () => surface.setSecret(ask.sessionId, name!, { value, file }),
    onSuccess: () => setValue(''),
  })
  const open = ask.status === 'open' && !save.isSuccess

  if (!open) {
    const saved = save.isSuccess || ask.status === 'answered'
    return (
      <div className={cn(CARD, 'flex w-fit items-center gap-3 py-2 pr-4 pl-2')}>
        <span className={cn(TILE, 'bg-muted text-muted-foreground')}>
          <KeyRound className="size-4" />
        </span>
        {name ? (
          <Name name={name} />
        ) : (
          <span className="text-meta">A secret</span>
        )}
        <span className="text-muted-foreground text-meta flex flex-none items-center gap-1">
          {saved ? (
            <>
              <Check className="text-status-running size-3.5" />
              Saved
            </>
          ) : ask.status === 'interrupted' ? (
            'Stopped before it was answered'
          ) : (
            'Dismissed'
          )}
        </span>
      </div>
    )
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (value && !save.isPending) save.mutate()
  }
  const busy = save.isPending
  return (
    <form
      onSubmit={submit}
      className={cn(CARD, 'shadow-raised flex gap-3 px-3 py-3')}
    >
      <span className={cn(TILE, 'bg-status-pending-bg text-status-pending')}>
        <KeyRound className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <label
          htmlFor={id}
          className="text-strong block pt-1 font-medium text-pretty"
        >
          {purpose ??
            (name
              ? 'The agent needs a secret to continue.'
              : 'The agent asked for a secret without a name, so it cannot be saved here.')}
        </label>
        {name && (
          <div className="text-meta mt-1 flex min-w-0 items-center">
            <Name name={name} id={`${id}-name`} />
          </div>
        )}
        {name && (
          <div className="mt-3 flex flex-wrap gap-2">
            {file ? (
              <label
                className={cn(
                  'border-input dark:bg-input/30 has-focus-visible:border-ring/60 text-meta flex h-8 min-w-48 flex-1 cursor-pointer items-center gap-2 rounded-lg border px-2.5 transition-colors',
                  busy && 'pointer-events-none opacity-50',
                )}
              >
                <FileUp className="text-muted-foreground size-4 flex-none" />
                <span
                  className={cn(
                    'min-w-0 flex-1 truncate',
                    !fileName && 'text-muted-foreground',
                  )}
                >
                  {fileName ?? 'Choose a file'}
                </span>
                <span className="text-faint flex-none text-xs">
                  up to 64 KB
                </span>
                <input
                  id={id}
                  type="file"
                  className="sr-only"
                  aria-describedby={`${id}-name`}
                  disabled={busy}
                  onChange={(e) => {
                    const read = ++fileRead.current
                    const f = e.target.files?.[0]
                    setValue('')
                    setFileError(false)
                    setFileName(f?.name ?? null)
                    if (!f) return
                    if (f.size > MAX_FILE) return setFileError(true)
                    void f.text().then(
                      (text) => fileRead.current === read && setValue(text),
                      () => fileRead.current === read && setFileError(true),
                    )
                  }}
                />
              </label>
            ) : (
              <InputGroup className="min-w-48 flex-1">
                <InputGroupAddon>
                  <Lock />
                </InputGroupAddon>
                <InputGroupInput
                  {...PRIVATE}
                  id={id}
                  type={shown ? 'text' : 'password'}
                  placeholder="Paste the value"
                  aria-describedby={`${id}-name`}
                  className="font-mono text-[13px] placeholder:font-sans"
                  value={value}
                  disabled={busy}
                  onChange={(e) => setValue(e.target.value)}
                />
                <InputGroupAddon align="inline-end">
                  <InputGroupButton
                    size="icon-xs"
                    aria-label={shown ? 'Hide value' : 'Show value'}
                    aria-pressed={shown}
                    disabled={busy}
                    onClick={() => setShown((s) => !s)}
                  >
                    {shown ? <EyeOff /> : <Eye />}
                  </InputGroupButton>
                </InputGroupAddon>
              </InputGroup>
            )}
            <Button type="submit" disabled={!value || busy}>
              {busy ? 'Saving…' : 'Save'}
            </Button>
          </div>
        )}
        {fileError && (
          <p role="alert" className="text-destructive text-meta mt-1.5">
            Choose a readable text file up to 64 KB.
          </p>
        )}
        {save.isError && (
          <p role="alert" className="text-destructive text-meta mt-1.5">
            Could not save the secret. Please retry.
          </p>
        )}
        <div className="mt-2 flex items-center justify-between gap-3">
          <p className="text-faint flex min-w-0 items-start gap-1.5 text-xs">
            {name && (
              <>
                <ShieldCheck className="mt-px size-3.5 flex-none" />
                Only this session can use it. Never shown in the conversation.
              </>
            )}
          </p>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="text-muted-foreground -mr-1 flex-none"
            onClick={() => surface.dismissAsk(ask.sessionId, ask.id)}
          >
            Dismiss
          </Button>
        </div>
      </div>
    </form>
  )
}
