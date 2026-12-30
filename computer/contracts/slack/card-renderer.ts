// The runner and the edge install their own dependencies. Both supply the same
// json-render and Chat SDK functions here so catalog 1 has a single rendering.
const limits = { tables: 1, charts: 2, fields: 10, tableRows: 100, tableColumns: 20, chartTitle: 50, chartLabel: 20, chartSeries: 12, chartPoints: 20 };

export function cardRenderer<Spec, Components extends { Button: unknown }, SlackCard, Block>(
  { Button: _, ...components }: Components,
  toCard: (spec: Spec, options: { components: Omit<Components, 'Button'>; limits: typeof limits }) => unknown,
  cardToBlockKit: (card: SlackCard) => Block[],
  cardToFallbackText: (card: SlackCard) => string,
  CardSpecError: new (issues: string[]) => Error,
) {
  // The adapter and Chat SDK type the same card separately.
  function toSlack(spec: Spec) {
    const card = toCard(spec, { components, limits }) as SlackCard;
    const blocks = cardToBlockKit(card);
    if (blocks.length > 50) throw new CardSpecError([`the card renders to ${blocks.length} Slack blocks; a message holds at most 50`]);
    return { blocks, text: cardToFallbackText(card) || ' ' };
  }
  return { components, toSlack };
}
