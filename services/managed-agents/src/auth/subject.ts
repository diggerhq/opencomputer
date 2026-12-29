// Whom a session acts as (design 031 3.2), which decides what it may use. Org answers, from the session's row
// (actors/org/bot-state.ts `subjectOf`), at each use: a key names its session and never its subject, as it may outlive
// what the subject had.
//
// - `owner`: a person's thread. What it may use is what that person's threads may.
// - `bot`: a published bot, or anything beneath it. It may use what the bot was given, and nothing of its owner's.
// - `none`: no such session, or a published bot that takes no message now. It may use nothing.

export type Subject = { kind: "owner" } | { kind: "bot"; bot: string } | { kind: "none" };
