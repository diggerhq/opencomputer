import type { StoreApi } from 'zustand/vanilla'
import { ATTACHMENTS_PER_MESSAGE, makeId, Refused, type Client, type PendingAttachment } from '@opencomputer/sdk/computer'
import { sayFailure } from './failure-text'
import type { State, Toast } from './surface-state'

// What the person has typed and attached and not yet sent (work 171 §3.3,
// item 9): the drafts by composer, and the files each composer carries.
export function draftsAndAttachments({
  client,
  store,
  toast,
}: {
  client: Client
  store: StoreApi<State>
  toast: (t: Omit<Toast, 'id'>) => void
}) {
  const get = store.getState
  const set = store.setState

  // The composer a session's messages are typed in: its track's, or its own.
  const draftKeyOf = (sid: string) => {
    for (const k of get().rows.track.values()) if (k.agentSession === sid) return `k:${k.id}`
    return `t:${sid}`
  }
  const setDraftAttachments = (key: string, ids: string[]) => {
    const draftAttachments = { ...get().draftAttachments }
    if (ids.length) draftAttachments[key] = ids
    else delete draftAttachments[key]
    set({ draftAttachments })
  }
  // The session a composer's files are uploaded to (work 126, D8): the start
  // box's is made at its first file, and is the one `start` then creates.
  const sessionOf = (key: string): string | null => {
    if (key === 'new') {
      const id = get().startSession ?? makeId('cs')
      if (id !== get().startSession) set({ startSession: id })
      return id
    }
    if (key.startsWith('t:')) return key.slice(2)
    return get().rows.track.get(key.slice(2))?.agentSession ?? null
  }
  // The bytes of the files attached in this page, for their thumbnails: in
  // memory only, and dropped with the client's record.
  const blobs = new Map<string, Blob>()
  const onAttachments = (attachments: PendingAttachment[]) => {
    for (const id of [...blobs.keys()]) if (!attachments.some((a) => a.id === id)) blobs.delete(id)
    set({ attachments })
  }
  // What was kept names files by id: one the client does not hold (sent or
  // removed in another tab, or dropped for its age) leaves no chip behind.
  const dropUnknown = (attachments: PendingAttachment[]) => {
    const held = new Set(attachments.map((a) => a.id))
    const draftAttachments: Record<string, string[]> = {}
    for (const [key, ids] of Object.entries(get().draftAttachments)) {
      const known = ids.filter((id) => held.has(id))
      if (known.length) draftAttachments[key] = known
    }
    set({ draftAttachments, ...(draftAttachments.new ? {} : { startSession: null }) })
  }
  // The ids a composer sends: the ones the client still holds, in order.
  const attachmentsOf = (key: string): string[] | undefined => {
    const held = new Set(get().attachments.map((a) => a.id))
    const ids = (get().draftAttachments[key] ?? []).filter((id) => held.has(id))
    return ids.length ? ids : undefined
  }

  const actions = {
    setDraft(key: string, text: string) {
      const drafts = { ...get().drafts }
      if (text) drafts[key] = text
      else delete drafts[key]
      set({ drafts })
    },
    // Files for a composer's next message (work 126): uploaded at once by the
    // client, ahead of the message. The limits are the server's: a file it
    // refuses shows as a failed chip with its reason.
    attach(draftKey: string, files: Iterable<Blob>) {
      if (!get().canAttach) return
      const sid = sessionOf(draftKey)
      if (!sid) return
      const ids = [...(get().draftAttachments[draftKey] ?? [])]
      for (const file of files) {
        if (ids.length >= ATTACHMENTS_PER_MESSAGE) {
          toast({ text: `A message can carry at most ${ATTACHMENTS_PER_MESSAGE} files`, tone: 'error' })
          break
        }
        try {
          const { id } = client.attach(sid, file)
          blobs.set(id, file)
          ids.push(id)
        } catch (e) {
          const name = (file as File).name || 'A file'
          toast({ text: `${name} was not attached: ${e instanceof Refused ? sayFailure(e) : 'something went wrong'}`, tone: 'error' })
        }
      }
      setDraftAttachments(draftKey, ids)
    },
    removeAttachment(draftKey: string, id: string) {
      setDraftAttachments(draftKey, (get().draftAttachments[draftKey] ?? []).filter((x) => x !== id))
      void client.removeAttachment(id)
    },
    // The bytes of a file attached in this page; none after a reload.
    attachmentBlob: (id: string): Blob | undefined => blobs.get(id),
  }

  return { draftKeyOf, setDraftAttachments, onAttachments, dropUnknown, attachmentsOf, actions }
}
