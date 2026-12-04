import type { EmberProject, ProjectThread, ThreadState } from '@shared/types'
import { AGENTS, type AgentId } from '@shared/agents'
import type { ActivitySnapshot } from './Activity'

/**
 * Projects, on the renderer's side: which tabs are a project's coordinator and threads,
 * and the four things a coordinator asks of Ember (open a thread, list them, read one,
 * type into one). The records live in main (main/projectHub.ts); the tabs live here.
 *
 * Nothing here draws. A project is shown by the cards that already exist: the coordinator
 * card titled "Coordinator" with the project on its second line, threads indented under
 * it, and a thread's last report said on its card the way "Needs your permission" is.
 */

/** What App lends the desk: tabs, and the ways it already has of typing into them. */
export interface DeskHost {
  /** A new terminal tab in a folder, titled; resolves once its shell is spawned. */
  openTab(cwd: string, title: string): Promise<{ tabId: string; sessionId: string } | null>
  /** Type a command at the tab's shell prompt once the prompt is up. */
  launch(tabId: string, sessionId: string, command: string): Promise<void>
  /** Hand the agent its first message once it is up and idle. */
  brief(tabId: string, sessionId: string, text: string): Promise<void>
  /** Type a message into the agent running in the tab, and submit it. */
  send(tabId: string, text: string): boolean
  /** Its recent messages and actions, oldest first. */
  read(tabId: string, limit: number): string[]
  activity(tabId: string): ActivitySnapshot | null
  exists(tabId: string): boolean
  focus(tabId: string): Promise<void>
  /** Move a tab to sit right after the last of these in the sidebar. */
  placeAfter(tabId: string, siblings: string[]): void
  toast(text: string): void
}

export interface CardProject {
  role: 'coordinator' | 'thread'
  title: string
  folder: string
  need: { kind: 'blocked' | 'done'; text: string } | null
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const STATE_WORDS: Record<ThreadState, string> = {
  working: 'Working',
  blocked: 'Blocked',
  review: 'Ready for review',
  done: 'Done',
}

export class ProjectDesk {
  /** tabId → its project and thread (null: the coordinator). */
  private readonly tabs = new Map<string, { projectId: string; threadId: string | null }>()
  private readonly cache = new Map<string, EmberProject>()

  constructor(private readonly host: DeskHost) {
    window.ember.projects.onChanged((e) => void this.changed(e.projectId, e.threadId, !!e.reported))
    window.ember.projects.onDo((e) => {
      this.answer(e.op, e.projectId, e.args).then(
        (result) => window.ember.cmd.reply(e.reqId, { result }),
        (err: unknown) => window.ember.cmd.reply(e.reqId, { result: '', error: err instanceof Error ? err.message : String(err) }),
      )
    })
  }

  /** The project of a tab, for the palette's project rows. */
  projectOf(tabId: string | null): EmberProject | null {
    const t = tabId ? this.tabs.get(tabId) : undefined
    return t ? (this.cache.get(t.projectId) ?? null) : null
  }

  /** A tab closed: remember the session it ran, and let it go. */
  forget(tabId: string): void {
    if (!this.tabs.delete(tabId)) return
    window.ember.projects.detach(tabId)
  }

  /** What the sidebar card says for a tab of a project, or null for any other tab. */
  card(tabId: string): CardProject | null {
    const t = this.tabs.get(tabId)
    const p = t ? this.cache.get(t.projectId) : undefined
    if (!t || !p) return null
    if (!t.threadId) {
      const waiting = p.threads.filter((x) => x.state === 'blocked' || x.state === 'review').length
      return { role: 'coordinator', title: 'Coordinator', folder: `${p.name}${waiting ? ` · ${waiting} for you` : ''}`, need: null }
    }
    const th = p.threads.find((x) => x.id === t.threadId)
    if (!th) return null
    const live = this.host.activity(tabId)
    // A tab that is visibly busy is working, whatever it said last.
    const need =
      live?.state === 'working' || th.state === 'working'
        ? null
        : th.state === 'blocked'
          ? { kind: 'blocked' as const, text: th.note ? `Blocked: ${th.note}` : 'Blocked on you' }
          : { kind: 'done' as const, text: STATE_WORDS[th.state] }
    return { role: 'thread', title: th.title, folder: th.branch ?? p.name, need }
  }

  /** `ember project [dir]`: open the folder as a project, its coordinator on screen. */
  async open(folder: string): Promise<string> {
    if (!folder) throw new Error('which folder? run it in one, or name it: ember project C:\\work\\app')
    const p = await window.ember.projects.open(folder)
    this.cache.set(p.id, p)
    const have = this.tabOf(p.id, null)
    if (have) {
      await this.host.focus(have)
      return `${p.name}: the coordinator is here`
    }
    const tab = await this.host.openTab(p.folder, 'Coordinator')
    if (!tab) throw new Error('could not open a tab')
    this.join(tab.tabId, p.id, null)
    const resume = p.coordinator.sessionId && UUID.test(p.coordinator.sessionId) ? ` --resume ${p.coordinator.sessionId}` : ''
    await this.host.launch(tab.tabId, tab.sessionId, `claude${resume}`)
    return resume ? `${p.name}: picking up where you left off` : `${p.name} is a project now. Tell the coordinator what you want done.`
  }

  /** A new thread of the project, in its own tab under the coordinator. */
  async startThread(projectId: string, title: string, brief: string, agent = 'claude'): Promise<ProjectThread> {
    const id = (agent in AGENTS ? agent : 'claude') as AgentId
    const t = await window.ember.projects.createThread(projectId, title.trim() || brief.slice(0, 40), brief, id)
    await this.refresh(projectId)
    await this.openThread(projectId, t, brief)
    return t
  }

  /** Bring a thread's tab up: the tab it has, or a new one resuming its session. */
  private async openThread(projectId: string, t: ProjectThread, brief?: string): Promise<string> {
    const have = this.tabOf(projectId, t.id)
    if (have) return have
    const tab = await this.host.openTab(t.folder, t.title)
    if (!tab) throw new Error('could not open a tab')
    this.join(tab.tabId, projectId, t.id)
    this.host.placeAfter(tab.tabId, this.tabsOf(projectId, tab.tabId))
    const spec = AGENTS[(t.agent in AGENTS ? t.agent : 'claude') as AgentId]
    const resume = t.agent === 'claude' && t.sessionId && UUID.test(t.sessionId)
    const command = resume ? `claude --resume ${t.sessionId}` : [spec.bin, ...(spec.unattended ?? [])].join(' ')
    await this.host.launch(tab.tabId, tab.sessionId, command)
    // A fresh session needs its brief; a resumed one already has it, and gets only a new message.
    const text = resume ? brief : (brief ?? `Pick this thread up again. Your brief was: ${t.brief}${t.note ? ` Where it stood: ${t.note}` : ''}`)
    if (text) void this.host.brief(tab.tabId, tab.sessionId, text)
    return tab.tabId
  }

  /** Open a thread from the palette and look at it. */
  async show(projectId: string, threadId: string): Promise<void> {
    const p = await this.refresh(projectId)
    const t = p?.threads.find((x) => x.id === threadId)
    if (!t) return
    const tab = await this.openThread(projectId, t)
    await this.host.focus(tab)
  }

  async setState(projectId: string, threadId: string, state: ThreadState): Promise<void> {
    await window.ember.projects.setState(projectId, threadId, state)
    await this.refresh(projectId)
  }

  async memoryNote(projectId: string): Promise<string> {
    return window.ember.projects.memoryNote(projectId)
  }

  /** A coordinator's tool call, answered in words the model reads. */
  private async answer(op: string, projectId: string, args: Record<string, unknown>): Promise<string> {
    const p = await this.refresh(projectId)
    if (!p) throw new Error('the project is gone')
    const str = (k: string) => String(args[k] ?? '').trim()
    const find = (): ProjectThread => {
      const q = str('thread').toLowerCase()
      const t = p.threads.find((x) => x.id === q) ?? p.threads.find((x) => x.title.toLowerCase() === q) ?? p.threads.find((x) => x.title.toLowerCase().includes(q) || x.id.includes(q))
      if (!t) throw new Error(`no thread "${str('thread')}". Threads: ${p.threads.map((x) => x.title).join(', ') || 'none yet'}`)
      return t
    }
    switch (op) {
      case 'start_thread': {
        if (!str('brief')) throw new Error('brief is required')
        const t = await this.startThread(p.id, str('title'), str('brief'), str('agent') || 'claude')
        return `Started thread "${t.title}"${t.branch ? ` on branch ${t.branch}` : ''}. It is briefed and working; it will report back here.`
      }
      case 'threads':
        return this.threadsText(p)
      case 'message_thread': {
        const t = find()
        if (!str('text')) throw new Error('text is required')
        const open = this.tabOf(p.id, t.id)
        if (open && this.host.send(open, str('text'))) return `Sent to "${t.title}".`
        await this.openThread(p.id, t, str('text'))
        return `"${t.title}" was closed; it is open again and has the message.`
      }
      case 'read_thread': {
        const t = find()
        const tab = this.tabOf(p.id, t.id)
        const lines = tab ? this.host.read(tab, 30) : []
        const head = `"${t.title}" · ${STATE_WORDS[t.state]}${t.note ? ` · ${t.note}` : ''}${t.branch ? ` · ${t.branch}` : ''}`
        return lines.length ? `${head}\n\n${lines.join('\n')}` : `${head}\n\n(its tab is closed; message_thread opens it again)`
      }
      case 'close_thread': {
        const t = find()
        await this.setState(p.id, t.id, 'done')
        return `"${t.title}" is done.`
      }
      default:
        throw new Error(`unknown project op "${op}"`)
    }
  }

  private threadsText(p: EmberProject): string {
    if (!p.threads.length) return 'No threads yet.'
    const order: ThreadState[] = ['blocked', 'review', 'working', 'done']
    return order
      .flatMap((st) => p.threads.filter((t) => t.state === st))
      .map((t) => {
        const tab = this.tabOf(p.id, t.id)
        const live = tab ? this.host.activity(tab) : null
        const busy = live?.state === 'working' ? ' (busy now)' : ''
        return `- ${t.title} [${STATE_WORDS[t.state]}${busy}]${t.note ? `: ${t.note}` : ''}${t.branch ? ` (${t.branch})` : ''}${tab ? '' : ' · tab closed'}`
      })
      .join('\n')
  }

  /** A thread reported: refresh its card, and tell the coordinator in a line. */
  private async changed(projectId: string, threadId: string | undefined, reported: boolean): Promise<void> {
    const p = await this.refresh(projectId)
    const t = p?.threads.find((x) => x.id === threadId)
    if (!p || !t || !reported || t.state === 'working') return
    const line = `[thread "${t.title}" · ${STATE_WORDS[t.state].toLowerCase()}] ${t.note}`.trim()
    const coord = this.tabOf(p.id, null)
    if (coord && this.host.send(coord, line)) return
    this.host.toast(`${p.name} · ${t.title}: ${STATE_WORDS[t.state]}`)
  }

  private async refresh(projectId: string): Promise<EmberProject | null> {
    const p = await window.ember.projects.get(projectId)
    if (p) this.cache.set(p.id, p)
    return p
  }

  private join(tabId: string, projectId: string, threadId: string | null): void {
    this.tabs.set(tabId, { projectId, threadId })
    window.ember.projects.attach(tabId, projectId, threadId)
  }

  private tabOf(projectId: string, threadId: string | null): string | null {
    for (const [tab, t] of this.tabs) {
      if (t.projectId !== projectId || t.threadId !== threadId) continue
      if (this.host.exists(tab)) return tab
      this.forget(tab)
    }
    return null
  }

  /** The project's other open tabs, so a new thread sits with its siblings. */
  private tabsOf(projectId: string, except: string): string[] {
    return [...this.tabs].filter(([tab, t]) => t.projectId === projectId && tab !== except && this.host.exists(tab)).map(([tab]) => tab)
  }
}
