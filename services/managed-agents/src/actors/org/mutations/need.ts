// `need.answer`, `need.withdraw`, `say` (design 026 sections 5.2, 5.8, 7.2): in the table (table.ts) so that
// every client sends by one route; not built yet (work 174, stages 1 and 4). Until then each answers as an
// unknown name does.

import { refuse, type MutationFn } from "./outcome.js";
import type { MutationName } from "./table.js";

const notYet: MutationFn = () => refuse("invalid_request", "unknown_mutation");

export const NEED_MUTATIONS = {
  "need.answer": notYet,
  "need.withdraw": notYet,
  say: notYet,
} satisfies Partial<Record<MutationName, MutationFn>>;
