// The API's ids (work 084), as calvin's src/session-ids.ts mints and checks them: a prefix and
// lowercase Crockford base32 (0-9, a-z without i, l, o, u). Sessions are `cs_` + 16, minted by the
// client that creates them (opc mints before it dials) or here; never parsed for meaning.
//
// Also the member id: the API's Person.id and the wire's member, `usr_…`. A WorkOS user id
// `user_01J…` maps to `usr_01j…` (reversible: WorkOS ids are upper-case Crockford ULIDs); anything
// else (a dashboard user id of another shape, a local dev identity) to `usr_x` + 26 hex of its
// SHA-256, stable and opaque.

export const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";

/** Each prefix's length. `trk`, `res`, `prp`, `op`: Org's tracks, results, proposals and ops (`crockfordId`'s 16); `at`: attachments (work 126); `sf`: surfaces (design 022); `nd`, `nt`: Org's needs and notes (design 026); `sch`, `run`: a schedule and its runs (design 027); `bsa`: an attempt to give a published bot its Slack app (design 031); `gha`: one to give it its GitHub App (design 034); `mc`: an organization's machine after its first (spec 34.1, work 224). */
const LENGTHS = { cs: 16, ev: 16, tn: 12, ak: 12, tm: 12, wc: 12, trk: 16, res: 16, prp: 16, op: 16, at: 16, sf: 16, nd: 16, nt: 16, sch: 16, run: 16, bsa: 16, gha: 16, mc: 16 } as const;
export type IdPrefix = keyof typeof LENGTHS;

const PATTERNS = Object.fromEntries(
  Object.entries(LENGTHS).map(([p, n]) => [p, new RegExp(`^${p}_[0-9a-hjkmnp-tv-z]{${n}}$`)]),
) as Record<IdPrefix, RegExp>;

/** A fresh id: `<prefix>_` and its length of random Crockford characters (5 bits each). */
export function mintId(prefix: IdPrefix): string {
  const n = LENGTHS[prefix];
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  let out = `${prefix}_`;
  for (let i = 0; i < n; i++) out += CROCKFORD[bytes[i]! & 31];
  return out;
}

export function isId(prefix: IdPrefix, id: unknown): id is string {
  return typeof id === "string" && PATTERNS[prefix].test(id);
}

/** A session id: `cs_` + 16. */
export const isSessionId = (id: unknown): id is string => isId("cs", id);

/** The id of a session's first turn when its creator names none: one per session, whoever accepts it. */
export const firstTurnId = (sessionId: string): string => `tn_${sessionId.slice(3, 15)}`;

const WORKOS_USER = /^user_([0-9A-HJKMNP-TV-Z]{26})$/;
const MEMBER = /^usr_[0-9a-z]{1,64}$/;

/** The member id (`usr_…`) of a dashboard user id. Synchronous for WorkOS ids; others hash. */
export async function memberId(userId: string): Promise<string> {
  const workos = WORKOS_USER.exec(userId);
  if (workos) return `usr_${workos[1]!.toLowerCase()}`;
  const known = HASHED.get(userId);
  if (known) return known;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(userId)));
  const member = `usr_x${[...digest.slice(0, 13)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  // A pure function of the id: memoised per isolate, bounded (oldest out first).
  if (HASHED.size >= HASHED_MAX) HASHED.delete(HASHED.keys().next().value!);
  HASHED.set(userId, member);
  return member;
}

const HASHED = new Map<string, string>();
const HASHED_MAX = 1_024;

/** The WorkOS user id behind a member id, when it is one (`usr_01j…` → `user_01J…`). */
export function workOsUserOf(member: string): string | null {
  const m = /^usr_([0-9a-hjkmnp-tv-z]{26})$/.exec(member);
  return m ? `user_${m[1]!.toUpperCase()}` : null;
}

export const isMemberId = (id: unknown): id is string => typeof id === "string" && MEMBER.test(id);
