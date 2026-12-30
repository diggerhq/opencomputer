import { useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { Bot, BotGrant } from '@opencomputer/sdk/computer'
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
import { publishedAs, whyNot } from '../../store/bot-calls'
import type { ThreadView } from '../../store/views'
import { agoInWords, useBotUses } from '../bot-uses'
import { MenuButton } from '../MenuButton'
import { SettingsPickers } from '../SettingsPickers'
import { doneLabel, forLife, markDone } from '../thread-acts'
import { SummaryLead } from '../Tray'
import { useConfirm } from '../use-confirm'
import { AddAccount } from './AddAccount'
import type { AppReturn } from './app-return'
import { AskRow } from './AskRow'
import { AudienceDialog } from './AudienceDialog'
import { BotPage, Said, Value } from './BotPage'
import { audienceLine } from './bot-words'
import { GitHubRow } from './GitHubRow'
import { iconOf } from './grant-icon'
import { usePeople } from './people'
import { Publish } from './PublishButton'
import { keyOf, rightsLine, sentence } from './publish-form'
import { SlackRow } from './SlackRow'
import { useOpenAsks } from './use-ask'
import { useGrants, type Told } from './use-grants'
import { standingOf } from './who-sees'
import { WriteWarning } from './WriteWarning'

const USED = 8
// What the platform takes.
const NAME_MAX = 200

/** A bot's Settings, to its owner (design 033 4.2). `back`: how Slack or GitHub sent them here, if one did. */
export function BotSettings({
  bot,
  back,
}: {
  bot: ThreadView
  back: AppReturn | null
}) {
  const surface = useSurface()
  const about = useS((s) => s.bots[bot.id])
  // Read again each time this opens: who can talk to it may have been changed from somewhere else.
  const read = useQuery({
    queryKey: ['surface', 'bot', bot.id],
    queryFn: () => surface.readBot(bot.id),
    refetchOnMount: 'always',
    retry: false,
  })
  const published = forLife(bot)
  const summary = bot.session.page?.summary
  const standing = standingOf(bot, about)
  const half = standing === 'half'
  const open = standing === 'open'
  return (
    <BotPage
      name={bot.title}
      summary={summary ? <SummaryLead text={summary} /> : undefined}
    >
      {about ? (
        <>
          <Itself bot={bot} open={open} />
          <Who
            bot={bot}
            about={about}
            published={published}
            half={half}
            open={open}
            back={back}
          />
          {published ? (
            <CanUse bot={bot} open={open} back={back} />
          ) : (
            <HasUsed bot={bot} />
          )}
          <End bot={bot} half={half} />
        </>
      ) : read.isFetching ? (
        <Reading />
      ) : (
        <SettingsSection label="The bot">
          <Unread again={() => void read.refetch()} />
        </SettingsSection>
      )}
    </BotPage>
  )
}

// Until it is known whether it is open, nothing is offered that a closed one would not have.
const Reading = () => (
  <>
    <SettingsSection label="The bot">
      <SettingsRowSkeleton />
      <SettingsRowSkeleton />
      <SettingsRowSkeleton />
    </SettingsSection>
    <SettingsSection title="Who can talk to it">
      <SettingsRowSkeleton />
    </SettingsSection>
    <SettingsSection title="What it can use">
      <SettingsRowSkeleton label={false} />
    </SettingsSection>
  </>
)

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
          maxLength={NAME_MAX}
          onSave={(name) =>
            surface.renameBot(bot.id, name).catch((e: unknown) => {
              throw new Error(sentence(whyNot(e)))
            })
          }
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
  about,
  published,
  half,
  open,
  back,
}: {
  bot: ThreadView
  about: Bot
  published: boolean
  half: boolean
  open: boolean
  back: AppReturn | null
}) {
  return (
    <SettingsSection
      title="Who can talk to it"
      description={published && !half ? 'You can read every chat.' : undefined}
    >
      {published ? (
        <>
          <Audience bot={bot} about={about} half={half} open={open} />
          {open ? <InTheApp bot={bot.id} /> : null}
          {half ? null : <InSlack bot={bot} open={open} back={back} />}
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
  return (
    <SettingsRow
      label="People"
      action={
        open && !made ? (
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
  about,
  half,
  open,
}: {
  bot: ThreadView
  about: Bot
  half: boolean
  open: boolean
}) {
  const surface = useSurface()
  const people = usePeople()
  const { again } = useGrants(bot.id)
  const [changing, setChanging] = useState(false)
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

function InSlack({
  bot,
  open,
  back,
}: {
  bot: ThreadView
  open: boolean
  back: AppReturn | null
}) {
  const people = usePeople()
  return (
    <SlackRow
      bot={bot.id}
      name={bot.title}
      org={people?.org}
      open={open}
      back={back}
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

function CanUse({
  bot,
  open,
  back,
}: {
  bot: ThreadView
  open: boolean
  back: AppReturn | null
}) {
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
            outlined
            bot={bot.id}
            have={new Set(grants.map(keyOf))}
            onAdd={(e) => void add(e).then(setTold)}
          />
        ) : undefined
      }
    >
      <GitHubRow bot={bot.id} name={bot.title} open={open} back={back} />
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
