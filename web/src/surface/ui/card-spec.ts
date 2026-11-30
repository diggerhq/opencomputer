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

/** The card's spec, when this app can draw it. */
export function drawable(card: Pick<Card, 'catalog' | 'spec'>): Spec | null {
  const spec = card.spec as Spec | null
  if (
    !CATALOGS.has(card.catalog) ||
    !spec ||
    typeof spec !== 'object' ||
    !spec.elements?.[spec.root]
  )
    return null
  return Object.values(spec.elements).every((e) => e && known.has(e.type))
    ? spec
    : null
}
