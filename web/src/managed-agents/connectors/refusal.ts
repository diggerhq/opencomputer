import { ApiError } from '@/api/client'

const of = (error: unknown) =>
  error instanceof ApiError ? error : { status: 0, type: '' }

/** Whether it was refused because the tools are not what the person was shown. */
export function toolsMoved(error: unknown) {
  const { status, type } = of(error)
  return type === 'revision_moved' || status === 400
}

/** Why something was not saved, in the page's words: the platform speaks of digests, revisions and grants. */
export function refusal(error: unknown) {
  const { status } = of(error)
  if (toolsMoved(error)) return 'The tools changed meanwhile.'
  if (status === 403) return 'You’re not allowed to change this.'
  if (status === 404 || status === 409)
    return 'It was changed somewhere else meanwhile.'
  return 'Try again in a moment.'
}
