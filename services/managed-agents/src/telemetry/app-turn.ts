// The keys of `app.turn` (design 022, 8.2; work 150, piece 1), the one table the route (http/api/app-telemetry.ts)
// and the catalog read. The browser's meter (web/src/surface/store/hot-path.ts) and the `hot_path` pipe hold the
// same lag buckets; their tests pin them to this list.

/** The lag buckets' upper edges, ms. */
export const APP_TURN_LAG_EDGES = [25, 50, 100, 150, 200, 300, 500, 750, 1000, 1500, 2000, 3000, 5000, 10000] as const;

/**
 * Counts and times (ms), non-negative. `lag_neg`: deltas whose lag came out negative (a clock off), never a bucket;
 * `deltas_hidden`: deltas that arrived while the page was hidden, unmeasured.
 *
 * A turn sent from the page also says (work 184), each from the send: `answer_ms` → the reply's first text painted;
 * `done_ms` → the turn over; and before it, `typing_ms`: the message's first character → the send; `prepare_lead_ms`:
 * the last `POST /prepare` → the send, and `prepare_ms` that request's round trip; `prepare_woke` 1: the typing
 * woke the computer. `new_thread` 1: it started the thread. Its `turn_id` is the public one (`tn_`): `turn.started` holds
 * both, as `public_turn_id`.
 */
export const APP_TURN_NUMBERS = [
  "first_sign_ms", "first_text_ms", "deltas", "deltas_hidden", "lag_n", "stalls", "stall_max_ms", "clock_rtt_ms", "lag_neg",
  "new_thread", "typing_ms", "prepare_lead_ms", "prepare_ms", "prepare_woke", "answer_ms", "done_ms",
  "lag_le_25", "lag_le_50", "lag_le_100", "lag_le_150", "lag_le_200", "lag_le_300", "lag_le_500", "lag_le_750",
  "lag_le_1000", "lag_le_1500", "lag_le_2000", "lag_le_3000", "lag_le_5000", "lag_le_10000", "lag_gt_10000",
] as const;

/** Each hop's median delay for the turn, ms: across machines, so a skewed clock may make one negative. */
export const APP_TURN_HOPS = ["hop_runner_ms", "hop_host_ms", "hop_computer_ms", "hop_live_ms", "hop_paint_ms"] as const;

/**
 * `app.open` (work 184): `shown_ms` from the click (or, with `page_load` 1, the page's navigation) → the conversation
 * painted, or → the person left, with `left` 1. `held` 1: this page had it already.
 */
export const APP_OPEN_NUMBERS = ["shown_ms", "held", "page_load", "left"] as const;
export const APP_OPEN_KEYS = ["session_id", ...APP_OPEN_NUMBERS] as const;

/**
 * `app.load` (work 178, 184): the work app's own load, each `…_ms` from the page's navigation. `placeholder_ms`: the
 * last placeholder gone; `wait_<w>_ms`: how long placeholders waiting on `w` showed (web/src/lib/load-meter.ts names
 * the waits); `script_ms` the entry script running; `me_ms` who is here known, `me_held` 1 from the device;
 * `shell_ms`, `list_ms` and `thread_ms` painted, `list_held`, `thread_held` 1 from the device; `reload` 1 a reload;
 * `entry_cached` 1 the entry script from the browser's cache. `session_id` only when a thread was open.
 */
export const APP_LOAD_WAITS = ["me", "home", "chunk", "host", "surface", "list"] as const;
export const APP_LOAD_NUMBERS = [
  "placeholder_ms", ...APP_LOAD_WAITS.map((w) => `wait_${w}_ms` as const), "script_ms", "me_ms", "me_held",
  "shell_ms", "list_ms", "list_held", "thread_ms", "thread_held", "reload", "entry_cached",
] as const;

/** Every key of `app.turn`'s data. */
export const APP_TURN_KEYS = ["session_id", "turn_id", ...APP_TURN_NUMBERS, ...APP_TURN_HOPS] as const;
