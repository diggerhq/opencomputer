// Dictation (design 035): the microphone goes to Gemini Live for its transcription only, and the words go into
// the box as they come. The session is set up as a call's is, so the words stream the same way (with its turn
// detection off they came only at the end, if at all); the model is told not to answer, and nothing it says is
// played. It connects as a call does (live.ts liveUrl).
import { type ApiFetch, b64, closedWhy, IN_RATE, type Live, liveModel, liveUrl, NEEDS_KEY, VoiceRefused } from './live'

export interface DictationEvents {
  onState: (s: 'connecting' | 'live' | 'ended' | 'failed', why?: string) => void
  // The words heard so far, all of them.
  onText: (text: string) => void
  onLevel: (level: number) => void
}

/** The words heard, as they follow what is written: a space between unless there is one. */
export function heardPart(base: string, heard: string): string {
  if (!heard) return ''
  return base && !/\s$/.test(base) ? ` ${heard}` : heard
}

// After Stop, the last words still land: until none has come for QUIET_MS, and at most TAIL_MS.
const QUIET_MS = 800
const TAIL_MS = 4000

const INSTRUCTIONS =
  'You are a dictation transcriber. Never reply, never speak, and never add anything. Only listen.'

interface ServerMessage {
  setupComplete?: object
  serverContent?: { inputTranscription?: { text?: string } }
  goAway?: object
}

export class Dictation {
  private ws: WebSocket | null = null
  private live: Live | null = null
  private mic: MediaStream | null = null
  private ctx: AudioContext | null = null
  private proc: ScriptProcessorNode | null = null
  private ready = false
  private closed = false
  private stopping = false
  private text = ''
  private heardAt = 0

  constructor(
    private ev: DictationEvents,
    private api: ApiFetch,
  ) {}

  async start() {
    this.ev.onState('connecting')
    try {
      this.mic = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
      })
    } catch {
      this.ev.onState('failed', 'The microphone was not allowed.')
      return
    }
    if (this.closed) return this.release()
    let live: Live | null
    try {
      live = await liveUrl(this.api, 'dictation')
    } catch (e) {
      return this.fail(e instanceof VoiceRefused ? e.message : 'Could not start dictation.')
    }
    this.live = live
    if (this.closed) return this.release()
    if (!live) return this.fail(NEEDS_KEY)
    const ws = new WebSocket(live.url)
    this.ws = ws
    ws.onopen = () =>
      this.send({
        setup: {
          model: `models/${liveModel()}`,
          generationConfig: { responseModalities: ['AUDIO'] },
          systemInstruction: { parts: [{ text: INSTRUCTIONS }] },
          inputAudioTranscription: {},
        },
      })
    ws.onmessage = async (m) => {
      const raw = typeof m.data === 'string' ? m.data : await (m.data as Blob).text()
      this.receive(JSON.parse(raw) as ServerMessage)
    }
    ws.onerror = () => this.fail('Could not reach Gemini Live.')
    ws.onclose = (e) => {
      if (this.closed) return
      const why = closedWhy(live, e.reason, e.code)
      if (this.stopping || (e.code === 1000 && !why)) this.finish()
      else this.fail(why ?? `Closed (${e.code}).`)
    }
  }

  private receive(msg: ServerMessage) {
    if (msg.setupComplete) {
      this.ready = true
      this.startMic()
      this.ev.onState('live')
      return
    }
    const t = msg.serverContent?.inputTranscription?.text
    if (t) {
      this.heardAt = Date.now()
      this.text += t
      this.ev.onText(this.text.replace(/\s+/g, ' ').trim())
    }
    if (msg.goAway) this.stop()
  }

  private startMic() {
    if (!this.mic) return
    const ctx = new AudioContext({ sampleRate: IN_RATE })
    void ctx.resume().catch(() => {})
    this.ctx = ctx
    const src = ctx.createMediaStreamSource(this.mic)
    // As a call's: a ScriptProcessor needs no worklet module, which a strict script-src would refuse.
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
      this.ev.onLevel(peak)
      if (!this.ready || this.stopping) return
      this.send({ realtimeInput: { audio: { data: b64(pcm.buffer), mimeType: `audio/pcm;rate=${IN_RATE}` } } })
    }
    src.connect(proc)
    proc.connect(ctx.destination)
  }

  private send(o: unknown) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(o))
  }

  /** Stop listening: the microphone goes off at once, and the last words still in flight have a moment to land. */
  stop() {
    if (this.closed || this.stopping) return
    this.stopping = true
    this.release()
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return this.finish()
    // The audio ends here: what Gemini still holds is transcribed now rather than at its next pause.
    this.send({ realtimeInput: { audioStreamEnd: true } })
    const until = Date.now() + TAIL_MS
    this.heardAt = Date.now()
    const wait = () => {
      if (this.closed) return
      if (Date.now() >= until || Date.now() - this.heardAt >= QUIET_MS) this.finish()
      else setTimeout(wait, 100)
    }
    setTimeout(wait, 100)
  }

  /** Stopped, its last words still to land: a new press starts a new dictation rather than doing nothing. */
  get finishing() {
    return this.stopping && !this.closed
  }

  /** Stop without waiting: the words so far stay where they are. */
  cancel() {
    this.stopping = true
    this.finish()
  }

  private release() {
    this.live?.done()
    this.proc?.disconnect()
    this.proc = null
    this.mic?.getTracks().forEach((t) => t.stop())
    this.mic = null
    void this.ctx?.close()
    this.ctx = null
    this.ev.onLevel(0)
  }

  private finish() {
    if (this.closed) return
    this.closed = true
    this.release()
    this.ws?.close(1000)
    this.ev.onState('ended')
  }

  private fail(why: string) {
    if (this.closed) return
    this.closed = true
    this.release()
    this.ws?.close()
    this.ev.onState('failed', why)
  }
}
