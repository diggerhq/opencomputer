import { useId, useState } from 'react'
import type { Answer, Ask } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Pressable } from '@/components/ui/pressable'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { useSurface } from '../hooks'
import { useIsPhone } from '../phone/context'
import { ACT, LEAD, REST, usePress } from './press'
import { heldKey, useAnswer, useHeld } from '../held'
import { ACTS, BLOCK } from './pane-classes'
import { Rich } from './Rich'
import { headline } from '../store/approval'
import { ApprovalDetail } from './ApprovalDetail'
import { ConnectionForm } from './ConnectionForm'
import { SecretForm } from './SecretForm'

// An ask in the conversation: its buttons while it waits on the person, what
// was said once it has closed (R33).

const ASIDE = 'text-muted-foreground text-meta'
// An ask still waiting on the person; one that is closed goes quiet.
const askCls = (open: boolean) =>
  cn(
    BLOCK,
    // On a phone in the frame of the box, where a question of the thread stands too.
    open ? 'bg-status-pending-bg border-status-pending/25 phone:bg-card phone:border-border phone:rounded-2xl' : 'opacity-70',
  )

type Question = {
  id: string
  text: string
  options: { label: string; description?: string }[]
  multiSelect?: boolean
}

const questionsOf = (ask: Ask): Question[] => {
  const qs = (ask.question?.questions ?? []) as Partial<Question>[]
  return qs.map((q, i) => ({
    id: q.id ?? String(i),
    text: q.text ?? '',
    options: q.options ?? [],
    multiSelect: q.multiSelect,
  }))
}

// Leaving plan mode is asked as an approval of the plan.
const isPlan = (ask: Ask) => ask.approval?.toolName === 'ExitPlanMode'

// What a closed ask shows in place of its buttons.
function answered(ask: Ask): string {
  if (ask.status !== 'answered')
    return ask.status === 'interrupted'
      ? 'Stopped before it was answered'
      : 'Dismissed'
  if (ask.kind === 'connection') return 'Granted'
  const a = (ask.answer ?? {}) as {
    decision?: string
    answers?: { choices?: string[]; text?: string | null }[]
  }
  if (a.decision)
    return a.decision === 'deny'
      ? isPlan(ask)
        ? 'Kept planning'
        : 'Not allowed'
      : a.decision === 'always'
        ? isPlan(ask)
          ? 'Allowed, accepting edits'
          : 'Always allowed'
        : 'Allowed'
  const said = (a.answers ?? []).flatMap((x) => [
    ...(x.choices ?? []),
    ...(x.text ? [x.text] : []),
  ])
  return said.length ? said.join(' · ') : 'Answered'
}

export function AskBlock({ ask }: { ask: Ask }) {
  if (ask.kind === 'approval') return <ApprovalLine ask={ask} />
  const open = ask.status === 'open'
  const closed = open ? null : (
    <div className={cn(ASIDE, 'mt-2')}>{answered(ask)}</div>
  )
  return (
    <div className={askCls(open)}>
      {ask.kind === 'question' ? (
        <Questions ask={ask} />
      ) : ask.kind === 'connection' ? (
        <ConnectionForm ask={ask} />
      ) : (
        <SecretForm ask={ask} />
      )}
      {closed}
    </div>
  )
}

/** An approval's answers: Allow, Always allow when the call can be remembered, Don't allow; a plan's own. */
export function ApprovalActs({ ask }: { ask: Ask }) {
  const surface = useSurface()
  const plan = isPlan(ask)
  const a = ask.approval?.alwaysAllows
  const always = typeof a === 'string' && a ? a : null
  const phone = useIsPhone()
  // A phone's answer waits a moment for its Undo.
  const answer = useAnswer()
  const press = usePress()
  const decide = (decision: 'allow' | 'deny' | 'always', label: string) => {
    const send = () => surface.answer(ask.sessionId, ask.id, { decision })
    press(() => (phone ? answer(heldKey('ask', ask.id), label, send) : send()))
  }
  if (plan)
    return (
      <>
        {/* Without `alwaysAllows` the thread goes back to not asking, so there is one way to approve. */}
        {always && (
          <Button
            size="choice"
            variant="secondary"
            onClick={() => decide('always', 'Approve')}
          >
            Approve, accept edits
          </Button>
        )}
        <Button
          size="choice"
          variant={always ? 'outline' : 'secondary'}
          onClick={() => decide('allow', 'Approve')}
        >
          {always ? 'Approve, ask before edits' : 'Approve'}
        </Button>
        <Button
          size="choice"
          variant="outline"
          onClick={() => decide('deny', 'Keep planning')}
        >
          Keep planning
        </Button>
      </>
    )
  return (
    <>
      <Button
        size="choice"
        variant="secondary"
        onClick={() => decide('allow', 'Allow')}
      >
        Allow
      </Button>
      {always && (
        <Button
          size="choice"
          variant="outline"
          title={`Allows ${always} without asking again in this thread`}
          onClick={() => decide('always', 'Always allow')}
        >
          Always allow
        </Button>
      )}
      <Button
        size="choice"
        variant="outline"
        onClick={() => decide('deny', "Don't allow")}
      >
        Don't allow
      </Button>
    </>
  )
}

// An approval is answered above the box, where the next step stands (Tray), so
// the conversation keeps one line where the call was made: what it asked, and
// once answered, what was said, with the call in full a click away.
function ApprovalLine({ ask }: { ask: Ask }) {
  const [shown, setShown] = useState(false)
  const id = useId()
  const phone = useIsPhone()
  // Answered a moment ago on a phone, it waits for its Undo and no longer on the person.
  const held = useHeld((s) => s.held.includes(heldKey('ask', ask.id)))
  const open = ask.status === 'open' && !held
  return (
    <div className="max-w-140">
      <div className="text-meta flex min-w-0 items-baseline gap-2">
        <span
          aria-hidden
          className={cn(
            'size-1.5 flex-none translate-y-[-1px] self-center rounded-full',
            open ? 'bg-status-pending' : 'bg-faint',
          )}
        />
        <span
          className={cn(
            'min-w-0 truncate',
            open ? 'text-foreground' : 'text-muted-foreground',
          )}
        >
          {headline(ask)}
        </span>
        <span className="text-faint shrink-0">
          {held ? 'Answered' : open ? (phone ? 'Waiting on you' : 'Waiting on your OK, above the box') : answered(ask)}
        </span>
        <Pressable
          type="button"
          aria-expanded={shown}
          aria-controls={id}
          className="text-faint hover:text-foreground focus-visible:focus-ring relative shrink-0 rounded-sm outline-none after:absolute after:-inset-x-2 after:-inset-y-1.5"
          onClick={() => setShown(!shown)}
        >
          {shown ? 'Hide' : 'Details'}
        </Pressable>
      </div>
      {shown && (
        <div id={id} className={cn(BLOCK, 'mt-2')}>
          <ApprovalDetail ask={ask} />
        </div>
      )}
    </div>
  )
}

function Questions({ ask }: { ask: Ask }) {
  const surface = useSurface()
  const phone = useIsPhone()
  const [picked, setPicked] = useState<Record<string, string[]>>({})
  const [typed, setTyped] = useState<Record<string, string>>({})
  const open = ask.status === 'open'
  const qs = questionsOf(ask)
  // One question with one choice is answered by the click itself.
  const direct = qs.length === 1 && !qs[0].multiSelect
  const send = (choices: Record<string, string[]>) =>
    surface.answer(ask.sessionId, ask.id, {
      answers: qs.map((q) => ({
        questionId: q.id,
        choices: choices[q.id] ?? [],
        text: typed[q.id]?.trim() || null,
      })),
    } satisfies Answer)
  const pick = (q: Question, label: string) => {
    if (direct) return send({ [q.id]: [label] })
    const have = picked[q.id] ?? []
    const next = q.multiSelect
      ? have.includes(label)
        ? have.filter((l) => l !== label)
        : [...have, label]
      : [label]
    setPicked({ ...picked, [q.id]: next })
  }
  const said = (q: Question) =>
    (picked[q.id] ?? []).length > 0 || !!typed[q.id]?.trim()
  const anyTyped = qs.some((q) => typed[q.id]?.trim())
  return (
    <>
      {qs.map((q, i) => (
        <div key={q.id} className={i ? 'mt-3' : undefined}>
          <Rich text={q.text} />
          {open && (
            <>
              <div className={ACTS}>
                {q.options.map((o) => {
                  const on = (picked[q.id] ?? []).includes(o.label)
                  return (
                    <Button
                      key={o.label}
                      size="sm"
                      variant={
                        phone
                          ? on
                            ? 'default'
                            : 'ghost'
                          : on
                            ? 'secondary'
                            : 'outline'
                      }
                      className={phone ? cn(ACT, on ? 'rounded-2xl' : REST) : undefined}
                      title={o.description}
                      onClick={() => pick(q, o.label)}
                    >
                      {o.label}
                    </Button>
                  )
                })}
              </div>
              <Input
                aria-label={`Answer: ${q.text}`}
                placeholder="Or type an answer"
                className="bg-card mt-2 h-8 phone:h-11 phone:rounded-xl"
                value={typed[q.id] ?? ''}
                onChange={(e) => setTyped({ ...typed, [q.id]: e.target.value })}
                onKeyDown={(e) => {
                  if (
                    e.key === 'Enter' &&
                    !e.nativeEvent.isComposing &&
                    qs.every(said)
                  )
                    send(picked)
                }}
              />
            </>
          )}
        </div>
      ))}
      {open && (
        <div className={ACTS}>
          {(!direct || anyTyped) && (
            <Button
              size="sm"
              variant={phone ? 'ghost' : 'default'}
              className={phone ? cn(ACT, LEAD) : undefined}
              disabled={!qs.every(said)}
              onClick={() => send(picked)}
            >
              Send
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            className={cn('text-muted-foreground', phone && ACT)}
            onClick={() => surface.dismissAsk(ask.sessionId, ask.id)}
          >
            Skip
          </Button>
        </div>
      )}
    </>
  )
}
