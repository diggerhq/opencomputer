// A summary's excerpt shows only the hunks it falls in (`cut`). The real diff
// library draws the cut here, through its server-side render: the Review test
// replaces the library, and a cut that kept the whole file's line arrays threw
// in it ("markRow: an empty row has no text to mark") for an excerpt past the
// first hunk. The patch is computer/src/api/schema-events.ts from PR #1332.

import { describe, expect, it } from 'vitest'
import { parsePatchFiles, type FileDiffMetadata } from '@pierre/diffs'
import { preloadFileDiff } from '@pierre/diffs/ssr'
import patch from './review-cut.test.diff?raw'
import { cut } from './review-cut'

const meta = parsePatchFiles(patch)[0].files[0]

const draw = (fileDiff: FileDiffMetadata) =>
  preloadFileDiff({
    fileDiff,
    options: { diffStyle: 'unified', themeType: 'dark' },
  })

// Each kept hunk's lines, read through its own indices.
const lines = (m: FileDiffMetadata) =>
  m.hunks.map((h) => [
    h.additionStart,
    m.deletionLines.slice(
      h.deletionLineIndex,
      h.deletionLineIndex + h.deletionCount,
    ),
    m.additionLines.slice(
      h.additionLineIndex,
      h.additionLineIndex + h.additionCount,
    ),
  ])

describe('cut', () => {
  it('the patch has the hunks the cases need', () => {
    expect(meta.hunks.length).toBe(4)
  })

  it.each([
    ['the first hunk', [0]],
    ['a later hunk alone', [1]],
    ['two middle hunks', [1, 2]],
    ['the last hunk', [3]],
  ])('draws %s', async (_, at) => {
    const part = cut(
      meta,
      at.map((i) => meta.hunks[i]),
    )
    await expect(draw(part)).resolves.toBeTruthy()
    expect(lines(part)).toEqual(lines(meta).filter((_, i) => at.includes(i)))
  })

  it('keeps the file line numbers and counts its own rows', () => {
    const part = cut(meta, [meta.hunks[2]])
    expect(part.hunks[0].additionStart).toBe(meta.hunks[2].additionStart)
    expect(part.hunks[0].collapsedBefore).toBe(meta.hunks[2].additionStart - 1)
    expect(part.unifiedLineCount).toBe(
      part.hunks[0].collapsedBefore + meta.hunks[2].unifiedLineCount,
    )
  })
})
