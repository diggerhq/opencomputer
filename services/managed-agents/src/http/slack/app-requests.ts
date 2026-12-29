// How many requests to one bot's own Slack app this isolate lets through a minute (design 031, 6.5). They are counted
// before the organization's Slack object, which verifies them and also serves the organization's own app: whoever has the
// address could keep it busy. Counted by isolate, so it bounds what one place sends and is no exact number for the world.

/** Above what Slack sends one app: 30,000 events an hour from a workspace, so 500 a minute. */
export const APP_REQUESTS_A_MINUTE = 600;

const counts = new Map<string, number>();
let minute = 0;

/** Counts one; whether it is within the app's minute. */
export function appRequest(app: string, now: number = Date.now()): boolean {
  const current = Math.floor(now / 60_000);
  if (current !== minute) {
    minute = current;
    counts.clear();
  }
  const n = (counts.get(app) ?? 0) + 1;
  counts.set(app, n);
  return n <= APP_REQUESTS_A_MINUTE;
}
