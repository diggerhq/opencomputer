-- Design 035: each person's voice minutes (calls and dictation) per UTC day, and
-- each Gemini Live token minted against them. A token reserves the most it may
-- run; when it ends, what it did not use goes back (voice.ts).
CREATE TABLE IF NOT EXISTS voice_minutes (
  subject TEXT NOT NULL,
  day TEXT NOT NULL,
  used_ms INTEGER NOT NULL,
  PRIMARY KEY (subject, day)
);
CREATE TABLE IF NOT EXISTS voice_sessions (
  id TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  day TEXT NOT NULL,
  reserved_ms INTEGER NOT NULL,
  minted_at INTEGER NOT NULL,
  ended_at INTEGER
);
