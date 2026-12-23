// The keys of `app.turn` (design 022, 8.2; work 150, piece 1), the one table the route (http/api/app-telemetry.ts)
// and the catalog read. The browser's meter (web/src/surface/store/hot-path.ts) and the `hot_path` pipe hold the
// same lag buckets; their tests pin them to this list.

/** The lag buckets' upper edges, ms. */
export const APP_TURN_LAG_EDGES = [25, 50, 100, 150, 200, 300, 500, 750, 1000, 1500, 2000, 3000, 5000, 10000] as const;

/**
 * Counts and times (ms), non-negative. `lag_neg`: deltas whose lag came out negative (a clock off), never a bucket;
 * `deltas_hidden`: deltas that arrived while the page was hidden, unmeasured.
 */
export const APP_TURN_NUMBERS = [
  "first_sign_ms", "first_text_ms", "deltas", "deltas_hidden", "lag_n", "stalls", "stall_max_ms", "clock_rtt_ms", "lag_neg",
  "lag_le_25", "lag_le_50", "lag_le_100", "lag_le_150", "lag_le_200", "lag_le_300", "lag_le_500", "lag_le_750",
  "lag_le_1000", "lag_le_1500", "lag_le_2000", "lag_le_3000", "lag_le_5000", "lag_le_10000", "lag_gt_10000",
] as const;

/** Each hop's median delay for the turn, ms: across machines, so a skewed clock may make one negative. */
export const APP_TURN_HOPS = ["hop_runner_ms", "hop_host_ms", "hop_computer_ms", "hop_live_ms", "hop_paint_ms"] as const;

/** Every key of the fact's data. */
export const APP_TURN_KEYS = ["session_id", "turn_id", ...APP_TURN_NUMBERS, ...APP_TURN_HOPS] as const;
