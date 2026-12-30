// A voice call's audio and its realtime model (design 035): the microphone goes to Gemini Live, its speech
// comes back and plays, and its tool calls are run by the caller. The model only relays: the thread does the
// thinking. Spike: the browser holds a Gemini key of the person's own (localStorage), and connects with it.
// The shipped shape mints an ephemeral token on our side instead.

const URL_BASE =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent'
const IN_RATE = 16000
const OUT_RATE = 24000

export const VOICE_FLAG = 'oc.voice'
export const VOICE_KEY = 'oc.voice.key'
export const VOICE_MODEL = 'oc.voice.model'
const DEFAULT_MODEL = 'gemini-4-live'

const read = (k: string): string | null => {
  try {
    return localStorage.getItem(k)
  } catch {
    return null
  }
}

/** Calls are on for this browser: `?voice=1` once, or the flag set by hand. */
export function voiceEnabled(): boolean {
  try {
    const q = new URLSearchParams(location.search).get('voice')
    if (q === '1') localStorage.setItem(VOICE_FLAG, '1')
    if (q === '0') localStorage.removeItem(VOICE_FLAG)
  } catch {
    /* no storage */
  }
  return read(VOICE_FLAG) === '1'
}

export const voiceKey = () => read(VOICE_KEY)
export const setVoiceKey = (k: string) =>
  localStorage.setItem(VOICE_KEY, k.trim())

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

const b64 = (buf: ArrayBuffer) => {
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

  constructor(
    private key: string,
    private instructions: string,
    private tools: Tool[],
    private ev: LiveEvents,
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
    this.outCtx = new AudioContext({ sampleRate: OUT_RATE })
    const model = read(VOICE_MODEL) || DEFAULT_MODEL
    const ws = new WebSocket(`${URL_BASE}?key=${encodeURIComponent(this.key)}`)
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
      this.ev.onState(
        e.code === 1000 ? 'ended' : 'failed',
        e.reason || (e.code === 1000 ? undefined : `Closed (${e.code}).`),
      )
    }
  }

  private startMic() {
    if (!this.mic) return
    const ctx = new AudioContext({ sampleRate: IN_RATE })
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
      for (const q of this.queue.splice(0)) this.tell(q)
      return
    }
    const sc = msg.serverContent
    if (sc) {
      if (sc.interrupted) this.flush()
      for (const p of sc.modelTurn?.parts ?? [])
        if (p.inlineData?.data) this.play(p.inlineData.data)
      if (sc.inputTranscription?.text)
        this.ev.onCaption('you', sc.inputTranscription.text)
      if (sc.outputTranscription?.text)
        this.ev.onCaption('voice', sc.outputTranscription.text)
      if (sc.turnComplete) this.ev.onTurnEnd()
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
      if (!this.playing.size) this.ev.onSpeaking(false)
    }
  }

  // The caller spoke over it: what was queued to play is dropped.
  private flush() {
    for (const s of this.playing) s.stop()
    this.playing.clear()
    this.playAt = 0
    this.ev.onSpeaking(false)
  }

  /** News from the thread, said into the call: the model decides whether and how to pass it on. */
  tell(text: string) {
    if (!this.ready) {
      this.queue.push(text)
      return
    }
    this.send({
      clientContent: {
        turns: [{ role: 'user', parts: [{ text }] }],
        turnComplete: true,
      },
    })
  }

  setMuted(m: boolean) {
    this.muted = m
  }

  private stop() {
    this.closed = true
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
