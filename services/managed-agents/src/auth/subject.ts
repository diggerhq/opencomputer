// Whom a session acts as (design 031 3.2), which decides what it may use. It is written once, as the session is made. A
// person's is a person's for good, so a session's key says so and is believed. For any other Org answers, from the
// session's row (actors/org/bot-state.ts `subjectOf`), at each use: a key may outlive what a bot had.
//
// - `owner`: a person's thread. What it may use is what that person's threads may.
// - `bot`: a published bot, or anything beneath it. It may use what the bot was given, and nothing of its owner's
//   but their plan, for its models, where the organization's own cannot serve it.
// - `none`: no such session, or a published bot that takes no message now. It may use nothing.

export type Subject = { kind: "owner" } | { kind: "bot"; bot: string } | { kind: "none" };
