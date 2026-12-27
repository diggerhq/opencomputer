// The limits on work nobody attends to (design 028 5.6), the same for every thread: how many turns no person was in
// spoke since one was last here, counted at a turn's end, when that is known; and how much was sent here today by anyone
// but a person, counted as it is taken in. Asked when the next is to be taken in, so what was already still runs.

export interface Unattended {
  /** Turns that spoke, since a person last wrote or answered here, or resumed the thread. */
  turns: number;
  /** The UTC day `dayTurns` is of, in days since the epoch. */
  day: number;
  /** What was taken in that day, whatever became of it: a turn of its own, one steered into another, one refused later. */
  dayTurns: number;
}

/** Turns that spoke with no word from a person. */
export const UNATTENDED_TURNS_MAX = 30;
/** What one day takes in: a loop that says nothing is bounded too. */
export const UNATTENDED_DAY_MAX = 300;

/** A person is here: both counts start again. */
export const ATTENDED: Unattended = { turns: 0, day: 0, dayTurns: 0 };

const DAY_MS = 86_400_000;
const dayOf = (now: number): number => Math.floor(now / DAY_MS);

/** Someone other than a person had a turn taken in, or the harness began one of itself. */
export function takenUnattended(u: Unattended, now: number): Unattended {
  const day = dayOf(now);
  return { ...u, day, dayTurns: (u.day === day ? u.dayTurns : 0) + 1 };
}

/** A turn no person was in ended, and spoke. */
export const spokeUnattended = (u: Unattended): Unattended => ({ ...u, turns: u.turns + 1 });

/** Whether the next turn no person asked for is refused, and until when: the day's end, or null for a person. */
export function refusing(u: Unattended, now: number): { until: number | null } | null {
  if (u.turns >= UNATTENDED_TURNS_MAX) return { until: null };
  const day = dayOf(now);
  return u.day === day && u.dayTurns >= UNATTENDED_DAY_MAX ? { until: (day + 1) * DAY_MS } : null;
}
