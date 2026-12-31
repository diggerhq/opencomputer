// A voice call's audio and its realtime model (design 035): the microphone goes to Gemini Live, its speech
// comes back and plays, and its tool calls are run by the caller. The model only relays: the thread does the
// thinking. The browser connects with a one-session token our server mints (`POST /work/voice/token`), so the
// Gemini key stays on the server; where the server has none, with a key of the person's own (localStorage).

const WS = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage'
export const URL_BASE = `${WS}.v1beta.GenerativeService.BidiGenerateContent`
// A server token only opens the constrained method, on v1alpha (as @google/genai connects with one); the plain
// method answers it "Permission denied on the service".
export const TOKEN_URL_BASE = `${WS}.v1alpha.GenerativeService.BidiGenerateContentConstrained`
export const IN_RATE = 16000
// How long the caller must have been quiet before news from the thread goes in.
const QUIET_MS = 1500
const OUT_RATE = 24000

export const VOICE_FLAG = 'oc.voice'
export const VOICE_KEY = 'oc.voice.key'
export const VOICE_MODEL = 'oc.voice.model'
const DEFAULT_MODEL = 'gemini-4-live'
export const liveModel = () => read(VOICE_MODEL) || DEFAULT_MODEL

export const read = (k: string): string | null => {
  try {
    return localStorage.getItem(k)
  } catch {
    return null
  }
}

/** Calls and dictation are on for everyone; `?voice=0` turns them off in this browser, `?voice=1` back on. */
export function voiceEnabled(): boolean {
  try {
    const q = new URLSearchParams(location.search).get('voice')
    if (q === '0') localStorage.setItem(VOICE_FLAG, '0')
    if (q === '1') localStorage.removeItem(VOICE_FLAG)
  } catch {
    /* no storage */
  }
  return read(VOICE_FLAG) !== '0'
}

export const voiceKey = () => read(VOICE_KEY)
export const setVoiceKey = (k: string) =>
  localStorage.setItem(VOICE_KEY, k.trim())

/** Why a call or dictation could not start: no server token and no key here, so the person is asked for one. */
export const NEEDS_KEY = 'needs-key'

// False once the server said it has no voice key: the rest of this page load asks for the person's own.
let serverVoice: boolean | null = null
/** Whether to ask for a key before trying: the server has none, and neither has this browser. */
export const asksForKey = () => serverVoice === false && !voiceKey()
/** The calls here run on the person's own key, so another may be tried. */
export const ownKey = () => serverVoice === false && !!voiceKey()

/** The host's API fetch (`surface.host.api.fetch`): the web app's and the desktop shell's API are at different paths. */
export type ApiFetch = (path: string, init?: RequestInit) => Promise<Response>

/** Where a session connects; `done` once it ends gives back the minutes it did not use. */
export interface Live {
  url: string
  /** The server's token ran out with the person's minutes for today, before a whole session. */
  limitedAt?: number
  done: () => void
}

/** The server refused a token for a reason to show as it is: today's minutes are used up. */
export class VoiceRefused extends Error {}

const ignore = () => {}

/** Where to connect: with a server token, else the browser's key; null when there is neither. Throws VoiceRefused. */
export async function liveUrl(api: ApiFetch, use: 'call' | 'dictation'): Promise<Live | null> {
  if (serverVoice !== false) {
    const r = await api('/work/voice/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ use }),
    }).catch(() => null)
    if (r?.ok) {
      const t = (await r.json().catch(() => null)) as { token?: unknown; id?: unknown; expiresAt?: unknown; limited?: unknown } | null
      if (typeof t?.token === 'string') {
        serverVoice = true
        const id = typeof t.id === 'string' ? t.id : null
        let ended = false
        return {
          url: `${TOKEN_URL_BASE}?access_token=${encodeURIComponent(t.token)}`,
          ...(t.limited === true && typeof t.expiresAt === 'number' && { limitedAt: t.expiresAt }),
          done: () => {
            if (ended || !id) return
            ended = true
            void api('/work/voice/end', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ id }),
              keepalive: true,
            }).catch(ignore)
          },
        }
      }
    }
    if (r?.status === 429) {
      const e = (await r.json().catch(() => null)) as { error?: { message?: unknown } } | null
      throw new VoiceRefused(typeof e?.error?.message === 'string' ? e.error.message : "Today's voice minutes are used up.")
    }
    // 409: no key on the server; 404: a server from before tokens. Anything else may pass, so it is tried again.
    if (r && (r.status === 409 || r.status === 404)) serverVoice = false
  }
  const key = voiceKey()
  return key ? { url: `${URL_BASE}?key=${encodeURIComponent(key)}`, done: ignore } : null
}

/** Why a session closed: past a capped token's end, the day's minutes. */
export const closedWhy = (live: Live | null, reason: string, code: number) =>
  live?.limitedAt && Date.now() >= live.limitedAt - 5_000
    ? "That was today's voice minutes; more tomorrow."
    : reason || (code === 1000 ? undefined : `Closed (${code}).`)

export interface Tool {
  name: string
  description: string
  parameters?: {
    type: 'object'
    properties: Record<string, { type: string; description: string }>
    required?: string[]
  }
  run: (args: Record<string, unknown>) => unknown
}

export interface LiveEvents {
  onState: (s: 'connecting' | 'live' | 'ended' | 'failed', why?: string) => void
  // What each side said, as it is transcribed; `final` when that side's turn ended.
  onCaption: (who: 'you' | 'voice', text: string) => void
  onTurnEnd: () => void
  onSpeaking: (speaking: boolean) => void
  onLevel: (level: number) => void
  onTool: (name: string, args: Record<string, unknown>) => void
}

export const b64 = (buf: ArrayBuffer) => {
  const bytes = new Uint8Array(buf)
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000)
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

const unb64 = (s: string) => {
  const bin = atob(s)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out.buffer
}

type FunctionCall = { id: string; name: string; args?: Record<string, unknown> }

// What Gemini Live sends, as far as a call reads it.
interface ServerMessage {
  setupComplete?: object
  serverContent?: {
    interrupted?: boolean
    turnComplete?: boolean
    modelTurn?: { parts?: { inlineData?: { data?: string } }[] }
    inputTranscription?: { text?: string }
    outputTranscription?: { text?: string }
  }
  toolCall?: { functionCalls?: FunctionCall[] }
  goAway?: object
}

export class LiveCall {
  private ws: WebSocket | null = null
  private live: Live | null = null
  private mic: MediaStream | null = null
  private inCtx: AudioContext | null = null
  private outCtx: AudioContext | null = null
  private proc: ScriptProcessorNode | null = null
  private playAt = 0
  private playing = new Set<AudioBufferSourceNode>()
  private muted = false
  private closed = false
  private ready = false
  private queue: string[] = []
  // Whether the voice is in the middle of its answer, and when the caller last spoke: news waits for a pause.
  private answering = false
  private answerAt = 0
  private heardAt = 0
  private drain: ReturnType<typeof setTimeout> | null = null

  constructor(
    private instructions: string,
    private tools: Tool[],
    private ev: LiveEvents,
    private api: ApiFetch,
  ) {}

  async start() {
    this.ev.onState('connecting')
    try {
      this.mic = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          channelCount: 1,
        },
      })
    } catch {
      this.ev.onState('failed', 'The microphone was not allowed.')
      return
    }
    let live: Live | null = null
    try {
      live = this.closed ? null : await liveUrl(this.api, 'call')
    } catch (e) {
      this.stop()
      this.ev.onState('failed', e instanceof VoiceRefused ? e.message : 'Could not start the call.')
      return
    }
    this.live = live
    if (this.closed) return this.stop()
    if (!live) {
      this.stop()
      this.ev.onState('failed', NEEDS_KEY)
      return
    }
    this.outCtx = new AudioContext({ sampleRate: OUT_RATE })
    // Made after an await, outside the press: a phone's web view may start it suspended.
    void this.outCtx.resume().catch(() => {})
    const model = liveModel()
    const ws = new WebSocket(live.url)
    this.ws = ws
    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          setup: {
            model: `models/${model}`,
            generationConfig: { responseModalities: ['AUDIO'] },
            systemInstruction: { parts: [{ text: this.instructions }] },
            tools: [
              {
                functionDeclarations: this.tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  ...(t.parameters && { parameters: t.parameters }),
                })),
              },
            ],
            inputAudioTranscription: {},
            outputAudioTranscription: {},
          },
        }),
      )
    }
    ws.onmessage = async (m) => {
      const text =
        typeof m.data === 'string' ? m.data : await (m.data as Blob).text()
      this.receive(JSON.parse(text) as ServerMessage)
    }
    ws.onerror = () => this.ev.onState('failed', 'Could not reach Gemini Live.')
    ws.onclose = (e) => {
      if (this.closed) return
      this.stop()
      const why = closedWhy(live, e.reason, e.code)
      this.ev.onState(e.code === 1000 && !why ? 'ended' : 'failed', why)
    }
  }

  private startMic() {
    if (!this.mic) return
    const ctx = new AudioContext({ sampleRate: IN_RATE })
    void ctx.resume().catch(() => {})
    this.inCtx = ctx
    const src = ctx.createMediaStreamSource(this.mic)
    // ScriptProcessor: deprecated, but needs no worklet module, which a strict script-src would refuse.
    const proc = ctx.createScriptProcessor(2048, 1, 1)
    this.proc = proc
    proc.onaudioprocess = (e) => {
      const f = e.inputBuffer.getChannelData(0)
      let peak = 0
      const pcm = new Int16Array(f.length)
      for (let i = 0; i < f.length; i++) {
        const v = Math.max(-1, Math.min(1, f[i]))
        pcm[i] = v * 0x7fff
        peak = Math.max(peak, Math.abs(v))
      }
      this.ev.onLevel(this.muted ? 0 : peak)
      if (this.muted || !this.ready) return
      this.send({
        realtimeInput: {
          audio: {
            data: b64(pcm.buffer),
            mimeType: `audio/pcm;rate=${IN_RATE}`,
          },
        },
      })
    }
    src.connect(proc)
    proc.connect(ctx.destination)
  }

  private send(o: unknown) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(o))
  }

  private receive(msg: ServerMessage) {
    if (msg.setupComplete) {
      this.ready = true
      this.ev.onState('live')
      this.startMic()
      this.later()
      return
    }
    const sc = msg.serverContent
    if (sc) {
      if (sc.interrupted) this.flush()
      if (sc.modelTurn?.parts?.length) {
        this.answering = true
        this.answerAt = Date.now()
      }
      for (const p of sc.modelTurn?.parts ?? [])
        if (p.inlineData?.data) this.play(p.inlineData.data)
      if (sc.inputTranscription?.text) {
        this.heardAt = Date.now()
        this.ev.onCaption('you', sc.inputTranscription.text)
      }
      if (sc.outputTranscription?.text)
        this.ev.onCaption('voice', sc.outputTranscription.text)
      if (sc.turnComplete || sc.interrupted) this.answering = false
      if (sc.turnComplete) this.ev.onTurnEnd()
      if (this.queue.length) this.later()
    }
    const calls = msg.toolCall?.functionCalls
    if (calls?.length) void this.runTools(calls)
    if (msg.goAway) this.ev.onState('failed', 'Gemini Live ended the session.')
  }

  private async runTools(calls: FunctionCall[]) {
    const functionResponses = await Promise.all(
      calls.map(async (c) => {
        const tool = this.tools.find((t) => t.name === c.name)
        this.ev.onTool(c.name, c.args ?? {})
        let response: unknown
        try {
          response = tool
            ? { result: await Promise.resolve(tool.run(c.args ?? {})) }
            : { error: `No tool ${c.name}` }
        } catch (e) {
          response = { error: e instanceof Error ? e.message : String(e) }
        }
        return { id: c.id, name: c.name, response }
      }),
    )
    this.send({ toolResponse: { functionResponses } })
  }

  private play(data: string) {
    const ctx = this.outCtx
    if (!ctx) return
    const pcm = new Int16Array(unb64(data))
    const buf = ctx.createBuffer(1, pcm.length, OUT_RATE)
    const ch = buf.getChannelData(0)
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 0x8000
    const src = ctx.createBufferSource()
    src.buffer = buf
    src.connect(ctx.destination)
    const at = Math.max(ctx.currentTime + 0.02, this.playAt)
    src.start(at)
    this.playAt = at + buf.duration
    this.playing.add(src)
    this.ev.onSpeaking(true)
    src.onended = () => {
      this.playing.delete(src)
      if (!this.playing.size) {
        this.ev.onSpeaking(false)
        if (this.queue.length) this.later()
      }
    }
  }

  // The caller spoke over it: what was queued to play is dropped.
  private flush() {
    for (const s of this.playing) s.stop()
    this.playing.clear()
    this.playAt = 0
    this.ev.onSpeaking(false)
  }

  /**
   * News from the thread, said into the call: the model decides whether and how to pass it on. It never cuts in:
   * it waits until the voice has finished speaking and the caller has been quiet a moment, and what waited goes
   * in together.
   */
  tell(text: string) {
    this.queue.push(text)
    this.later()
  }

  private later() {
    if (this.drain || this.closed) return
    this.drain = setTimeout(() => {
      this.drain = null
      if (!this.queue.length || this.closed) return
      const quiet = Date.now() - this.heardAt
      // An answer that never came holds nothing up for long.
      const answering = this.answering && Date.now() - this.answerAt < 20_000
      if (!this.ready || answering || this.playing.size || quiet < QUIET_MS) {
        this.later()
        return
      }
      const text = this.queue.splice(0).join('\n\n')
      this.answering = true
      this.answerAt = Date.now()
      this.send({
        clientContent: {
          turns: [{ role: 'user', parts: [{ text }] }],
          turnComplete: true,
        },
      })
    }, 300)
  }

  setMuted(m: boolean) {
    this.muted = m
  }

  private stop() {
    this.closed = true
    this.live?.done()
    if (this.drain) clearTimeout(this.drain)
    this.flush()
    this.proc?.disconnect()
    this.mic?.getTracks().forEach((t) => t.stop())
    void this.inCtx?.close()
    void this.outCtx?.close()
  }

  end() {
    if (this.closed) return
    this.stop()
    this.ws?.close(1000)
    this.ev.onState('ended')
  }
}
