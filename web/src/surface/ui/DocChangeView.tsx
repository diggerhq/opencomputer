import type { DocChange } from '../store/doc-change'
import { howMuch } from '../store/doc-change'
import { Diff } from './Diff'

/**
 * What a yes to a change of a Doc writes, to read before the yes. `said` is what its author calls it, which may
 * not be what it does: plain text, marked as theirs.
 */
export function DocChangeView({ change }: { change: DocChange }) {
  return (
    <div className="mt-1 grid min-w-0 gap-2">
      {change.said && (
        <p className="text-muted-foreground text-meta break-words">
          In its own words: “{change.said}”
        </p>
      )}
      {change.stale ? (
        <p className="text-meta text-pretty">
          The Doc has changed since this was suggested, so it can’t be accepted
          any more.
        </p>
      ) : (
        <div>
          <p className="text-muted-foreground text-meta mb-1.5">
            {howMuch(change)}
          </p>
          {change.lines.length > 0 && <Diff lines={change.lines} />}
        </div>
      )}
    </div>
  )
}
