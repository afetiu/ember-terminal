import { isSpokenYes, looksRisky } from '@shared/assistant'

/**
 * Assistant mode's tools, and the rule that nothing destructive goes out without a yes.
 *
 * No DOM and no network here, so a probe can drive it with plain function calls. The
 * confirmation rule is enforced in code rather than left to the model's instructions: a
 * held message is sent only after the person has said something *after* it was held, and
 * what they said transcribes as a clear yes. The model calling confirm_pending in the same
 * breath it asked, or on a "no", gets a refusal back.
 */

export interface AssistantSession {
  id: string
  title: string
  folder: string
  /** Claude Code is running in it (a terminal tab running `claude`, or a canvas tab). */
  claude: boolean
  working: boolean
  active: boolean
  last: string
}

export interface AssistantHooks {
  sessions(): AssistantSession[]
  /** Recent activity of a tab, as plain lines, newest last. */
  read(id: string, limit: number): string[]
  /** Type a message into a tab's Claude Code prompt and press Enter. */
  send(id: string, text: string): boolean
  /** Open a new tab running Claude Code, briefed; resolves to the new tab's id. */
  start(brief: string, folder: string, title: string): Promise<string>
  /** Something happened worth showing under the orb. */
  note?(text: string): void
}

interface Held {
  id: string
  kind: 'send' | 'start'
  /** The number of user turns there had been when it was held. */
  seq: number
  at: number
  session?: string
  title?: string
  text: string
  folder?: string
}

type Json = Record<string, unknown>

const HOLD_MS = 3 * 60_000

export class AssistantCore {
  /** User turns, in order: voice items (by item id) and typed messages. */
  private readonly turns: Array<{ key: string; text: string | null }> = []
  private readonly held = new Map<string, Held>()
  private nextId = 1

  constructor(private readonly hooks: AssistantHooks) {}

  // ---------------------------------------------------------------- user turns

  /** A spoken turn was committed; its words may arrive later. */
  userSpoke(itemId: string): void {
    if (!this.turns.some((t) => t.key === itemId)) this.turns.push({ key: itemId, text: null })
  }

  /** The words of a spoken turn. */
  userHeard(itemId: string, text: string): void {
    const t = this.turns.find((x) => x.key === itemId)
    if (t) t.text = text
    else this.turns.push({ key: itemId, text })
  }

  /** A typed turn (the text fallback). */
  userTyped(text: string): void {
    this.turns.push({ key: `typed-${this.turns.length}`, text })
  }

  // ---------------------------------------------------------------- tools

  async call(name: string, rawArgs: string): Promise<Json> {
    let args: Json = {}
    try {
      args = rawArgs ? (JSON.parse(rawArgs) as Json) : {}
    } catch {
      return { error: 'arguments were not valid JSON' }
    }
    try {
      switch (name) {
        case 'list_sessions':
          return this.list()
        case 'read_session':
          return this.read(String(args['session'] ?? ''), Number(args['limit'] ?? 30))
        case 'send_to_session':
          return this.send(String(args['session'] ?? ''), String(args['message'] ?? ''), args['destructive'] === true)
        case 'start_session':
          return await this.start(String(args['brief'] ?? ''), String(args['folder'] ?? ''), String(args['title'] ?? ''), args['destructive'] === true)
        case 'confirm_pending':
          return await this.confirm(String(args['id'] ?? ''))
        case 'cancel_pending':
          return this.cancel(String(args['id'] ?? ''))
        default:
          return { error: `no tool called ${name}` }
      }
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) }
    }
  }

  private list(): Json {
    const sessions = this.hooks.sessions().map((s) => ({
      id: s.id,
      title: s.title,
      folder: s.folder,
      claude_code: s.claude,
      working: s.working,
      current_tab: s.active,
      last: s.last.slice(0, 200),
    }))
    return { sessions, count: sessions.length }
  }

  /** A session from what the model called it: its id, or its title, or part of it. */
  private resolve(name: string): AssistantSession | { error: string } {
    const all = this.hooks.sessions()
    const q = name.trim().toLowerCase()
    if (!q) return { error: 'which session? Call list_sessions.' }
    const byId = all.find((s) => s.id === name.trim())
    if (byId) return byId
    const exact = all.filter((s) => s.title.toLowerCase() === q)
    if (exact.length === 1) return exact[0]!
    const part = all.filter((s) => s.title.toLowerCase().includes(q) || (s.folder && s.folder.toLowerCase().split(/[\\/]/).pop() === q))
    if (part.length === 1) return part[0]!
    if (part.length > 1) return { error: `several sessions match "${name}": ${part.map((s) => s.title).join(', ')}. Ask which one.` }
    return { error: `no session called "${name}". Open sessions: ${all.map((s) => s.title).join(', ') || 'none'}` }
  }

  private read(name: string, limit: number): Json {
    const s = this.resolve(name)
    if ('error' in s) return s
    const n = Number.isFinite(limit) ? Math.min(Math.max(Math.round(limit), 1), 120) : 30
    const lines = this.hooks.read(s.id, n)
    // Bounded: a long read is a slow, expensive turn for the voice model.
    let text = lines.join('\n')
    if (text.length > 6000) text = `…${text.slice(-6000)}`
    this.hooks.note?.(`Read ${s.title}`)
    return { session: s.title, working: s.working, claude_code: s.claude, activity: text || '(nothing yet)' }
  }

  private send(name: string, message: string, destructive: boolean): Json {
    const s = this.resolve(name)
    if ('error' in s) return s
    const text = clean(message)
    if (!text) return { error: 'empty message' }
    // Claude Code is the worker. A plain shell would run the words as a command.
    if (!s.claude) return { error: `${s.title} is not running Claude Code, so nothing was sent. Start a session instead.` }
    if (destructive || looksRisky(text)) return this.hold({ kind: 'send', session: s.id, title: s.title, text })
    if (!this.hooks.send(s.id, text)) return { error: `${s.title} could not take input` }
    this.hooks.note?.(`Sent to ${s.title}`)
    return { status: 'sent', session: s.title }
  }

  private async start(brief: string, folder: string, title: string, destructive: boolean): Promise<Json> {
    const text = clean(brief)
    if (!text) return { error: 'empty brief' }
    if (destructive || looksRisky(text)) return this.hold({ kind: 'start', text, folder, title })
    return this.startNow(text, folder, title)
  }

  private async startNow(text: string, folder: string, title: string): Promise<Json> {
    const name = (title || text.split(/\s+/).slice(0, 5).join(' ')).slice(0, 40)
    const id = await this.hooks.start(text, folder, name)
    if (!id) return { error: 'the new tab did not open' }
    this.hooks.note?.(`Started ${name}`)
    return { status: 'started', session: name, note: 'Claude Code is starting; the brief goes in once it is up.' }
  }

  private hold(h: Omit<Held, 'id' | 'seq' | 'at'>): Json {
    const id = `c${this.nextId++}`
    this.held.set(id, { ...h, id, seq: this.turns.length, at: Date.now() })
    this.hooks.note?.(`Waiting for your yes: ${h.text.slice(0, 80)}`)
    return {
      status: 'awaiting_confirmation',
      id,
      what: h.kind === 'start' ? `start a new Claude Code session with: ${h.text}` : `send to ${h.title}: ${h.text}`,
      instruction: 'Say what will be sent and ask the person to confirm out loud. Call confirm_pending only after they say yes.',
    }
  }

  private async confirm(id: string): Promise<Json> {
    const h = this.held.get(id)
    if (!h) return { error: `nothing is waiting under ${id}` }
    if (Date.now() - h.at > HOLD_MS) {
      this.held.delete(id)
      return { error: 'that request expired; ask again if it is still wanted' }
    }
    const after = this.turns.slice(h.seq)
    if (!after.length) return { status: 'refused', reason: 'The person has not answered yet. Ask them out loud and wait for their answer.' }
    // The answer's words can land a moment after the turn itself.
    const last = after[after.length - 1]!
    for (let i = 0; i < 40 && last.text === null; i++) await sleep(100)
    if (last.text === null) return { status: 'refused', reason: 'Could not hear the answer. Ask again.' }
    if (!isSpokenYes(last.text)) return { status: 'refused', reason: `Their answer was not a clear yes ("${last.text.slice(0, 80)}"). Nothing was sent.` }
    this.held.delete(id)
    if (h.kind === 'start') return this.startNow(h.text, h.folder ?? '', h.title ?? '')
    const s = this.hooks.sessions().find((x) => x.id === h.session)
    if (!s) return { error: 'that session has closed; nothing was sent' }
    if (!this.hooks.send(s.id, h.text)) return { error: `${s.title} could not take input` }
    this.hooks.note?.(`Sent to ${s.title} (confirmed)`)
    return { status: 'sent', session: s.title }
  }

  private cancel(id: string): Json {
    const had = this.held.delete(id)
    if (had) this.hooks.note?.('Cancelled')
    return { status: had ? 'cancelled' : 'nothing to cancel' }
  }

  /** For probes. */
  debug(): Json {
    return { turns: this.turns.length, held: [...this.held.values()] }
  }
}

/** One line, no control characters: a byte below space is a keystroke to a terminal. */
function clean(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\s*\r?\n\s*/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim()
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}
