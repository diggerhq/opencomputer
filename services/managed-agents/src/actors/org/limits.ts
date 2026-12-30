// Org's limits and timings (spec 44).

export const FEED_ROWS_MAX = 2_000;
export const PUSH_BYTES_MAX = 256 * 1024;
/** Characters of one message to a bot, wherever it is written. */
export const MESSAGE_TEXT_MAX = 100_000;
export const DAY_MS = 24 * 60 * 60 * 1_000;
export const RETAIN_MS = 30 * DAY_MS;
export const IDEM_TTL_MS = DAY_MS;
/** Open threads one agent started that are neither Done nor proposed done: a brake on a runaway agent, not a budget. A person's starts never count. */
export const AGENT_THREADS_MAX = 100;

/** A wake waits this long for more of the same target's occurrences, then goes as one turn. */
export const WAKE_DEBOUNCE_MS = 20_000;
/**
 * A wake's or a Slack echo's waits between tries; past the last it goes to the dead list. Short, so
 * one that keeps failing holds its group minutes, not hours.
 */
export const NOTICE_RETRY_MS = [1_000, 2_000, 5_000, 15_000, 30_000, 60_000, 60_000, 60_000];

/** How long a person's actor has to say where a message goes (work 182); after it, a new thread. Room for a look at a thread or two. Provisional: the runner's own wake is not measured yet. */
export const ROUTE_DEADLINE_MS = 25_000;
/** A thread that began waits this long for others, then the person's actor is told of them in one turn. */
export const BEGAN_DEBOUNCE_MS = 5_000;

// Schedules (design 027 5.8). All provisional.
/** A thread's schedules that are not ended, and an owner's across their threads. */
export const SCHEDULES_MAX = 10;
export const OWNER_SCHEDULES_MAX = 50;
/** A repeating schedule's slots are at least this far apart, over its next few. */
export const SCHEDULE_GAP_MIN_MS = 15 * 60_000;
/** This many counted failures in a row pause it. */
export const SCHEDULE_FAILURES_MAX = 3;
/** Schedules one alarm runs, before it is set again for the rest. */
export const SCHEDULE_BATCH = 50;
/** Runs of one schedule under way at once, when it allows more than one. */
export const SCHEDULE_RUNNING_MAX = 3;
/** A run whose turn was not taken in by then has failed, and one whose turn has not ended by then. */
export const RUN_PENDING_MAX_MS = 10 * 60_000;
export const RUN_MAX_MS = DAY_MS;

// The check-in on a bot (design 028 5.10). Provisional.
/** A bot in which nothing has run for this long is woken; the wait doubles with each such turn, up to the most, until anything else runs in it. */
export const CHECK_IN_AFTER_MS = DAY_MS;
export const CHECK_IN_AFTER_MAX_MS = 7 * DAY_MS;

// Links between threads (links.ts).
/** Links kept of one message or summary. */
export const LINKS_PER_TEXT_MAX = 50;
/** The words kept beside a link, and those of the message it names. */
export const LINK_WORDS_MAX = 400;
/** How many threads' logs one alarm reads, and how many messages of each. */
export const LINK_SESSIONS_MAX = 10;
export const LINK_EVENTS_MAX = 100;
/** A log that cannot be read is tried again after this, this many times. */
export const LINK_RETRY_MS = 5_000;
export const LINK_READ_TRIES = 5;
/** The links in a thread, those to it and its highlights: this many of each are answered. */
export const LINKS_SHOWN_MAX = 100;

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

/** How far behind the last time of a bot's use may be (bot-uses.ts). */
export const USE_FRESH_MS = 5 * 60_000;
