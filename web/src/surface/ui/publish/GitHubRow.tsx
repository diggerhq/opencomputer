import { useId, useState } from 'react'
import { ArrowUpRight } from 'lucide-react'
import type { BotGitHubLeft } from '@opencomputer/sdk/computer'
import { SettingsAction, SettingsRow } from '@/components/settings'
import {
  TaskBody,
  TaskDialog,
  TaskFoot,
  TaskHead,
} from '@/components/task-dialog'
import { Button } from '@/components/ui/button'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { useSurface } from '../../hooks'
import { MenuButton, type MenuItem } from '../MenuButton'
import { useConfirm } from '../use-confirm'
import type { AppReturn } from './app-return'
import { Said, Value, ValueSkeleton } from './BotPage'
import { Waits } from './BotSwitch'
import {
  githubLine,
  githubWaits,
  whyBack,
  type GitHubStep,
} from './github-words'
import { useBotGitHub } from './use-bot-github'

// On a phone what it says takes the whole line, and the step the next one.
const WORDY =
  'max-sm:[&>[data-slot=settings-value]]:col-span-2 max-sm:[&>[data-slot=settings-action]]:col-span-2'

/** The name a published bot acts under on GitHub, to its owner: as it stands, and the one next step. */
export function GitHubRow({
  bot,
  name,
  open,
  back,
}: {
  bot: string
  name: string
  /** It still answers. */
  open: boolean
  /** How its reader was sent back here, if they were. */
  back: AppReturn | null
}) {
  const surface = useSurface()
  const its = useBotGitHub(bot)
  const { github, notStarted } = its
  const [confirm, dialog] = useConfirm()
  const [left, setLeft] = useState<
    BotGitHubLeft | { removed: false; message: string } | null
  >(null)
  // What GitHub came back with is of the last try, and not of this one.
  const [went, setWent] = useState(false)

  // It acts as no one any more.
  if (!open && github?.state === 'none') return null
  if (!github)
    return (
      <SettingsRow
        label="On GitHub"
        action={
          its.read ? (
            <SettingsAction onClick={() => void its.again()}>
              Try again
            </SettingsAction>
          ) : null
        }
      >
        {its.read ? 'Could not be read' : <ValueSkeleton />}
      </SettingsRow>
    )

  const { app, createUrl, installUrl } = github
  const { connections } = surface.host
  const line = githubLine(github)
  const start = (account?: number) => {
    setLeft(null)
    setWent(true)
    void its.start(account)
  }
  const go = (url: string | undefined) =>
    url
      ? () => {
          setLeft(null)
          setWent(true)
          its.go(url)
        }
      : undefined
  const remove = () => void its.remove().then(setLeft)
  const askRemove = () =>
    confirm({
      title: `Remove ${app?.name ?? 'its app'}?`,
      description: `${name} acts as OpenComputer on GitHub again. The app itself is yours, and stays on GitHub until you delete it there.`,
      confirmLabel: 'Remove',
      destructive: true,
      onConfirm: remove,
    })

  const steps: Record<
    GitHubStep,
    { label: string; run?: () => void; away?: boolean; waits?: boolean }
  > = {
    name: { label: 'Give it its own name', run: () => start() },
    create: {
      label: 'Create on GitHub',
      run: go(createUrl),
      away: true,
      waits: true,
    },
    install: {
      label: 'Install on GitHub',
      run: go(installUrl),
      away: true,
      waits: true,
    },
    open: {
      label: 'Open GitHub',
      run: () => app && surface.openExternal(app.url),
      away: true,
    },
    again: { label: 'Try again', run: () => start() },
    remove: { label: 'Remove…', run: askRemove },
  }
  // Nothing can be started before the organization has connected GitHub.
  const connect =
    notStarted?.connect && connections
      ? {
          label: 'Connect GitHub',
          run: () => {
            its.forget()
            surface.openExternal(connections)
          },
          away: true,
          waits: false,
        }
      : null
  const step = open ? (connect ?? steps[line.step]) : null
  const items: MenuItem[] =
    !open || line.step === 'name'
      ? []
      : [
          ...(app && line.step !== 'open'
            ? [
                {
                  label: 'Open the app on GitHub',
                  onSelect: () => surface.openExternal(app.url),
                },
              ]
            : []),
          ...(line.step === 'remove'
            ? []
            : app
              ? [{ label: 'Remove…', danger: true, onSelect: askRemove }]
              : // Nothing of it is on GitHub that we know of, so nothing is lost.
                [{ label: 'Stay as OpenComputer', onSelect: remove }]),
        ]
  const Act = step?.waits ? Button : SettingsAction
  const came = went ? undefined : whyBack(back, github)
  const why = connect ? notStarted?.message : (came ?? line.why)
  const refused =
    notStarted && !notStarted.accounts && !connect ? notStarted.message : null

  return (
    <>
      <SettingsRow
        label="On GitHub"
        className={open && github.state !== 'active' ? WORDY : undefined}
        action={
          <>
            {step?.run ? (
              <Act
                size="sm"
                variant={step.waits ? 'outline' : 'ghost'}
                disabled={its.starting}
                onClick={step.run}
              >
                {step.label}
                {step.away ? <ArrowUpRight aria-hidden /> : null}
              </Act>
            ) : null}
            {items.length ? (
              <MenuButton
                label="More about its GitHub App"
                className="-mr-1"
                items={() => items}
              />
            ) : null}
          </>
        }
      >
        <Value
          lead={open && githubWaits(github) ? <Waits /> : null}
          under={open ? why : undefined}
        >
          {line.value}
        </Value>
        {dialog}
        {notStarted?.accounts ? (
          <WhichAccount
            name={name}
            accounts={notStarted.accounts}
            onChoose={start}
            onClose={its.forget}
          />
        ) : null}
      </SettingsRow>
      {refused ? <Said failed>{refused}</Said> : null}
      {left?.message ? (
        <Said failed={!left.removed}>
          <Linked
            text={left.message}
            app={left.removed ? left.app : undefined}
          />
        </Said>
      ) : null}
    </>
  )
}

/** The platform's sentence, with the app to press where it has its address. */
function Linked({
  text,
  app,
}: {
  text: string
  app: { name: string; url: string } | undefined
}) {
  const surface = useSurface()
  if (!app || !text.includes(app.url)) return text
  const { url, name } = app
  const [before, after] = text.split(url)
  return (
    <>
      {before}
      <a
        href={url}
        className="hover:text-foreground underline underline-offset-2"
        onClick={(e) => {
          e.preventDefault()
          surface.openExternal(url)
        }}
      >
        {name}
      </a>
      {after}
    </>
  )
}

/** Asked only where the organization has connected several. */
function WhichAccount({
  name,
  accounts,
  onChoose,
  onClose,
}: {
  name: string
  accounts: { id: number; login: string }[]
  onChoose: (account: number) => void
  onClose: () => void
}) {
  const id = useId()
  const [chosen, setChosen] = useState<string>()
  return (
    <TaskDialog narrow open onOpenChange={(open) => !open && onClose()}>
      <TaskHead title="In which GitHub account?">
        {name} gets its own name in one. In the others it acts as OpenComputer.
      </TaskHead>
      <TaskBody>
        <RadioGroup
          aria-label="GitHub account"
          value={chosen ?? ''}
          onValueChange={setChosen}
          className="gap-0 px-3 py-2"
        >
          {accounts.map((a) => (
            <label
              key={a.id}
              htmlFor={`${id}-${a.id}`}
              className="phone:min-h-12 hover:bg-hover flex min-h-9 items-center gap-3 rounded-md px-2 py-1 text-sm"
            >
              <RadioGroupItem id={`${id}-${a.id}`} value={`${a.id}`} />
              <span className="min-w-0 truncate">{a.login}</span>
            </label>
          ))}
        </RadioGroup>
      </TaskBody>
      <TaskFoot note="Creating its app takes an owner of the account.">
        <Button size="choice" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button
          size="choice"
          disabled={!chosen}
          onClick={() => onChoose(Number(chosen))}
        >
          Go to GitHub <ArrowUpRight />
        </Button>
      </TaskFoot>
    </TaskDialog>
  )
}
