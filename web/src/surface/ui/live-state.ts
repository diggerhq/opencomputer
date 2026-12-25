import type { ResultRow } from '@opencomputer/sdk/computer'
import type { ThreadView } from '../store/views'
import { pullState } from './result-text'

// What a thread or a result is doing now, in a word or two and a tone: for a summary that links to it.

export type Tone = 'ok' | 'need' | 'bad' | 'run' | 'quiet'

const PASSED = new Set(['success', 'neutral', 'skipped'])

export function resultState(r: ResultRow, refused: boolean): [Tone, string] | null {
  if (r.type === 'preview') return r.state === 'running' ? ['ok', 'Running'] : r.state ? ['quiet', 'Stopped'] : null
  if (r.type !== 'pr') return null
  const said = pullState(r, refused)
  if (said) {
    const words = said[0].toUpperCase() + said.slice(1)
    return [said === 'merged' ? 'ok' : said.endsWith('…') ? 'run' : refused ? 'bad' : 'quiet', words]
  }
  if (r.pull?.draft) return ['quiet', 'Draft']
  const checks = r.pull?.checks
  if (typeof checks !== 'string') return ['quiet', 'Open']
  return PASSED.has(checks) ? ['ok', 'Checks passed'] : ['bad', 'Checks failing']
}

export function threadState(t: ThreadView): [Tone, string] | null {
  if (t.done) return ['ok', 'Done']
  if (t.mark === 'needs') return ['need', 'Needs you']
  if (t.mark === 'failed') return ['bad', 'Failed']
  if (t.mark === 'working') return ['run', 'Working']
  return t.mark === 'finished' ? ['ok', 'Finished'] : null
}
