import type { Card } from '@opencomputer/sdk/computer'

// Cards the demo's second turn posts (design 022 5.2), drawn from the same
// `card.posted` events a live session records. Mock data only.

const deploy: Card = {
  id: 'cd_demo0000000000a1',
  catalog: '2026-11-30',
  callId: 'r5',
  subagentId: null,
  fallback: 'CI cache fix: median build 9m 12s → 3m 40s over 20 runs. PR #1189.',
  spec: {
    root: 'card',
    elements: {
      card: { type: 'Card', props: { title: 'CI cache fix', subtitle: 'Keyed on the lockfile hash, measured over the last 20 runs' }, children: ['fields', 'chart', 'table', 'actions'] },
      fields: { type: 'Fields', props: {}, children: ['f1', 'f2', 'f3', 'f4'] },
      f1: { type: 'Field', props: { label: 'Median build', value: '3m 40s' } },
      f2: { type: 'Field', props: { label: 'Before', value: '9m 12s' } },
      f3: { type: 'Field', props: { label: 'Cache hits', value: '19 of 20' } },
      f4: { type: 'Field', props: { label: 'Saved per week', value: '6.1 h' } },
      chart: {
        type: 'Chart',
        props: {
          title: 'Build minutes per run',
          chart: {
            type: 'bar',
            categories: ['#1170', '#1172', '#1175', '#1178', '#1181', '#1184', '#1186', '#1189'],
            series: [
              { name: 'Install', values: [6.8, 7.1, 6.9, 7.0, 0.6, 0.5, 0.7, 0.5] },
              { name: 'Test', values: [2.3, 2.2, 2.4, 2.1, 2.3, 2.2, 2.4, 2.2] },
            ],
            yLabel: 'minutes',
          },
        },
      },
      table: {
        type: 'Table',
        props: { headers: ['Step', 'Before', 'After'], align: ['left', 'right', 'right'], rows: [['npm ci', '6m 54s', '0m 36s'], ['vitest', '2m 18s', '2m 14s'], ['build', '0m 40s', '0m 50s']] },
      },
      actions: { type: 'Actions', props: {}, children: ['pr'] },
      pr: { type: 'LinkButton', props: { label: 'Open PR #1189', url: 'https://github.com/example/app/pull/1189' } },
    },
  },
}

const time: Card = {
  id: 'cd_demo0000000000a2',
  catalog: '2026-11-30',
  callId: 'r6',
  subagentId: null,
  fallback: 'Where a build spends its time now: tests 61%, build 23%, install 16%.',
  spec: {
    root: 'card',
    elements: {
      card: { type: 'Card', props: { title: 'Where the time goes now' }, children: ['pie', 'div', 'note'] },
      pie: {
        type: 'Chart',
        props: {
          title: 'Share of a build',
          chart: { type: 'pie', segments: [{ label: 'Tests', value: 134 }, { label: 'Build', value: 50 }, { label: 'Install', value: 36 }] },
        },
      },
      div: { type: 'Divider', props: {} },
      note: { type: 'Text', props: { content: 'Tests are next: `vitest` runs in one thread. Sharding it is a separate change.', style: 'muted' } },
    },
  },
}

// The recorded turn's events with the cards posted after its PR, in order.
const AFTER = 'ev_cs_0pmnvt9w0pba00an_read_13'
type Ev = { id: string; seq?: number; type?: string; data: unknown }

export function withCards(events: Ev[]): Ev[] {
  const at = events.findIndex((e) => e.id === AFTER)
  if (at < 0) return events
  const base = events[at]
  const cards = [deploy, time].map((card, i) => ({ ...base, id: `${base.id}_card${i}`, type: 'card.posted', data: { card } }))
  return [...events.slice(0, at + 1), ...cards, ...events.slice(at + 1)].map((e, i) => ({ ...e, seq: i + 1 }))
}
