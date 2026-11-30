import type { Card } from '@opencomputer/sdk/computer'
import type { Spec } from '@json-render/core'

// What of a card the app can draw (Card.tsx): the catalogs it knows and their
// components. A card of another catalog, or naming another component, is shown
// as its fallback text.

// The runner's CARD_CATALOG (computer/src/runner/post-card.ts); its test checks
// this list and COMPONENTS against the runner's catalog.
const CATALOGS = new Set(['2026-11-30'])

// The catalog's components, Button excepted (the runner refuses it).
export const COMPONENTS = [
  'Card',
  'Section',
  'Text',
  'Fields',
  'Field',
  'Table',
  'Chart',
  'Divider',
  'Image',
  'Actions',
  'LinkButton',
] as const
export type CardComponent = (typeof COMPONENTS)[number]
const known = new Set<string>(COMPONENTS)
const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k)

/**
 * The card's spec, when this app can draw it: a tree from the root (the
 * renderer follows every reference, so a cycle would never end and a shared
 * child would be drawn once per path) whose elements are all known. The runner
 * refuses other specs, but a log may hold cards it never checked.
 */
export function drawable(card: Pick<Card, 'catalog' | 'spec'>): Spec | null {
  const spec = card.spec as Spec | null
  if (!CATALOGS.has(card.catalog) || !spec || typeof spec !== 'object')
    return null
  const { elements, root } = spec
  if (!elements || typeof elements !== 'object') return null
  if (typeof root !== 'string' || !has(elements, root)) return null
  const seen = new Set<string>()
  const todo = [root]
  while (todo.length) {
    const id = todo.pop()!
    if (seen.has(id)) return null
    seen.add(id)
    const e = elements[id]
    if (!e || !known.has(e.type)) return null
    if (e.children !== undefined && !Array.isArray(e.children)) return null
    // A child that names no element is drawn as nothing, as in Slack.
    for (const c of e.children ?? [])
      if (typeof c === 'string' && has(elements, c)) todo.push(c)
  }
  return spec
}
