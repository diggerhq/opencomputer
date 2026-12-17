import { describe, expect, it } from 'vitest';
import { echo, instant, stamp, TimeError, zoneOf } from './times.js';

const now = Date.UTC(2026, 11, 16, 14, 5);
const o = { now, zone: 'Europe/Lisbon' };

describe('the time grammar', () => {
  it('takes a duration from now in m, h, d or w', () => {
    expect(instant('45m', 'hear_next', o).iso).toBe('2026-12-16T14:50:00.000Z');
    expect(instant('2h', 'hear_next', o).iso).toBe('2026-12-16T16:05:00.000Z');
    expect(instant('3d', 'hear_next', o).iso).toBe('2026-12-19T14:05:00.000Z');
    expect(instant(' 1w ', 'hear_next', o).iso).toBe('2026-12-23T14:05:00.000Z');
  });

  it('takes ISO 8601 with an offset and sends an instant', () => {
    expect(instant('2026-12-18T09:00:00+01:00', 'wait.at', o).iso).toBe('2026-12-18T08:00:00.000Z');
    expect(instant('2026-12-18T09:00Z', 'wait.at', o).iso).toBe('2026-12-18T09:00:00.000Z');
  });

  it('refuses a time with no offset, with the current time and zone in the refusal', () => {
    expect(() => instant('2026-12-18T09:00:00', 'wait.at', o)).toThrow(TimeError);
    expect(() => instant('2026-12-18T09:00:00', 'wait.at', o)).toThrow('wait.at: "2026-12-18T09:00:00" has no offset, so it names no instant. Add one ("2026-12-18T09:00:00+01:00"), or give a duration from now ("2h"). It is Wed 16 Dec 2026 14:05, Europe/Lisbon.');
  });

  it('refuses what is not a time, the past, and more than 30 days ahead', () => {
    expect(() => instant('tomorrow', 'hear_next', o)).toThrow('hear_next: "tomorrow" is not a time.');
    expect(() => instant('2026-12-16T09:00:00Z', 'hear_next', o)).toThrow('is in the past');
    expect(() => instant('0m', 'hear_next', o)).toThrow('is in the past');
    expect(() => instant('31d', 'hear_next', o)).toThrow('is more than 30 days ahead');
    expect(instant('30d', 'hear_next', o).at).toBe(now + 30 * 86_400_000);
  });

  it("echoes an instant in the person's zone with the distance", () => {
    expect(echo(Date.UTC(2026, 11, 17, 4, 0), now, 'America/New_York')).toBe('Wed 16 Dec 23:00 America/New_York, in 14 h');
    expect(echo(now + 20 * 60_000, now, 'Europe/Lisbon')).toBe('Wed 16 Dec 14:25 Europe/Lisbon, in 20 min');
    expect(echo(now + 5 * 86_400_000, now, 'UTC')).toBe('Mon 21 Dec 14:05 UTC, in 5 d');
    expect(stamp(now, 'Asia/Tokyo')).toBe('Wed 16 Dec 2026 23:05, Asia/Tokyo');
  });

  it('falls back to UTC for a zone it does not know', () => {
    expect(zoneOf('Mars/Olympus')).toBe('UTC');
    expect(zoneOf(null)).toBe('UTC');
    expect(zoneOf('Europe/Lisbon')).toBe('Europe/Lisbon');
  });
});
