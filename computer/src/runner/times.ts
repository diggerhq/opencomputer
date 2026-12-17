// The one grammar for a time a tool takes (design 025 section 8.10:
// `hear_next`, `wait.at`, `ifLeft.at`): a duration from now (`45m`, `2h`,
// `3d`, `1w`) or ISO 8601 with an offset. The runner parses it and sends Org
// an instant; every result echoes the instant in the person's zone with the
// distance, so a misread is visible to the model at once.
//
// Invariants: a time with no offset is refused, with the current time and zone
// in the refusal; so is one in the past or more than 30 days ahead.

const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 } as const;
export const MAX_AHEAD_MS = 30 * 86_400_000;
/** `ifLeft.at` is at least this far ahead (8.4 `DEFAULT_MIN_MS`). */
export const DEFAULT_MIN_MS = 30 * 60_000;

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

/** A zone `Intl` knows; UTC otherwise, so a bad zone from a read never throws. */
export function zoneOf(zone: string | null | undefined): string {
  if (!zone) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: zone });
    return zone;
  } catch {
    return 'UTC';
  }
}

function parts(at: number, zone: string, o: Intl.DateTimeFormatOptions): Record<string, string> {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: zoneOf(zone), hourCycle: 'h23', ...o });
  return Object.fromEntries(f.formatToParts(at).map((p) => [p.type, p.value]));
}

/** `Wed 16 Dec 2026 14:05, Europe/Lisbon`: the time as a note states it. */
export function stamp(at: number, zone: string): string {
  const p = parts(at, zone, { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  return `${p.weekday} ${p.day} ${p.month} ${p.year} ${p.hour}:${p.minute}, ${zoneOf(zone)}`;
}

/** `Thu 17 Dec 09:00`: a time in a standing line. */
export function short(at: number, zone: string): string {
  const p = parts(at, zone, { weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  return `${p.weekday} ${p.day} ${p.month} ${p.hour}:${p.minute}`;
}

function distance(ms: number): string {
  const a = Math.abs(ms);
  const said = a < 90 * 60_000 ? `${Math.max(1, Math.round(a / 60_000))} min` : a < 48 * 3_600_000 ? `${Math.round(a / 3_600_000)} h` : `${Math.round(a / 86_400_000)} d`;
  return ms < 0 ? `${said} ago` : `in ${said}`;
}

/** `Thu 17 Dec 09:00 Europe/Lisbon, in 14 h`: an instant as a result echoes it. */
export const echo = (at: number, now: number, zone: string): string => `${short(at, zone)} ${zoneOf(zone)}, ${distance(at - now)}`;

/** An instant from Org (ISO 8601) echoed; as written when it is not one. */
export function echoInstant(at: string | null | undefined, now: number, zone: string): string | undefined {
  if (!at) return undefined;
  const ms = Date.parse(at);
  return Number.isNaN(ms) ? at : echo(ms, now, zone);
}

export class TimeError extends Error {}

/**
 * The instant `input` names, as ISO 8601 for Org. `field` names it in a refusal; `min` is how far
 * ahead it must at least be (`ifLeft.at`). Throws a `TimeError` whose message is the refusal.
 */
export function instant(input: string, field: string, o: { now: number; zone: string; min?: number }): { at: number; iso: string } {
  const t = input.trim();
  const here = `It is ${stamp(o.now, o.zone)}.`;
  let at: number;
  const d = t.match(/^(\d{1,5})([mhdw])$/);
  if (d) at = o.now + Number(d[1]) * UNIT_MS[d[2] as keyof typeof UNIT_MS];
  else {
    const iso = t.match(ISO);
    if (!iso) throw new TimeError(`${field}: "${t}" is not a time. Give a duration from now ("45m", "2h", "3d", "1w") or ISO 8601 with an offset ("2026-12-18T09:00:00+01:00"). ${here}`);
    if (!iso[3]) throw new TimeError(`${field}: "${t}" has no offset, so it names no instant. Add one ("${t}+01:00"), or give a duration from now ("2h"). ${here}`);
    at = Date.parse(t);
    if (Number.isNaN(at)) throw new TimeError(`${field}: "${t}" is not a date that exists. ${here}`);
  }
  if (at <= o.now) throw new TimeError(`${field}: ${echo(at, o.now, o.zone)} is in the past. ${here}`);
  if (at - o.now > MAX_AHEAD_MS) throw new TimeError(`${field}: ${echo(at, o.now, o.zone)} is more than 30 days ahead; name a time within 30 days. ${here}`);
  if (o.min && at - o.now < o.min) throw new TimeError(`${field}: ${echo(at, o.now, o.zone)} is too soon; it must be at least ${Math.round(o.min / 60_000)} minutes ahead. ${here}`);
  return { at, iso: new Date(at).toISOString() };
}
