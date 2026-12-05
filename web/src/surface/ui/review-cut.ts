import type { FileDiffMetadata } from '@pierre/diffs'

// A file's diff cut to some of its hunks, numbered as in the whole file. The
// cut is a diff of its own: its line arrays hold only the kept hunks' lines,
// and every index points into them. The renderer pairs its rows with these
// arrays by index, so a cut that kept the whole file's arrays marked the
// wrong rows ("markRow: an empty row has no text to mark").
export function cut(
  meta: FileDiffMetadata,
  hunks: FileDiffMetadata['hunks'],
): FileDiffMetadata {
  const deletionLines: string[] = []
  const additionLines: string[] = []
  const kept: FileDiffMetadata['hunks'] = []
  let unified = 0
  let split = 0
  let prev: (typeof hunks)[number] | undefined
  for (const h of hunks) {
    const dShift = deletionLines.length - h.deletionLineIndex
    const aShift = additionLines.length - h.additionLineIndex
    deletionLines.push(
      ...meta.deletionLines.slice(
        h.deletionLineIndex,
        h.deletionLineIndex + h.deletionCount,
      ),
    )
    additionLines.push(
      ...meta.additionLines.slice(
        h.additionLineIndex,
        h.additionLineIndex + h.additionCount,
      ),
    )
    const collapsedBefore = Math.max(
      0,
      h.additionStart - (prev ? prev.additionStart + prev.additionCount : 1),
    )
    kept.push({
      ...h,
      collapsedBefore,
      deletionLineIndex: h.deletionLineIndex + dShift,
      additionLineIndex: h.additionLineIndex + aShift,
      hunkContent: h.hunkContent.map((c) => ({
        ...c,
        deletionLineIndex: c.deletionLineIndex + dShift,
        additionLineIndex: c.additionLineIndex + aShift,
      })),
      unifiedLineStart: unified + collapsedBefore,
      splitLineStart: split + collapsedBefore,
    })
    unified += collapsedBefore + h.unifiedLineCount
    split += collapsedBefore + h.splitLineCount
    prev = h
  }
  const chars = (lines: string[]) => lines.reduce((n, l) => n + l.length, 0)
  return {
    ...meta,
    hunks: kept,
    isPartial: true,
    deletionLines,
    additionLines,
    deletionCharacterCount: chars(deletionLines),
    additionCharacterCount: chars(additionLines),
    unifiedLineCount: unified,
    splitLineCount: split,
    cacheKey:
      meta.cacheKey &&
      `${meta.cacheKey}:${hunks[0].unifiedLineStart}-${hunks.length}`,
  }
}
