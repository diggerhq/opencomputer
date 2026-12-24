import { describe, expect, it } from 'vitest'
import type { Attachment } from '@opencomputer/sdk/computer'
import { fileView, PLACEHOLDER_MS } from './file-state'

// A file the agent sent is recorded before its bytes are stored (design 022 5.1).

const at = '2026-12-24T10:00:00.000Z'
const t0 = Date.parse(at)
const row = (state: Attachment['state'], note: string | null = null) => ({ state, note }) as Attachment

describe('fileView', () => {
  it('is a placeholder with no row, or while uploading', () => {
    expect(fileView(undefined, at, t0).state).toBe('placeholder')
    expect(fileView(null, at, t0 + 1000).state).toBe('placeholder')
    expect(fileView(row('uploading'), at, t0 + PLACEHOLDER_MS).state).toBe('placeholder')
  })
  it('is "not available" once the placeholder is ten minutes old', () => {
    expect(fileView(null, at, t0 + PLACEHOLDER_MS + 1)).toEqual({ state: 'gone', reason: 'not available' })
    expect(fileView(row('uploading'), at, t0 + PLACEHOLDER_MS + 1).state).toBe('gone')
  })
  it('is shown once attached, however late', () => {
    expect(fileView(row('attached'), at, t0 + 3 * PLACEHOLDER_MS).state).toBe('shown')
  })
  it('says why a failed one was not stored', () => {
    expect(fileView(row('failed', "this session's 5 GiB is used"), at, t0)).toEqual({ state: 'failed', reason: "this session's 5 GiB is used" })
    expect(fileView(row('failed'), at, t0)).toEqual({ state: 'failed', reason: 'the file could not be stored' })
  })
})
