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
import { whenInWords } from '../../store/schedule-words'
import type { ThreadView } from '../../store/views'
import { useBotUses, type Used } from '../bot-uses'
import { I } from '../icons'
import { AudienceChoice } from './AudienceChoice'
import { DocPart } from './DocPart'
import { usePeople } from './people'
import {
  audienceOf,
  canUseLine,
  docMoved,
  grantsOf,
  keyOf,
  refusedEntry,
  suggested,
  passing,
  whyNotGiven,
  whyNotPublished,
  type Entry,
  type Who,
} from './publish-form'
import { UsesPart } from './UsesPart'

/** Makes a bot others can talk to from a private one (design 031 7): who, with what, knowing what. */
export function PublishDialog({
  bot,
  onClose,
}: {
  bot: ThreadView
  onClose: () => void
}) {
  const surface = useSurface()
  const people = usePeople()
  const schedules = useSchedules(bot.id)
  const doc = useS((s) => s.rows.doc.get(bot.id))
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
  // The Doc as it was when this opened: what is published is what was read here, also when the bot writes on.
  const [base, setBase] = useState({
    text: doc?.text ?? '',
    rev: doc?.rev ?? 0,
  })
  const [edit, setEdit] = useState<string | null>(null)
  // The revision a refused publish named, which may be here before the Doc is.
  const [named, setNamed] = useState(0)
  const [editing, setEditing] = useState(false)
  const [sending, setSending] = useState(false)
  const [failed, setFailed] = useState<{ e: unknown } | null>(null)
  // The same for the same press repeated: an answer lost on the way does not make a second bot.
  const attempt = useRef<{ key: string; body: string } | null>(null)

  const ticked = (e: Entry | Used) =>
    moved[keyOf(e)] ?? (!('last' in e) || suggested(e))
  const given = [...used, ...added].filter(ticked)
  const text = edit ?? base.text
  const latest = Math.max(doc?.rev ?? 0, named)
  const docChanged = latest > base.rev
  const org = people?.org ?? 'your organization'
  const nobody = !who.everyone && !who.named.size

  const refusedKey = failed ? refusedEntry(failed.e) : null
  const about = given.find((e) => keyOf(e) === refusedKey)
  // What could not be read is not given either, and that is said: it stops nobody.
  const ready =
    !sending && !nobody && !reading && !docChanged && (!more || unread)

  const letWrite = (e: Entry, on: boolean) => {
    const next = new Set(writes)
    if (on) next.add(keyOf(e))
    else next.delete(keyOf(e))
    setWrites(next)
    setFailed(null)
  }

  const publish = async () => {
    if (!ready) return
    const body = {
      doc: text,
      docRev: base.rev,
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
      surface.openThread(made.id)
    } catch (e) {
      // Answered, so the next press is another request; one that could not be answered yet is asked again.
      if (e instanceof Refused && !passing(e)) attempt.current = null
      setNamed(docMoved(e) ?? 0)
      setFailed({ e })
      setSending(false)
    }
  }

  return (
    <TaskDialog
      open
      onOpenChange={(open) => !open && !sending && onClose()}
      onEscapeKeyDown={(e) => {
        if (!editing) return
        e.preventDefault()
        setEditing(false)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault()
          void publish()
        }
      }}
    >
      <TaskHead title={`Publish ${bot.title}`}>
        This makes a new bot that other people can talk to. Your private bot
        stays as it is, with its chats, files and schedules.
      </TaskHead>
      <TaskBody>
        <TaskPart title="Who can talk to it">
          <AudienceChoice who={who} onChange={setWho} />
        </TaskPart>
        <TaskPart
          title="What it can use"
          about={
            used.length || added.length
              ? 'What’s ticked is all it gets. For anything else it asks you, and you say yes or no.'
              : undefined
          }
        >
          {reading ? (
            <p
              role="status"
              className="text-muted-foreground flex items-center gap-2 px-2 py-1.5 text-xs"
            >
              <Spinner /> Reading what it has used…
            </p>
          ) : (
            <UsesPart
              bot={bot.id}
              used={used}
              added={added}
              since={uses.since}
              unread={unread ? uses.again : null}
              reading={more}
              ticked={ticked}
              onTick={(e, on) => {
                setMoved((m) => ({ ...m, [keyOf(e)]: on }))
                // Ticked again, it starts able to read.
                letWrite(e, false)
              }}
              writes={writes}
              onWrite={letWrite}
              onAdd={(e) => setAdded((a) => [...a, e])}
              refused={
                about && failed
                  ? { key: keyOf(about), why: whyNotGiven(about, failed.e) }
                  : null
              }
            />
          )}
        </TaskPart>
        <TaskPart
          title="What it will know"
          about="Its Doc, exactly as written here. Nothing else comes along: not its chats, files or threads."
        >
          <DocPart
            text={text}
            onChange={setEdit}
            changed={
              docChanged
                ? {
                    edited: edit !== null,
                    onTake:
                      doc && doc.rev >= latest
                        ? () => {
                            setBase({ text: doc.text, rev: doc.rev })
                            setEdit(null)
                            setFailed(null)
                          }
                        : null,
                    onKeep: () => {
                      setBase({ ...base, rev: latest })
                      setFailed(null)
                    },
                  }
                : null
            }
            editing={editing}
            setEditing={setEditing}
          />
        </TaskPart>
        <TaskPart title="Not yet">
          <ul className="text-muted-foreground space-y-1.5 px-2 text-xs text-pretty">
            {schedules.length ? (
              <Not icon={I.schedule}>
                Schedules don’t come along. Set{' '}
                {schedules.length === 1 ? 'this one' : 'these'} again there if
                you want {schedules.length === 1 ? 'it' : 'them'}:
                {schedules.map((s) => (
                  <span key={s.id} className="text-foreground line-clamp-2">
                    {whenInWords(s.when)}: {s.input}
                  </span>
                ))}
              </Not>
            ) : null}
            <Not icon={I.x}>
              It gets none of your secrets: it asks you when it needs one.
            </Not>
            <Not icon={I.x}>
              Only members of {org} can talk to it; in Slack, only in public
              channels and direct messages.
            </Not>
          </ul>
        </TaskPart>
      </TaskBody>
      <TaskFoot
        error={
          failed ? whyNotPublished(failed.e, about !== undefined) : undefined
        }
        note={
          nobody ? (
            'Name at least one person who can talk to it.'
          ) : docChanged && !failed ? (
            'Its Doc changed while this was open. Choose above which one the new bot starts with.'
          ) : (
            <>
              <span className="text-foreground">
                {who.everyone
                  ? `Everyone at ${org}`
                  : who.named.size === 1
                    ? (people?.members.find((m) => who.named.has(m.id))?.name ??
                      '1 person')
                    : `${who.named.size} people`}{' '}
                can talk to it, and you can read every chat.
              </span>{' '}
              {canUseLine(given, writes)} You can close it later, not make it
              private again.
            </>
          )
        }
      >
        <Button
          size="choice"
          variant="ghost"
          disabled={sending}
          onClick={onClose}
        >
          Cancel
        </Button>
        <Button size="choice" disabled={!ready} onClick={() => void publish()}>
          {sending ? <Spinner /> : null}
          Publish <Kbd className="phone:hidden">⌘↵</Kbd>
        </Button>
      </TaskFoot>
    </TaskDialog>
  )
}

function Not({
  icon,
  children,
}: {
  icon: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <li className="flex gap-2">
      <span className="mt-0.5 flex-none [&_svg]:size-3.5">{icon}</span>
      <span className="min-w-0">{children}</span>
    </li>
  )
}
