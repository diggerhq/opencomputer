// The limits on work nobody attends to (design 028 5.6), the same for every thread: how many turns no person was in
// have ended since one last wrote here, and how many ended today. Counted at a turn's end, when it is known whether it
// spoke; asked when the next is to be accepted, so what was accepted already still runs.

export interface Unattended {
  /** Turns that spoke, since a person last wrote here or resumed the thread. */
  turns: number;
  /** The UTC day `dayTurns` is of, in days since the epoch. */
  day: number;
  /** Turns of that day, silent or not. */
  dayTurns: number;
}

/** Turns that spoke with no word from a person. */
export const UNATTENDED_TURNS_MAX = 30;
/** Turns of any kind in one day: a loop that says nothing is bounded too. */
export const UNATTENDED_DAY_MAX = 300;

/** A person is here: both counts start again. */
export const ATTENDED: Unattended = { turns: 0, day: 0, dayTurns: 0 };

const dayOf = (now: number): number => Math.floor(now / 86_400_000);

/** A turn no person was in ended. */
export function endedUnattended(u: Unattended, silent: boolean, now: number): Unattended {
  const day = dayOf(now);
  return { turns: u.turns + (silent ? 0 : 1), day, dayTurns: (u.day === day ? u.dayTurns : 0) + 1 };
}

/** Whether the next turn no person asked for is refused. */
export const isFull = (u: Unattended, now: number): boolean => u.turns >= UNATTENDED_TURNS_MAX || (u.day === dayOf(now) && u.dayTurns >= UNATTENDED_DAY_MAX);
