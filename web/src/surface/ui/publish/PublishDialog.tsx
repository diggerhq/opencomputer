import { useEffect, useRef, useState } from 'react'
import { makeId, Refused } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { Spinner } from '@/components/ui/spinner'
import {
  TaskBody,
  TaskDialog,
  TaskFoot,
  TaskHead,
  TaskPart,
} from '@/components/task-dialog'
import { useS, useSchedules, useSurface } from '../../hooks'
import type { ThreadView } from '../../store/views'
import { useBotUses, type Used } from '../bot-uses'
import { AddAccount } from './AddAccount'
import { AudienceChoice } from './AudienceChoice'
import { DocStep } from './DocStep'
import {
  audienceOf,
  docMoved,
  grantsOf,
  keyOf,
  passing,
  publishedBefore,
  refusedEntry,
  suggested,
  whyNotPublished,
  type Entry,
  type Who,
} from './publish-form'
import { Step, Trouble } from './Trouble'
import { UsesPart } from './UsesPart'

const NO_DOC = { text: '', rev: 0 }
const focus = (el: HTMLElement | null) => el?.focus()

/** Makes a bot others can talk to from a private one (design 033 5): who, with what, knowing what. */
export function PublishDialog({
  bot,
  onClose,
}: {
  bot: ThreadView
  onClose: () => void
}) {
  const surface = useSurface()
  const schedules = useSchedules(bot.id)
  const fed = useS((s) => s.rows.doc.get(bot.id)) ?? NO_DOC
  // Asked for when a refused publish knew of a newer one than the feed had brought.
  const [fetched, setFetched] = useState(NO_DOC)
  const [docUnread, setDocUnread] = useState(false)
  const now = fetched.rev > fed.rev ? fetched : fed
  const uses = useBotUses(bot.id, true, true)
  const { used, more, loading, showMore, reading, failed: unread } = uses
  // All of it is weighed here, not its first page. A page that failed is asked for again by the person.
  useEffect(() => {
    if (more && !loading && !unread) showMore()
  }, [more, loading, unread, showMore])

  const [who, setWho] = useState<Who>({ everyone: true, named: new Set() })
  const [moved, setMoved] = useState<Record<string, boolean>>({})
  const [added, setAdded] = useState<Entry[]>([])
  // The repositories it may write to, by key.
  const [writes, setWrites] = useState<ReadonlySet<string>>(new Set())
  // The Doc as it was when it was read here: what is published is what was read, also when the bot writes on.
  // Until then it is the bot's own.
  const [held, setHeld] = useState<{ text: string; rev: number } | null>(null)
  const [edit, setEdit] = useState<string | null>(null)
  // The revision a refused publish named, which may be here before the Doc is.
  const [named, setNamed] = useState(0)
  const [atDoc, setAtDoc] = useState(false)
  const leftDoc = useRef(false)
  const [sending, setSending] = useState(false)
  const [failed, setFailed] = useState<{ e: unknown } | null>(null)
  // The same for the same press repeated: an answer lost on the way does not make a second bot.
  const attempt = useRef<{ key: string; body: string } | null>(null)

  const ticked = (e: Entry | Used) =>
    moved[keyOf(e)] ?? (!('last' in e) || suggested(e))
  const given = [...used, ...added].filter(ticked)
  const { text: read, rev } = held ?? now
  const text = edit ?? read
  const latest = Math.max(now.rev, named)
  const docChanged = latest > rev
  const before = failed && publishedBefore(failed.e)
  const nobody = !who.everyone && !who.named.size
  // What could not be read is not given either, and that is said: it stops nobody.
  const ready =
    !sending &&
    !nobody &&
    !reading &&
    !docChanged &&
    !before &&
    (!more || unread)

  const letWrite = (e: Entry, on: boolean) => {
    const next = new Set(writes)
    if (on) next.add(keyOf(e))
    else next.delete(keyOf(e))
    setWrites(next)
    // That it is published already is so whatever is ticked.
    if (!before) setFailed(null)
  }
  const tick = (e: Entry, on: boolean) => {
    setMoved((m) => ({ ...m, [keyOf(e)]: on }))
    // Ticked again, it starts able to read.
    letWrite(e, false)
  }
  const openDoc = () => {
    setHeld((h) => h ?? { text: now.text, rev: now.rev })
    setAtDoc(true)
  }
  const closeDoc = () => {
    leftDoc.current = true
    setAtDoc(false)
  }

  const getDoc = async (to: number) => {
    setDocUnread(false)
    try {
      const doc = await surface.readDoc(bot.id)
      setFetched(doc)
      setDocUnread(doc.rev < to)
    } catch {
      setDocUnread(true)
    }
  }
  const openBefore = (id: string) => {
    onClose()
    surface.openSettings(id)
  }

  const publish = async () => {
    if (!ready) return
    const body = {
      doc: text,
      docRev: rev,
      audience: audienceOf(who),
      grants: grantsOf(given, writes),
    }
    const said = JSON.stringify(body)
    if (attempt.current?.body !== said)
      attempt.current = { key: makeId('op'), body: said }
    setSending(true)
    setFailed(null)
    try {
      const made = await surface.publishBot(bot.id, body, attempt.current.key)
      onClose()
      surface.openSettings(made.id)
    } catch (e) {
      // Answered, so the next press is another request; one that could not be answered yet is asked again.
      if (e instanceof Refused && !passing(e)) attempt.current = null
      const to = docMoved(e)
      if (to === null) setFailed({ e })
      else {
        setNamed(to)
        if (to > now.rev) void getDoc(to)
      }
      setSending(false)
    }
  }

  const getting = latest > now.rev && !docUnread
  const keepMine =
    held && edit !== null ? (
      <Step onClick={() => setHeld({ text: read, rev: latest })}>
        Keep mine
      </Step>
    ) : null
  const refusal = () => {
    if (docChanged && docUnread && latest > now.rev)
      return (
        <Trouble
          steps={
            <>
              <Step onClick={() => void getDoc(latest)}>Try again</Step>
              {keepMine}
            </>
          }
        >
          Its Doc changed, and the new one could not be read.
        </Trouble>
      )
    if (docChanged && !getting)
      return (
        <Trouble
          steps={
            <>
              <Step
                onClick={() => {
                  setHeld({ text: now.text, rev: now.rev })
                  setEdit(null)
                }}
              >
                Use the new one
              </Step>
              {keepMine}
            </>
          }
        >
          Its Doc changed while this was open.
        </Trouble>
      )
    if (docChanged || !failed) return null
    const key = refusedEntry(failed.e)
    const about = given.find((e) => keyOf(e) === key)
    return (
      <Trouble
        steps={
          about ? (
            <Step onClick={() => tick(about, false)}>Leave it out</Step>
          ) : null
        }
      >
        {whyNotPublished(failed.e, about)}
      </Trouble>
    )
  }
  // Nothing went wrong and nothing is asked: the Doc moved on under the press.
  const news = () => {
    if (docChanged)
      return (
        <span role="status" className="flex items-center gap-2">
          <Spinner size={14} /> Its Doc changed. Getting the new one…
        </span>
      )
    return named && !held && !sending ? (
      <span role="status">Its Doc changed. This is the new one.</span>
    ) : null
  }

  return (
    <TaskDialog
      open
      onOpenChange={(open) => !open && !sending && onClose()}
      onEscapeKeyDown={(e) => {
        if (!atDoc) return
        e.preventDefault()
        closeDoc()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault()
          if (atDoc) closeDoc()
          else if (before) openBefore(before)
          else void publish()
        }
      }}
    >
      {atDoc ? (
        <DocStep text={text} onChange={setEdit} onDone={closeDoc} />
      ) : (
        <>
          <TaskHead title={`Publish ${bot.title}`} />
          <TaskBody>
            <TaskPart title="Who can talk to it">
              <AudienceChoice who={who} onChange={setWho} />
            </TaskPart>
            <TaskPart
              title="What it can use"
              aside={
                <AddAccount
                  bot={bot.id}
                  have={new Set([...used, ...added].map(keyOf))}
                  onAdd={(e) => setAdded((a) => [...a, e])}
                />
              }
            >
              <UsesPart
                used={used}
                added={added}
                unread={unread ? uses.again : null}
                reading={reading || (more && !unread)}
                ticked={ticked}
                onTick={tick}
                writes={writes}
                onWrite={letWrite}
              />
            </TaskPart>
            <div className="flex items-center gap-4 border-t px-5 py-3.5">
              <p className="text-muted-foreground min-w-0 flex-1 text-sm text-pretty">
                {text.trim()
                  ? 'It starts fresh from its Doc. Your chats stay yours.'
                  : 'Its Doc is empty, so it knows only its name.'}
                {schedules.length
                  ? ' Its schedules stay with your private bot.'
                  : null}
              </p>
              <Button
                ref={(el) => {
                  if (!el || !leftDoc.current) return
                  leftDoc.current = false
                  el.focus()
                }}
                size="sm"
                variant="outline"
                phone="act"
                onClick={openDoc}
              >
                {text.trim() ? 'Read the Doc' : 'Write it'}
              </Button>
            </div>
          </TaskBody>
          <TaskFoot error={refusal()} note={news()}>
            <Button
              size="choice"
              variant="ghost"
              disabled={sending}
              onClick={onClose}
            >
              Cancel
            </Button>
            {before ? (
              <Button
                ref={focus}
                size="choice"
                onClick={() => openBefore(before)}
              >
                Open it
              </Button>
            ) : (
              <Button
                size="choice"
                disabled={!ready}
                onClick={() => void publish()}
              >
                {sending ? <Spinner /> : null}
                Publish <Kbd className="phone:hidden">⌘↵</Kbd>
              </Button>
            )}
          </TaskFoot>
        </>
      )}
    </TaskDialog>
  )
}
