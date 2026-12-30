# Voice calls to a bot

A person presses **Call** on a bot's page in the app (web, desktop or
mobile) and talks to it. A realtime voice model does the listening and
speaking; the bot's own harness, on its owner's Claude subscription or key,
does all the thinking and the work. The voice model is a relay, never the
brain.

No phone numbers in v1. Everything runs inside the app.

## Why this split

Claude has no speech-to-speech model, and a harness turn takes seconds to
minutes. A call needs a first word in under a second. So two processes:

- **Voice model** (Gemini Live first): hears, speaks, handles interruptions,
  fills the wait ("let me check").
- **Bot harness** (unchanged): gets the caller's requests as ordinary
  messages in a conversation, answers as it always does.

They meet only through the bots API. The harness needs no change, and
anything a caller can do on a call they could already do by typing.

## Shape

```
browser / app ──WebRTC/WS audio──▶ voice model (Gemini Live)
      │                                  │ tool calls
      │◀───────── tool calls ────────────┘
      │
      └──bots API (caller's own auth)──▶ bot conversation ──▶ harness
```

v1 runs the voice session **from the client**:

1. The app asks us for a call: `POST /bots/{bot}/calls`. We check the
   caller may talk to the bot, then mint a short-lived provider token
   (Gemini Live ephemeral token) with the system prompt and tool list locked
   into it, plus the briefing. The provider key never leaves our side.
2. The app opens the voice session with that token and streams the mic.
3. When the voice model calls a tool, the app runs it against the bots API
   with the caller's own session. Their permissions are the call's
   permissions.
4. On hang-up the app posts the transcript; we write it and a summary into
   the conversation.

No new long-running server process. A server-side relay (a Durable Object
holding the provider socket) is the later path if we need calls without the
app open, or phone numbers.

## Conversation

A call talks in the caller's own conversation with the bot (`me`), so the
call continues the chat they already have and the chat continues the call.
Messages sent from a call carry `via: "call"` so the harness can keep its
replies short and speakable.

## What the voice model gets

**Briefing at start** (about a page): the bot's name and Doc summary, the
last ~10 messages of the conversation, open needs, recent results. Not the
full history: most of it is tool output a voice model cannot use, and size
slows every reply. The harness holds the full context; the voice model asks.

**Tools:**

| Tool | Does | Bots API |
| --- | --- | --- |
| `ask_bot(text)` | Passes on what the caller wants | `POST .../conversations/me/messages` (`ifBusy: wait`) |
| `interrupt_bot(text)` | Caller changes course mid-work | sessions API, `ifBusy: interrupt` |
| `bot_status()` | What the bot is doing, its last words, open needs | `GET .../conversations/me` + recent events |
| `answer_need(id, choice)` | Caller answers a question the bot raised | need answer route |

All tools are non-blocking: the voice model keeps talking while the bot
works. Gemini Live enforces async tool calls, which is the main reason it is
first.

**Pushed in:** the app reads the bot's event feed during the call and hands
`message.sent`, `need` and `turn.failed` events to the voice model as
context, so it can say "done, the PR is up" without being asked.

**Rule in its prompt:** never answer from its own knowledge about the work.
Anything factual goes through `ask_bot` or `bot_status`. Small talk, recaps
of what the bot already said, and "one moment" are fine.

## Voice model choice

Behind one adapter (`connect`, `sendAudio`, `onAudio`, `onToolCall`,
`sendToolResult`, `pushContext`, `close`).

| | Price | Why |
| --- | --- | --- |
| Gemini 3.8 Live (first) | ~$0.023/min both sides | Cheapest; async tools; ephemeral client tokens |
| Grok Voice 3.0 (second) | $0.08/min | Best benchmark score, <800 ms |
| GPT-Live-1 | $0.05/min + backend | Strong full duplex |

The relay needs little intelligence, so price and tool behavior matter more
than benchmark rank. Pick by testing real conversations with two of them in
the prototype.

## Who pays, and consent

- Voice minutes: the bot owner's organization, metered as `call.minutes`
  through Autumn like other usage.
- Thinking: the bot's harness, on whatever model seat it already uses.
- Caller audio goes to the voice provider. Calls are off until the bot owner
  turns them on, and the Call button says which provider hears the audio.

## Limits (v1)

- One live call per caller per bot.
- 30 minutes per call; the app warns at 25.
- Calls only on bots whose owner enabled them.

## Out of scope

Phone numbers, calls to plain threads, outbound calls, voice for the
harness's own output (it stays text), dictation (separate, smaller work).

## Steps

Each step is checked before the next.

1. **Spike:** one page in the web app, Gemini Live with a hard-coded briefing
   and `ask_bot`/`bot_status` against a test bot. Answers: does it feel like a
   call, and does the relay rule hold?
2. `POST /bots/{bot}/calls` with ephemeral tokens, the owner setting, and
   metering.
3. Event push, `interrupt_bot`, `answer_need`, transcript and summary on
   hang-up.
4. Desktop and mobile (mic permission text on iOS needs updating: today it
   says "to record sound with a video").
5. Second provider behind the adapter; compare.

## Open questions

- Does the harness need a hint for spoken replies (`via: "call"`), or is the
  voice model's rephrasing enough?
- Do published bots let outside callers call, or org members only in v1?
