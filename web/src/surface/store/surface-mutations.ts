import type { StoreApi } from 'zustand/vanilla'
import { makeId, type Client } from '@opencomputer/sdk/computer'
import { NOWHERE, type Location } from '../host'
import type { State, Toast } from './surface-state'
import type { Mutate } from './surface-results'

// What the person does to threads, tracks and suggestions (work 171 §3.3,
// item 9): each a queued mutation, and where the screen lands after it.
export function threadAndTrackMutations({
  client,
  store,
  mutate,
  settle,
  toast,
  go,
}: {
  client: Client
  store: StoreApi<State>
  mutate: Mutate
  settle: (r: { settled: Promise<void> }) => void
  toast: (t: Omit<Toast, 'id'>) => void
  go: (loc: Location) => void
}) {
  const get = store.getState
  const set = store.setState
  const place = (sid: string) => get().rows.place.get(sid)
  const stopIfWorking = (sid: string) => {
    const st = get().rows.session.get(sid)?.status
    if (st === 'running' || st === 'starting') settle(client.interrupt(sid))
  }

  const actions = {
    // -- threads --
    // A9: lands on the track if it has one, else the start box.
    done(sid: string, opt?: { stay?: boolean }) {
      const p = place(sid)
      if (!p || p.doneAt !== null) return
      stopIfWorking(sid)
      mutate('thread.done', { sid })
      const s = get()
      if (s.loc.thread === sid && !opt?.stay) go({ ...NOWHERE, track: p.trackId, start: !p.trackId })
      toast({ text: 'Marked done', undo: () => actions.reopen(sid) })
    },
    reopen(sid: string) {
      mutate('thread.reopen', { sid })
    },
    rename(sid: string, title: string) {
      if (title.trim()) mutate('thread.rename', { sid, title: title.trim() })
    },
    // A7: the thread becomes the first thread of a new track.
    trackIt(sid: string) {
      const tid = makeId('trk')
      mutate('track.create', { tid, agentSessionId: makeId('cs'), sid })
      set({ openTracks: { ...get().openTracks, [tid]: true } })
      toast({ text: 'Now in a track', undo: () => mutate('track.dissolve', { tid, threads: 'keep' }) })
    },
    // From the empty page or a track: a track with no thread yet.
    startTrack() {
      const tid = makeId('trk')
      mutate('track.create', { tid, agentSessionId: makeId('cs'), name: 'New track' })
      set({ openTracks: { ...get().openTracks, [tid]: true } })
      go({ ...NOWHERE, track: tid })
    },
    place(sid: string, trackId: string | null) {
      const from = place(sid)?.trackId ?? null
      if (from === trackId) return
      mutate('thread.place', { sid, trackId })
      toast({ text: trackId ? 'Moved' : 'Taken out of the track', undo: from ? () => mutate('thread.place', { sid, trackId: from }) : undefined })
    },
    keep(sid: string, keep: boolean) {
      mutate('thread.keep', { sid, keep })
    },
    deleteThread(sid: string) {
      const s = get()
      const p = place(sid)
      stopIfWorking(sid)
      if (s.loc.thread === sid) go({ ...NOWHERE, track: p?.trackId ?? null, start: !p?.trackId })
      mutate('thread.delete', { sid })
    },

    // -- tracks --
    renameTrack(tid: string, name: string) {
      if (name.trim()) mutate('track.rename', { tid, name: name.trim() })
    },
    stopAll(tid: string) {
      for (const p of get().rows.place.values()) if (p.trackId === tid) stopIfWorking(p.id)
    },
    // A11: lands on the start box.
    trackDone(tid: string, proposalId?: string) {
      actions.stopAll(tid)
      if (proposalId) mutate('proposal.accept', { proposalId })
      else mutate('track.done', { tid })
      const s = get()
      const open = s.loc.thread ? place(s.loc.thread)?.trackId : s.loc.track
      if (open === tid) go({ ...NOWHERE, start: true })
      toast({ text: 'Marked done', undo: () => mutate('track.reopen', { tid }) })
    },
    trackReopen(tid: string) {
      mutate('track.reopen', { tid })
    },
    trackKeep(tid: string, keep: boolean) {
      mutate('track.keep', { tid, keep })
    },
    // A13: lands on the thread that was open, on its own.
    dissolve(tid: string) {
      const s = get()
      mutate('track.dissolve', { tid, threads: 'keep' })
      if (!s.loc.thread && s.loc.track === tid) go({ ...NOWHERE, start: true })
    },
    deleteTrack(tid: string) {
      const s = get()
      const open = s.loc.thread ? place(s.loc.thread)?.trackId : s.loc.track
      if (open === tid) go({ ...NOWHERE, start: true })
      mutate('track.delete', { tid })
    },

    // -- suggestions --
    accept(proposalId: string) {
      const p = get().rows.proposal.get(proposalId)
      // G8 accepted is A11.
      if (p?.type === 'done' && get().rows.track.has(p.target)) return actions.trackDone(p.target, proposalId)
      mutate('proposal.accept', { proposalId })
      if (p?.type === 'done') toast({ text: 'Marked done', undo: () => mutate('thread.reopen', { sid: p.target }) })
    },
    dismissProposal(proposalId: string) {
      mutate('proposal.dismiss', { proposalId })
    },
  }
  return actions
}
