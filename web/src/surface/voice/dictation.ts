// Dictation (design 035): the microphone goes to Gemini Live for its transcription only, and the words go into
// the box as they come. The model is never asked to answer: its own turn detection is off, so it hears one long
// turn that ends only when the session closes, and nothing it might say is played. Spike: the same key in this
// browser as a call's.
import { b64, IN_RATE, liveModel, URL_BASE } from './live'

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

// After Stop, how long the last words have to arrive.
const TAIL_MS = 1200

const INSTRUCTIONS =
  'You are a dictation transcriber. Never reply, never speak, and never add anything. Only listen.'

interface ServerMessage {
  setupComplete?: object
  serverContent?: { inputTranscription?: { text?: string } }
  goAway?: object
}

export class Dictation {
  private ws: WebSocket | null = null
  private mic: MediaStream | null = null
  private ctx: AudioContext | null = null
  private proc: ScriptProcessorNode | null = null
  private ready = false
  private closed = false
  private stopping = false
  private text = ''

  constructor(
    private key: string,
    private ev: DictationEvents,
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
    const ws = new WebSocket(`${URL_BASE}?key=${encodeURIComponent(this.key)}`)
    this.ws = ws
    ws.onopen = () =>
      this.send({
        setup: {
          model: `models/${liveModel()}`,
          generationConfig: { responseModalities: ['AUDIO'] },
          systemInstruction: { parts: [{ text: INSTRUCTIONS }] },
          realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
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
      if (this.stopping || e.code === 1000) this.finish()
      else this.fail(e.reason || `Closed (${e.code}).`)
    }
  }

  private receive(msg: ServerMessage) {
    if (msg.setupComplete) {
      this.ready = true
      this.send({ realtimeInput: { activityStart: {} } })
      this.startMic()
      this.ev.onState('live')
      return
    }
    const t = msg.serverContent?.inputTranscription?.text
    if (t) {
      this.text += t
      this.ev.onText(this.text.replace(/\s+/g, ' ').trim())
    }
    if (msg.goAway) this.stop()
  }

  private startMic() {
    if (!this.mic) return
    const ctx = new AudioContext({ sampleRate: IN_RATE })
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
    this.send({ realtimeInput: { activityEnd: {} } })
    setTimeout(() => this.finish(), TAIL_MS)
  }

  /** Stop without waiting: the words so far stay where they are. */
  cancel() {
    this.stopping = true
    this.finish()
  }

  private release() {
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
