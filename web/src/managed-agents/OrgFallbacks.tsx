// The organization's model fallbacks (work 164): an ordered list per agent,
// each an API key or an organization-owned subscription. Members without a
// subscription of their own run on the first healthy one; a rate-limited or
// rejected one is skipped. Every member sees the lists; admins (`canManage`)
// add, reorder, rename and remove.
//
// A subscription is added with the same one-line `model connect` command a
// member uses for their own, run with a code minted for this fallback
// (`connect`, hosted computers); a Claude setup token can still be pasted.
// Without `connect`, Codex takes API keys only.

import { useContext, useEffect, useRef, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowDown,
  ArrowUp,
  Building2,
  Ellipsis,
  KeyRound,
  Loader2,
  Lock,
  Plus,
  TriangleAlert,
  UserRound,
} from 'lucide-react'
import { getOrgMembers } from '@/api/client'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { CopyCommand } from '@/components/copy-row'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { AuthContext } from '@/hooks/useAuth'
import { notifyError, notifySuccess } from '@/lib/errors'
import { cn } from '@/lib/utils'
import {
  addOrgFallback,
  connectCommand,
  createOrgFallbackConnectCode,
  getOrgFallbacks,
  orgFallbacksQueryKey,
  removeOrgFallback,
  renameOrgFallback,
  reorderOrgFallbacks,
  type OrgFallback,
  type OrgFallbackKind,
  type OrgKeyProvider,
} from './computer-api'

const COPY = {
  anthropic: {
    title: 'Claude Code',
    key: 'Anthropic API key',
    placeholder: 'sk-ant-…',
    subscription: 'Claude',
    plans: 'A Claude Pro or Max login',
    command: 'claude',
    vendor: 'Anthropic',
    then: 'OpenComputer credits, when your plan includes them',
  },
  openai: {
    title: 'Codex',
    key: 'OpenAI API key',
    placeholder: 'sk-proj-…',
    subscription: 'ChatGPT',
    plans: 'A ChatGPT Plus, Pro or Business login',
    command: 'codex',
    vendor: 'OpenAI',
    then: "Codex threads need a member's ChatGPT subscription",
  },
} as const

// What a member sees in place of the controls: only an admin changes the lists.
const ADMIN_ONLY =
  'Only an organization admin can add, reorder or remove fallbacks.'

/**
 * Who a member asks, from the org's member list (every member may read it):
 * up to two admins by name, then "another admin". Generic when it's unknown.
 */
function askAdmins(names: string[]) {
  if (!names.length) return 'Ask one if you need a fallback added.'
  if (names.length === 1) return `Ask ${names[0]} to add one.`
  if (names.length === 2) return `Ask ${names[0]} or ${names[1]} to add one.`
  return `Ask ${names[0]}, ${names[1]} or another admin to add one.`
}

const count = (n: number) => `${n} fallback${n === 1 ? '' : 's'}`

const shortDate = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  })

function HealthBadge({ fallback }: { fallback: OrgFallback }) {
  switch (fallback.health) {
    case 'serving':
      return (
        <Badge className="bg-status-running-bg text-status-running">
          Serving now
        </Badge>
      )
    case 'standby':
      return <Badge variant="outline">Standby</Badge>
    case 'limited':
      return (
        <Badge className="bg-status-pending-bg text-status-pending">
          {fallback.limitedUntil
            ? `Rate-limited until ${new Date(fallback.limitedUntil).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`
            : 'Rate-limited'}
        </Badge>
      )
    case 'invalid':
      return (
        <Badge variant="destructive">
          {fallback.kind === 'subscription' ? 'Token rejected' : 'Key rejected'}
        </Badge>
      )
  }
}

function useRefresh() {
  const queryClient = useQueryClient()
  return () => queryClient.invalidateQueries({ queryKey: orgFallbacksQueryKey })
}

function FallbackRow({
  provider,
  fallback,
  position,
  ids,
  canManage,
}: {
  provider: OrgKeyProvider
  fallback: OrgFallback
  position: number
  ids: string[]
  canManage: boolean
}) {
  const refresh = useRefresh()
  const [renaming, setRenaming] = useState(false)
  const [removing, setRemoving] = useState(false)
  const move = useMutation({
    mutationFn: (by: -1 | 1) => {
      const next = [...ids]
      const at = position - 1
      ;[next[at], next[at + by]] = [next[at + by], next[at]]
      return reorderOrgFallbacks(provider, next)
    },
    onSettled: refresh,
    onError: (error) => notifyError("Couldn't move the fallback.", error),
  })
  const remove = useMutation({
    mutationFn: () => removeOrgFallback(fallback.id),
    onSuccess: async () => {
      setRemoving(false)
      await refresh()
    },
    onError: (error) => notifyError("Couldn't remove the fallback.", error),
  })
  const Icon = fallback.kind === 'api_key' ? KeyRound : UserRound
  const what =
    fallback.kind === 'api_key'
      ? `${COPY[provider].key} …${fallback.last4}`
      : `${COPY[provider].subscription} subscription …${fallback.last4}`
  const detail = [
    what,
    fallback.addedBy
      ? `added by ${fallback.addedBy}, ${shortDate(fallback.setAt)}`
      : `added ${shortDate(fallback.setAt)}`,
  ].join(' · ')
  return (
    <li className="flex items-center gap-3 py-2.5 pr-3 pl-5 sm:pl-6">
      <span className="text-muted-foreground w-4 shrink-0 text-right text-xs tabular-nums">
        {position}
      </span>
      <div className="bg-muted flex size-7 shrink-0 items-center justify-center rounded-md">
        <Icon className="size-3.5" aria-hidden />
      </div>
      <div className="min-w-0 flex-1">
        <p
          className={cn(
            'truncate text-sm font-medium',
            fallback.health !== 'serving' &&
              fallback.health !== 'standby' &&
              'text-muted-foreground',
          )}
        >
          {fallback.label}
        </p>
        <p className="text-muted-foreground truncate text-xs">{detail}</p>
      </div>
      <HealthBadge fallback={fallback} />
      {canManage ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Actions for ${fallback.label}`}
              disabled={move.isPending}
            >
              {move.isPending ? (
                <Loader2 className="animate-spin" />
              ) : (
                <Ellipsis />
              )}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              disabled={position === 1}
              onSelect={() => move.mutate(-1)}
            >
              <ArrowUp /> Move up
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={position === ids.length}
              onSelect={() => move.mutate(1)}
            >
              <ArrowDown /> Move down
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setRenaming(true)}>
              Rename
            </DropdownMenuItem>
            <DropdownMenuItem
              variant="destructive"
              onSelect={() => setRemoving(true)}
            >
              Remove
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      <RenameDialog
        fallback={fallback}
        open={renaming}
        onOpenChange={setRenaming}
      />
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title={`Remove ${fallback.label}?`}
        description={
          ids.length > 1
            ? 'Members move to the next fallback in the list.'
            : `Members without their own subscription fall back to: ${COPY[provider].then.toLowerCase()}.`
        }
        confirmLabel="Remove"
        destructive
        pending={remove.isPending}
        onConfirm={() => remove.mutate()}
      />
    </li>
  )
}

function FallbackList({
  provider,
  items,
  canManage,
  onAdd,
}: {
  provider: OrgKeyProvider
  items: OrgFallback[]
  canManage: boolean
  onAdd: () => void
}) {
  const ids = items.map((item) => item.id)
  return (
    <div className="border-t py-3">
      <div className="flex items-center justify-between gap-3 px-5 pb-2 sm:pl-18">
        <div className="min-w-0">
          <p className="text-sm font-medium">{COPY[provider].title}</p>
          <p className="text-muted-foreground text-xs">
            {items.length ? count(items.length) : 'No fallbacks yet'}
          </p>
        </div>
        {canManage ? (
          <Button variant="outline" size="sm" onClick={onAdd}>
            <Plus /> Add fallback
          </Button>
        ) : (
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                {/* aria-disabled, not disabled: it stays focusable, so the tooltip shows on hover and focus. */}
                <Button
                  variant="outline"
                  size="sm"
                  aria-disabled
                  aria-label={`Add fallback. ${ADMIN_ONLY}`}
                  className="hover:bg-card cursor-not-allowed opacity-50 active:scale-100"
                >
                  <Lock /> Add fallback
                </Button>
              </TooltipTrigger>
              <TooltipContent>{ADMIN_ONLY}</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        )}
      </div>
      <ol className="sm:ml-12">
        {items.map((fallback, index) => (
          <FallbackRow
            key={fallback.id}
            provider={provider}
            fallback={fallback}
            position={index + 1}
            ids={ids}
            canManage={canManage}
          />
        ))}
        <li className="text-muted-foreground flex items-center gap-3 py-2 pr-3 pl-5 text-xs sm:pl-6">
          <span className="w-4 shrink-0" />
          <span className="ml-10">
            {items.length ? 'Then: ' : ''}
            {COPY[provider].then}
          </span>
        </li>
      </ol>
    </div>
  )
}

export function OrgFallbacks() {
  const lists = useQuery({
    queryKey: orgFallbacksQueryKey,
    queryFn: getOrgFallbacks,
  })
  // Only a member needs the admins' names, to know whom to ask.
  const members = useQuery({
    queryKey: ['org-members'],
    queryFn: getOrgMembers,
    enabled: lists.data?.canManage === false,
  })
  const admins = (members.data ?? [])
    .filter((m) => m.role === 'owner' || m.role === 'admin')
    .map((m) => m.name || m.email)
  const [adding, setAdding] = useState<OrgKeyProvider | null>(null)
  if (!lists.data) return null
  const { fallbacks, canManage, connect = false } = lists.data
  return (
    <>
      <div className="border-t px-5 py-4 text-sm sm:pl-18">
        <p className="font-medium">Organization fallbacks</p>
        <p className="text-muted-foreground mt-0.5">
          Members without their own subscription run on the first healthy
          fallback, top to bottom. A rate-limited or rejected one is skipped
          until it recovers.
        </p>
        {canManage ? null : (
          <p className="bg-muted text-foreground mt-3 flex items-center gap-2 rounded-lg px-3 py-2 text-xs">
            <Lock
              className="text-muted-foreground size-3.5 shrink-0"
              aria-hidden
            />
            {ADMIN_ONLY} {askAdmins(admins)}
          </p>
        )}
      </div>
      {(['anthropic', 'openai'] as const).map((provider) => (
        <FallbackList
          key={provider}
          provider={provider}
          items={fallbacks[provider]}
          canManage={canManage}
          onAdd={() => setAdding(provider)}
        />
      ))}
      {adding ? (
        <AddFallbackDialog
          provider={adding}
          existing={fallbacks[adding]}
          connect={connect}
          onClose={() => setAdding(null)}
        />
      ) : null}
    </>
  )
}

function RenameDialog({
  fallback,
  open,
  onOpenChange,
}: {
  fallback: OrgFallback
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const refresh = useRefresh()
  const [label, setLabel] = useState(fallback.label)
  const rename = useMutation({
    mutationFn: () => renameOrgFallback(fallback.id, label.trim()),
    onSuccess: async () => {
      onOpenChange(false)
      await refresh()
    },
    onError: (error) => notifyError("Couldn't rename the fallback.", error),
  })
  function submit(event: FormEvent) {
    event.preventDefault()
    if (label.trim()) rename.mutate()
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Rename fallback</DialogTitle>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4">
          <Input
            aria-label="Name"
            maxLength={60}
            value={label}
            onChange={(event) => setLabel(event.target.value)}
          />
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={!label.trim() || rename.isPending}>
              {rename.isPending ? <Loader2 className="animate-spin" /> : 'Save'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function TermsWarning({ provider }: { provider: OrgKeyProvider }) {
  return (
    <div className="bg-status-pending-bg text-foreground flex gap-2 rounded-lg px-3 py-2 text-xs">
      <TriangleAlert
        className="text-status-pending mt-0.5 size-3.5 shrink-0"
        aria-hidden
      />
      <span>
        A {COPY[provider].subscription} subscription is for one person. Sharing
        it with the organization may break {COPY[provider].vendor}&apos;s terms
        and get the account limited.
      </span>
    </div>
  )
}

function AddFallbackDialog({
  provider,
  existing,
  connect,
  onClose,
}: {
  provider: OrgKeyProvider
  existing: OrgFallback[]
  connect: boolean
  onClose: () => void
}) {
  const refresh = useRefresh()
  // A ChatGPT login is only connected with the command: without it, Codex
  // takes API keys only.
  const subscriptions = provider === 'anthropic' || connect
  const [kind, setKind] = useState<OrgFallbackKind>('api_key')
  // A Claude subscription by pasting a setup token rather than the command.
  const [paste, setPaste] = useState(!connect)
  const [label, setLabel] = useState('')
  const [key, setKey] = useState('')
  // The command, once asked for: the name is fixed with the code.
  const [command, setCommand] = useState<string | null>(null)
  const byCommand = kind === 'subscription' && connect && !paste
  const add = useMutation({
    mutationFn: () =>
      addOrgFallback(provider, {
        kind,
        key: key.trim(),
        ...(label.trim() ? { label: label.trim() } : {}),
      }),
    onSuccess: async (fallback) => {
      onClose()
      await refresh()
      notifySuccess(
        'Fallback added.',
        fallback.health === 'serving'
          ? 'Members without their own subscription run on it now.'
          : `It's number ${existing.length + 1} in the list.`,
      )
    },
    onError: (error) => notifyError("Couldn't add the fallback.", error),
  })
  function submit(event: FormEvent) {
    event.preventDefault()
    if (byCommand) setCommand(label.trim())
    else if (key.trim()) add.mutate()
  }
  const after = existing.map((f) => f.label)
  return (
    <Dialog open onOpenChange={(open) => (open ? null : onClose())}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Add a {COPY[provider].title} fallback</DialogTitle>
          <DialogDescription>
            {after.length
              ? `It goes to the bottom of the list, after ${after.length > 1 ? `${after.slice(0, -1).join(', ')} and ${after[after.length - 1]}` : after[0]}.`
              : 'Members without their own subscription run on it as soon as it is added.'}
          </DialogDescription>
        </DialogHeader>
        {command !== null ? (
          <div className="space-y-4 text-sm">
            <FallbackCommand
              provider={provider}
              label={command}
              existing={existing}
              onDone={onClose}
            />
            <TermsWarning provider={provider} />
            <div className="flex justify-end">
              <Button type="button" variant="outline" onClick={onClose}>
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <form onSubmit={submit} className="space-y-4">
            {subscriptions ? (
              <div role="radiogroup" className="grid grid-cols-2 gap-2 text-sm">
                {(
                  [
                    [
                      'api_key',
                      KeyRound,
                      'API key',
                      `Billed by ${COPY[provider].vendor} per token`,
                    ],
                    [
                      'subscription',
                      UserRound,
                      'Subscription',
                      COPY[provider].plans,
                    ],
                  ] as const
                ).map(([value, Icon, name, note]) => (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={kind === value}
                    onClick={() => setKind(value)}
                    className={cn(
                      'border-border rounded-lg border px-3 py-2.5 text-left outline-none',
                      kind === value && 'border-primary ring-primary/30 ring-2',
                    )}
                  >
                    <span className="flex items-center gap-2 font-medium">
                      <Icon className="size-3.5" aria-hidden /> {name}
                    </span>
                    <span className="text-muted-foreground text-xs">
                      {note}
                    </span>
                  </button>
                ))}
              </div>
            ) : null}
            <div className="space-y-2 text-sm">
              <Input
                aria-label="Name"
                maxLength={60}
                placeholder={
                  kind === 'api_key'
                    ? 'Name, e.g. Backup key'
                    : 'Name, e.g. ops@ login'
                }
                value={label}
                onChange={(event) => setLabel(event.target.value)}
              />
              {byCommand ? (
                <p className="text-muted-foreground text-xs">
                  Next you get a command to run in a terminal. It opens{' '}
                  {COPY[provider].subscription} to sign in as the
                  subscription&apos;s account.
                  {provider === 'anthropic' ? (
                    <>
                      {' '}
                      <button
                        type="button"
                        className="text-foreground underline"
                        onClick={() => setPaste(true)}
                      >
                        Or paste a setup token
                      </button>
                    </>
                  ) : null}
                </p>
              ) : (
                <Input
                  type="password"
                  autoComplete="off"
                  aria-label={
                    kind === 'api_key' ? COPY[provider].key : 'Setup token'
                  }
                  placeholder={
                    kind === 'api_key'
                      ? COPY[provider].placeholder
                      : 'Setup token, sk-ant-oat01-…'
                  }
                  value={key}
                  onChange={(event) => setKey(event.target.value)}
                />
              )}
              {kind === 'subscription' && !byCommand ? (
                <p className="text-muted-foreground text-xs">
                  Run{' '}
                  <code className="bg-muted rounded px-1">
                    claude setup-token
                  </code>{' '}
                  signed in as the subscription&apos;s account, and paste what
                  it prints.
                  {connect ? (
                    <>
                      {' '}
                      <button
                        type="button"
                        className="text-foreground underline"
                        onClick={() => setPaste(false)}
                      >
                        Use the command instead
                      </button>
                    </>
                  ) : null}
                </p>
              ) : null}
              {kind === 'subscription' ? (
                <TermsWarning provider={provider} />
              ) : null}
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={onClose}>
                Cancel
              </Button>
              {byCommand ? (
                <Button type="submit">Get the command</Button>
              ) : (
                <Button type="submit" disabled={!key.trim() || add.isPending}>
                  {add.isPending ? (
                    <Loader2 className="animate-spin" />
                  ) : (
                    'Add fallback'
                  )}
                </Button>
              )}
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}

// Waiting for the sign-in: fast at first, then slower, then not at all (the
// code is good for 10 minutes).
const WAIT_FAST_MS = 3_000
const WAIT_SLOW_MS = 10_000
const WAIT_FAST_FOR_MS = 2 * 60_000
const WAIT_FOR_MS = 10 * 60_000

/**
 * The `model connect` command whose sign-in becomes this fallback, and the
 * wait for it: done when a fallback of `provider` shows up that wasn't in
 * `existing`. "Get a new command" mints another code (the last one stops
 * working).
 */
function FallbackCommand({
  provider,
  label,
  existing,
  onDone,
}: {
  provider: OrgKeyProvider
  label: string
  existing: OrgFallback[]
  onDone: () => void
}) {
  const [mintedAt, setMintedAt] = useState(() => Date.now())
  const code = useQuery({
    queryKey: ['org-fallback-connect-code', provider, label, mintedAt],
    queryFn: () => createOrgFallbackConnectCode(provider, label || undefined),
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const [before] = useState(() => new Set(existing.map((f) => f.id)))
  const lists = useQuery({
    queryKey: orgFallbacksQueryKey,
    queryFn: getOrgFallbacks,
    enabled: code.isSuccess,
    refetchInterval: () => {
      const waited = Date.now() - mintedAt
      if (waited >= WAIT_FOR_MS) return false
      return waited < WAIT_FAST_FOR_MS ? WAIT_FAST_MS : WAIT_SLOW_MS
    },
  })
  const now = lists.data?.fallbacks[provider] ?? []
  const at = now.findIndex((f) => !before.has(f.id))
  const added = at < 0 ? undefined : now[at]
  const announced = useRef(false)
  useEffect(() => {
    if (!added || announced.current) return
    announced.current = true
    notifySuccess(
      `${added.label} is connected.`,
      added.health === 'serving'
        ? 'Members without their own subscription run on it now.'
        : `It's number ${at + 1} in the list.`,
    )
    onDone()
  }, [added, at, onDone])
  // The code this command shows ran out: say so rather than keep a dead
  // command and a spinner up.
  const [expiredCode, setExpiredCode] = useState<string | null>(null)
  const codeValue = code.data?.code
  const expiresAt = code.data?.expiresAt
  useEffect(() => {
    if (!codeValue || !expiresAt) return
    const left = new Date(expiresAt).getTime() - Date.now()
    const timer = window.setTimeout(
      () => setExpiredCode(codeValue),
      Math.max(0, left),
    )
    return () => window.clearTimeout(timer)
  }, [codeValue, expiresAt])
  const expired = Boolean(codeValue) && expiredCode === codeValue
  const renew = () => setMintedAt(Date.now())

  if (code.isError) {
    return (
      <div className="bg-muted/60 space-y-3 rounded-lg p-4">
        <p role="alert" className="text-destructive">
          {code.error instanceof Error && code.error.message
            ? code.error.message
            : "Couldn't get a command."}
        </p>
        <Button size="sm" variant="outline" onClick={renew}>
          Try again
        </Button>
      </div>
    )
  }
  const lead = (
    <>
      Run this in a terminal; it opens {COPY[provider].subscription} to sign in.
      Sign in as the subscription&apos;s account.
    </>
  )
  return (
    <div className="bg-muted/60 space-y-3 rounded-lg p-4">
      {code.data ? (
        <CopyCommand
          value={connectCommand(COPY[provider].command, code.data.code)}
          lead={lead}
        />
      ) : (
        <>
          <p>{lead}</p>
          <div
            className="bg-panel-2 text-muted-foreground flex items-center gap-2 rounded-md border px-3 py-2 text-[13px]"
            aria-busy
          >
            <Loader2 className="size-3.5 animate-spin" aria-hidden />
            Getting the command…
          </div>
        </>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {expired ? (
          <span aria-live="polite">This command expired.</span>
        ) : (
          <>
            <span className="flex items-center gap-1.5" aria-live="polite">
              <Loader2 className="size-3 animate-spin" aria-hidden />
              Waiting for the sign-in…
            </span>
            <span>Works once, for 10 minutes.</span>
          </>
        )}
        <Button
          variant="link"
          size="xs"
          className="text-foreground h-auto px-0 text-sm underline"
          disabled={code.isFetching}
          onClick={renew}
        >
          Get a new command
        </Button>
      </div>
    </div>
  )
}

/**
 * Setup step 1 for a member who joins an organization that already has
 * fallbacks: nothing to connect, their threads are covered. Bringing their
 * own subscription stays available underneath. Null when there are none.
 */
export function OrgCoversYou({
  pending,
  done,
  onUse,
}: {
  pending: boolean
  done: boolean
  onUse: () => void
}) {
  const lists = useQuery({
    queryKey: orgFallbacksQueryKey,
    queryFn: getOrgFallbacks,
  })
  const org =
    useContext(AuthContext)?.user?.orgs?.find((o) => o.isActive)?.name ??
    'Your organization'
  const claude = lists.data?.fallbacks.anthropic.length ?? 0
  const codex = lists.data?.fallbacks.openai.length ?? 0
  if (!claude && !codex) return null
  const runs = [
    claude ? `Claude Code runs on your organization's ${count(claude)}` : null,
    codex ? `Codex on ${codex}` : null,
  ]
    .filter(Boolean)
    .join(', ')
  return (
    <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border px-4 py-3">
      <div className="flex min-w-0 gap-3">
        <div className="bg-muted text-foreground flex size-9 shrink-0 items-center justify-center rounded-md">
          <Building2 className="size-4" aria-hidden />
        </div>
        <div className="min-w-0">
          <p className="text-foreground font-semibold">
            {org} covers your threads
          </p>
          <p className="mt-1 max-w-prose text-pretty">
            {claude
              ? `${runs}. Nothing to set up.`
              : `Codex runs on your organization's ${count(codex)}. Nothing to set up.`}
          </p>
        </div>
      </div>
      <Button size="lg" onClick={onUse} disabled={pending || done}>
        {pending ? (
          <Loader2 className="animate-spin" />
        ) : done ? (
          'Using it'
        ) : (
          `Use ${org}'s`
        )}
      </Button>
    </div>
  )
}
