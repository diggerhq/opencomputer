import type { ResultRow } from '@opencomputer/sdk/computer'

// A file the agent put on a thread with no Slack upload: how the review
// reads it, and what a failed read should say.

const TEXT = (type: string) =>
  type.startsWith('text/') || /json|yaml|xml/.test(type)

/** The address the web app requests for a result's bytes. Same origin, so the dashboard cookie goes with it. */
export function rawFileHref(platform: 'web' | 'desktop', id: string): string {
  const path = `/work/results/${encodeURIComponent(id)}/file`
  return platform === 'desktop'
    ? `/api${path}`
    : `/api/managed-agents/computer${path}`
}

export function fileStatus(error: unknown): number | null {
  if (
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    typeof error.status === 'number'
  ) {
    return error.status
  }
  const message = error instanceof Error ? error.message : ''
  const match = /^file: (\d+)$/.exec(message)
  return match ? Number(match[1]) : null
}

/** The sentence under "Could not load". A server message is used when it tells the person something; the edge's "No such route" does not. */
export function fileFailureWhy(error: unknown): string {
  const status = fileStatus(error)
  const detail = error instanceof Error ? error.message.trim() : ''
  const useful =
    detail && !/^file: \d+$/.test(detail) && !/no such route/i.test(detail)
      ? detail
      : ''
  if (useful) return useful
  if (status === 503)
    return 'The computer is not reachable yet. It may be waking up.'
  if (status === 404)
    return 'Nothing was found for this result. The file may have been removed from the computer, or the result does not point at a file in the workspace.'
  if (status) return `The request failed (HTTP ${status}).`
  return 'The request failed before a response arrived.'
}

export const isImageRef = (ref: string) =>
  /\.(png|jpe?g|gif|webp)$/i.test(ref.split(/[?#]/)[0] ?? ref)

/** A video the review plays inline: by its type, or by its name while an older computer still sends it as bytes. */
export function isVideoFile(ref: string, type: string): boolean {
  if (type === 'video/mp4' || type === 'video/webm') return true
  return /\.(mp4|webm)$/i.test(ref.split(/[?#]/)[0] ?? ref)
}

export function isHtmlFile(ref: string, text: string | null): boolean {
  if (/\.html?$/i.test(ref.split(/[?#]/)[0] ?? ref)) return text !== null
  return text !== null && /^\s*(?:<!doctype html|<html[\s>])/i.test(text)
}

/** A result the thread can show without leaving the page: an image or an HTML page saved in the workspace. */
export function showInThread(r: ResultRow): boolean {
  if ((r.type !== 'file' && r.type !== 'document') || /^https?:/i.test(r.ref))
    return false
  return isImageRef(r.ref) || /\.html?$/i.test(r.ref.split(/[?#]/)[0] ?? r.ref)
}

export async function loadSentFile(
  file: (id: string) => Promise<Blob>,
  id: string,
) {
  const blob = await file(id)
  // One URL for every view of this file. It lives with the query, which is kept for the page.
  return {
    blob,
    url: URL.createObjectURL(blob),
    text: TEXT(blob.type) ? await blob.text() : null,
  }
}
