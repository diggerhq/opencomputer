import { useQuery } from '@tanstack/react-query'
import { parsePatchFiles, type FileDiffMetadata } from '@pierre/diffs'
import {
  ReviewSummary,
  type Review as Written,
} from '@opencomputer/sdk/computer'
import { useSurface } from '../hooks'

// What a pull request's review reads (the full review, and its card in a
// track's side pane): the agent's summary, the parsed diff, and where the
// reader was in it.

// The diff as GitHub sends it, parsed by @pierre/diffs.

export interface DiffFile {
  path: string
  tag: string
  add: number
  del: number
  meta: FileDiffMetadata
}

const TAG: Record<FileDiffMetadata['type'], string> = {
  change: '',
  new: 'new file',
  deleted: 'deleted',
  'rename-pure': 'renamed',
  'rename-changed': 'renamed',
}

function parseDiff(text: string): {
  files: DiffFile[]
  add: number
  del: number
} {
  const files = parsePatchFiles(text)
    .flatMap((p) => p.files)
    .map((meta): DiffFile => {
      let add = 0
      let del = 0
      for (const h of meta.hunks) {
        add += h.additionLines
        del += h.deletionLines
      }
      return { path: meta.name, tag: TAG[meta.type], add, del, meta }
    })
  return {
    files,
    add: files.reduce((k, f) => k + f.add, 0),
    del: files.reduce((k, f) => k + f.del, 0),
  }
}

// A summary the agent wrote, if it fits the summary's schema (the SDK's, the
// one Org saves it by). Anything else reads as none written.
function readable(r: Written | null | undefined): Written | null {
  const s = ReviewSummary.safeParse({ head: r?.head, parts: r?.parts })
  return r && s.success ? { ...s.data, resultId: r.resultId } : null
}

// What is held, so reopening is instant.

export function useChange(resultId: string) {
  const surface = useSurface()
  const review = useQuery({
    queryKey: ['surface', 'review', resultId],
    // null: the agent has not written one (or wrote one this cannot read).
    queryFn: () => surface.review(resultId).then(readable, () => null),
    retry: false,
    refetchOnWindowFocus: false,
  })
  const diff = useQuery({
    queryKey: ['surface', 'diff', resultId],
    queryFn: async () => parseDiff(await surface.diff(resultId)),
    retry: false,
    refetchOnWindowFocus: false,
  })
  return { review: review.data, diff: diff.data, failed: diff.isError }
}

// Where the reader is, kept across Summary and Full diff.
interface Place {
  file: string | null
  part: number
  sumTop: number | null
}
const places = new Map<string, Place>()
export function placeOf(resultId: string): Place {
  let p = places.get(resultId)
  if (!p) places.set(resultId, (p = { file: null, part: 0, sumTop: null }))
  return p
}

export const nf = (n: number) => n.toLocaleString('en-US')
export const filesWord = (n: number) => `${nf(n)} ${n === 1 ? 'file' : 'files'}`
