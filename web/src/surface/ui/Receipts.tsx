import { THREAD_DEPTH_MAX } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { useS, useSurface, useThread } from '../hooks'
import type { Filed } from '../store/surface-state'
import type { ThreadView } from '../store/views'
import { I } from './icons'
import { Mk } from './Mark'
import { ToPicker } from './ToPicker'

// What was sent elsewhere from this conversation (work 181): where each message went and why, a way
// there, and Not that.
const NONE: Filed[] = []

export function Receipts({ thread }: { thread: ThreadView }) {
  const filed = useS((s) => s.filed[thread.id] ?? NONE)
  if (!filed.length) return null
  return (
    <div
      className="mx-[max(1rem,calc(50%-22.5rem))] mt-2 flex flex-none flex-col gap-1"
      role="status"
    >
      {filed.slice(-3).map((f) => (
        <Receipt key={f.key} f={f} thread={thread} />
      ))}
    </div>
  )
}

function Receipt({ f, thread }: { f: Filed; thread: ThreadView }) {
  const surface = useSurface()
  const title = useS((s) =>
    f.id ? s.rows.session.get(f.id)?.title || f.text : '',
  )
  const under = useThread(f.id ?? '')?.parent === thread.id
  return (
    <div className="bg-muted/50 text-meta flex items-start gap-2 rounded-lg px-3 py-2">
      <Mk mark="working" small className="mt-1.5" />
      <div className="min-w-0 flex-1">
        {f.id ? (
          <>
            <button
              type="button"
              className="block max-w-full truncate text-left"
              onClick={() => surface.openThread(f.id!)}
            >
              <span className="text-muted-foreground">
                {f.started
                  ? under
                    ? 'New thread under this: '
                    : 'New thread: '
                  : 'Sent to '}
              </span>
              <span className="font-medium underline-offset-2 hover:underline">
                {title}
              </span>
            </button>
            <div className="text-muted-foreground">{f.why}</div>
          </>
        ) : (
          <>
            <div className="truncate">
              {f.text.replace(/^Look at this:\s*/, '').replace(/^> /gm, '')}
            </div>
            <div className="text-muted-foreground">
              Finding where it belongs…
            </div>
          </>
        )}
      </div>
      {f.id && (
        <>
          <ToPicker
            correcting
            thread={thread}
            value={null}
            onChange={(to) => surface.refile(thread.id, f, to)}
            onPicked={() =>
              document
                .querySelector<HTMLElement>(`[data-draft="t:${thread.id}"]`)
                ?.focus()
            }
            canNest={thread.depth < THREAD_DEPTH_MAX}
          />
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground size-7"
            aria-label="Dismiss"
            onClick={() => surface.dropFiled(thread.id, f.key)}
          >
            {I.x}
          </Button>
        </>
      )}
    </div>
  )
}
