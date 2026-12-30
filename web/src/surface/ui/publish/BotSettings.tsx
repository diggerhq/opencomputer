import { useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { BotGrant } from '@opencomputer/sdk/computer'
import { Select } from '@/components/form'
import {
  CopyAction,
  SettingsAction,
  SettingsRow,
  SettingsRowSkeleton,
  SettingsSection,
  SettingsTextRow,
} from '@/components/settings'
import { useIsPhone } from '../../phone/context'
import { useS, useSurface } from '../../hooks'
import { isUnfinished, publishedAs } from '../../store/bot-calls'
import type { ThreadView } from '../../store/views'
import { agoInWords, useBotUses } from '../bot-uses'
import { MenuButton } from '../MenuButton'
import { SettingsPickers } from '../SettingsPickers'
import { doneLabel, forLife, markDone } from '../thread-acts'
import { SummaryLead } from '../Tray'
import { useConfirm } from '../use-confirm'
import { AddAccount } from './AddAccount'
import { AskRow } from './AskRow'
import { AudienceDialog } from './AudienceDialog'
import { BotPage, Said, Value, ValueSkeleton } from './BotPage'
import { audienceLine } from './bot-words'
import { iconOf } from './grant-icon'
import { usePeople } from './people'
import { Publish } from './PublishButton'
import { keyOf, rightsLine } from './publish-form'
import { SlackRow } from './SlackRow'
import { useOpenAsks } from './use-ask'
import { useGrants, type Told } from './use-grants'
import { WriteWarning } from './WriteWarning'

const USED = 8

/** A bot's Settings, to its owner (design 033 4.2). */
export function BotSettings({ bot }: { bot: ThreadView }) {
  const about = useS((s) => s.bots[bot.id])
  const published = forLife(bot)
  const half = isUnfinished(about)
  const open = !bot.done && !about?.endedAt && !half
  const summary = bot.session.page?.summary
  return (
    <BotPage
      name={bot.title}
      summary={summary ? <SummaryLead text={summary} /> : undefined}
    >
      <Itself bot={bot} open={open} />
      <Who bot={bot} published={published} half={half} open={open} />
      {published ? <CanUse bot={bot} open={open} /> : <HasUsed bot={bot} />}
      <End bot={bot} half={half} />
    </BotPage>
  )
}

function Itself({ bot, open }: { bot: ThreadView; open: boolean }) {
  const surface = useSurface()
  const phone = useIsPhone()
  const { settings, origin } = bot.session
  const doc = useS((s) => s.bots[bot.id]?.doc)
  return (
    <SettingsSection label="The bot">
      {open ? (
        <SettingsTextRow
          key={bot.id}
          id="bot-name"
          label="Name"
          value={bot.title}
          onSave={(name) => surface.rename(bot.id, name)}
        />
      ) : null}
      <SettingsRow
        label="What it knows"
        action={
          <SettingsAction
            onClick={() => {
              surface.openThread(bot.id)
              surface.openDoc()
              if (phone) surface.openPane('side')
            }}
          >
            Open
          </SettingsAction>
        }
      >
        <Value>
          {doc?.at ? `Its Doc · changed ${agoInWords(doc.at)}` : 'Its Doc'}
        </Value>
      </SettingsRow>
      {/* One from Slack keeps the settings Slack gave it. */}
      {open && !origin.slack ? (
        <SettingsRow label="Model">
          <div className="phone:-ml-[calc(--spacing(2.5)+var(--button-pad)+1px)] -ml-[9px]">
            <SettingsPickers
              row
              value={{
                model: settings.model ?? undefined,
                effort: settings.effort ?? undefined,
              }}
              onChange={(p) => surface.setSettings(bot.id, p)}
            />
          </div>
        </SettingsRow>
      ) : null}
    </SettingsSection>
  )
}

function Who({
  bot,
  published,
  half,
  open,
}: {
  bot: ThreadView
  published: boolean
  half: boolean
  open: boolean
}) {
  return (
    <SettingsSection
      title="Who can talk to it"
      description={published && !half ? 'You can read every chat.' : undefined}
    >
      {published ? (
        <>
          <Audience bot={bot} half={half} open={open} />
          {open ? <InTheApp bot={bot.id} /> : null}
          {half ? null : <InSlack bot={bot} open={open} />}
        </>
      ) : (
        <Private bot={bot} open={open} />
      )}
    </SettingsSection>
  )
}

function Private({ bot, open }: { bot: ThreadView; open: boolean }) {
  const surface = useSurface()
  const made = useS((s) => publishedAs(s.bots, bot.id))
  const known = useS((s) => s.bots[bot.id]?.state === 'private')
  return (
    <SettingsRow
      label="People"
      action={
        open && known && !made ? (
          <Publish bot={bot}>
            {(publish) => (
              <SettingsAction onClick={publish}>Publish…</SettingsAction>
            )}
          </Publish>
        ) : made ? (
          <SettingsAction onClick={() => surface.openSettings(made.id)}>
            Open
          </SettingsAction>
        ) : null
      }
    >
      <Value
        under={made ? `Published as ${made.name ?? bot.title}` : undefined}
      >
        {open ? 'Only you' : 'Nobody any more'}
      </Value>
    </SettingsRow>
  )
}

function Audience({
  bot,
  half,
  open,
}: {
  bot: ThreadView
  half: boolean
  open: boolean
}) {
  const surface = useSurface()
  const people = usePeople()
  const about = useS((s) => s.bots[bot.id])
  const { again } = useGrants(bot.id)
  const [changing, setChanging] = useState(false)
  const read = useQuery({
    queryKey: ['surface', 'bot', bot.id],
    queryFn: () => surface.readBot(bot.id),
    enabled: !about,
    retry: false,
  })
  if (!about)
    return (
      <SettingsRow
        label="People"
        action={
          read.isPending ? null : (
            <SettingsAction onClick={() => void read.refetch()}>
              Try again
            </SettingsAction>
          )
        }
      >
        {read.isPending ? <ValueSkeleton /> : 'Could not be read'}
      </SettingsRow>
    )
  return (
    <SettingsRow
      label="People"
      action={
        open ? (
          <SettingsAction onClick={() => setChanging(true)}>
            Change
          </SettingsAction>
        ) : null
      }
    >
      <Value under={half ? 'Its publishing is not finished.' : undefined}>
        {open
          ? audienceLine(about.audience, people, surface.host.orgName)
          : half
            ? 'Nobody yet'
            : 'Nobody any more'}
      </Value>
      {changing ? (
        <AudienceDialog
          bot={about}
          name={bot.title}
          onClose={(changed) => {
            setChanging(false)
            // Its list moves with who can talk to it.
            if (changed) void again()
          }}
        />
      ) : null}
    </SettingsRow>
  )
}

/** A bot's address in the app, to hand to those who can talk to it. */
export function InTheApp({ bot }: { bot: string }) {
  const link = useSurface().linkOf({ thread: bot })
  if (!link) return null
  return (
    <SettingsRow
      label="In the app"
      action={<CopyAction value={link} label="Copy link" />}
    >
      <Value>{link.replace(/^https?:\/\//, '')}</Value>
    </SettingsRow>
  )
}

function InSlack({ bot, open }: { bot: ThreadView; open: boolean }) {
  const people = usePeople()
  return (
    <SlackRow
      bot={bot.id}
      name={bot.title}
      org={people?.org}
      open={open}
      owner
    />
  )
}

const RIGHTS = [
  { value: 'read', label: 'Read' },
  { value: 'write', label: 'Read and write' },
]

// What taking it off does not undo.
const LEFT: Record<BotGrant['kind'], string> = {
  repository:
    'Commits it has not pushed there are lost, and what it read stays in its chats.',
  connection: 'What it already read stays in what it knows and in its chats.',
  secret:
    'Whoever copied it still has it: to end that, replace it where it came from.',
}

function CanUse({ bot, open }: { bot: ThreadView; open: boolean }) {
  const { grants, failed, again, add, setRights, remove } = useGrants(bot.id)
  const asks = useOpenAsks(bot.id)
  const [confirm, dialog] = useConfirm()
  const [told, setTold] = useState<Told | null>(null)

  // Of the list under it, so not where that could not be read.
  const only =
    grants?.length === 0
      ? 'Nothing yet. '
      : !grants && failed
        ? ''
        : 'Only these. '

  const takeOff = (g: BotGrant) =>
    confirm({
      title: `Remove ${g.label}?`,
      description: LEFT[g.kind],
      confirmLabel: 'Remove',
      destructive: true,
      onConfirm: () => void remove(g).then(setTold),
    })
  const setTo = (g: BotGrant, rights: 'read' | 'write') => {
    const set = () => void setRights(g, rights).then(setTold)
    if (rights === 'read') return set()
    confirm({
      title: `Let ${bot.title} write to ${g.label}?`,
      description: <WriteWarning />,
      confirmLabel: 'Let it write',
      onConfirm: set,
    })
  }

  return (
    <SettingsSection
      title="What it can use"
      description={open ? `${only}It asks you when it needs more.` : undefined}
      action={
        open && grants ? (
          <AddAccount
            small
            bot={bot.id}
            have={new Set(grants.map(keyOf))}
            onAdd={(e) => void add(e).then(setTold)}
          />
        ) : undefined
      }
    >
      {open
        ? asks.map((a) => <AskRow key={a.ask.id} open={a} name={bot.title} />)
        : null}
      {grants?.map((g) => (
        <SettingsRow
          key={keyOf(g)}
          action={
            open ? (
              <>
                {g.kind !== 'repository' ? null : g.available ||
                  g.rights === 'write' ? (
                  <Select
                    aria-label={`What it may do in ${g.label}`}
                    className="text-muted-foreground hover:bg-hover hover:text-foreground text-meta h-7 w-auto border-transparent px-2 whitespace-nowrap"
                    value={g.rights === 'write' ? 'write' : 'read'}
                    options={RIGHTS}
                    onValueChange={(to) =>
                      setTo(g, to === 'write' ? 'write' : 'read')
                    }
                  />
                ) : null}
                <MenuButton
                  label={`More about ${g.label}`}
                  className="-mr-1"
                  items={() => [
                    {
                      label: 'Remove…',
                      danger: true,
                      onSelect: () => takeOff(g),
                    },
                  ]}
                />
              </>
            ) : g.kind === 'repository' ? (
              <Rights rights={g.rights} />
            ) : null
          }
        >
          <Named
            kind={g.kind}
            under={
              g.available
                ? undefined
                : g.kind === 'repository'
                  ? 'No longer shared on GitHub'
                  : 'Disconnected, so it can’t use it now'
            }
          >
            {g.label}
          </Named>
        </SettingsRow>
      ))}
      {!open && grants?.length === 0 ? <Quiet>Nothing</Quiet> : null}
      {!grants && !failed ? <SettingsRowSkeleton label={false} /> : null}
      {failed ? <Unread again={() => void again()} /> : null}
      {told ? <Said failed={told.failed}>{told.text}</Said> : null}
      {dialog}
    </SettingsSection>
  )
}

function HasUsed({ bot }: { bot: ThreadView }) {
  const { used, more, loading, reading, failed, showMore, again } = useBotUses(
    bot.id,
    true,
  )
  const [all, setAll] = useState(false)
  const shown = all ? used : used.slice(0, USED)
  const folded = used.length - shown.length
  return (
    <SettingsSection
      title="What it can use"
      description="Everything you can. This is what it has used so far."
    >
      {shown.map((u) => (
        <SettingsRow
          key={`${u.kind}:${u.id}`}
          action={
            <span className="text-muted-foreground text-meta phone:hidden">
              {`Used ${agoInWords(u.last)}`}
            </span>
          }
        >
          <Named
            kind={u.kind}
            under={
              <span className="wide:hidden">{`Used ${agoInWords(u.last)}`}</span>
            }
          >
            {u.label}
          </Named>
        </SettingsRow>
      ))}
      {reading ? <SettingsRowSkeleton label={false} /> : null}
      {failed ? (
        <Unread again={again} />
      ) : !reading && !used.length ? (
        <Quiet>Nothing yet</Quiet>
      ) : folded || more ? (
        <SettingsRow
          action={
            <SettingsAction
              disabled={loading}
              onClick={() => (folded ? setAll(true) : showMore())}
            >
              {folded && !more ? `Show ${folded} more` : 'Show more'}
            </SettingsAction>
          }
        />
      ) : null}
    </SettingsSection>
  )
}

function End({ bot, half }: { bot: ThreadView; half: boolean }) {
  const surface = useSurface()
  const [confirm, dialog] = useConfirm()
  const from = useS((s) => {
    const id = s.bots[bot.id]?.publishedFrom
    return id ? s.rows.session.get(id) : undefined
  })
  const published = forLife(bot)
  // One published is closed for good.
  if (bot.done && published && !from) return null
  return (
    <SettingsSection label="Ending it">
      {from ? (
        <SettingsRow
          label="Published from"
          action={
            <SettingsAction onClick={() => surface.openSettings(from.id)}>
              Open
            </SettingsAction>
          }
        >
          <Value>{from.title ?? bot.title}</Value>
        </SettingsRow>
      ) : null}
      {bot.done && published ? null : (
        <SettingsRow
          label={half ? 'Remove' : 'Done'}
          action={
            bot.done ? (
              <SettingsAction onClick={() => surface.reopen(bot.id)}>
                Bring back
              </SettingsAction>
            ) : (
              <SettingsAction
                data-done
                onClick={() => markDone(surface, bot, confirm)}
              >
                {doneLabel(surface, bot)}
              </SettingsAction>
            )
          }
        >
          <Value>
            {bot.done
              ? 'It no longer answers.'
              : half
                ? 'It was never published.'
                : published
                  ? 'It stops answering, in the app and in Slack.'
                  : 'It stops answering.'}
          </Value>
          {dialog}
        </SettingsRow>
      )}
    </SettingsSection>
  )
}

/** Something it can use, by its name. */
export function Named({
  kind,
  under,
  children,
}: {
  kind: BotGrant['kind']
  under?: ReactNode
  children: string
}) {
  return (
    <span className="flex min-w-0 items-center gap-2.5" title={children}>
      <span className="text-muted-foreground flex-none">{iconOf(kind)}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate">{children}</span>
        {under ? (
          <span className="text-muted-foreground text-meta block text-pretty">
            {under}
          </span>
        ) : null}
      </span>
    </span>
  )
}

/** What it may do in a repository, where that is not to be changed. */
export const Rights = ({ rights }: { rights: BotGrant['rights'] }) => (
  <span className="text-muted-foreground text-meta">{rightsLine(rights)}</span>
)

const Quiet = ({ children }: { children: ReactNode }) => (
  <SettingsRow>
    <span className="text-muted-foreground">{children}</span>
  </SettingsRow>
)

const Unread = ({ again }: { again: () => void }) => (
  <SettingsRow
    action={<SettingsAction onClick={again}>Try again</SettingsAction>}
  >
    Could not be read
  </SettingsRow>
)
