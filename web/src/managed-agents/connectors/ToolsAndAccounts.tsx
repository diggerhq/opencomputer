import { useRef, useState, type ReactNode } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Plug, Plus } from 'lucide-react'
import { ApiError } from '@/api/errors'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Panel } from '@/components/panel'
import { ServiceLogo } from '@/components/service-logo'
import { StatusBadge } from '@/components/status-badge'
import { TaskDialog, TaskFoot, TaskHead } from '@/components/task-dialog'
import { Button } from '@/components/ui/button'
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { notifyError } from '@/lib/errors'
import {
  disconnectManagedAgentConnection,
  getManagedAgentConnections,
  linkManagedAgentConnection,
  type ManagedAgentConnection,
} from '../api'
import {
  navigateAuthorizationWindow,
  openAuthorizationWindow,
} from '../authorization-window'
import {
  isSecurePage,
  listed,
  placesOf,
  plural,
  pollAfter,
  useConnectors,
  useReread,
  useServiceGrants,
  useTools,
  useViewer,
  whereOf,
  type Account,
  type ConnectorAccounts,
  type Viewer,
  UNREAD,
  useLastRead,
} from './accounts'
import { AccountRow } from './AccountRow'
import { AddByAddress } from './AddByAddress'
import { AddService } from './AddService'
import {
  connect,
  disconnect,
  getConnection,
  removeConnector,
  stop,
  type Connection,
  type Connector,
  type Grant,
} from './api'
import { CatalogueLogo } from './CatalogueLogo'
import { SERVICES, serviceOf, type Service } from './services'
import { ServiceWhere } from './ServiceWhere'
import { SignIn } from './SignIn'
import { ToolChanged } from './ToolChanged'
import { ToolsAndWhere } from './ToolsAndWhere'

// Tools and accounts (work 218): the services agents can use, each with the person's own account and
// where it works. OpenComputer's own services and the tool servers the organization added by their
// address stand in one list; the platform decides who may use what, and this shows what it answers.

/** What the dialog is on. */
type Task =
  | { is: 'add' }
  | { is: 'address' }
  | { is: 'account'; connector: Connector; id: string; opened: boolean }
  | { is: 'changed'; connector: Connector; id: string }
  | { is: 'service'; name: string; account: string; id: string }

/** Something to be taken away, once the person says so. */
type Removal = {
  title: string
  description: string
  confirm: string
  act: () => Promise<unknown>
}

const SERVICES_KEY = ['managed-agent-connections']

export function ToolsAndAccounts({
  hasThreads,
}: {
  /** Whether the organization has threads for its accounts to work in. */
  hasThreads: boolean
}) {
  const viewer = useViewer()
  const reread = useReread()
  const connectors = useConnectors(viewer.id)
  const services = useQuery({
    queryKey: SERVICES_KEY,
    queryFn: getManagedAgentConnections,
    // Authorization finishes in another window; pick it up on return.
    refetchOnWindowFocus: 'always',
  })
  const serviceGrants = useServiceGrants(
    hasThreads
      ? (services.data ?? [])
          .filter((account) => account.status === 'connected')
          .map((account) => account.id)
      : [],
  )
  // The last task stays while the dialog closes.
  const [task, setTask] = useState<Task>({ is: 'add' })
  const [open, setOpen] = useState(false)
  const [removal, setRemoval] = useState<Removal>()
  const [removing, setRemoving] = useState(false)
  const show = (next: Task) => {
    setTask(next)
    setOpen(true)
  }
  // What the dialog followed by itself, a sign-in, is news to the list.
  const close = () => {
    setOpen(false)
    void reread()
  }

  // The same connect tried again after it failed finds what the first try made.
  const keys = useRef(new Map<string, string>())
  // One's own account at a connector: sign in there, enter a key, or neither.
  const start = useMutation({
    mutationFn: async ({
      connector,
      label,
    }: {
      connector: Connector
      label?: string
    }) => {
      const of = JSON.stringify([connector.id, label])
      const key = keys.current.get(of) ?? crypto.randomUUID()
      keys.current.set(of, key)
      const connection = await connect(connector.id, label, key)
      keys.current.delete(of)
      const url = connection.next?.url
      show({
        is: 'account',
        connector,
        id: connection.id,
        opened: !!url && openPage(url),
      })
      void reread()
    },
  })
  const startFrom = (connector: Connector, label?: string) =>
    start.mutate(
      { connector, label },
      {
        onError: (error) =>
          notifyError(`Couldn’t connect ${connector.name}.`, error),
      },
    )

  const accounts = services.data ?? []
  const [linking, setLinking] = useState<string>()
  const link = (service: Service) => {
    // The alias is how agents pick an account; the first account of a service is named after it, later
    // ones are numbered.
    const taken = new Set(accounts.map((connection) => connection.label))
    let alias: string = service.id
    for (let n = 2; taken.has(alias); n++) alias = `${service.id}-${n}`
    let page: Window
    try {
      page = openAuthorizationWindow()
    } catch (error) {
      notifyError(`Couldn’t connect ${service.name}.`, error)
      return
    }
    setLinking(service.id)
    void linkManagedAgentConnection(service.id, alias)
      .then((result) => {
        if (result.authorizationUrl)
          return navigateAuthorizationWindow(page, result.authorizationUrl)
        page.close()
        void services.refetch()
      })
      .catch((error: unknown) => {
        page.close()
        notifyError(`Couldn’t connect ${service.name}.`, error)
      })
      .finally(() => setLinking(undefined))
  }

  const loading = services.isPending || connectors.isPending
  const all = connectors.data ?? []
  const empty =
    !loading &&
    !services.isError &&
    !connectors.isError &&
    !accounts.length &&
    !all.length
  const inUse = (group: ConnectorAccounts) => group.accounts.length > 0
  // What is connected comes first, then what can be.
  const connectorRows = (used: boolean) =>
    all
      .filter((group) => inUse(group) === used)
      .map((group) => (
        <ConnectorRows
          key={group.connector.id}
          group={group}
          viewer={viewer}
          starting={
            start.isPending &&
            start.variables.connector.id === group.connector.id
          }
          onStart={startFrom}
          onShow={show}
          onRemove={setRemoval}
          onReread={() => void connectors.refetch()}
        />
      ))
  const accountsAt = (service: Service) =>
    accounts.filter((connection) => serviceOf(connection) === service.id)
  const serviceRow = (
    name: string,
    service: Service | undefined,
    account: ManagedAgentConnection,
  ) => (
    <ServiceAccountRow
      key={account.id}
      name={name}
      service={service}
      account={account}
      grants={serviceGrants.data?.get(account.id)}
      onReread={() => void serviceGrants.refetch()}
      viewer={viewer}
      onWhere={() =>
        show({
          is: 'service',
          name,
          account: account.displayName || account.label,
          id: account.id,
        })
      }
      onAnother={service ? () => link(service) : undefined}
      onRemove={setRemoval}
    />
  )
  const known = new Set<string | undefined>(SERVICES.map(({ id }) => id))

  return (
    <section aria-label="Tools and accounts" className="pt-4">
      <div className="mb-3 flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-64">
          <h2 className="text-sm font-semibold">Tools and accounts</h2>
          <p className="text-muted-foreground mt-0.5 text-sm text-pretty">
            Add one once. Then choose where it works: one thread, all your
            threads,{viewer.alone ? '' : ` everyone at ${viewer.org},`} or a
            bot.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          phone="act"
          onClick={() => show({ is: 'add' })}
        >
          <Plus aria-hidden />
          Add
        </Button>
      </div>
      <Panel>
        {empty ? (
          <div className="bg-muted/40 border-b px-5 py-3 text-sm">
            <p className="font-medium">Nothing added yet</p>
            <p className="text-muted-foreground mt-0.5 text-pretty">
              Connect one of these, or add another service with Add. An agent
              that needs one of these will also ask you in its thread.
            </p>
          </div>
        ) : null}
        {loading ? (
          <div role="status" aria-label="Reading your accounts">
            {['w-20', 'w-28', 'w-16'].map((width) => (
              <div key={width} className="flex items-center gap-4 px-5 py-4">
                <Skeleton className="size-9" />
                <Skeleton className={`h-4 ${width}`} />
              </div>
            ))}
          </div>
        ) : (
          <ul className="divide-y">
            {SERVICES.flatMap((service) =>
              accountsAt(service).map((account) =>
                serviceRow(service.name, service, account),
              ),
            )}
            {connectorRows(true)}
            {accounts
              .filter((account) => !known.has(serviceOf(account)))
              .map((account) =>
                serviceRow(account.provider, undefined, account),
              )}
            {connectorRows(false)}
            {connectors.isError ? (
              <Unread
                what="The tools added by address"
                onRetry={() => void connectors.refetch()}
              />
            ) : null}
            {services.isError ? (
              <Unread
                what="Google and Linear accounts"
                onRetry={() => void services.refetch()}
              />
            ) : (
              SERVICES.filter((service) => !accountsAt(service).length).map(
                (service) => (
                  <AccountRow
                    key={service.id}
                    icon={
                      <ServiceLogo service={service.id} className="size-5" />
                    }
                    title={service.name}
                    detail="Not connected"
                    org={viewer.org}
                    action={
                      <ConnectButton
                        name={service.name}
                        pending={linking === service.id}
                        disabled={!!linking}
                        onClick={() => link(service)}
                      />
                    }
                  />
                ),
              )
            )}
          </ul>
        )}
      </Panel>
      <p className="text-muted-foreground mt-3 text-xs text-pretty">
        An account is used only where it says here. Agents never see its
        password or token; each use goes through OpenComputer and is recorded.
      </p>

      <TaskDialog
        open={open}
        onOpenChange={(next) => {
          if (!next) close()
        }}
        narrow={task.is === 'address' || task.is === 'service'}
      >
        {task.is === 'add' ? (
          <AddService
            org={viewer.org}
            known={all.map(({ connector }) => connector)}
            onAdded={(connector) => start.mutateAsync({ connector })}
            onByAddress={() => setTask({ is: 'address' })}
            onClose={close}
          />
        ) : task.is === 'address' ? (
          <AddByAddress
            org={viewer.org}
            known={all.map(({ connector }) => connector)}
            onAdded={(connector) => start.mutateAsync({ connector })}
            onClose={close}
          />
        ) : task.is === 'service' ? (
          <ServiceWhere
            key={task.id}
            name={task.name}
            account={task.account}
            connectionId={task.id}
            grants={serviceGrants.data?.get(task.id) ?? null}
            viewer={viewer}
            onReread={() => void serviceGrants.refetch()}
            onClose={close}
          />
        ) : (
          <AccountTask
            key={task.id}
            task={task}
            account={all
              .flatMap((group) => group.accounts)
              .find(({ connection }) => connection.id === task.id)}
            viewer={viewer}
            open={open}
            onShow={show}
            onReread={() => void connectors.refetch()}
            onClose={close}
          />
        )}
      </TaskDialog>

      <ConfirmDialog
        open={!!removal}
        onOpenChange={(next) => {
          if (!next) setRemoval(undefined)
        }}
        title={removal?.title ?? ''}
        description={removal?.description}
        confirmLabel={removal?.confirm}
        destructive
        pending={removing}
        onConfirm={() => {
          if (!removal) return
          setRemoving(true)
          void removal
            .act()
            .then(() => Promise.all([reread(), services.refetch()]))
            .then(() => setRemoval(undefined))
            .catch((error: unknown) => {
              void reread()
              notifyError('That didn’t work.', error)
            })
            .finally(() => setRemoving(false))
        }}
      />
    </section>
  )
}

/** Whether the browser let the page open. */
function openPage(url: string) {
  if (!isSecurePage(url)) return false
  try {
    navigateAuthorizationWindow(openAuthorizationWindow(), url)
    return true
  } catch {
    return false
  }
}

/** Where an account just made works; it is not on the list yet. */
const NOWHERE: Grant[] = []

/** The dialog on one account: signing in while that is under way, then its tools and where they work. */
function AccountTask({
  task,
  account,
  viewer,
  open,
  onShow,
  onReread,
  onClose,
}: {
  task: Extract<Task, { is: 'account' | 'changed' }>
  account: Account | undefined
  viewer: Viewer
  open: boolean
  onShow: (task: Task) => void
  onReread: () => void
  onClose: () => void
}) {
  const { connector, id } = task
  const [since] = useState(() => Date.now())
  const waits = (c: Connection | undefined) => c?.state === 'pending'
  const connection = useQuery({
    queryKey: ['connectors', 'one', id],
    queryFn: () => getConnection(id),
    initialData: account?.connection,
    initialDataUpdatedAt: 0,
    // The other window says nothing to this one.
    refetchInterval: ({ state }) =>
      open && waits(state.data) ? pollAfter(Date.now() - since) : false,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: 'always',
  })
  const tools = useTools(id, !!connection.data && !waits(connection.data))
  const grants = useLastRead(account ? account.grants : NOWHERE)
  const now = connection.data
  if (!now) return null
  if (waits(now) && connector.auth !== 'none')
    return (
      <SignIn
        connector={connector}
        connection={now}
        opened={task.is === 'account' && task.opened}
        onOpen={(url) => {
          const opened = openPage(url)
          if (!opened)
            notifyError('Allow pop-ups for OpenComputer, then try again.')
          onShow({ is: 'account', connector, id, opened })
        }}
        onClose={onClose}
      />
    )
  // Saving on top of places that could not be read would say, and do, the wrong thing.
  if (!grants)
    return (
      <>
        <TaskHead title={connector.name}>{UNREAD}</TaskHead>
        <TaskFoot>
          <Button size="choice" variant="ghost" onClick={onClose}>
            Close
          </Button>
          <Button size="choice" onClick={onReread}>
            Try again
          </Button>
        </TaskFoot>
      </>
    )
  return task.is === 'changed' && tools.data ? (
    <ToolChanged
      connector={connector}
      connection={now}
      grants={grants}
      inventory={tools.data}
      onClose={onClose}
    />
  ) : (
    <ToolsAndWhere
      connector={connector}
      connection={now}
      grants={grants}
      unread={account?.grants === null}
      viewer={viewer}
      onReread={onReread}
      onLook={() => onShow({ is: 'changed', connector, id })}
      onClose={onClose}
    />
  )
}

const PLUG = (
  <span className="bg-muted flex size-7 items-center justify-center rounded-md">
    <Plug aria-hidden className="size-3.5" />
  </span>
)

/** A catalogue service shows its logo; one added by its address, the plug. */
const iconOf = (connector: Connector) =>
  connector.catalogue ? (
    <CatalogueLogo service={connector.catalogue} className="size-6" />
  ) : (
    PLUG
  )

function ConnectorRows({
  group: { connector, accounts, others },
  viewer,
  starting,
  onStart,
  onShow,
  onRemove,
  onReread,
}: {
  group: ConnectorAccounts
  viewer: Viewer
  starting: boolean
  onStart: (connector: Connector, label?: string) => void
  onShow: (task: Task) => void
  onRemove: (removal: Removal) => void
  onReread: () => void
}) {
  const { id, name } = connector
  if (!accounts.length)
    return (
      <AccountRow
        icon={iconOf(connector)}
        title={name}
        detail={[whereOf(connector), 'Not connected']
          .filter(Boolean)
          .join(' · ')}
        org={viewer.org}
        action={
          <ConnectButton
            name={name}
            pending={starting}
            disabled={starting}
            onClick={() => onStart(connector)}
          />
        }
        menu={
          // The platform keeps it while anyone has an account at it.
          !others && (connector.addedBy === viewer.id || viewer.admin) ? (
            <DropdownMenuItem
              variant="destructive"
              onSelect={() =>
                onRemove({
                  title: `Remove ${name} from ${viewer.org}?`,
                  description: `Nobody at ${viewer.org} can connect an account to it any more. It can be added again by its address.`,
                  confirm: `Remove ${name}`,
                  act: () =>
                    removeConnector(id).catch((error: unknown) => {
                      // Only an admin's list says beforehand that others have accounts.
                      if (
                        error instanceof ApiError &&
                        error.type === 'connector_in_use'
                      )
                        throw new Error(
                          `Someone else at ${viewer.org} has an account at ${name}. It can go once they’ve removed theirs.`,
                        )
                      throw error
                    }),
                })
              }
            >
              Remove from {viewer.org}
            </DropdownMenuItem>
          ) : undefined
        }
      />
    )
  return accounts.map((account, i) => (
    <ConnectorAccountRow
      key={account.connection.id}
      connector={connector}
      account={account}
      // Accounts with no name of their own are told apart by their label.
      called={
        account.connection.account?.name ??
        (accounts.length > 1 ? account.connection.label : undefined)
      }
      viewer={viewer}
      starting={starting && i === 0}
      onAnother={(again) =>
        onStart(connector, again ? undefined : `${name} ${accounts.length + 1}`)
      }
      onShow={onShow}
      onRemove={onRemove}
      onReread={onReread}
    />
  ))
}

function ConnectorAccountRow({
  connector,
  account: { connection, grants },
  called,
  viewer,
  starting,
  onAnother,
  onShow,
  onRemove,
  onReread,
}: {
  connector: Connector
  account: Account
  called: string | undefined
  viewer: Viewer
  starting: boolean
  /** Connects another account, or the same one `again`. */
  onAnother: (again: boolean) => void
  onShow: (task: Task) => void
  onRemove: (removal: Removal) => void
  onReread: () => void
}) {
  const { id } = connection
  const { name } = connector
  const ended = connection.state === 'disconnected'
  const pending = connection.state === 'pending' && connector.auth !== 'none'
  const review = !ended && !pending && connection.state !== 'connected'
  const { total, approved, changed } = connection.tools
  const toolsSay =
    connection.state !== 'connected' || !total
      ? undefined
      : approved === total
        ? plural(total, 'tool')
        : `${approved} of ${plural(total, 'tool')}`.replace(/ /g, '\u00a0')
  // Every one was taken back since.
  const none = connection.state === 'connected' && !approved
  const work = () => onShow({ is: 'account', connector, id, opened: false })
  const act = (label: string, onClick: () => void) => (
    <Button
      variant="outline"
      size="sm"
      phone="act"
      disabled={starting}
      onClick={onClick}
    >
      {starting ? <Spinner /> : null}
      {label}
    </Button>
  )
  return (
    <AccountRow
      icon={iconOf(connector)}
      title={name}
      detail={[whereOf(connector), called, toolsSay]
        .filter(Boolean)
        .join(' · ')}
      org={viewer.org}
      grants={ended || pending || review ? undefined : grants}
      onReread={onReread}
      flag={
        ended
          ? `${name} ended the sign-in. Agents can’t use it until you connect it again.`
          : pending
            ? connection.next?.action === 'enter_header'
              ? 'Your key isn’t entered yet.'
              : 'You haven’t finished signing in.'
            : review
              ? 'Its tools aren’t chosen yet.'
              : changed
                ? `${changed === 1 ? 'One tool' : `${changed} tools`} changed. ${changed === 1 ? 'It’s' : 'They’re'} held until you look.`
                : none
                  ? 'None of its tools is ticked, so agents can’t use it.'
                  : undefined
      }
      action={
        ended
          ? act('Connect again', () => onAnother(true))
          : pending || review
            ? act('Continue', work)
            : changed
              ? act('Look', () => onShow({ is: 'changed', connector, id }))
              : none || (grants && !grants.length)
                ? act('Choose', work)
                : null
      }
      menu={
        ended ? undefined : (
          <>
            {pending || review ? null : (
              <>
                <DropdownMenuItem onSelect={work}>
                  Tools and where they work
                </DropdownMenuItem>
                <StopForEveryone
                  name={name}
                  grants={grants ?? []}
                  org={viewer.org}
                  onRemove={onRemove}
                  act={(grant) => stop(id, grant)}
                />
                {connector.auth === 'none' ? null : (
                  <DropdownMenuItem onSelect={() => onAnother(false)}>
                    Add another account
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
              </>
            )}
            <RemoveAccount
              name={name}
              account={called}
              grants={grants ?? []}
              org={viewer.org}
              onRemove={onRemove}
              act={() => disconnect(id)}
            />
          </>
        )
      }
    />
  )
}

function ServiceAccountRow({
  name,
  service,
  account,
  grants,
  viewer,
  onWhere,
  onAnother,
  onRemove,
  onReread,
}: {
  name: string
  service: Service | undefined
  account: ManagedAgentConnection
  /** Null when they could not be read; left out while they are being read, or where there is no place to have. */
  grants: Grant[] | null | undefined
  viewer: Viewer
  onWhere: () => void
  onAnother?: () => void
  onRemove: (removal: Removal) => void
  onReread: () => void
}) {
  const kind = serviceOf(account)
  const works = account.status === 'connected'
  const provider = kind === 'github' || kind === 'linear' ? kind : 'google'
  return (
    <AccountRow
      icon={<ServiceLogo service={service?.id} className="size-5" />}
      title={name}
      detail={account.displayName || account.label}
      org={viewer.org}
      grants={works ? grants : undefined}
      onReread={onReread}
      nowhere="Works nowhere yet. A thread that needs it asks you."
      action={works ? null : <StatusBadge status={account.status} />}
      menu={
        <>
          {works && grants ? (
            <>
              <DropdownMenuItem onSelect={onWhere}>
                Where it works
              </DropdownMenuItem>
              <StopForEveryone
                name={name}
                grants={grants}
                org={viewer.org}
                onRemove={onRemove}
                act={(grant) => stop(account.id, grant)}
              />
            </>
          ) : null}
          {onAnother ? (
            <DropdownMenuItem onSelect={onAnother}>
              Add another account
            </DropdownMenuItem>
          ) : null}
          {kind ? (
            <>
              <DropdownMenuSeparator />
              <RemoveAccount
                name={name}
                account={account.displayName || undefined}
                grants={grants ?? []}
                org={viewer.org}
                onRemove={onRemove}
                act={() =>
                  disconnectManagedAgentConnection(provider, kind, account.id)
                }
              />
            </>
          ) : null}
        </>
      }
    />
  )
}

function StopForEveryone({
  name,
  grants,
  org,
  onRemove,
  act,
}: {
  name: string
  grants: Grant[]
  org: string
  onRemove: (removal: Removal) => void
  act: (grant: Grant) => Promise<unknown>
}) {
  const everyone = grants.find((grant) => grant.scope === 'everyone')
  if (!everyone) return null
  const left = placesOf(
    grants.filter((grant) => grant !== everyone),
    org,
  )
  return (
    <DropdownMenuItem
      onSelect={() =>
        onRemove({
          title: `Stop ${name} working for everyone at ${org}?`,
          description: `Other people’s threads lose it from their next use. ${
            left.length
              ? `It still works in ${listed(left)}, because you chose that separately. To take it from everywhere, remove the account.`
              : 'Yours do too, until you choose where it works again.'
          }`,
          confirm: 'Stop for everyone',
          act: () => act(everyone),
        })
      }
    >
      Stop for everyone at {org}
    </DropdownMenuItem>
  )
}

function RemoveAccount({
  name,
  account,
  grants,
  org,
  onRemove,
  act,
}: {
  name: string
  account: string | undefined
  grants: Grant[]
  org: string
  onRemove: (removal: Removal) => void
  act: () => Promise<unknown>
}) {
  const places = placesOf(grants, org)
  return (
    <DropdownMenuItem
      variant="destructive"
      onSelect={() =>
        onRemove({
          title: `Remove your ${name} account${account ? ` ${account}` : ''}?`,
          description: `${
            places.length
              ? `It stops working in ${listed(places)}, from the next use.`
              : 'Agents can’t use it any more.'
          } You can connect it again later.`,
          confirm: 'Remove account',
          act,
        })
      }
    >
      Remove account
    </DropdownMenuItem>
  )
}

function ConnectButton({
  name,
  pending,
  disabled,
  onClick,
}: {
  name: string
  pending: boolean
  disabled: boolean
  onClick: () => void
}) {
  return (
    <Button
      variant="ghost"
      size="sm"
      aria-label={`Connect ${name}`}
      disabled={disabled}
      onClick={onClick}
    >
      {pending ? <Spinner /> : <Plus aria-hidden />}
      Connect
    </Button>
  )
}

function Unread({ what, onRetry }: { what: ReactNode; onRetry: () => void }) {
  return (
    <li className="flex items-center justify-between gap-4 py-3 pr-3 pl-5">
      <p className="text-muted-foreground text-sm text-pretty">
        {what} can’t be read right now.
      </p>
      <Button variant="outline" size="sm" phone="act" onClick={onRetry}>
        Try again
      </Button>
    </li>
  )
}
