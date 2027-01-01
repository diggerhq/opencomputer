import { Pressable } from '@/components/ui/pressable'
import { useState, type ReactNode } from 'react'
import { useMutation } from '@tanstack/react-query'
import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core'
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import {
  ArrowDown,
  ArrowUp,
  ArrowUpToLine,
  Clock3,
  Ellipsis,
  GripVertical,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogHeader,
  DialogDescription,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import {
  editPersonalPlan,
  type AgentSubscription,
  type ComputerAgent,
} from './computer-api'

type Plan = NonNullable<AgentSubscription['plans']>[number]
type Edit = Parameters<typeof editPersonalPlan>[0]
type Action =
  | { kind: 'rename' | 'remove' | 'reconnect'; plan: Plan }
  | { kind: 'add' }

function resetTime(value: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return 'At limit'
  const today = date.toDateString() === new Date().toDateString()
  return date.toLocaleString(undefined, {
    ...(!today && { weekday: 'short' }),
    hour: 'numeric',
    minute: '2-digit',
  })
}

function PlanRow({
  plan,
  index,
  count,
  runs,
  busy,
  available,
  move,
  open,
}: {
  plan: Plan
  index: number
  count: number
  runs: boolean
  busy: boolean
  available: boolean
  move: (to: number) => void
  open: (action: Action) => void
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: plan.id, disabled: busy || count === 1 })
  const limited = plan.health === 'limited'
  const invalid = plan.health === 'invalid'
  const active =
    plan.active &&
    runs &&
    available &&
    (plan.health === 'ok' || plan.health === 'unchecked')
  const state =
    limited && plan.limitedUntil
      ? 'Resets ' + resetTime(plan.limitedUntil)
      : invalid
        ? 'Reconnect'
        : active
          ? 'In use'
          : plan.health === 'unchecked'
            ? 'Awaiting first use'
            : plan.health === 'paused'
              ? 'Paused'
              : limited
                ? 'At limit'
                : 'Ready'
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        'group/plan bg-panel relative flex items-center gap-2 py-2 pr-1 pl-1 sm:gap-3 sm:pr-2',
        isDragging && 'shadow-overlay ring-ring z-10 rounded-lg ring-1',
      )}
    >
      {count > 1 && (
        <Button
          ref={setActivatorNodeRef}
          type="button"
          variant="ghost"
          size="icon-sm"
          className="cursor-grab touch-none active:cursor-grabbing"
          {...attributes}
          {...listeners}
          disabled={busy}
          aria-label={`Reorder ${plan.label}, position ${index + 1} of ${count}`}
        >
          <GripVertical className="text-muted-foreground" />
        </Button>
      )}
      <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <Pressable
          type="button"
          className="focus-visible:focus-ring text-foreground group/name flex min-w-0 items-center gap-2 rounded-sm text-left font-medium"
          disabled={busy}
          aria-label={`Rename ${plan.label}`}
          onClick={() => open({ kind: 'rename', plan })}
        >
          {count > 1 && (
            <span
              aria-hidden
              className="text-muted-foreground text-xs font-normal tabular-nums"
            >
              {index + 1}
            </span>
          )}
          <span className="wrap-anywhere">{plan.label}</span>
          <Pencil
            aria-hidden
            className={cn(
              'text-muted-foreground size-3 shrink-0 opacity-0 transition-opacity group-hover/name:opacity-100 group-focus-visible/name:opacity-100',
              plan.label === 'Plan 1' && 'opacity-100',
            )}
          />
        </Pressable>
        {invalid && available ? (
          <Button
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() => open({ kind: 'reconnect', plan })}
          >
            <RefreshCw />
            Reconnect
          </Button>
        ) : (
          <span
            className={cn(
              'text-muted-foreground inline-flex items-center gap-1.5 text-xs',
              active &&
                'bg-status-running-bg text-status-running rounded-full px-2 py-1 font-medium',
              limited && 'text-status-pending',
            )}
          >
            {active ? (
              <span className="size-1.5 rounded-full bg-current" />
            ) : limited ? (
              <Clock3 className="size-3.5" />
            ) : null}
            {state}
          </span>
        )}
      </div>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Manage ${plan.label}`}
            disabled={busy}
          >
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-44">
          <DropdownMenuItem onSelect={() => open({ kind: 'rename', plan })}>
            <Pencil />
            Rename
          </DropdownMenuItem>
          {available && (
            <DropdownMenuItem
              onSelect={() => open({ kind: 'reconnect', plan })}
            >
              <RefreshCw />
              Reconnect
            </DropdownMenuItem>
          )}
          {count > 1 && (
            <>
              <DropdownMenuSeparator />
              {index > 1 && (
                <DropdownMenuItem onSelect={() => move(0)}>
                  <ArrowUpToLine />
                  Move to first
                </DropdownMenuItem>
              )}
              {index > 0 && (
                <DropdownMenuItem onSelect={() => move(index - 1)}>
                  <ArrowUp />
                  Move up
                </DropdownMenuItem>
              )}
              {index < count - 1 && (
                <DropdownMenuItem onSelect={() => move(index + 1)}>
                  <ArrowDown />
                  Move down
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => open({ kind: 'remove', plan })}
              >
                <Trash2 />
                Remove plan
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  )
}

export function PersonalPlans({
  subscription,
  available,
  runs,
  save,
  connect,
}: {
  subscription: AgentSubscription
  available: boolean
  runs: boolean
  save: (agent: ComputerAgent) => Promise<void>
  connect: (
    plans: Plan[],
    replace: Plan | undefined,
    close: () => void,
    pending: (value: boolean) => void,
  ) => ReactNode
}) {
  const provider = subscription.provider
  const nameOfAgent = provider === 'codex' ? 'Codex' : 'Claude'
  const account = provider === 'codex' ? 'ChatGPT' : 'Claude'
  const plans = subscription.plans ?? [
    {
      id: 'initial',
      label: 'Plan 1',
      health: subscription.health,
      limitedUntil: subscription.limitedUntil,
      active:
        subscription.health === 'ok' || subscription.health === 'unchecked',
    },
  ]
  const [action, setAction] = useState<Action | null>(null)
  const [name, setName] = useState('')
  const [connecting, setConnecting] = useState(false)
  const [announcement, setAnnouncement] = useState('')
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  )
  const edit = useMutation({
    mutationFn: (input: Edit) => editPersonalPlan(input, provider),
    onSuccess: async (agent, input) => {
      await save(agent)
      setAction(null)
      const updated = agent.subscriptions?.[provider]?.plans ?? []
      const idx = updated.findIndex((p) => p.id === input.id)
      setAnnouncement(
        input.action === 'move' && idx >= 0
          ? `${updated[idx].label} moved to position ${idx + 1}.`
          : 'Plans updated.',
      )
    },
  })
  const busy = edit.isPending || connecting
  function open(next: Action | null) {
    if (busy) return
    edit.reset()
    setName(next?.kind === 'rename' ? next.plan.label : '')
    setAction(next)
  }
  // Move by identity. The server applies the drop to its current list and returns the authoritative route.
  const move =
    edit.isPending && edit.variables.action === 'move' && !edit.data
      ? edit.variables
      : null
  const from = plans.findIndex((p) => p.id === move?.id)
  const to = plans.findIndex((p) => p.id === move?.over)
  const shown = from >= 0 && to >= 0 ? arrayMove(plans, from, to) : plans
  const duplicate =
    action?.kind === 'rename' &&
    plans.some((p) => p.id !== action.plan.id && p.label === name.trim())
  const next =
    action?.kind === 'remove'
      ? plans.find(
          (p) =>
            p.id !== action.plan.id && ['ok', 'unchecked'].includes(p.health),
        )
      : undefined
  const error = edit.isError && (
    <p role="alert" className="text-destructive text-xs">
      Couldn’t save this change. Try again or refresh the plan list.
    </p>
  )
  return (
    <div className="text-foreground space-y-2 border-t pt-3">
      <span className="sr-only" role="status">
        {announcement}
      </span>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">
          {plans.length > 1 ? 'Plan priority' : 'Your plan'}
        </h3>
        {available && (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => open({ kind: 'add' })}
          >
            <Plus />
            Add plan
          </Button>
        )}
      </div>
      {plans.length > 1 && (
        <p className="text-muted-foreground text-xs leading-relaxed">
          Drag to reorder. {nameOfAgent} uses the first available plan and
          switches back automatically after a reset.
        </p>
      )}
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragEnd={({ active, over }) => {
          if (over && over.id !== active.id)
            edit.mutate({
              action: 'move',
              id: String(active.id),
              over: String(over.id),
            })
        }}
        accessibility={{
          announcements: {
            onDragStart: ({ active }) =>
              `Picked up ${plans.find((p) => p.id === active.id)?.label}.`,
            onDragOver: ({ over }) =>
              over
                ? `Position ${plans.findIndex((p) => p.id === over.id) + 1} of ${plans.length}.`
                : undefined,
            onDragEnd: () => 'Dropped.',
            onDragCancel: () => 'Order unchanged.',
          },
        }}
      >
        <SortableContext items={shown} strategy={verticalListSortingStrategy}>
          <ol
            className="bg-panel divide-y rounded-lg border [&>li:first-child]:rounded-t-lg [&>li:last-child]:rounded-b-lg"
            aria-label={`${nameOfAgent} plans in priority order`}
          >
            {shown.map((plan, index) => (
              <PlanRow
                key={plan.id}
                {...{ plan, index, available, busy, open, runs }}
                count={shown.length}
                move={(target) =>
                  edit.mutate({
                    id: plan.id,
                    action: 'move',
                    over: shown[target].id,
                  })
                }
              />
            ))}
          </ol>
        </SortableContext>
      </DndContext>
      {!action && error}
      <Dialog
        open={!!action && action.kind !== 'remove'}
        onOpenChange={(v) => {
          if (!v) open(null)
        }}
      >
        <DialogContent
          showCloseButton={!busy}
          className="max-h-[90dvh] overflow-y-auto"
        >
          <DialogHeader>
            <DialogTitle className="pr-6 wrap-anywhere">
              {action?.kind === 'rename'
                ? 'Rename plan'
                : action?.kind === 'reconnect'
                  ? `Reconnect ${action.plan.label}`
                  : `Add a ${account} plan`}
            </DialogTitle>
            <DialogDescription>
              {action?.kind === 'rename'
                ? 'Only the name changes. Your priority order stays the same.'
                : action?.kind === 'reconnect'
                  ? 'Sign in again to keep this plan in its current position.'
                  : `Sign in with another ${account} account. This plan starts at the end of your list.`}
            </DialogDescription>
          </DialogHeader>
          {action?.kind === 'rename' ? (
            <form
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault()
                if (!duplicate && !busy && name.trim())
                  edit.mutate({
                    action: 'rename',
                    id: action.plan.id,
                    label: name.trim(),
                  })
              }}
            >
              <label className="block space-y-2">
                Plan name
                <Input
                  required
                  maxLength={48}
                  disabled={busy}
                  value={name}
                  onFocus={(e) => e.target.select()}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              {duplicate && (
                <p role="alert" className="text-destructive text-xs">
                  That name is already in use.
                </p>
              )}
              {error}
              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => open(null)}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  disabled={
                    busy ||
                    !name.trim() ||
                    duplicate ||
                    name.trim() === action.plan.label
                  }
                >
                  {busy ? 'Saving…' : 'Save name'}
                </Button>
              </div>
            </form>
          ) : action &&
            (action.kind === 'add' || action.kind === 'reconnect') ? (
            connect(
              plans,
              action.kind === 'reconnect' ? action.plan : undefined,
              () => setAction(null),
              setConnecting,
            )
          ) : null}
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={action?.kind === 'remove'}
        onOpenChange={(value) => {
          if (!value) open(null)
        }}
        destructive
        title={
          action?.kind === 'remove'
            ? `Remove ${action.plan.label}?`
            : 'Remove plan?'
        }
        description={
          <>
            {action?.kind === 'remove' && action.plan.active && runs
              ? next
                ? `${nameOfAgent} will switch to ${next.label}.`
                : `No other ${account} plan is available. Your workspace fallback settings will apply.`
              : 'The other plans will keep their current order.'}
            {error}
          </>
        }
        confirmLabel="Remove plan"
        pending={edit.isPending}
        onConfirm={() => {
          if (action?.kind === 'remove')
            edit.mutate({ action: 'remove', id: action.plan.id })
        }}
      />
    </div>
  )
}
