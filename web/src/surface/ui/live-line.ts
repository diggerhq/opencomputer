import type { Item, Step } from '../store/transcript'

// One line above the composer while a turn runs. The words change in place.
// The clock is the turn's, so a new step does not start it over. Between
// tools the line says Thinking, and it leaves when the turn ends.

const ING: Record<string, string> = {
  read: 'Reading',
  run: 'Running',
  edit: 'Editing',
  search: 'Searching',
  write: 'Writing',
  open: 'Opening',
  check: 'Checking',
  look: 'Looking',
}

function present(title: string): string {
  const plain = title.replace(/`/g, '').trim()
  const m = /^([A-Za-z]+)\b([\s\S]*)$/.exec(plain)
  if (!m) return plain
  const ing = ING[m[1].toLowerCase()]
  return ing ? `${ing}${m[2]}` : plain
}

export function liveOf(
  items: Item[],
  working: boolean,
  status?: string,
  startedAt?: string | null,
): { label: string; since: string | null } | null {
  if (!working) return null
  const work = [...items]
    .reverse()
    .find(
      (i): i is Extract<Item, { kind: 'work' }> =>
        i.kind === 'work' && !i.settled,
    )
  const step = work
    ? [...work.entries]
        .reverse()
        .find((e): e is Step => e.kind === 'step' && e.status === 'running')
    : undefined
  if (step) return { label: present(step.title), since: work?.at ?? null }
  if (work) return { label: 'Thinking', since: work.at }
  // The turn has not reached the model yet: the computer is still coming up.
  // A refused send is its own notice, not a live line.
  if (items.some((i) => i.kind === 'user' && i.state === 'failed')) return null
  if (status === 'starting')
    return { label: 'Starting…', since: startedAt ?? null }
  return { label: 'Thinking', since: null }
}
