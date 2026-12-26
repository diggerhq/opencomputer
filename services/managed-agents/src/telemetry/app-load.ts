// The words of `app.mark` (work 178, 184): what happened while a page of the app loaded, one event per moment. The
// page sends them together as one `app.load` (web/src/lib/page-load.ts). `at` is the page's own clock, so only the
// marks of one `load_id` compare; the `page_loads` pipe works out every time from them.

const WAITS = ["me", "home", "chunk", "host", "surface", "list"] as const;
const REQUESTS = ["script", "me", "principal", "feed", "events"] as const;

/**
 * Each mark and what it can be `on`; none for a mark that stands alone. `navigated`: the page's navigation;
 * `opened`: where its HTML came from, the copy on the device or not; `started`: its script ran; `painted`: on the
 * screen; `waiting`, `waited`: a placeholder came and went; `sent`, `answered`: the first request of its kind, noted
 * once answered; `hidden`: the person left, which ends the load.
 */
export const APP_MARKS: Readonly<Record<string, readonly string[]>> = {
  navigated: ["open", "reload"],
  opened: ["device", "network"],
  started: [],
  painted: ["shell", "list", "thread"],
  waiting: WAITS,
  waited: WAITS,
  sent: REQUESTS,
  answered: REQUESTS,
  hidden: [],
};
/** `cached` 1: the browser's cache answered. */
export const APP_MARK_KEYS = ["load_id", "mark", "on", "at", "cached"] as const;
export const APP_MARKS_MAX = 120;
