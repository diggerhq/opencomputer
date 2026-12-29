// The Slack actor's storage (tracks and threads, spec 35.4): Computer's Slack tables unchanged,
// its settings, and the added `link`, `thread`, `meta` and `marks` (marks.ts). Slack's event ids go to the shared module's `idem`, so
// `slack_events` is not here, and its queue is owed `process` calls, so `slack_queue` is not either.
// The first step holds every one from before the first deploy, folded in, as nothing had stored them yet.

import { type Sql } from "../../durable/sql.js";

export const STEPS: ((sql: Sql) => void)[] = [
  (sql) => {
    for (const statement of `
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS people (
        slack_user_id TEXT PRIMARY KEY,
        dir TEXT NOT NULL,
        git_name TEXT NOT NULL,
        git_email TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS slack_messages (message_key TEXT PRIMARY KEY, received_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS install_nonces (nonce_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS join_requests (slack_user_id TEXT PRIMARY KEY, installer_notified INTEGER NOT NULL, notified_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS notices (thread_key TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY (thread_key, kind));
      CREATE TABLE IF NOT EXISTS billing_warnings (recipient TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY (recipient, kind));
      CREATE TABLE IF NOT EXISTS session_context (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL, user_id TEXT NOT NULL, ts TEXT NOT NULL,
        text TEXT NOT NULL, files TEXT, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS session_context_key ON session_context (key, seq);
      CREATE UNIQUE INDEX IF NOT EXISTS session_context_ts ON session_context (key, ts);
      CREATE TABLE IF NOT EXISTS access_requests (
        key TEXT NOT NULL, user_id TEXT NOT NULL,
        state TEXT NOT NULL,
        message_ts TEXT NOT NULL,
        held TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (key, user_id));
      CREATE TABLE IF NOT EXISTS link (slack_user TEXT PRIMARY KEY, member TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS thread (key TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS meta (k INTEGER PRIMARY KEY CHECK (k = 1), imported INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS acks (thread_key TEXT PRIMARY KEY, user_id TEXT NOT NULL, ts TEXT NOT NULL);
    `.split(";"))
      if (statement.trim()) sql.exec(statement);
  },
  // One row a message (marks.ts), in place of `acks`' one a thread. `acks` stays, unused, so that the version before this one still runs.
  (sql) => {
    sql.exec("CREATE TABLE IF NOT EXISTS marks (thread_key TEXT NOT NULL, ts TEXT NOT NULL, eyes INTEGER NOT NULL DEFAULT 0, waits TEXT, message_seq INTEGER, steered_into TEXT, PRIMARY KEY (thread_key, ts))");
    sql.exec("INSERT OR IGNORE INTO marks (thread_key, ts, eyes) SELECT thread_key, ts, 1 FROM acks");
  },
  // What Slack calls a person (`Ana`) or a conversation (`#eng`), as it last said (names.ts).
  (sql) => sql.exec("CREATE TABLE IF NOT EXISTS called (id TEXT PRIMARY KEY, name TEXT NOT NULL, at INTEGER NOT NULL)"),
  // The writer of a session's Slack thread (writers.ts).
  (sql) => sql.exec("CREATE TABLE writer (session_id TEXT PRIMARY KEY, id TEXT UNIQUE, gone INTEGER NOT NULL DEFAULT 0)"),
  // A published bot's own Slack app (bot-apps.ts): one row a bot, its latest attempt.
  (sql) =>
    sql.exec(`CREATE TABLE bot_apps (
      bot TEXT PRIMARY KEY, attempt TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      state TEXT NOT NULL, since INTEGER NOT NULL, failure TEXT,
      started_by TEXT NOT NULL, retry_key TEXT,
      app_id TEXT, client_id TEXT, secrets TEXT,
      team_id TEXT, team_name TEXT, bot_user TEXT, bot_token TEXT, installed_by TEXT)`),
  // How often Slack's Allow page came back for it: a link is good for one return (bot-install.ts).
  (sql) => sql.exec("ALTER TABLE bot_apps ADD COLUMN returns INTEGER NOT NULL DEFAULT 0"),
  // Where a bot's app said that it cannot reply in Slack yet (bot-events.ts): a thread, or a direct message's channel.
  (sql) => sql.exec("CREATE TABLE bot_notices (attempt TEXT NOT NULL, place TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (attempt, place))"),
  // The messages a bot's app asked Slack about and got its answer to (bot-heard.ts), taken or not: each once.
  (sql) => sql.exec("CREATE TABLE bot_heard (attempt TEXT NOT NULL, channel TEXT NOT NULL, ts TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (attempt, channel, ts))"),
  // Whom a message is for where a bot's app is in Slack too (whom.ts): each app a message named and whether it took it, and the answer given for a message.
  (sql) => {
    sql.exec("CREATE TABLE named (channel TEXT NOT NULL, ts TEXT NOT NULL, app TEXT NOT NULL, key TEXT NOT NULL, place INTEGER NOT NULL, state TEXT NOT NULL, until INTEGER NOT NULL, PRIMARY KEY (channel, ts, app))");
    sql.exec("CREATE INDEX named_key ON named (key, ts)");
    sql.exec("CREATE INDEX named_ts ON named (ts)");
    sql.exec("CREATE TABLE whom (channel TEXT NOT NULL, ts TEXT NOT NULL, key TEXT NOT NULL, apps TEXT NOT NULL, missed INTEGER NOT NULL, PRIMARY KEY (channel, ts))");
    sql.exec("CREATE INDEX whom_ts ON whom (ts)");
    sql.exec("CREATE INDEX whom_missed ON whom (key, ts) WHERE missed = 1");
  },
  // Where in Slack a published bot's conversation is, as its app last took a message there (bot-heard.ts). `offered`: the message its log was last given, `read_to`: the last one taken.
  (sql) => sql.exec("CREATE TABLE bot_place (session_id TEXT PRIMARY KEY, attempt TEXT NOT NULL, channel TEXT NOT NULL, offered TEXT NOT NULL, read_to TEXT, at INTEGER NOT NULL)"),
  // Under which message a published bot answers: a waiting one, and `turn`, the one that runs. Null: at the top level of a direct message. `told`: the machine's states it was told of while it waits.
  (sql) => {
    sql.exec("ALTER TABLE marks ADD COLUMN under TEXT");
    sql.exec("ALTER TABLE marks ADD COLUMN told TEXT NOT NULL DEFAULT ''");
    sql.exec("ALTER TABLE bot_place ADD COLUMN under TEXT");
    sql.exec("ALTER TABLE bot_place ADD COLUMN turn TEXT");
    sql.exec("CREATE INDEX bot_place_at ON bot_place (at)");
  },
  // Who can read a published bot's conversation (bot-lines.ts): the line that says so, empty once it is in Slack or there is nobody to tell, and whether the bot answered there yet.
  (sql) => {
    sql.exec("ALTER TABLE bot_place ADD COLUMN readers TEXT");
    sql.exec("ALTER TABLE bot_place ADD COLUMN answered INTEGER NOT NULL DEFAULT 0");
  },
];
