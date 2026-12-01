import { AssistantCore, type AssistantHooks } from './AssistantCore'

/**
 * Assistant mode: talk to Ember, and Claude Code sessions do the work (shared/assistant.ts).
 *
 * The call is WebRTC straight from this page to OpenAI's realtime model — the lowest-latency
 * path there is: audio both ways over one peer connection, events over its data channel.
 * The page never holds the API key, only a two-minute client secret main mints with the
 * session already fixed (main/assistant.ts). Barge-in is the server's: the person's speech
 * cancels the reply in flight and the audio stops.
 *
 * The view is one overlay: an orb that breathes with whoever is talking, both sides of the
 * conversation as it is spoken, a mute, a text box for when talking is not an option, and
 * an end button. One press of the title-bar mic (or `ember assistant`) opens and closes it.
 */

type State = 'off' | 'connecting' | 'listening' | 'thinking' | 'speaking' | 'error'
type Json = Record<string, unknown>

const CALLS_URL = 'https://api.openai.com/v1/realtime/calls'

export class Assistant {
  readonly el: HTMLElement
  private readonly core: AssistantCore
  private state: State = 'off'
  private pc: RTCPeerConnection | null = null
  private dc: RTCDataChannel | null = null
  private mic: MediaStream | null = null
  private audio: HTMLAudioElement | null = null
  private ctx: AudioContext | null = null
  private micLevel: AnalyserNode | null = null
  private outLevel: AnalyserNode | null = null
  private muted = false
  private raf = 0
  private readonly orb: HTMLCanvasElement
  private readonly label: HTMLElement
  private readonly log: HTMLElement
  private readonly noteEl: HTMLElement
  private readonly muteBtn: HTMLButtonElement
  private readonly input: HTMLInputElement
  /** Live lines: a user item or an assistant response, filled in as words arrive. */
  private readonly lines = new Map<string, HTMLElement>()
  /** Function calls of the response in flight are answered together, then one response.create. */
  private toolsRunning = 0
  private level = 0
  /** A response is in flight (created, not yet done). */
  private replying = false
  /** When the voice last made a sound, for settling back to Listening once it has finished. */
  private lastSoundAt = 0
  private phase = 0
  onChange: (on: boolean) => void = () => {}

  constructor(hooks: AssistantHooks) {
    this.core = new AssistantCore({ ...hooks, note: (t) => this.note(t) })
    this.el = document.createElement('div')
    this.el.className = 'ember-assistant'
    this.el.hidden = true
    this.el.innerHTML = `
      <div class="ember-assistant-card" role="dialog" aria-label="Assistant">
        <canvas class="ember-assistant-orb" width="240" height="240"></canvas>
        <div class="ember-assistant-state" aria-live="polite"></div>
        <div class="ember-assistant-note"></div>
        <div class="ember-assistant-log" aria-live="polite"></div>
        <form class="ember-assistant-type">
          <input type="text" placeholder="Or type…" aria-label="Type to the assistant" />
        </form>
        <div class="ember-assistant-controls">
          <button type="button" class="ember-assistant-mute" title="Mute microphone">Mute</button>
          <button type="button" class="ember-assistant-end" title="End (Esc)">End</button>
        </div>
      </div>`
    this.orb = this.el.querySelector('canvas')!
    this.label = this.el.querySelector('.ember-assistant-state')!
    this.noteEl = this.el.querySelector('.ember-assistant-note')!
    this.log = this.el.querySelector('.ember-assistant-log')!
    this.muteBtn = this.el.querySelector('.ember-assistant-mute')!
    this.input = this.el.querySelector('input')!
    this.muteBtn.addEventListener('click', () => this.setMuted(!this.muted))
    this.el.querySelector('.ember-assistant-end')!.addEventListener('click', () => this.stop())
    this.el.querySelector('form')!.addEventListener('submit', (e) => {
      e.preventDefault()
      const text = this.input.value.trim()
      if (!text) return
      this.input.value = ''
      this.typed(text)
    })
    this.el.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        this.stop()
      }
    })
  }

  get on(): boolean {
    return this.state !== 'off'
  }

  /** One press: start, or end the call that is running. */
  toggle(): void {
    if (this.on) this.stop()
    else void this.start()
  }

  async start(): Promise<void> {
    if (this.on) return
    this.el.hidden = false
    this.log.replaceChildren()
    this.lines.clear()
    this.note('')
    this.setState('connecting')
    this.onChange(true)
    this.loop()
    try {
      const status = await window.ember.assistant.keyStatus()
      if (!status.saved) throw new Error('Add an OpenAI API key in Settings → Agent → Assistant first.')
      // The secret and the microphone at once: both are round trips.
      const [token, mic] = await Promise.all([
        window.ember.assistant.token(),
        navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }),
      ])
      this.mic = mic
      if (!token.ok || !token.value) throw new Error(token.error ?? 'could not start a call')
      if (!this.on) return this.teardown()

      const pc = new RTCPeerConnection()
      this.pc = pc
      this.audio = new Audio()
      this.audio.autoplay = true
      pc.ontrack = (e) => {
        const stream = e.streams[0]!
        this.audio!.srcObject = stream
        this.outLevel = this.analyser(stream)
      }
      for (const track of mic.getAudioTracks()) pc.addTrack(track, mic)
      this.micLevel = this.analyser(mic)
      const dc = pc.createDataChannel('oai-events')
      this.dc = dc
      dc.addEventListener('message', (e) => this.event(JSON.parse(String(e.data)) as Json))
      dc.addEventListener('open', () => {
        this.setState('listening')
        // Speak first, briefly, so the person knows it is live.
        this.sendEvent({ type: 'response.create', response: { instructions: 'Greet in at most five words, e.g. "Hi, what do you need?"' } })
      })
      pc.addEventListener('connectionstatechange', () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') this.fail('The call dropped.')
      })
      const offer = await pc.createOffer()
      await pc.setLocalDescription(offer)
      const res = await fetch(CALLS_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token.value}`, 'Content-Type': 'application/sdp' },
        body: offer.sdp ?? '',
      })
      if (!res.ok) throw new Error(`OpenAI refused the call (${res.status}): ${(await res.text()).slice(0, 200)}`)
      await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() })
    } catch (err) {
      this.fail(err instanceof Error ? err.message : String(err))
    }
  }

  stop(): void {
    if (!this.on) return
    this.teardown()
    this.setState('off')
    this.el.hidden = true
    this.onChange(false)
  }

  private teardown(): void {
    try {
      this.dc?.close()
      this.pc?.close()
    } catch {
      /* already closed */
    }
    for (const t of this.mic?.getTracks() ?? []) t.stop()
    if (this.audio) this.audio.srcObject = null
    void this.ctx?.close().catch(() => {})
    this.pc = this.dc = this.mic = this.audio = this.ctx = this.micLevel = this.outLevel = null
    this.toolsRunning = 0
    cancelAnimationFrame(this.raf)
    this.raf = 0
    this.setMuted(false)
  }

  private fail(message: string): void {
    this.teardown()
    this.setState('error')
    this.note(message)
    this.loop()
  }

  private setMuted(on: boolean): void {
    this.muted = on
    for (const t of this.mic?.getAudioTracks() ?? []) t.enabled = !on
    this.muteBtn.textContent = on ? 'Unmute' : 'Mute'
    this.muteBtn.classList.toggle('is-on', on)
    this.el.classList.toggle('is-muted', on)
  }

  private setState(s: State): void {
    this.state = s
    this.el.dataset['state'] = s
    const words: Record<State, string> = {
      off: '',
      connecting: 'Connecting…',
      listening: 'Listening',
      thinking: 'Working…',
      speaking: 'Speaking',
      error: 'Could not connect',
    }
    this.label.textContent = words[s]
  }

  private note(text: string): void {
    this.noteEl.textContent = text
  }

  // ---------------------------------------------------------------- the conversation

  private sendEvent(e: Json): void {
    if (this.dc?.readyState === 'open') this.dc.send(JSON.stringify(e))
  }

  /** The text fallback: a typed turn, answered like a spoken one. */
  private typed(text: string): void {
    if (this.dc?.readyState !== 'open') return
    this.core.userTyped(text)
    this.line(`typed-${Date.now()}`, 'you', text)
    this.sendEvent({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } })
    this.sendEvent({ type: 'response.create' })
  }

  private event(e: Json): void {
    const type = String(e['type'] ?? '')
    switch (type) {
      case 'input_audio_buffer.speech_started':
        this.setState('listening')
        return
      case 'input_audio_buffer.committed':
        this.core.userSpoke(String(e['item_id'] ?? ''))
        this.line(String(e['item_id'] ?? ''), 'you', '…')
        return
      case 'conversation.item.input_audio_transcription.delta': {
        const id = String(e['item_id'] ?? '')
        const el = this.line(id, 'you', '')
        el.textContent = (el.textContent === '…' ? '' : el.textContent ?? '') + String(e['delta'] ?? '')
        return
      }
      case 'conversation.item.input_audio_transcription.completed': {
        const id = String(e['item_id'] ?? '')
        const text = String(e['transcript'] ?? '').trim()
        this.core.userHeard(id, text)
        this.line(id, 'you', '').textContent = text || '(inaudible)'
        return
      }
      case 'response.created':
        this.replying = true
        this.setState('thinking')
        return
      case 'response.output_audio_transcript.delta':
      case 'response.audio_transcript.delta': {
        const el = this.line(`r-${String(e['response_id'] ?? e['item_id'] ?? '')}`, 'ai', '')
        el.textContent = (el.textContent ?? '') + String(e['delta'] ?? '')
        if (this.state !== 'speaking') this.setState('speaking')
        return
      }
      case 'output_audio_buffer.started':
        this.setState('speaking')
        return
      case 'output_audio_buffer.stopped':
      case 'output_audio_buffer.cleared':
        if (!this.toolsRunning) this.setState('listening')
        return
      case 'response.done':
        this.replying = false
        void this.answerTools(e['response'] as Json | undefined)
        return
      case 'error': {
        const err = (e['error'] ?? {}) as Json
        // Cancelling a reply that already ended is the normal price of barge-in, not a fault.
        if (err['code'] === 'response_cancel_not_active') return
        this.note(String(err['message'] ?? 'error'))
        return
      }
    }
  }

  /** Run the response's function calls, hand back every result, then let the model speak. */
  private async answerTools(response: Json | undefined): Promise<void> {
    const output = Array.isArray(response?.['output']) ? (response!['output'] as Json[]) : []
    // A reply the person talked over is dropped whole, calls included.
    const calls = response?.['status'] === 'completed' ? output.filter((o) => o['type'] === 'function_call') : []
    if (!calls.length) {
      // Speaking settles by itself once the audio goes quiet (draw).
      if (this.state === 'thinking') this.setState('listening')
      return
    }
    this.toolsRunning++
    this.setState('thinking')
    try {
      const results = await Promise.all(calls.map((c) => this.core.call(String(c['name'] ?? ''), String(c['arguments'] ?? ''))))
      calls.forEach((c, i) =>
        this.sendEvent({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: String(c['call_id'] ?? ''), output: JSON.stringify(results[i]) } })
      )
      this.sendEvent({ type: 'response.create' })
    } finally {
      this.toolsRunning--
    }
  }

  /** A line of the transcript, made on first use. */
  private line(key: string, who: 'you' | 'ai', text: string): HTMLElement {
    let el = this.lines.get(key)
    if (!el) {
      el = document.createElement('div')
      el.className = `ember-assistant-line is-${who}`
      el.textContent = text
      this.lines.set(key, el)
      this.log.appendChild(el)
      // A short memory on screen: the last few turns.
      while (this.log.childElementCount > 8) {
        const first = this.log.firstElementChild as HTMLElement
        for (const [k, v] of this.lines) if (v === first) this.lines.delete(k)
        first.remove()
      }
    }
    this.log.scrollTop = this.log.scrollHeight
    return el
  }

  // ---------------------------------------------------------------- the orb

  private analyser(stream: MediaStream): AnalyserNode {
    this.ctx ??= new AudioContext()
    const a = this.ctx.createAnalyser()
    a.fftSize = 256
    a.smoothingTimeConstant = 0.6
    this.ctx.createMediaStreamSource(stream).connect(a)
    return a
  }

  private rms(a: AnalyserNode | null): number {
    if (!a) return 0
    const buf = new Uint8Array(a.fftSize)
    a.getByteTimeDomainData(buf)
    let sum = 0
    for (const v of buf) sum += ((v - 128) / 128) ** 2
    return Math.sqrt(sum / buf.length)
  }

  /** Runs only while the overlay is open. */
  private loop(): void {
    if (this.raf) return
    const tick = () => {
      this.raf = 0
      if (this.el.hidden) return
      this.draw()
      this.raf = requestAnimationFrame(tick)
    }
    this.raf = requestAnimationFrame(tick)
  }

  private draw(): void {
    const g = this.orb.getContext('2d')
    if (!g) return
    // What is actually coming out of the speakers decides "speaking": the words arrive
    // ahead of the audio, and the reply is done well before it has been heard.
    const out = this.rms(this.outLevel)
    const now = performance.now()
    if (out > 0.012) this.lastSoundAt = now
    if (this.state === 'speaking' && !this.replying && !this.toolsRunning && now - this.lastSoundAt > 700) this.setState('listening')
    const speaking = this.state === 'speaking' || now - this.lastSoundAt < 250
    const raw = speaking ? out : this.muted ? 0 : this.rms(this.micLevel)
    const target = Math.min(1, raw * 4)
    // Fast attack, slow release: it swells with a word and settles calmly after it.
    this.level += (target - this.level) * (target > this.level ? 0.35 : 0.06)
    this.phase += this.state === 'thinking' ? 0.05 : 0.015
    const css = getComputedStyle(this.el)
    const accent = css.getPropertyValue('--c-accent').trim() || '#ff7a3d'
    const cool = css.getPropertyValue('--c-cyan').trim() || '#2de2e6'
    const w = this.orb.width
    const c = w / 2
    g.clearRect(0, 0, w, w)
    const base = w * 0.26 * (1 + Math.sin(this.phase) * 0.03)
    const r = base * (1 + this.level * 0.45)
    const color = this.state === 'error' ? '#ff6b8a' : speaking ? cool : accent
    // A soft halo, then a body whose edge wobbles a little with the sound.
    const halo = g.createRadialGradient(c, c, r * 0.6, c, c, r * 1.9)
    halo.addColorStop(0, withAlpha(color, 0.35 + this.level * 0.3))
    halo.addColorStop(1, withAlpha(color, 0))
    g.fillStyle = halo
    g.fillRect(0, 0, w, w)
    g.beginPath()
    const n = 64
    for (let i = 0; i <= n; i++) {
      const a = (i / n) * Math.PI * 2
      const wob = 1 + Math.sin(a * 3 + this.phase * 2) * (0.02 + this.level * 0.06) + Math.sin(a * 5 - this.phase * 3) * this.level * 0.04
      const x = c + Math.cos(a) * r * wob
      const y = c + Math.sin(a) * r * wob
      if (i === 0) g.moveTo(x, y)
      else g.lineTo(x, y)
    }
    const body = g.createRadialGradient(c - r * 0.3, c - r * 0.35, r * 0.1, c, c, r)
    body.addColorStop(0, withAlpha('#ffffff', 0.85))
    body.addColorStop(0.35, withAlpha(color, 0.95))
    body.addColorStop(1, withAlpha(color, this.muted ? 0.35 : 0.75))
    g.fillStyle = body
    g.fill()
  }

  /** For probes: drive the tools and the guard without a network. */
  get debugCore(): AssistantCore {
    return this.core
  }
}

/** A CSS colour (hex) at an alpha; anything else is passed through. */
function withAlpha(color: string, a: number): string {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color)
  if (!m) return color
  let hex = m[1]!
  if (hex.length === 3) hex = hex.replace(/./g, (x) => x + x)
  const n = parseInt(hex, 16)
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${Math.max(0, Math.min(1, a)).toFixed(3)})`
}
