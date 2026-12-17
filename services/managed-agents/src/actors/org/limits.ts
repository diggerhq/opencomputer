// Org's limits and timings (spec 44).

export const FEED_ROWS_MAX = 2_000;
/** The rows one version holds of a write of many rows (`chunked`, org/feed.ts): a version is read whole, so well under a page. */
export const CHUNK_ROWS = 500;
export const PUSH_BYTES_MAX = 256 * 1024;
export const DAY_MS = 24 * 60 * 60 * 1_000;
export const RETAIN_MS = 30 * DAY_MS;
export const IDEM_TTL_MS = DAY_MS;
export const AGENT_THREADS_MAX = 10;

/** A wake waits this long for more of the same target's occurrences, then goes as one turn. */
export const WAKE_DEBOUNCE_MS = 20_000;
/**
 * A wake's or a Slack echo's waits between tries; past the last it goes to the dead list. Short, so
 * one that keeps failing holds its group minutes, not hours.
 */
export const NOTICE_RETRY_MS = [1_000, 2_000, 5_000, 15_000, 30_000, 60_000, 60_000, 60_000];

// Attachments (work 126, section 8): the limits Org owns. The count per message is the edge's and the SDK's.
/** Bytes of one attachment: well under what a store takes in one PUT (5 GiB). */
export const ATTACHMENT_BYTES_MAX = 1024 * 1024 * 1024;
/** Bytes of one session's attachments, counted from the declared size at create so parallel uploads cannot overshoot. */
export const ATTACHMENT_SESSION_BYTES_MAX = 5 * 1024 * 1024 * 1024;
/** Bytes of one organization's attachments; past it `attachment_quota` names `organization`. */
export const ATTACHMENT_ORG_BYTES_MAX = 20 * 1024 * 1024 * 1024;
/** How long after a row leaves `uploading` a signed upload URL made for it may still store an object: the URL's hour, and a slow upload that began within it. */
export const ATTACHMENT_LATE_UPLOAD_MS = 3 * 60 * 60_000;
/** An `uploading` row this old is swept: the common interrupted upload is a laptop that resumes next morning. */
export const ATTACHMENT_UPLOADING_TTL_MS = DAY_MS;
/** A `ready` row this old whose session does not exist in Org is swept (a draft cleared without sending). */
export const ATTACHMENT_ORPHAN_TTL_MS = DAY_MS;
/** A `deleted` row is kept this long so a late reference answers `410`, not `404`. */
export const ATTACHMENT_DELETED_KEEP_MS = RETAIN_MS;

// Areas and work (design 025, sections 8.4, 8.6, 8.7).
/** Open helpers whose parent is one work's session, or one helper under work. */
export const HELPERS_MAX = 10;
/** Open helpers whose parent is one area's session. A helper under an area's session starts none. */
export const AREA_HELPERS_MAX = 3;
/** Work not ended that one area's session started in a day, in turns no person caused. */
export const AREA_STARTS_MAX = 20;
/** Open asks of one work, and of one area's session. */
export const ASKS_OPEN_MAX = 5;
/** A running turn with no activity this long is stalled. */
export const STALL_MS = 15 * 60_000;
/** The turns one run of the follow alarm sends; more that are due wait `FOLLOW_RERUN_MS`. */
export const FOLLOW_WAKES_MAX = 20;
export const FOLLOW_RERUN_MS = 5_000;
/** A visit this soon after the last one does not move `seen.prev_at`: it is the same visit. */
export const SEEN_VISIT_MS = 10 * 60_000;
/** A wait on an event, with no time of its own, is looked at again after this long. */
export const WAIT_ON_MS = 7 * DAY_MS;
/** How far ahead a report may promise the next word, or wait until. */
export const HEAR_NEXT_MAX_MS = 30 * DAY_MS;
export const DIGEST_SUBJECTS_MAX = 30;
export const DIGEST_CHARS_MAX = 12_000;
/** Turns the platform sends one session since a person last spoke there (counted apart from agents' turns). */
export const PLATFORM_TURNS_MAX = 30;
/** How long ended work, a closed ask and an undone decision stay in the snapshot. */
export const RECENT_MS = 7 * DAY_MS;
