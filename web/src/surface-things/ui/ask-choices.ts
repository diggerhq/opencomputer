import type { Answer, Ask } from '@opencomputer/sdk/computer'

export type Choice = { label: string; primary?: boolean; answer: Answer }

// The choices a row can offer for a harness ask (R16): an approval, or one
// question with one pick. Anything richer is answered in the thread.
export function choices(ask: Ask): Choice[] {
  if (ask.kind === 'approval')
    return [
      { label: 'Allow', primary: true, answer: { decision: 'allow' } },
      { label: "Don't allow", answer: { decision: 'deny' } },
    ]
  if (ask.kind !== 'question') return []
  const qs = (ask.question?.questions ?? []) as {
    id: string
    options?: { label: string }[]
    multiSelect?: boolean
  }[]
  const q = qs[0]
  if (qs.length !== 1 || q.multiSelect || !q.options?.length) return []
  return q.options.map((o) => ({
    label: o.label,
    answer: { answers: [{ questionId: q.id, choices: [o.label], text: null }] },
  }))
}
