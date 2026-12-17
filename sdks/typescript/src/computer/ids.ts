// Ids as section 34.1 makes them: a prefix and Crockford base32. They become
// server row ids and idempotency keys, so they are drawn from the platform's
// crypto; a seeded source is injected only by tests.

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

/** A uniform number in [0, 1) from crypto.getRandomValues. */
export const cryptoRandom = (): number => crypto.getRandomValues(new Uint32Array(1))[0]! / 2 ** 32;

/** `<prefix>_` and `n` Crockford characters. */
export function crockfordId(prefix: string, n: number, random: () => number = cryptoRandom): string {
  let s = "";
  for (let i = 0; i < n; i++) s += ALPHABET[Math.floor(random() * 32)];
  return `${prefix}_${s}`;
}

/** `ar`: an area. `ask`: an ask an agent raises. Work has no prefix here: its id is `workIdOf` its session's. */
export function makeId(prefix: "cs" | "tn" | "at" | "trk" | "res" | "prp" | "op" | "cl" | "tr" | "ib" | "ar" | "ask", random?: () => number): string {
  return crockfordId(prefix, prefix === "tn" ? 12 : 16, random);
}

// Ids of areas and work (design 025 section 8.2). A work's id is `wk_` and the suffix of its
// session's id, so either is computed from the other without a lookup. Only a work's session has
// work: a helper's id gives the id of no row.

const suffix = (id: string, prefix: string): string => {
  if (!id.startsWith(`${prefix}_`) || id.length === prefix.length + 1) throw new Error(`not a ${prefix}_ id: ${id}`);
  return id.slice(prefix.length + 1);
};

/** `cs_X` gives `wk_X`. */
export const workIdOf = (sessionId: string): string => `wk_${suffix(sessionId, "cs")}`;

/** `wk_X` gives `cs_X`: the work's session. */
export const sessionIdOfWork = (workId: string): string => `cs_${suffix(workId, "wk")}`;

export type ProductAskCause = "failed" | "machine_gone" | "quiet" | "stalled" | "turns_refused";

/** A product ask's id: `ask_<suffix of the session it is about>_<cause>`, so there is one row per session and cause. */
export const productAskId = (sessionId: string, cause: ProductAskCause): string => `ask_${suffix(sessionId, "cs")}_${cause}`;

/** What a `seen` row's subject is: an area or a piece of work. */
export const isAreaId = (id: string): boolean => id.startsWith("ar_");
export const isWorkId = (id: string): boolean => id.startsWith("wk_");
