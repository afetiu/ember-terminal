import type { ClaudeStatus, EmberConfig, GitStatus } from '@shared/types'
import { Group } from '../core/Group'
import { loadFont } from '../core/fonts'
import { Session } from '../core/Session'
import { Spring } from '../motion/spring'
import { ticker } from '../motion/ticker'
import { FocusRing } from './FocusRing'
import { Palette, type Command } from './Palette'
import { helpText, matchCli, type CommandSpec } from './Commands'
import { Search } from './Search'
import { Settings, SETTINGS_TABS, type SettingsTab } from './Settings'
import { Cheatsheet } from './Cheatsheet'
import { Sidebar, type CardModel, type Place } from './Sidebar'
import { Remote } from './Remote'
import { PhoneHost } from '../phone/PhoneHost'
import { Assistant } from '../assistant/Assistant'
import { PHONE_LINK } from '../phone/flag'
import { FirstRun } from './FirstRun'
import { PairSheet } from './PairSheet'
import { SlackInbox, SlackSheet } from './Slack'
// @ts-expect-error - plain ES shared verbatim with the phone bundle
import { parseAccountUrl } from '../../../../resources/relay/protocol.js'
import type { PanelHooks } from './Panel'
import { Vitals } from './Vitals'
import { TitleBar } from './TitleBar'
import { quality } from '../motion/quality'
import { sound } from '../motion/sound'
import { drawMascot } from './Mascot'
import { AGENTS, agentSpec, type AgentId } from '@shared/agents'
import { LOOKS, LOOK_INFO, findLook, type Look } from '@shared/looks'
import { snowfallGround, terrariumGround, tideGround } from './grounds'
import type { ActivityState, AttentionKind } from '../core/Activity'
import { LoomView } from '../canvas/LoomView'
import { ProjectDesk } from '../core/Projects'

/**
 * Owns the session groups, the sidebar, and the switch transition.
 *
 * Motion is spring-driven from the shared ticker rather than CSS transitions. A
 * duration-and-curve transition always plays the same scripted arc; a spring carries
 * velocity, so flicking through sessions feels like moving weight instead of
 * replaying an animation, and the slight under-damping is what reads as "bubbly".
 */
export class App {
  /** How often session state is recomputed. Fast enough to feel live, cheap enough to ignore. */
  private static readonly ACTIVITY_HZ = 5
  /** Matches GIT_TTL_MS in main/project.ts — asking faster only re-reads its cache. */
  private static readonly GIT_POLL_MS = 4000
  /** Minimum gap between attention chimes for the same session. */
  private static readonly ATTENTION_COOLDOWN_MS = 60_000

  private readonly root: HTMLElement
  private readonly stack: HTMLElement
  private readonly fx: HTMLElement
  private readonly sidebar: Sidebar
  private readonly vitals: Vitals
  private readonly titleBar: TitleBar
  private readonly remote: Remote
  private phone: PhoneHost | null = null
  /** Assistant mode: a voice call about the sessions on this desk (assistant/Assistant.ts). */
  private readonly assistant: Assistant
  /** Projects: a coordinator tab and its threads (core/Projects.ts). */
  private readonly desk: ProjectDesk
  /** The first run, in the empty desk, until setup is done. */
  private firstRun: FirstRun | null = null
  private readonly pairSheet: PairSheet
  private readonly slackSheet: SlackSheet
  private readonly slackInbox: SlackInbox
  private readonly palette: Palette
  private readonly search: Search
  private readonly focusRing: FocusRing
  private readonly settings: Settings
  private readonly cheatsheet: Cheatsheet
  private readonly groups: Group[] = []
  private activeId: string | null = null
  private activityTimer: number | null = null

  private paneUnsub: (() => void) | null = null
  /** When the motion loop started and last ran a frame; the watchdog reads both. */
  private motionStartedAt = 0
  private lastMotionAt = 0
  /** The left column's width at rest. Layout is set from it once per change, never per frame. */
  private columnW = 0
  /**
   * The slide that follows a column change. Layout jumps to its final state in one frame;
   * these springs carry the sidebar and the stage from where they were to where they now
   * are, as transforms the compositor animates without any further layout. See setColumn.
   */
  private readonly shifts = {
    sidebar: new Spring(0, { stiffness: 460, damping: 1.0, epsilon: 0.3 }),
    stack: new Spring(0, { stiffness: 460, damping: 1.0, epsilon: 0.3 }),
  }
  /**
   * The sidebar's own width during a column change. The grid track jumps to its final
   * width in one frame so the stage lays out once; the sidebar element then animates its
   * width from old to new on top of that track — overflowing it or leaving it short for
   * a few frames, always in step with the stage sliding beside it. Only the sidebar's own
   * subtree lays out per frame, which is a few cards.
   */
  private readonly sidebarWidth = new Spring(0, { stiffness: 460, damping: 1.0, epsilon: 0.3 })
  private shifting = false
  private readonly ambient = new Spring(0, { stiffness: 90, damping: 1, epsilon: 0.002 })

  /**
   * A whole tab built ahead of time, so opening one is an adoption rather than a build.
   *
   * The first version prepared a spare *terminal* and moved its element into a new tab's
   * slot. Profiled, that still cost a 130ms frame — none of it in our code. Reparenting
   * a canvas that carries a WebGL context makes Chromium rebuild the compositor layer and
   * the GPU resources behind a 2300x1400 surface. So nothing is moved any more: the spare
   * is a complete Group, already in the stack and already composited (invisible, since it
   * is not in `groups`), with its terminal prepared inside it. newGroup adopts it in place
   * and only the shell is left to spawn.
   */
  private spare: { group: Group; session: Session } | null = null
  /** When a key was last pressed anywhere in the window; the spare is built only in quiet. */
  private lastInputAt = 0
  /** What the stack shows with no tab in it: a way back in, rather than the window closing. */
  private readonly emptyEl: HTMLElement
  /** Send typed input to every pane in the active group. */
  private broadcasting = false
  /** Whether off-screen tabs leave layout (see applyPaneStyles). Probe-switchable for A/B. */
  private parking = true
  private readonly shellHistory: string[] = []
  /** Built-in palettes, fetched once — the list is static for the life of the process. */
  private notifiedGroups = new Map<string, number>()
  /** The attention kind each tab last chimed for: one chime per episode. */
  private readonly chimedFor = new Map<string, string>()
  /** Said once per run, not once per config reload. */
  /** cwd -> git status, refreshed on the activity tick. */
  private readonly gitByCwd = new Map<string, GitStatus | null>()
  /** What each tab's Claude session last said through its status line, by tab id. */
  private readonly claudeByTab = new Map<string, ClaudeStatus>()
  /** Open items on the todo list, for the sidebar's Todo button. */
  private todoOpen = 0
  /**
   * The session tab you were last in before going to a place (todo, notes). The shortcut that took you there takes you back to it.
   */
  private lastSessionId: string | null = null
  /** What each tab's Claude session last said and is doing, from its transcript, by tab id. */
  private lastGitAt = 0
  private gitPending = new Set<string>()

  constructor(private config: EmberConfig) {
    this.root = document.createElement('div')
    this.root.className = 'ember-root'
    this.root.appendChild(App.ground())

    this.columnW = config.window.sidebarWidth
    // Side by side starts with the sidebar folded to its rail (see setAgentLayout).
    if (config.agentLayout === 'side') {
      document.body.classList.add('sidebar-mini')
      this.unfoldOnStack = true
      this.columnW = App.MINI_SIDEBAR_PX
    }

    this.titleBar = new TitleBar(
      () => this.toggleSidebar(),
      () => this.assistant.toggle(),
    )
    this.sidebar = new Sidebar({
      onSelect: (id) => void this.activate(id),
      onClose: (id) => this.closeGroup(id),
      // + is a terminal: run an agent in it (`claude`) and the tab becomes its canvas.
      onNew: () => void this.newGroup(),
      onRename: (id, title) => this.renameGroup(id, title),
      onReorder: (ids) => this.reorderGroups(ids),
      onPlace: (place) => void this.goPlace(place),
    })

    // The vitals line, pinned at the very bottom of the sidebar.
    this.vitals = new Vitals()
    this.sidebar.el.append(this.vitals.el)

    this.stack = document.createElement('main')
    this.stack.className = 'ember-stack'

    // Static CRT-ish layers (scanlines, vignette) plus one reactive glow. This is an
    // overlay, not true bloom: xterm's WebGL context has no preserveDrawingBuffer, so
    // its framebuffer cannot be read back and post-processed without patching xterm.
    this.fx = document.createElement('div')
    this.fx.className = 'ember-fx'
    this.stack.appendChild(this.fx)

    this.search = new Search({
      next: (q) => this.activeGroup?.focused?.findNext(q) ?? false,
      previous: (q) => this.activeGroup?.focused?.findPrevious(q) ?? false,
      clear: () => this.activeGroup?.focused?.clearSearch(),
      onClose: () => this.activeGroup?.focused?.focus(),
    })
    this.stack.appendChild(this.search.el)

    // Closing the last tab used to close the window. A cleared desk is a state now, not
    // an exit: the stack shows this until the next session, and the sidebar keeps its
    // header, so "+" and every shortcut still work.
    this.emptyEl = document.createElement('div')
    this.emptyEl.className = 'ember-empty'
    this.emptyEl.hidden = true
    const emptyTitle = document.createElement('h2')
    emptyTitle.textContent = 'No sessions'
    const emptyNew = document.createElement('button')
    emptyNew.className = 'ember-empty-new'
    emptyNew.textContent = 'New session'
    emptyNew.addEventListener('click', () => void this.newGroup())
    const emptyHint = document.createElement('p')
    emptyHint.innerHTML =
      '<kbd>Ctrl+Shift+T</kbd> new session &nbsp;·&nbsp; <kbd>Ctrl+K</kbd> palette &nbsp;·&nbsp; <kbd>Ctrl+Shift+D</kbd> todo'
    this.emptyEl.append(emptyTitle, emptyNew, emptyHint)
    this.stack.appendChild(this.emptyEl)

    this.focusRing = new FocusRing(this.stack)

    // Settings edit the file, not the running app: the existing watcher applies it,
    // so the panel is exactly as powerful as hand-editing and cannot drift from it.
    this.settings = new Settings(
      (next) => window.ember.saveConfig(next),
      (command, title) => void this.runInNewTab(command, title),
    )
    this.cheatsheet = new Cheatsheet()

    // The phone: the account link it talks over, and the tabs it drives (PhoneHost).
    this.remote = new Remote({
      onPanelAct: (tabId, text, submit) => {
        // Routed to the tab whose panel the phone was sent, which Remote checked the act
        // against — the same place the desk's own panel buttons land.
        const group = this.groups.find((g) => g.id === tabId)
        if (group) this.actToSession(group, text, submit)
      },
      onPhone: (m, from) => this.phone?.handle(m, from) ?? false,
      onChange: () => {
        this.pairSheet.tick()
      },
    })

    this.phone = new PhoneHost({
      send: (to, msg) => this.remote.sendTo(to, msg),
      tabs: () =>
        this.groups.map((g) => ({
          id: g.id,
          title: g.displayTitle,
          cwd: g.focused?.cwd ?? '',
          working: g.loom?.busy ?? false,
          loom: !!g.loom,
          active: g.id === this.activeId,
        })),
      deskName: () => this.remote.account?.deviceName ?? 'Ember',
      type: (tabId, text, submit) => {
        const g = this.groups.find((x) => x.id === tabId)
        if (g) this.sendToSession(g, text, submit)
      },
      act: (tabId, text, submit) => {
        const g = this.groups.find((x) => x.id === tabId)
        if (g) this.actToSession(g, text, submit)
      },
      keys: (tabId, data) => {
        const s = this.groups.find((x) => x.id === tabId)?.focused
        if (s) window.ember.write(s.id, data)
      },
    })

    this.pairSheet = new PairSheet({
      onCreate: async () => {
        const fresh = await window.ember.remote.create()
        await this.remote.start(fresh)
        return fresh
      },
      onJoin: async (_relay, code) => {
        const parsed = parseAccountUrl(code)
        if (!parsed) return null
        const joined = await window.ember.remote.join(parsed.relay, parsed.key)
        await this.remote.start(joined)
        return joined
      },
      onRename: async (name) => {
        const next = await window.ember.remote.rename(name)
        // Reconnected because the name is announced on connect — the roster the other
        // devices hold is otherwise the old one until this machine next drops.
        if (next) await this.remote.start(next)
      },
      onLeave: async () => {
        await window.ember.remote.leave()
        await this.remote.start(null)
      },
      onRead: () => window.ember.remote.account(),
      status: () => ({
        joined: this.remote.joined,
        linked: this.remote.state === 'online',
        devices: this.remote.devices,
      }),
    })
    this.root.appendChild(this.pairSheet.el)
    this.assistant = new Assistant({
      sessions: () =>
        this.groups
          .map((g) => {
            const evs = this.phone?.recent(g.id, 12) ?? []
            const said = [...evs].reverse().find((e) => e.k === 'say' && e.text)
            return {
              id: g.id,
              title: g.customTitle || g.loom?.claudeCard?.title || g.displayTitle,
              folder: g.focused?.cwd || g.focused?.initialCwd || '',
              // Claude Code specifically: another agent's prompt is not the worker this mode drives.
              claude: g.loom?.host.onAgent === 'claude' || g.focused?.activity.current.agent === 'claude',
              working: g.loom?.busy ?? false,
              active: g.id === this.activeId,
              last: said && 'text' in said ? said.text : '',
            }
          }),
      read: (id, limit) => this.tabLines(id, limit),
      send: (id, text) => {
        const g = this.groups.find((x) => x.id === id)
        if (!g?.focused) return false
        if (this.probeSends) {
          this.probeSends.push({ tab: g.id, text, submit: true })
          return true
        }
        if (g.loom) g.loom.type(text, true)
        else this.typeTask(g.focused.id, text)
        return true
      },
      // Claude Code is the worker, whatever the default agent is.
      start: (brief, folder, title) => this.startSession(brief, folder || this.activeGroup?.focused?.cwd || '', title, 'claude'),
    })
    this.assistant.onChange = (on) => this.titleBar.setAssistant(on)
    this.desk = new ProjectDesk({
      openTab: async (cwd, title) => {
        const group = await this.newGroup(undefined, cwd)
        group.customTitle = title.slice(0, 40)
        const session = group.focused
        this.syncTabs()
        return session ? { tabId: group.id, sessionId: session.id } : null
      },
      launch: async (tabId, sessionId, command) => {
        const session = this.groups.find((g) => g.id === tabId)?.panes.find((p) => p.id === sessionId)
        if (session) await this.typeCommand(session, command)
      },
      brief: (tabId, sessionId, text) => this.briefWhenOnScreen(tabId, sessionId, text),
      send: (tabId, text) => {
        const g = this.groups.find((x) => x.id === tabId)
        if (!g?.focused) return false
        if (g.loom) g.loom.type(text, true)
        else this.typeTask(g.focused.id, text)
        return true
      },
      read: (tabId, limit) => this.tabLines(tabId, limit),
      activity: (tabId) => this.groups.find((g) => g.id === tabId)?.focused?.activity.current ?? null,
      exists: (tabId) => this.groups.some((g) => g.id === tabId),
      focus: (tabId) => this.activate(tabId, true),
      placeAfter: (tabId, siblings) => {
        const me = this.groups.find((g) => g.id === tabId)
        const at = Math.max(-1, ...siblings.map((id) => this.indexOf(id)))
        if (!me || at < 0) return
        const rest = this.groups.filter((g) => g !== me)
        const anchor = this.groups[at]!
        rest.splice(rest.indexOf(anchor) + 1, 0, me)
        this.groups.length = 0
        this.groups.push(...rest)
        this.syncTabs()
      },
      toast: (text) => this.flashToast(text),
    })
    this.root.appendChild(this.assistant.el)
    // Slack: your DMs and mentions as cards, each one click from a session (ui/Slack.ts).
    this.slackSheet = new SlackSheet()
    this.slackInbox = new SlackInbox({
      sessions: () =>
        this.groups
          .filter((g) => g.loom && !g.isSplit)
          .map((g) => {
            const cc = g.loom!.claudeCard
            const story = g.loom!.storyNow
            return {
              tabId: g.id,
              title: g.customTitle || cc?.title || g.displayTitle,
              folder: g.focused?.cwd || g.focused?.initialCwd || '',
              goal: story.goal,
              header: story.header,
            }
          }),
      send: (tabId, text) => {
        const g = this.groups.find((x) => x.id === tabId)
        if (!g?.focused) return false
        if (g.loom) g.loom.type(text, true)
        else this.typeTask(g.focused.id, text)
        return true
      },
      newSession: (brief, folder, title) => this.startSession(brief, folder || this.activeGroup?.focused?.cwd || '', title),
      addTodo: async (text) => {
        const body = await window.ember.todo.read()
        const next = `${body.replace(/\s*$/, '')}\n- [ ] ${text.replace(/\s+/g, ' ').trim()}\n`
        await window.ember.todo.write(body.trim() ? next : `# Todo\n\n${next.trimStart()}`)
      },
      addNote: async (body) => !!(await window.ember.notes.create(body).catch(() => null)),
      titleOf: (tabId) => {
        const g = this.groups.find((x) => x.id === tabId)
        return g ? g.customTitle || g.loom?.claudeCard?.title || g.displayTitle : ''
      },
      toast: (text) => this.flashToast(text),
    })
    this.root.append(this.slackSheet.el, this.slackInbox.el)
    this.root.append(this.titleBar.el, this.sidebar.el, this.stack)
    document.body.appendChild(this.root)

    sound.configure(config.sound)
    quality.setEnabled(config.effects.adaptive)

    // Launch: the window scales and fades up rather than popping into existence.
    document.body.classList.add('is-launching')
    requestAnimationFrame(() => requestAnimationFrame(() => document.body.classList.remove('is-launching')))

    this.palette = new Palette((q) => this.buildCommands(q))

    this.applyCssVars()
    this.wireGlobalKeys()
    this.wirePty()
    this.wirePanel()
    this.wireLinks()
    this.wireDrop()
    this.wireConfigReload()
    this.exposeDiagnostics()

    this.activityTimer = window.setInterval(() => this.syncTabs(), 1000 / App.ACTIVITY_HZ)
    window.addEventListener('keydown', () => (this.lastInputAt = performance.now()), { capture: true, passive: true })

    // Coming back to the window should put the caret back in the terminal, not
    // wherever the browser last parked focus — unless an input is deliberately open.
    window.addEventListener('focus', () => {
      if (this.palette.isOpen || this.search.isOpen) return
      if (document.querySelector('.ember-card-rename')) return
      // A click into a document (a canvas frame, the panel's webview) is what brought the
      // window back: the focus is where it was put, and the document's press needs it there.
      const at = document.activeElement
      if (at instanceof HTMLIFrameElement || at?.tagName === 'WEBVIEW') return
      // Half way through answering a question card: it keeps the keyboard.
      if (at?.closest('.loom-answers')) return
      this.activeGroup?.focusFirst()
    })
  }

  private get allSessions(): Session[] {
    return this.groups.flatMap((g) => g.panes)
  }

  private get activeGroup(): Group | null {
    return this.groups.find((g) => g.id === this.activeId) ?? null
  }

  private exposeDiagnostics(): void {
    ;(window as unknown as Record<string, unknown>)['__ember'] = {
      // Tab control, so a probe can assert what happens when you switch away from a
      // narrating session rather than only what happens while looking at it.
      // The id, not the Group: a probe that evaluates this by value would otherwise
      // serialise the whole tab — terminal, springs, DOM — and time its own 130ms doing so.
      newTab: () => this.newGroup().then((g) => g.id),
      /** A Loom tab, and what its canvas believes. */
      newLoom: (cwd?: string) => this.newGroup(undefined, cwd, { loom: true }).then((g) => g.id),
      /** A Claude tab, as Ctrl+K › New Claude tab opens one: a terminal that runs `claude` first. */
      newClaude: (cwd?: string) => this.newGroup(undefined, cwd, { agent: 'claude' }).then((g) => g.id),
      /** The sidebar card of a tab, as drawn. */
      card: (id: string) => {
        const el = document.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"], [data-group-id="${CSS.escape(id)}"]`)
        return el?.innerText ?? ''
      },
      loom: (id?: string) => (this.groups.find((g) => g.id === (id ?? this.activeId))?.loom?.debug() ?? null),
      /** Transcript lines straight into a Loom tab's canvas, for probes that need turns without a model. */
      loomFeed: (id: string, lines: Array<Record<string, unknown>>) => this.groups.find((g) => g.id === id)?.loom?.feedForProbe(lines),
      /** A Loom tab's session name, as `/rename` (a `custom-title` line) sets it; `agent`: as if that agent ran there. */
      loomTitle: (id: string, title: string, agent?: string) => {
        const l = this.groups.find((g) => g.id === id)?.loom
        if (l && agent) l.host.onAgent = agent
        if (l) l.host.title = title
        return !!l
      },
      /** Assistant mode's tools and confirmation guard, without a call (probes). */
      assistantTool: (name: string, args: Record<string, unknown>) => this.assistant.debugCore.call(name, JSON.stringify(args)),
      assistantHeard: (itemId: string, text: string) => {
        this.assistant.debugCore.userSpoke(itemId)
        this.assistant.debugCore.userHeard(itemId, text)
      },
      assistantToggle: () => this.assistant.toggle(),
      assistantOn: () => this.assistant.on,
      /** A Slack message as if it had just arrived (probes: no Slack connection). */
      slackMessage: (m: Parameters<SlackInbox['arrive']>[0]) => void this.slackInbox.arrive(m),
      /** The Slack sheet, open. */
      slackSheet: () => this.slackSheet.show(),
      /** A Loom tab's story, as main would hand it back, for probes with no model. */
      loomStory: (id: string, s: { header: string; goal: string; entries: Array<{ uuid: string; goal: string; text: string; at: number }> }) => {
        const l = this.groups.find((g) => g.id === id)?.loom
        l?.storyForProbe(s)
        return !!l
      },
      /** A Loom tab as if its agent were mid-turn (or not), for probes with no agent running. */
      loomWorking: (id: string, on: boolean) => {
        const l = this.groups.find((g) => g.id === id)?.loom
        if (!l) return false
        l.host.working = on
        l.stage.restage()
        l.stage.renderNow()
        return true
      },
      /** A Loom tab's CLI box (the live area of its real terminal), for probes sampling every frame. */
      loomLive: (id: string) => this.groups.find((g) => g.id === id)?.loom?.host.liveView ?? null,
      /** The tab's session moving to another transcript (`/clear`, `/resume`), as main reports it. */
      loomSwitch: (id: string, first = false, fresh = false) => this.groups.find((g) => g.id === id)?.loom?.switchForProbe(first, fresh),
      /** A pasted picture's thumbnail, as Ctrl+V gives the canvas one, without the clipboard. */
      /** From now on, record what would be typed into sessions instead of typing it; `sends()` reads it. */
      recordSends: () => {
        this.probeSends = []
        return true
      },
      sends: () => this.probeSends ?? [],
      /** Type into a tab's focused pane as the user would, Enter separately. */
      send: (id: string, text: string, submit = true) => {
        const g = this.groups.find((x) => x.id === id)
        if (g) this.sendToSession(g, text, submit)
      },
      openNotes: (noteId?: string) => this.newNoteGroup(noteId),
      openTodo: () => this.openTodoIn(this.activeGroup),
      closeTab: (id: string) => this.closeGroup(id),
      activate: (id: string) => this.activate(id),
      activeTab: () => this.activeId,
      /** The pid of a tab's shell (probes: the agent it runs is its child). */
      shellPid: (id: string) => this.groups.find((g) => g.id === id)?.focused?.pid ?? 0,
      /** A session's xterm, for a probe that needs to write to it or read its buffer. */
      term: (id: string) => this.allSessions.find((s) => s.id === id)?.term ?? null,
      sessions: () =>
        this.allSessions.map((s) => ({
          id: s.id,
          cols: s.term.cols,
          rows: s.term.rows,
          bytesIn: s.bytesIn,
          bells: s.bells,
          agent: s.activity.current.agent,
          rawTitle: s.rawTitle,
          title: s.title,
          cwd: s.cwd,
          bufferType: s.bufferType(),
          viewportY: s.term.buffer.active.viewportY,
          blocks: s.blocks.all.length,
          urls: [...s.urls],
          unread: s.unread,
          activity: s.activity.current,
          outcome: s.outcome,
          sinceOutputMs: Math.round(performance.now() - s.lastOutputAt),
          paneW: s.el.clientWidth,
          paneH: s.el.clientHeight,
          text: s.dumpViewport(),
        })),
      groups: () =>
        this.groups.map((g) => ({
          id: g.id,
          panes: g.panes.map((p) => p.id),
          split: g.isSplit,
          zoomed: g.zoomed,
          focused: g.focused?.id ?? null,
        })),
      activeId: () => this.activeId,
      /** Collapse or expand the sidebar, for the chrome probe. */
      sidebar: () => this.toggleSidebar(),
      broadcasting: () => this.broadcasting,
      /** The phone link: whether it is up, whether the phone is there, what it has done. */
      remote: () => ({
        ...this.remote.stats,
        state: this.remote.state,
        joined: this.remote.joined,
        deviceId: this.remote.account?.deviceId ?? '',
        devices: this.remote.devices,
        phoneHere: this.remote.phones.length > 0,
      }),
      /** Drop the link without restarting the app, so revocation can be observed. */
      remoteStop: () => this.remote.stop(),
      /** Start an account without the sheet, so a probe can drive the wire end to end. */
      pairNow: async () => {
        const fresh = await window.ember.remote.create()
        await this.remote.start(fresh)
        return fresh
      },
      /** Drive the active card's status line, for watching the digits roll on demand. */
      setCardStatus: (text: string) => this.sidebar.pinStatus(this.activeId ?? '', text),
      /**
       * The panels: open, filled, and whether one is picking.
       */
      panels: () =>
        this.groups.map((g) => ({
          id: g.id,
          open: g.panel?.isOpen ?? false,
          hasContent: g.panel?.hasContent ?? false,
          picking: g.panel?.isPicking ?? false,
        })),
      /**
       * Draw the mascot in an arbitrary state, for looking at the poses without having
       * to reproduce the session state that causes them (scripts/probe-mascot.mjs).
       * The sprite is the only thing that says what a session is doing, so it is worth
       * being able to see all of it at once.
       */
      mascot: (state: ActivityState, attention: AttentionKind | null, t: number, size = 96) => {
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = size
        const ctx = canvas.getContext('2d')
        if (!ctx) return ''
        drawMascot(ctx, size, { state, attention }, t, 0)
        return canvas.toDataURL()
      },
      /**
       * The live Session object, for the latency probe. It hooks the terminal's own
       * onData/onWriteParsed to time a keystroke against its echo, which no summary can
       * stand in for. Probe-only: nothing in the app reaches a session this way.
       */
      session: (id?: string) => (id ? this.allSessions.find((s) => s.id === id) : this.activeGroup?.focused) ?? null,
      loopLag: () => window.ember.diag.loop(),
      setParking: (on: boolean) => {
        this.parking = on
        this.applyPaneStyles()
      },
      /** A real panel on the active tab, for the frame probe. */
      pushPanel: (title: string, content: string, format = 'markdown') =>
        window.ember.diag.pushPanel({ tabId: this.activeId ?? '', title, content, format, replace: true }),
      togglePanel: () => this.togglePanel(),
      spareReady: () => this.spare !== null,
      lastEntrance: () => this.lastEntrance,
      /** Tabs that exist in the DOM, including the spare, so a probe can see the warm one. */
      domTabs: () => document.querySelectorAll('.ember-group').length,
      openPalette: (prefill?: string) => this.palette.show(prefill ?? ''),
      openSearch: () => this.search.show(),
      beginRename: () => this.beginRename(),
      config: () => this.config,
      openSettings: () => this.settings.toggle(this.config),
      toggleCheatsheet: () => this.cheatsheet.toggle(),
      toggleZen: () => this.toggleZen(),
      blocks: () => (this.activeGroup?.focused?.blocks.all ?? []).map((b) => ({ ...b })),
      jumpCommand: (dir: 1 | -1) => this.jumpCommand(dir),
      writeTo: (index: number, text: string) => {
        const s = this.groups[index]?.focused
        if (!s) return false
        ;(s.term as unknown as { input(d: string, u?: boolean): void }).input(text, true)
        return true
      },
      scrollbackText: () =>
        this.allSessions
          .map((s) => {
            const buf = s.term.buffer.active
            const lines: string[] = []
            for (let r = 0; r < buf.baseY + s.term.rows; r++) {
              lines.push(buf.getLine(r)?.translateToString(true) ?? '')
            }
            return lines.join('\n')
          })
          .join('\n'),
      /** Drive xterm's real input path, so probes hit the same handlers as typing. */
      type: (text: string) => {
        const s = this.activeGroup?.focused
        if (!s) return false
        ;(s.term as unknown as { input(data: string, wasUserInput?: boolean): void }).input(text, true)
        return true
      },
      split: (dir: 'row' | 'column') => void this.splitActive(dir),
      toggleZoom: () => this.toggleZoom(),
      copyLastOutput: () => this.copyLastOutput(),
      cursorState: () => this.activeGroup?.focused?.cursorState() ?? null,
      forceCursorFocus: (v: boolean) => this.allSessions.forEach((s) => s.forceCursorFocus(v)),
      setCursorColor: (css: string, style?: string) => {
        for (const s of this.allSessions) {
          s.term.options.theme = { ...s.term.options.theme, cursor: css }
          if (style) s.term.options.cursorStyle = style as never
        }
        return css
      },
    }
  }

  /**
   * What the window stands on, behind every surface: nothing in Basalt (the stone is the
   * ground), soft colour under Smoke's glass, blooms and grain under Patina: painted once
   * and never animated, so they cost a texture and no frames. The looks after Patina put something
   * alive in it (groundLive), a handful of layers the compositor moves on its own.
   */
  private static ground(): HTMLElement {
    const el = document.createElement('div')
    el.className = 'ember-ground'
    el.setAttribute('aria-hidden', 'true')
    el.innerHTML =
      '<i class="ember-ground-a"></i><i class="ember-ground-b"></i><i class="ember-ground-c"></i>' +
      '<svg class="ember-ground-grain" width="100%" height="100%" preserveAspectRatio="none">' +
      '<filter id="ember-grain" x="0" y="0" width="100%" height="100%">' +
      '<feTurbulence type="fractalNoise" baseFrequency="0.014 0.022" numOctaves="4" seed="7"/>' +
      '<feColorMatrix type="saturate" values="0"/></filter>' +
      '<rect width="100%" height="100%" filter="url(#ember-grain)"/></svg>' +
      '<div class="ember-ground-live"></div>' +
      '<i class="ember-ground-tint"></i>'
    return el
  }

  /**
   * The moving part of a living ground, as markup: Hearth's fire glow and rising embers,
   * Lamp's wax and the pool it rises from, and the three small scenes of ui/grounds.ts. Only transform and opacity ever animate, each
   * piece is a layer of its own, and every other look gets nothing at all.
   */
  /** Put a look on, from the palette or `ember theme <name>`. */
  private setLook(look: Look): string {
    if (this.config.look !== look) window.ember.saveConfig({ ...this.config, look })
    return `Theme: ${LOOK_INFO[look].name}`
  }

  private static groundLive(look: Look): string {
    if (look === 'hearth') {
      // left %, rise (a short, b mid, c high), rise seconds, delay, sway seconds, size px
      const embers: [number, string, number, number, number, number][] = [
        [4.5, 'b', 21, -6, 6, 3],
        [15.3, 'c', 27, -15, 7, 2],
        [24.8, 'a', 18, -5, 5, 3],
        [44.2, 'c', 31, -8, 8, 4],
        [54.2, 'a', 15, -11, 6, 2],
        [73, 'c', 29, -21, 7, 3],
        [81.7, 'a', 17, -7, 5, 4],
        [96.6, 'c', 26, -12, 8, 2],
      ]
      return (
        '<i class="eg-bed"></i><i class="eg-glow is-a"></i><i class="eg-glow is-b"></i><i class="eg-glow is-c"></i>' +
        embers
          .map(
            ([x, rise, t, d, sway, px]) =>
              `<i class="eg-ember is-${rise}" style="left:${x}%;animation-duration:${t}s;animation-delay:${d}s">` +
              `<b class="is-${px}" style="animation-duration:${sway}s;animation-delay:${d / 3}s"></b></i>`,
          )
          .join('')
      )
    }
    if (look === 'lamp') {
      // left %, size px, bottom px, wax, rise, rise seconds, delay, wobble seconds, delay, shape
      const blobs: [number, number, number, string, string, number, number, number, number, string][] = [
        [2.3, 200, -70, 'orange', 'a', 54, -14, 38, -9, '62% 38% 47% 53% / 44% 58% 42% 56%'],
        [20.5, 130, -40, 'pink', 'c', 46, -31, 31, -20, '40% 60% 55% 45% / 57% 41% 59% 43%'],
        [36.6, 240, -90, 'amber', 'a', 68, -46, 50, -12, '58% 42% 38% 62% / 46% 60% 40% 54%'],
        [56.6, 160, -50, 'pink', 'b', 50, -22, 34, -5, '44% 56% 61% 39% / 60% 44% 56% 40%'],
        [73.1, 210, -80, 'orange', 'a', 60, -8, 44, -27, '63% 37% 52% 48% / 41% 55% 45% 59%'],
        [88.1, 140, -40, 'amber', 'c', 52, -37, 29, -15, '39% 61% 46% 54% / 55% 39% 61% 45%'],
      ]
      return (
        blobs
          .map(
            ([x, px, bottom, wax, rise, t, d, wt, wd, shape]) =>
              `<i class="eg-wax is-${rise}" style="left:${x}%;bottom:${bottom}px;width:${px}px;height:${px}px;` +
              `animation-duration:${t}s;animation-delay:${d}s">` +
              `<b class="is-${wax}" style="border-radius:${shape};animation-duration:${wt}s;animation-delay:${wd}s"></b></i>`,
          )
          .join('') +
        '<svg class="eg-pool" viewBox="0 0 1280 80" preserveAspectRatio="none"><defs>' +
        '<linearGradient id="ember-pool" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#ff7a3d"/>' +
        '<stop offset="0.5" stop-color="#ff4f8b"/><stop offset="1" stop-color="#ffad3d"/></linearGradient></defs>' +
        '<path d="M0 46 C120 10 220 60 360 42 S600 8 760 40 S1010 66 1130 30 S1240 28 1280 44 L1280 80 L0 80 Z" fill="url(#ember-pool)"/></svg>'
      )
    }
    if (look === 'snowfall') return snowfallGround()
    if (look === 'tide') return tideGround()
    if (look === 'terrarium') return terrariumGround()
    return ''
  }

  private applyCssVars(): void {
    document.body.classList.toggle('labs-off', !this.config.labs?.enabled)
    const s = document.documentElement.style
    const { motion, theme, font, effects } = this.config
    const scale = motion.scale
    s.setProperty('--m-tab-switch', `${Math.round(motion.tabSwitchMs * scale)}ms`)
    s.setProperty('--m-pane-spawn', `${Math.round(motion.paneSpawnMs * scale)}ms`)
    s.setProperty('--m-switch-blur', `${motion.switchBlur}px`)
    s.setProperty('--c-bg', theme.background)
    s.setProperty('--c-fg', theme.foreground)
    s.setProperty('--c-accent', theme.cursor)
    s.setProperty('--c-dim', theme.brightBlack)
    s.setProperty('--c-sel', theme.selectionBackground)
    s.setProperty('--c-accent-ink', theme.cursor)
    // The structure every look shares (styles/basalt.css) keys off theme-basalt; the look
    // on top of it (styles/looks.css) keys off look-<name>. Basalt is the structure bare.
    const look = this.config.look
    document.body.classList.add('theme-basalt')
    for (const l of LOOKS) document.body.classList.toggle(`look-${l}`, l === look)
    document.body.dataset['themeFamily'] = look
    document.body.classList.toggle('ground-still', this.config.effects.groundMotion === false)
    const live = this.root.querySelector<HTMLElement>('.ember-ground-live')
    if (live && live.dataset['look'] !== look) {
      live.dataset['look'] = look
      live.innerHTML = App.groundLive(look)
    }
    s.setProperty('--c-tint-alpha', '1')
    // Each look brings its own two faces, bundled (styles/fonts.css): one for the terminal,
    // one for the interface.
    s.setProperty('--term-font', font.family)
    s.setProperty('--ui-font', LOOK_INFO[look].ui)
    // Writing surfaces (notes, the todo list) follow the terminal's size, not a fixed one.
    s.setProperty('--app-size', `${font.size}px`)
    s.setProperty('--sidebar-w', `${this.columnWidth()}px`)
    s.setProperty('--fx-glow', String(effects.glow))
    s.setProperty('--fx-scanlines', String(effects.scanlines))
    s.setProperty('--fx-vignette', String(effects.vignette))
    // A full-window layer the compositor blends on every frame, for gradients whose
    // strength is zero. When every effect is off the layer does not exist.
    this.fx.style.display = effects.scanlines ? '' : 'none'
  }

  private wireConfigReload(): void {
    window.ember.onConfigChange((config) => {
      const fontChanged = config.font.family !== this.config.font.family || config.look !== this.config.look
      this.config = config
      sound.configure(config.sound)
      quality.setEnabled(config.effects.adaptive)
      this.applyCssVars()
      this.setColumn(this.columnWidth())
      this.settings.sync(config)

      for (const g of this.groups) this.tuneGroup(g)

      const apply = () => {
        for (const s of this.allSessions) s.applyConfig(config)
        this.dropSpare()
        this.startPaneMotion()
      }
      // A font picked in settings is very likely one nothing has drawn yet, and
      // xterm sizes its grid from the cell it measures — so let the face resolve
      // before the panes refit, or the first fit lands on the fallback's metrics.
      if (fontChanged) {
        void Promise.all([
          loadFont(config.font.family, config.font.weight, config.font.size),
          loadFont(LOOK_INFO[config.look].ui, 400, 13),
        ]).then(apply)
      } else apply()
    })
  }

  /**
   * Every launch opens one new shell.
   *
   * Ember used to rebuild the previous layout and replay each pane's saved scrollback
   * above its fresh prompt. Both are gone. The replay could only be keyed by layout
   * position — pane ids are regenerated every run — so what came back was whatever text
   * had been in that slot last time, which is not the tab you remember being there; and
   * it was text with no live session behind it, so scrolling up reached output whose
   * shell had exited and whose directory may no longer exist. It looked like history and
   * was not.
   */
  async boot(): Promise<void> {
    if (!this.config.agent.onboarded) {
      // A new install opens to an empty desk that sets itself up in plain view.
      this.startFirstRun()
      return
    }
    // A terminal first: the agent starts when the person runs it (or from Ctrl+K).
    await this.newGroup()
    this.scheduleSpare()
  }

  private startFirstRun(): void {
    this.firstRun?.el.remove()
    const done = (agent: AgentId | null) => {
      this.config = { ...this.config, agent: { ...this.config.agent, onboarded: true, ...(agent ? { default: agent } : {}) } }
      window.ember.saveConfig(this.config)
      this.firstRun?.el.remove()
      this.firstRun = null
    }
    this.firstRun = new FirstRun({
      start: () => void this.newGroup(),
      runInTab: (command, title) => void this.runInNewTab(command, title),
      openAgents: () => void this.settings.show(this.config, 'Agent'),
      finish: (agent) => {
        const plain = !this.groups.length
        done(agent)
        // "Just open a terminal": a plain session, the way Ember opened before.
        if (plain) window.setTimeout(() => void (this.groups.length ? null : this.newGroup()), 0)
      },
    })
    this.firstRun?.el.remove()
    this.stack.appendChild(this.firstRun.el)
    this.firstRun.el.hidden = false
    this.emptyEl.hidden = true
    void this.firstRun.run()
    this.scheduleSpare()
  }

  /** Open a tab and run one command in it, in the open — installs and sign-ins. */
  private async runInNewTab(command: string, title: string): Promise<void> {
    const group = await this.newGroup()
    group.customTitle = title.slice(0, 40)
    this.syncTabs()
    const s = group.focused
    // Give the shell its prompt first; typed-ahead input survives, but a profile that
    // clears the screen on start would wipe the command from view.
    if (s) await this.typeCommand(s, command)
  }

  /**
   * Collapse the sidebar to a rail, rather than away.
   *
   * It used to fade to nothing, which reclaimed the width and took every session with it —
   * so the only way to see what was running was to bring the whole thing back. Minimised
   * keeps the cards, their activity and their badges, and drops only the names, which is
   * the part that costs the width.
   */
  private toggleSidebar(): void {
    document.body.classList.toggle('sidebar-mini')
    this.setColumn(this.columnWidth())
    // The cards lay themselves out differently once the names are gone.
    this.syncTabs()
  }

  /**
   * How agent tabs lay out the canvas and the CLI: stacked (the canvas above, the CLI's live
   * area below) or side by side (the whole CLI left, the canvas right). One choice for every
   * tab, remembered. Side by side also folds the sidebar to its rail, to give the width back
   * to the two columns; going back to stacked unfolds it again if it was open before.
   */
  setAgentLayout(layout: 'stack' | 'side', split?: number): void {
    const was = this.config.agentLayout === 'side' ? 'side' : 'stack'
    const f = split ?? this.config.agentSplit ?? 0.3
    if (was === layout && (this.config.agentSplit ?? 0.3) === f) return
    this.config = { ...this.config, agentLayout: layout, agentSplit: f }
    window.ember.saveConfig(this.config)
    for (const g of this.groups) g.loom?.applyLayout(layout === 'side', f)
    if (was !== layout) this.foldForLayout(layout)
  }

  /** The sidebar was open when side by side folded it: open it again on going back. */
  private unfoldOnStack = false

  private foldForLayout(layout: 'stack' | 'side'): void {
    const mini = document.body.classList.contains('sidebar-mini')
    if (layout === 'side') {
      this.unfoldOnStack = !mini
      if (!mini) this.toggleSidebar()
    } else if (this.unfoldOnStack && mini) {
      this.unfoldOnStack = false
      this.toggleSidebar()
    }
  }

  /** Wide enough for a badge and its padding, and nothing more. */
  private static readonly MINI_SIDEBAR_PX = 62

  private wirePty(): void {
    window.ember.onData(({ sessionId, data }) => {
      this.allSessions.find((s) => s.id === sessionId)?.write(data)
    })
    window.ember.onExit(({ sessionId, exitCode }) => {
      const session = this.allSessions.find((s) => s.id === sessionId)
      if (!session) return
      session.markExited(exitCode)
      this.syncTabs()
    })
  }

  /** The spare, if there is one and it is the profile being asked for. */
  private takeSpare(profileId?: string): { group: Group; session: Session } | null {
    const wanted = profileId ?? this.config.defaultProfile
    if (!this.spare || this.spare.session.profile.id !== wanted) return null
    const s = this.spare
    this.spare = null
    return s
  }

  /**
   * Build the next spare in genuine quiet.
   *
   * Creating the WebGL context is a 150 to 200ms stop, most of it waiting on the GPU
   * process, and it cannot be sliced. The only thing that can be chosen is *when*: not
   * while anything moves, not within three seconds of a keystroke (a stall under the
   * hands is the one stall that is always noticed), and not while a session is printing.
   * The first version waited for the entrance to settle and then stalled the typing that
   * followed it, which was the hitch this exists to remove, moved one second later.
   */
  private scheduleSpare(): void {
    const QUIET_MS = 3000
    const build = () => {
      if (this.spare || document.hidden) return
      const now = performance.now()
      const busy =
        this.paneUnsub !== null ||
        now - this.lastInputAt < QUIET_MS ||
        this.allSessions.some((s) => now - s.lastOutputAt < 1000)
      if (busy) {
        window.setTimeout(build, 1000)
        return
      }
      try {
        // A real tab, in the stack, not in `groups`: the stylesheet leaves an unmanaged
        // group at opacity 0 with pointer events off, so it is laid out and composited but
        // invisible. The terminal inside it is fitted to the real stage.
        const group = new Group((g) => {
          this.syncTabs()
          g.focused?.focus()
        })
        this.tuneGroup(group)
        // Not opacity 0: Chromium culls a fully transparent layer, so the terminal's GPU
        // surface would only be allocated and first presented the moment the tab became
        // visible — a 130 to 330ms frame, measured, with nothing of ours in it. At 1% it
        // is composited every frame like any other layer (a blend nobody can see, under
        // the live tab) and is already resident when the tab is adopted.
        group.el.style.opacity = '0.01'
        group.el.style.zIndex = '0'
        this.stack.appendChild(group.el)
        const session = this.makeSession()
        group.add(session)
        session.prepare()
        this.spare = { group, session }
      } catch (err) {
        console.warn('[ember] could not prepare a spare tab', err)
      }
    }
    window.setTimeout(() => {
      if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(build, { timeout: 4000 })
      else build()
    }, QUIET_MS)
  }

  /** Throw the spare away — after a config change, it would be built with the old one. */
  private dropSpare(): void {
    this.spare?.group.dispose()
    this.spare = null
    this.scheduleSpare()
  }

  private makeSession(profileId?: string): Session {
    const profile =
      this.config.profiles.find((p) => p.id === (profileId ?? this.config.defaultProfile)) ?? this.config.profiles[0]
    if (!profile) throw new Error('No shell profiles configured')
    return new Session(this.config, profile, {
      onTitle: () => this.syncTabs(),
      onExit: () => this.syncTabs(),
      onInput: (session, data) => {
        if (!this.broadcasting) return false
        const group = this.groups.find((g) => g.panes.includes(session))
        if (!group || !group.isSplit) return false
        for (const p of group.panes) window.ember.write(p.id, data)
        return true
      },
    })
  }

  /** Wall-clock of each step of the last newGroup, for scripts/probe-entrance.mjs. */
  private lastEntrance: Record<string, number> = {}

  /**
   * Ctrl+K › New Claude tab: a terminal that runs `claude` as it starts. Falls back to the
   * plain terminal when Claude Code is not installed, and says why.
   */
  private async newClaudeTab(cwd?: string): Promise<void> {
    const spec = agentSpec('claude')
    const installed = (await window.ember.agents.detect(false).catch(() => [])).find((a) => a.id === spec.id)?.installed
    if (!installed) {
      await this.newGroup(undefined, cwd)
      this.flashToast(`${spec.name} is not installed — Settings › Agent`)
      return
    }
    await this.newGroup(undefined, cwd, { agent: spec.id })
  }

  /**
   * Run a command in a shell as if typed: once its prompt is up, the words, then Enter as
   * a separate keystroke. A burst ending in Enter, or one typed before the prompt, is read
   * by PSReadLine as a paste and left on a `>>` continuation line instead of running.
   */
  private async typeCommand(s: Session, command: string): Promise<void> {
    const wait = (ms: number) => new Promise((r) => window.setTimeout(r, ms))
    for (let i = 0; i < 60 && s.prompts === 0; i++) await wait(150)
    await wait(200)
    window.ember.write(s.id, command)
    await wait(120)
    window.ember.write(s.id, '\r')
  }

  async newGroup(profileId?: string, cwd?: string, opts?: { loom?: boolean; agent?: AgentId }): Promise<Group> {
    const marks: Record<string, number> = {}
    let last = performance.now()
    const lap = (k: string) => {
      const now = performance.now()
      marks[k] = Math.round((now - last) * 10) / 10
      last = now
    }
    // An agent tab needs its agent in the shell's startup, so it is never the pre-warmed one.
    const warm = opts?.agent ? null : this.takeSpare(profileId)
    const group =
      warm?.group ??
      new Group((g) => {
        this.syncTabs()
        g.focused?.focus()
      })
    if (!warm) {
      this.tuneGroup(group)
      this.stack.appendChild(group.el)
    }
    lap('group')
    group.pop.set(0)
    group.pop.to(1)
    group.slide.set(0)
    this.groups.push(group)

    const session = warm?.session ?? this.makeSession(profileId)
    if (cwd) session.initialCwd = cwd
    if (opts?.agent) session.startAgent = opts.agent
    session.tabId = group.id
    if (!warm) group.add(session)
    // Every tab is a Loom tab: the shell, with a canvas over its output space for when an
    // agent runs in it. Attached before the shell starts. Only a caller that asks for a bare
    // terminal (loom: false) gets one.
    if (opts?.loom !== false) {
      session.surface = 'canvas'
      group.loom = new LoomView(group.id, group.panesEl, session, this.config, {
        send: (text, submit) => this.sendToSession(group, text, submit),
        isActive: () => this.activeId === group.id,
        toast: (text) => this.flashToast(text),
        openPlace: (place) => void this.goPlace(place),
        saveView: (view) => {
          if (this.config.agentView === view || (view === 'canvas' && !this.config.agentView)) return
          this.config = { ...this.config, agentView: view }
          window.ember.saveConfig(this.config)
        },
        saveLayout: (layout, split) => this.setAgentLayout(layout, split),
        changed: () => this.syncTabs(),
      })
    }
    lap('session')
    sound.play('open')
    lap('sound')
    this.applyPaneStyles()
    lap('paneStyles')

    await session.start()
    lap('start(spawn)')
    this.scheduleSpare()
    await this.activate(group.id, true)
    lap('activate')
    this.startPaneMotion()
    this.syncTabs()
    lap('syncTabs')
    marks['warm'] = warm ? 1 : 0
    this.lastEntrance = marks
    return group
  }


  /**
   * A tab that holds writing instead of a shell.
   *
   * Deliberately not a session with a fake pty behind it. No spawn, no bridge env, no
   * activity monitor — a note has no state a terminal card would want to report, and
   * pretending otherwise would mean teaching every one of those to recognise a special
   * case. What it does share is everything about being a tab: the entrance spring, the
   * slide, the sidebar card, Ctrl+W.
   *
   * Opening `notes` twice reuses the tab already showing them rather than stacking
   * identical lists, because the list is a place, not a document.
   */
  /**
   * Show the todo list in a tab: over its terminals if it has any, as the tab itself if
   * not; with no tab at all, a tab of its own. Its own surface, not a note.
   */
  async openTodoIn(group: Group | null): Promise<void> {
    // A tab of its own, always: never laid over a session's terminal.
    if (group && group.panes.length > 0) group = null
    let g = group ?? this.placeGroup('todo')
    if (!g) {
      g = new Group(() => this.syncTabs())
      this.tuneGroup(g)
      g.pop.set(0)
      g.pop.to(1)
      g.slide.set(0)
      this.stack.appendChild(g.el)
      this.groups.push(g)
      g.customTitle = 'Todo'
      sound.play('open')
      this.applyPaneStyles()
      await this.activate(g.id, true)
    } else if (g.id !== this.activeId) {
      await this.activate(g.id)
    }
    const target = g
    const hosted = target.panes.length > 0
    const todo = target.ensureTodo({
      onClaude: (text) => void this.claudeFor(text),
      onOpen: (url) => window.open(url, '_blank'),
      onTitle: (title) => {
        target.customTitle = title
        // The list retitles itself whenever its counts change; the sidebar's badge
        // follows from here rather than waiting on the file watcher.
        void this.countTodo()
        this.syncTabs()
      },
      ...(hosted
        ? {
            onClose: () => {
              target.hideTodo()
              target.focusFirst()
              this.syncTabs()
            },
          }
        : {}),
    })
    await todo.load()
    todo.focus()
    this.startPaneMotion()
    this.syncTabs()
  }

  /**
   * The tab that is a place: the list or the notes as a tab of
   * its own, with no shell under it. There is at most one of each — the sidebar's
   * buttons go to it rather than making another.
   */
  private placeGroup(place: Place): Group | null {
    return (
      this.groups.find(
        (g) =>
          g.panes.length === 0 &&
          (place === 'todo' ? g.isTodo : g.isNote)
      ) ?? null
    )
  }

  /** Which place is on stage, if the active tab is one. */
  private activePlace(): Place | null {
    const g = this.activeGroup
    if (!g || g.panes.length > 0) return null
    return g.isTodo ? 'todo' : g.isNote ? 'notes' : null
  }

  /**
   * Go to a place. With `toggle` — the keyboard shortcut — pressing it again while there
   * goes back to the session you came from, so a place is one key away and so is
   * the work.
   */
  async goPlace(place: Place, toggle = false): Promise<void> {
    if (toggle && this.activePlace() === place) return this.leavePlace()
    const g = this.placeGroup(place)
    if (place === 'todo') return this.openTodoIn(g)
    if (g) {
      await this.activate(g.id)
      g.note?.focus()
      return
    }
    await this.newNoteGroup()
  }

  /** Back from a place to the session you were last in. */
  private leavePlace(): void {
    const back =
      this.groups.find((g) => g.id === this.lastSessionId && g.panes.length > 0) ?? this.groups.find((g) => g.panes.length > 0)
    if (back) void this.activate(back.id)
  }

  private async countTodo(): Promise<void> {
    try {
      const text = await window.ember.todo.read()
      this.todoOpen = text.split('\n').filter((l) => /^\s*- \[ \] \S/.test(l)).length
      this.syncTabs()
    } catch {
      /* the count is a convenience */
    }
  }

  /** Ctrl+Shift+D: the list over the tab you are in, or the shell back if it is up. */
  private toggleTodo(): void {
    const g = this.activeGroup
    if (g?.isTodo && g.panes.length > 0) {
      g.hideTodo()
      g.focusFirst()
      this.syncTabs()
      return
    }
    void this.goPlace('todo', true)
  }

  /**
   * Show the notes in a tab: over its terminals if it has any, as the tab itself if not.
   * With no tab at all, a notes tab is made.
   */
  async openNotesIn(group: Group | null, mode: 'list' | 'new' | 'open', text?: string, id?: string): Promise<void> {
    // A tab of its own, always: the notes tab if there is one, else a new one.
    if (group && group.panes.length > 0) group = this.placeGroup('notes')
    if (!group) {
      const g = await this.newNoteGroup(mode === 'open' ? id : undefined)
      if (mode === 'new') await g.note?.create(text ?? '')
      g.note?.focus()
      return
    }
    if (group.id !== this.activeId) await this.activate(group.id)
    const hosted = group.panes.length > 0
    const note = group.ensureNote({
      onTitle: (title) => {
        group.customTitle = title
        this.syncTabs()
      },
      ...(hosted
        ? {
            onClose: () => {
              group.hideNote()
              group.focusFirst()
              this.syncTabs()
            },
          }
        : {}),
    })
    if (mode === 'open' && id) await note.open(id)
    else if (mode === 'new') await note.create(text ?? '')
    else await note.showList()
    note.focus()
    this.syncTabs()
  }

  async newNoteGroup(noteId?: string): Promise<Group> {
    if (!noteId) {
      const existing = this.groups.find((g) => g.isNote)
      if (existing) {
        await this.activate(existing.id)
        await existing.note?.showList()
        existing.note?.focus()
        return existing
      }
    }

    const group = new Group(() => this.syncTabs())
    this.tuneGroup(group)
    group.pop.set(0)
    group.pop.to(1)
    group.slide.set(0)
    this.stack.appendChild(group.el)
    this.groups.push(group)

    const note = group.ensureNote({
      onTitle: (title) => {
        group.customTitle = title
        this.syncTabs()
      },
    })
    group.customTitle = 'Notes'

    sound.play('open')
    this.applyPaneStyles()
    await this.activate(group.id, true)

    if (noteId) await note.open(noteId)
    else await note.showList()
    note.focus()

    this.startPaneMotion()
    this.syncTabs()
    return group
  }

  /** Add a sibling terminal beside the focused one, sharing the stage. */
  async splitActive(direction: 'row' | 'column' = 'row', profileId?: string): Promise<void> {
    const group = this.activeGroup
    if (!group) return
    const session = this.makeSession(profileId)
    // A new pane inherits where you already are, which is almost always what you want.
    session.initialCwd = group.focused?.cwd ?? ''
    session.tabId = group.id
    sound.play('split')

    group.add(session, direction)
    await session.start()
    group.refit()
    group.focusFirst()
    session.focus()
    this.syncTabs()
  }

  private indexOf(id: string): number {
    return this.groups.findIndex((g) => g.id === id)
  }

  async activate(id: string, immediate = false): Promise<void> {
    if (this.activeId === id) return
    const next = this.groups.find((g) => g.id === id)
    if (!next) return

    const prev = this.activeGroup
    const dir = prev ? (this.indexOf(id) > this.indexOf(prev.id) ? 1 : -1) : 0
    if (prev && prev.panes.length > 0) this.lastSessionId = prev.id

    this.activeId = id

    if (prev && !immediate) {
      prev.slide.to(-dir * 60)
      next.slide.set(dir * 85)
      next.slide.to(0)
    } else {
      for (const g of this.groups) if (g.id !== id) g.slide.set(g.slide.value || -60)
      next.slide.set(0)
    }

    sound.play('switch')


    next.acknowledge()
    next.panes.forEach((p) => p.markRead())
    this.notifiedGroups.delete(id)

    // Paint the new styles *before* focusing. The outgoing group is still carrying
    // `visibility: hidden` from the previous frame, and a hidden element silently
    // refuses focus — which is why typing after a switch sometimes went nowhere.
    this.applyPaneStyles()
    next.refit()
    // Nothing has drawn into this pane's canvas since it went off-screen. Force a
    // complete draw before it slides in, so the ghost frame never reaches the eye.
    // See Session.repaint.
    next.repaint()
    next.focusFirst()
    // Clicking a card moves focus to the sidebar; re-assert on the next frame so the
    // caret ends up in the terminal regardless of how the switch was triggered.
    requestAnimationFrame(() => {
      if (this.activeId === id) next.focusFirst()
    })

    this.startPaneMotion()
    this.syncTabs()
    // Whatever the motion loop is doing, the tab you asked for is on stage within a
    // second: a fixed check after the entrance would have finished on its own.
    window.setTimeout(() => {
      if (this.activeId === id) this.ensureOnStage(true)
    }, 900)
  }

  closeFocusedPane(): void {
    const group = this.activeGroup
    if (!group) return
    if (!group.isSplit) {
      this.closeGroup(group.id)
      return
    }
    const focused = group.focused
    if (!focused) return
    const removed = group.remove(focused.id)
    removed?.dispose()
    group.refit()
    group.focusFirst()
    this.syncTabs()
  }

  closeGroup(id: string): void {
    const idx = this.indexOf(id)
    if (idx === -1) return
    const group = this.groups[idx]!
    sound.play('close')
    this.groups.splice(idx, 1)
    group.dispose()
    window.ember.panel.forget(id)
    this.claudeByTab.delete(id)
    this.desk.forget(id)

    if (this.groups.length === 0) {
      // Nothing left to show: the window stays, with the empty state and the sidebar's
      // header. The cards, the title and the focus ring all fall back to their empty forms
      // through syncTabs.
      this.activeId = null
      this.syncTabs()
      return
    }
    if (this.activeId === id) {
      const nextIdx = Math.min(idx, this.groups.length - 1)
      this.activeId = null
      void this.activate(this.groups[nextIdx]!.id, true)
    }
    this.syncTabs()
  }

  /**
   * The tab you selected is the tab you see.
   *
   * Every switch is a spring driven by the frame loop, and the styles that put a tab on
   * stage are written by that loop. A note or todo tab was seen arriving blank and
   * staying blank until the next switch: nothing in the code should leave a spring
   * mid-flight, but something did. So, on the activity tick, while no motion is running,
   * the active tab is checked and snapped into place if it is anywhere else. Logged, so
   * the cause can be caught in the act rather than guessed at.
   */
  private ensureOnStage(force = false): void {
    const now = performance.now()
    // A loop that is registered but has not run a frame in a second is not running
    // (frames stop while the window is hidden, and sometimes do not come back on the
    // first frame after); one that has run for six seconds has a spring that will
    // never settle. Either way the tab must land, so the loop's claim is overridden.
    const stalled = !!this.paneUnsub && now - this.lastMotionAt > 1000
    const endless = !!this.paneUnsub && now - this.motionStartedAt > 3000
    if (this.paneUnsub && !stalled && !endless && !force) return
    const g = this.activeGroup
    if (!g) return
    const wrongTarget = g.slide.target !== 0 || g.pop.target !== 1
    const off = Math.abs(g.slide.value) > 0.5 || g.pop.value < 0.99 || !g.slide.settled || !g.pop.settled
    const hidden = g.el.style.visibility === 'hidden' || Number(g.el.style.opacity || '1') < 0.99 || g.panesEl.style.display === 'none'
    if (!off && !hidden && !wrongTarget && !endless) {
      if (!this.paneUnsub) this.ensureGeometry(g)
      return
    }
    const entry = {
      id: g.id,
      reason: stalled ? 'loop stalled' : endless ? 'loop endless' : wrongTarget ? 'wrong target' : off ? 'off' : 'hidden',
      forced: force,
      loop: !!this.paneUnsub,
      sinceFrame: Math.round(now - this.lastMotionAt),
      slide: g.slide.value,
      slideTarget: g.slide.target,
      pop: g.pop.value,
      opacity: g.el.style.opacity,
      visibility: g.el.style.visibility,
      panes: g.panesEl.style.display,
    }
    console.warn('[ember] active tab was off stage; snapping it back', entry)
    window.ember.diag.log({ kind: 'offstage', ...entry })
    // Every tab lands where it was going; the loop then sees nothing moving and ends.
    for (const other of this.groups) {
      other.slide.set(other.id === g.id ? 0 : other.slide.target || -60)
      other.pop.set(other.id === g.id ? 1 : other.pop.target)
    }
    this.applyPaneStyles()
    if (stalled || endless) {
      this.paneUnsub?.()
      this.paneUnsub = null
      Session.frozen = false
    }
    g.refit()
  }

  /**
   * The springs say the tab is on stage; is it? A tab seen 60% up with its springs at
   * rest and its styles right was moved by something else: a scrolled ancestor, a
   * layout that came out short, a transform from elsewhere. Measured, not inferred:
   * the tab's box against the stage's. When they disagree, everything that could have
   * moved it is reset, and what was found goes to the log so the cause can be read.
   */
  private lastGeometryFixAt = 0
  private ensureGeometry(g: Group): void {
    const sb = this.stack.getBoundingClientRect()
    const gb = g.el.getBoundingClientRect()
    if (sb.height < 50) return
    const dy = gb.top - sb.top
    const dx = gb.left - sb.left
    const dh = gb.height - sb.height
    if (Math.abs(dy) < 2 && Math.abs(dx) < 2 && Math.abs(dh) < 2) return
    const now = performance.now()
    if (now - this.lastGeometryFixAt < 2000) return
    this.lastGeometryFixAt = now
    const scrolled = [this.stack, g.el, g.panesEl, ...g.panesEl.children]
      .filter((e): e is HTMLElement => e instanceof HTMLElement && (e.scrollTop !== 0 || e.scrollLeft !== 0))
      .map((e) => `${e.className}:${e.scrollTop}/${e.scrollLeft}`)
    const entry = {
      id: g.id,
      surface: g.isTodo ? 'todo' : g.isNote ? 'note' : 'shell',
      dy: Math.round(dy),
      dx: Math.round(dx),
      dh: Math.round(dh),
      stack: [Math.round(sb.left), Math.round(sb.top), Math.round(sb.width), Math.round(sb.height)],
      group: [Math.round(gb.left), Math.round(gb.top), Math.round(gb.width), Math.round(gb.height)],
      win: [window.innerWidth, window.innerHeight],
      transform: getComputedStyle(g.el).transform,
      inlineTransform: g.el.style.transform,
      opacity: g.el.style.opacity,
      scrolled,
      slide: g.slide.value,
      pop: g.pop.value,
      loop: !!this.paneUnsub,
      frozen: Session.frozen,
      hasFocus: document.hasFocus(),
      hidden: document.hidden,
      panel: g.panel ? { open: g.panel.isOpen, flex: g.panel.el.style.flex, transform: g.panel.el.style.transform } : null,
    }
    console.warn('[ember] active tab is not where the stage is; resetting', entry)
    window.ember.diag.log({ kind: 'geometry', ...entry })
    for (const e of [this.stack, g.el, g.panesEl, ...g.panesEl.children]) {
      if (e instanceof HTMLElement) {
        e.scrollTop = 0
        e.scrollLeft = 0
      }
    }
    g.slide.set(0)
    g.pop.set(1)
    this.applyPaneStyles()
    g.refit()
  }

  /** The empty state, shown when the last tab goes; its button takes focus so Enter opens one. */
  private showEmpty(on: boolean): void {
    // The first run takes the empty desk's place until setup is done.
    if (this.firstRun) {
      this.firstRun.el.hidden = !on
      on = false
    }
    if (this.emptyEl.hidden === !on) return
    this.emptyEl.hidden = !on
    if (on) this.emptyEl.querySelector<HTMLButtonElement>('.ember-empty-new')?.focus()
  }

  /** Apply a new card order to the underlying group list. */
  /** A tab's recent messages and actions, oldest first: what the assistant and a coordinator read. */
  private tabLines(id: string, limit: number): string[] {
    const g = this.groups.find((x) => x.id === id)
    if (!g) return []
    const lines = (this.phone?.recent(id, limit) ?? []).flatMap((e): string[] => {
      switch (e.k) {
        case 'you':
          return [`ASKED: ${e.text}`]
        case 'say':
          return e.text ? [`CLAUDE: ${e.text}`] : []
        case 'act':
          return [`DID: ${e.label}`]
        case 'agent':
          return [`SUBAGENT ${e.state === 'run' ? 'started' : 'finished'}: ${e.label}`]
        case 'obj':
          return [`SHOWED: ${e.title}`]
        case 'steps':
          return [`PLAN ${e.title}: ${e.steps.map((st) => `[${st.status}] ${st.text}`).join('; ')}`]
        case 'note':
          return [`NOTE: ${e.text}`]
        default:
          return []
      }
    })
    // A tab with no transcript yet (a shell, an agent still starting): what is on its screen.
    if (!lines.length && g.focused) return ['SCREEN:', ...g.focused.visibleText().split(/\r?\n/).filter((l) => l.trim()).slice(-limit)]
    return lines
  }

  private reorderGroups(ids: string[]): void {
    // The dragged order for the tabs the sidebar shows; any tab it does not list keeps its
    // place after them. Refusing a partial list here made a dropped card snap back.
    const next = ids.map((id) => this.groups.find((g) => g.id === id)).filter((g): g is Group => !!g)
    const rest = this.groups.filter((g) => !next.includes(g))
    this.groups.length = 0
    this.groups.push(...next, ...rest)
  }

  /** Push the configured slide feel onto a group's springs. */
  private tuneGroup(group: Group): void {
    const { slideStiffness, slideDamping } = this.config.motion
    group.slide.stiffness = slideStiffness
    group.slide.damping = slideDamping
    this.deferPanel(group)
  }

  /**
   * Give a tab its panel later, not now.
   *
   * The panel is a <webview>, and attaching one spawns a guest process — 150 to 280ms
   * that used to land in the first frame of the tab's entrance, which is why that one
   * animation stayed janky after everything else was smooth. A push or the panel switch
   * creates it on demand anyway; this only makes sure it exists before the person reaches
   * for it, at a moment when nothing is moving.
   */
  private deferPanel(group: Group): void {
    const build = () => {
      if (group.panel || !this.groups.includes(group)) return
      if (this.paneUnsub) {
        window.setTimeout(build, 500)
        return
      }
      group.ensurePanel(this.panelHooks(group))
    }
    window.setTimeout(() => {
      if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(build, { timeout: 3000 })
      else build()
    }, 1200)
  }

  /**
   * What a tab's panel is allowed to do to the tab.
   *
   * Relaying out is the old half. The new half is that a press on the panel types into
   * the shell beside it — which is what makes it a place to work from rather than a
   * picture to look at. It goes to the focused pane of the tab that owns the panel, so
   * a panel can never type into a session you are not looking at through it.
   */
  private panelHooks(group: Group): PanelHooks {
    return {
      onLayout: () => this.startPaneMotion(),
      onSend: (text, submit) => this.sendToSession(group, text, submit),
      onResize: (fraction, done) => this.resizePanels(fraction, done),
    }
  }

  /**
   * The panel's edge was dragged.
   *
   * The width is one setting shared by every tab, so every open panel follows the drag,
   * not only the one whose edge was taken. While the pointer is down the change is
   * local — `applyPanel` at rest simply follows the new share — and the terminals are
   * refitted only on release, since every intermediate refit is a pty resize per pane.
   * Release also writes the setting, through the same door the Settings slider uses,
   * so the config-change round trip is what makes it stick.
   */
  private resizePanels(fraction: number, done: boolean): void {
    const width = Math.round(fraction * 1000) / 1000
    this.config = { ...this.config, panel: { ...this.config.panel, width } }
    for (const g of this.groups) g.applyPanel(width)
    if (!done) return
    for (const g of this.groups) g.refit()
    this.settings.sync(this.config)
    window.ember.saveConfig(this.config)
  }

  /**
   * Type a line into a tab's shell, optionally pressing Enter.
   *
   * Newlines are collapsed rather than passed through: the Claude prompt is a line
   * editor that treats Enter as send, so a two-line message would arrive as one line
   * and one orphaned fragment.
   */
  private sendToSession(group: Group, text: string, submit: boolean): void {
    const session = group.focused
    const line = text.replace(/\s*\r?\n\s*/g, ' ').trim()
    if (!session || !line) return
    // A probe that asked to see what would be typed gets it here instead of a terminal.
    if (this.probeSends) {
      this.probeSends.push({ tab: group.id, text: line, submit })
      return
    }

    if (!submit) {
      window.ember.write(session.id, `${line} `)
      session.focus()
      sound.play('toggle')
      return
    }

    // The Enter goes in a separate write, a beat later. `${line}\r` in one go works
    // against PowerShell — which is all the panel probe covered — but not against Claude
    // Code, whose TUI reads a burst ending in CR as a *paste* and turns the carriage
    // return into a newline in the composer. The button then looks like it did nothing
    // while the text sits in the prompt, and the panel's whole point is that pressing
    // something makes it happen.
    window.ember.write(session.id, line)
    window.setTimeout(() => window.ember.write(session.id, '\r'), App.SUBMIT_GAP_MS)
    sound.play('toggle')
  }

  /** What canvas buttons would have typed, while a probe records them (`__ember.recordSends`). */
  private probeSends: Array<{ tab: string; text: string; submit: boolean }> | null = null

  /** Gap between typing a line and pressing Enter, so a TUI stops reading it as a paste. */
  private static readonly SUBMIT_GAP_MS = 140

  /**
   * Type what a panel document asked for — a page the model wrote, not the user.
   *
   * Three things a press on Ember's own UI does not need. Control characters go: a byte
   * below space is a keystroke to a terminal (Ctrl+C, Escape, an arrow), not text. Enter is
   * pressed only when an agent's prompt is what is listening; a plain shell gets the words
   * and the user presses Enter, because there they would run as a command. And a line
   * starting with `!` is refused while an agent runs, since Claude Code (and Gemini's CLI)
   * run that as a shell command without asking anyone.
   */
  private actToSession(group: Group, raw: string, submit: boolean): void {
    // eslint-disable-next-line no-control-regex
    const text = raw.replace(/\s*\r?\n\s*/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim()
    const session = group.focused
    if (!session || !text) return
    const agent = session.activity.current.isClaude
    if (agent && text.startsWith('!')) {
      this.flashToast('A panel tried to run a shell command in the session; ignored.')
      return
    }
    this.sendToSession(group, text, submit && agent)
  }

  /**
   * Is the user in the document that sent this act, and did they just press something?
   *
   * The act secret only proves which document spoke. Its scripts can speak whenever they
   * like, so the act must also follow a real press in that document's frame. For the
   * panel's webview main saw the press itself and says so (`gesture`). For a frame in a
   * Loom canvas this window does: pressing inside a frame focuses it here and hands this
   * window a user activation too, neither of which a script in the frame can fake.
   */
  private actHasGesture(act: { doc?: string; gesture?: boolean }): boolean {
    const el = document.activeElement
    if (!act.doc || !el) return false
    const shows = (url: string): boolean => {
      try {
        const u = new URL(url)
        return u.hostname === '127.0.0.1' && u.pathname === `/doc/${act.doc}`
      } catch {
        return false
      }
    }
    if (el.tagName === 'WEBVIEW') {
      let url = ''
      try {
        url = (el as unknown as { getURL(): string }).getURL()
      } catch {
        return false
      }
      return act.gesture === true && shows(url)
    }
    if (el instanceof HTMLIFrameElement) {
      return shows(el.src) && document.hasFocus() && navigator.userActivation?.isActive === true
    }
    return false
  }

  /**
   * Route pushes from the bridge to the tab that asked for them.
   *
   * A push can arrive for a tab that is not on screen — that is the useful case, not an
   * edge case, since the whole point of a background session is that it works while you
   * are elsewhere. It opens its own panel regardless and is simply there when you switch
   * back.
   */
  private wirePanel(): void {
    // A session's status line reporting in. Kept by tab, dropped with the tab; the card
    // reads it on its next refresh.
    window.ember.claude.onStatus((status) => {
      if (!this.groups.some((g) => g.id === status.tabId)) return
      this.claudeByTab.set(status.tabId, status)
    })

    void this.countTodo()

    window.ember.panel.onPush((push) => {
      const group = this.groups.find((g) => g.id === push.tabId)
      if (!group) return
      // In a Loom tab what the session shows goes on its canvas, inline, not beside it.
      if (group.loom) {
        group.loom.push(push)
        if (group.id !== this.activeId) sound.play('open')
        return
      }
      const panel = group.panel ?? group.ensurePanel(this.panelHooks(group))
      panel.push(push, this.config.panel.autoOpen)
      this.startPaneMotion()
      // A screenshot caught by the image hook is not news worth a sound, or the phone.
      if (push.quiet) {
        this.syncTabs()
        return
      }
      if (group.id !== this.activeId) sound.play('open')
      // And onto the phone, if one is watching this tab. The whole reason the panel is
      // pushed without being asked for is that he should not have to think to look at it;
      // that argument does not stop applying when he is holding the phone instead.
      if (push.tabId === this.activeId) void this.remote.panel(push)
    })

    window.ember.panel.onClear(({ tabId }) => {
      const group = this.groups.find((g) => g.id === tabId)
      if (group?.loom) {
        group.loom.clear()
        return
      }
      group?.panel?.clear()
      this.startPaneMotion()
      if (tabId === this.activeId) void this.remote.clearPanel()
    })

    // The way back in. A panel document cannot reach this process directly — it is on
    // the bridge's origin inside a webview, which is the point — so what the user did
    // to it comes round through main and lands here.
    window.ember.panel.onAct((act) => {
      const group = this.groups.find((g) => g.id === act.tabId)
      if (!group) return
      if (!this.actHasGesture(act)) {
        console.warn('[ember] panel act refused: no press in that document')
        return
      }
      this.actToSession(group, act.text ?? '', act.submit !== false)
    })
  }

  /**
   * The links that arrive from outside the window: the phone, `ember` and `notes` typed in
   * a shell, and notes changed on disk.
   */
  private wireLinks(): void {
    // The phone link comes up at boot and stays up. It is not started on demand because
    // the demand arrives from the other side: the point is that the user can reach a laptop
    // that has been sitting untouched for hours.
    if (PHONE_LINK) void window.ember.remote.account().then((account) => this.remote.start(account))

    // `note`/`notes`, typed in any shell, arriving via the bridge. A shell cannot open a
    // tab; it says what it wants and this decides what that means.
    // Coming back from hidden (frames stop while the window is): everything lands.
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) this.ensureOnStage(true)
    })
    window.ember.cmd.onRun((e) => {
      void this.runCli(e.words, e.tabId).then(
        (result) => window.ember.cmd.reply(e.reqId, { result }),
        (err: unknown) => window.ember.cmd.reply(e.reqId, { result: '', error: err instanceof Error ? err.message : String(err) }),
      )
    })
    window.ember.notes.onOpen(async ({ mode, text, id, tabId }) => {
      // In the tab that asked, over its shell — the way `claude` runs where it was typed.
      // A request with no tab (the palette) lands on the tab you are looking at.
      const asked = this.groups.find((g) => g.id === tabId) ?? this.activeGroup
      // Never over a session: a Loom tab's canvas and the list would draw over each other.
      // The list opens in a tab of its own instead.
      const group = asked?.loom ? null : asked
      if (mode === 'todo') await this.openTodoIn(group)
      else await this.openNotesIn(group, mode ?? 'list', text, id)
    })
    window.ember.notes.onChanged((e) => {
      if (e.id.toLowerCase() === 'todo.md') void this.countTodo()
      for (const g of this.groups) {
        void g.note?.external(e)
        if (e.id.toLowerCase() === 'todo.md') void g.todo?.external()
      }
    })
  }

  /** What the left column should be, given everything that can claim it. */
  private columnWidth(): number {
    if (document.body.classList.contains('is-zen')) return 0
    return document.body.classList.contains('sidebar-mini') ? App.MINI_SIDEBAR_PX : this.config.window.sidebarWidth
  }

  /** A brief typed into an agent's prompt: one line, then Enter on its own, as a person would. */
  private typeTask(sessionId: string, task: string): void {
    window.ember.write(sessionId, task.replace(/\s*\r?\n\s*/g, ' ').trim())
    window.setTimeout(() => window.ember.write(sessionId, '\r'), App.SUBMIT_GAP_MS)
  }

  /**
   * Open a tab, start the default agent in it, and give it the brief — without waiting for
   * it. Coming up takes several seconds; the brief goes in when the agent is on screen.
   */
  private async startSession(task: string, cwd: string, name: string, agentId?: AgentId): Promise<string> {
    const group = await this.newGroup(undefined, cwd || undefined)
    if (name) group.customTitle = name.slice(0, 40)
    const session = group.focused
    if (!session) return ''
    // Start the chosen agent, then wait for it to come up before briefing it. Typing the
    // brief at a shell prompt would run it as a command.
    const agent = AGENTS[agentId ?? this.config.agent.default] ?? AGENTS.claude
    window.ember.write(session.id, `${[agent.bin, ...(agent.unattended ?? [])].join(' ')}\r`)
    void this.briefWhenOnScreen(group.id, session.id, task)
    return group.id
  }

  /**
   * A todo item becomes an agent session: a new tab in this tab's folder, briefed with
   * the item and told how to tick it when it is done.
   */
  private async claudeFor(item: string): Promise<void> {
    const text = item.trim()
    if (!text) return
    const cwd = this.activeGroup?.focused?.cwd || ''
    const key = text.split(/\s+/).slice(0, 5).join(' ').replace(/"/g, '')
    const brief =
      `Take care of this item from my todo list: "${text}". ` +
      'Work it through to done. If it needs a decision or something only I can do, stop and tell me exactly what. ' +
      `When it is done, run: todo done "${key}"`
    await this.startSession(brief, cwd, text.slice(0, 40))
    this.flashToast(`${(AGENTS[this.config.agent.default] ?? AGENTS.claude).name} is starting on: ${text.slice(0, 70)}`)
  }

  /**
   * Hand a new session its brief once the agent is up: its card says so (the shim
   * announces it in the title) and it has sat still for a moment — a TUI that is still
   * drawing its first screen swallows typed input.
   */
  private async briefWhenOnScreen(tabId: string, sessionId: string, task: string): Promise<void> {
    let upSince = 0
    let asked = false
    // Up to ten minutes: a first run in a folder can stop on a trust prompt that only the
    // person may answer, and they may be away from the keyboard.
    for (let i = 0; i < 1200; i++) {
      await new Promise((r) => window.setTimeout(r, 500))
      const group = this.groups.find((g) => g.id === tabId)
      const session = group?.panes.find((p) => p.id === sessionId)
      if (!group || !session) return
      const a = session.activity.current
      // Showing a picker of its own (a trust prompt, a login): the answer is the person's,
      // and a brief typed now would land in the picker.
      if (a.agent && (a.attention === 'question' || a.attention === 'permission')) {
        if (!asked) {
          asked = true
          this.flashToast(`"${group.displayTitle}" is asking you something before it can start — answer it and the brief goes in.`)
        }
        upSince = 0
        continue
      }
      if (!a.agent || a.state === 'working') {
        upSince = 0
        if (!a.agent && i > 90) break
        continue
      }
      upSince ||= performance.now()
      if (performance.now() - upSince < 2500) continue
      if (task) this.typeTask(sessionId, task)
      return
    }
    this.flashToast('The new session never finished starting — have a look at it.')
  }

  /**
   * Turn what was said about a tab — its id, its position or part of its title — into a
   * real tab id.
   */
  private resolveTab(said: string): string | null {
    if (!said) return null
    const want = said.trim().toLowerCase()
    const byId = this.groups.find((g) => g.id.toLowerCase() === want)
    if (byId) return byId.id

    const n = Number(want.replace(/[^0-9]/g, ''))
    if (Number.isFinite(n) && n >= 1 && n <= this.groups.length) return this.groups[n - 1]!.id

    const byTitle = this.groups.find((g) => g.displayTitle.toLowerCase().includes(want))
    return byTitle?.id ?? null
  }

  /**
   * Change the width of the left column.
   *
   * It used to animate as a grid track, a CSS variable stepped by a spring every frame.
   * Every one of those frames laid the whole window out again — and inside the stage that
   * meant resizing the terminals and, with a panel open, the webview, which is a
   * cross-process resize. Measured, those slides ran at a steady 30ms a frame.
   *
   * Now layout happens once. The track jumps straight to its final width, the column and
   * the stage are measured before and after, and each is given a transform equal to the
   * distance it just moved — so on screen nothing has moved yet. Springs then take those
   * transforms to zero, and the compositor does the slide with no layout in it at all.
   */
  private setColumn(width: number, animate = true): void {
    const sidebarRect = this.sidebar.el.getBoundingClientRect()
    const before = animate ? { sidebar: sidebarRect.left, stack: this.stack.getBoundingClientRect().left } : null
    const fromWidth = this.shifting ? this.sidebarWidth.value : sidebarRect.width
    this.columnW = Math.max(0, width)
    document.documentElement.style.setProperty('--sidebar-w', `${this.columnW}px`)
    if (!before) {
      this.finishShift()
      return
    }
    // The sidebar keeps its old width for now and eases to the new one; the track under it
    // is already final, so the stage has laid out once and will not again.
    this.sidebarWidth.set(fromWidth)
    this.sidebarWidth.to(this.columnW)
    this.sidebar.el.style.width = `${fromWidth.toFixed(1)}px`
    // Reading the rectangles is what makes layout happen, once, right here.
    const after = { sidebar: this.sidebar.el.getBoundingClientRect().left, stack: this.stack.getBoundingClientRect().left }
    this.shifts.sidebar.set(before.sidebar - after.sidebar)
    this.shifts.sidebar.to(0)
    this.shifts.stack.set(before.stack - after.stack)
    this.shifts.stack.to(0)
    for (const el of [this.sidebar.el, this.stack]) el.classList.add('is-shifting')
    this.shifting = true
    this.startPaneMotion()
  }

  private finishShift(): void {
    this.shifting = false
    for (const el of [this.sidebar.el, this.stack]) {
      el.style.transform = ''
      el.classList.remove('is-shifting')
    }
    this.sidebar.el.style.width = ''
    this.sidebar.syncPlateNow()
  }

  /**
   * The Visualize button: `/visualize` typed into the focused Claude session and sent, the
   * same way a panel's own buttons type. The skill decides what "this" is from the
   * conversation, so the button needs no argument.
   */
  private visualizeHere(): void {
    const session = this.activeGroup?.focused
    const agent = session?.activity.current.agent
    if (!session || !agent) {
      this.flashToast('Visualize needs an agent session in this tab')
      return
    }
    // Claude Code has the skill as a slash command; the others are asked in words, and
    // the panel's MCP instructions tell them the rest.
    window.ember.write(
      session.id,
      agent === 'claude' ? '/visualize' : 'Put what you just explained on the Ember panel with show_panel, as a diagram, table or mockup — whichever fits.'
    )
    window.setTimeout(() => window.ember.write(session.id, '\r'), App.SUBMIT_GAP_MS)
    session.focus()
  }

  private togglePanel(): void {
    const group = this.activeGroup
    if (!group) return
    group.ensurePanel(this.panelHooks(group)).toggle()
    this.startPaneMotion()
  }

  /** Arm "point at something on the panel and talk about it". */
  private togglePanelPicking(): void {
    const panel = this.activeGroup?.panel
    if (!panel?.hasContent) {
      this.flashToast('Nothing on the panel to point at yet')
      return
    }
    panel.togglePicking()
  }

  /** Point the focus ring at the focused pane, but only when there is a choice. */
  private updateFocusRing(): void {
    const group = this.activeGroup
    if (!group || !group.isSplit) {
      this.focusRing.hide()
      return
    }
    this.focusRing.track(group.focused?.el ?? null)
  }

  /** An empty name clears the override and hands the title back to the shell. */
  private renameGroup(id: string, title: string): void {
    const group = this.groups.find((g) => g.id === id)
    if (!group) return
    group.customTitle = title || null
    this.syncTabs()
  }

  private beginRename(): void {
    if (this.activeId) this.sidebar.beginRename(this.activeId)
  }

  /** Hide every piece of chrome so only the terminal remains. */
  private toggleZen(): void {
    const zen = document.body.classList.toggle('is-zen')
    this.setColumn(this.columnWidth())
    window.setTimeout(() => this.groups.forEach((g) => g.refit()), 300)
    this.flashToast(zen ? 'Zen mode — Ctrl+Shift+Enter to exit' : 'Zen mode off')
  }

  private toggleZoom(): void {
    this.activeGroup?.toggleZoom()
    this.startPaneMotion()
  }

  /** Move the viewport to the previous/next command mark. */
  private jumpCommand(dir: 1 | -1): void {
    const s = this.activeGroup?.focused
    if (!s) return
    const from = s.term.buffer.active.viewportY
    const target = s.blocks.step(from, dir)
    if (!target) {
      this.flashToast(dir === 1 ? 'No later command' : 'No earlier command')
      return
    }
    s.jumpToRow(target.markRow)
    sound.play('switch')
  }

  private copyLastOutput(): void {
    const text = this.activeGroup?.focused?.lastOutputText() ?? ''
    if (!text) return
    void navigator.clipboard.writeText(text)
    this.flashToast(`Copied ${text.split('\n').length} lines`)
  }

  private flashToast(message: string): void {
    const el = document.createElement('div')
    el.className = 'ember-toast'
    el.textContent = message
    document.body.appendChild(el)
    requestAnimationFrame(() => el.classList.add('is-in'))
    window.setTimeout(() => {
      el.classList.remove('is-in')
      window.setTimeout(() => el.remove(), 300)
    }, 1600)
  }

  /** Run the group/sidebar springs until everything has come to rest. */
  private startPaneMotion(): void {
    if (this.paneUnsub) return
    // Nothing heavy while anything moves: see Session.frozen.
    Session.frozen = true
    this.motionStartedAt = performance.now()
    this.lastMotionAt = this.motionStartedAt
    this.paneUnsub = ticker.add((dt) => {
      let moving = false
      this.lastMotionAt = performance.now()

      if (this.shifting) {
        const els = { sidebar: this.sidebar.el, stack: this.stack }
        let live = false
        for (const key of ['sidebar', 'stack'] as const) {
          const sp = this.shifts[key]
          sp.step(dt)
          if (!sp.settled) live = true
          els[key].style.transform = `translate3d(${sp.value.toFixed(2)}px, 0, 0)`
        }
        this.sidebarWidth.step(dt)
        if (!this.sidebarWidth.settled) live = true
        this.sidebar.el.style.width = `${Math.max(0, this.sidebarWidth.value).toFixed(1)}px`
        // The cards just changed width; the plate under the selected one follows this frame.
        this.sidebar.syncPlateNow()
        if (live) moving = true
        else this.finishShift()
      }

      this.ambient.step(dt)
      if (!this.ambient.settled) moving = true
      this.fx.style.setProperty('--fx-ambient', this.ambient.value.toFixed(3))

      for (const g of this.groups) {
        try {
          g.slide.step(dt)
          g.pop.step(dt)
          if (g.stepZoom(dt)) moving = true
          if (g.panel?.step_(dt)) moving = true
          g.applyPanel(this.config.panel.width)
          if (!g.slide.settled || !g.pop.settled) moving = true
        } catch (err) {
          // The ticker would catch this, but only after skipping the rest of the frame:
          // the style pass below would never run again and every tab would freeze where
          // it was. Land this one and carry on with the others.
          console.error('[ember] a tab threw while moving; landing it', { id: g.id, err })
          g.slide.set(g.slide.target)
          g.pop.set(g.pop.target)
        }
      }
      try {
        this.applyPaneStyles()
      } catch (err) {
        console.error('[ember] the pane style pass threw', err)
      }

      if (!moving) {
        this.paneUnsub?.()
        this.paneUnsub = null
        Session.frozen = false
        // A frame later, not in this one: the frame in which a motion lands is already
        // paying for its landing (a panel re-entering the flow, a column's layout), and a
        // refit on top — a pty resize per pane — made that one frame the heaviest of the
        // whole animation. Nobody can tell the terminal refitted 16ms later.
        requestAnimationFrame(() => {
          if (this.paneUnsub) return
          this.groups.forEach((g) => g.refit())
          // The repaint in activate() happens while the pane is still off at 85% and being
          // composited into position. Do it again once it has landed, so the frame that
          // comes to rest is one this app painted in full rather than one it inherited.
          this.activeGroup?.repaint()
        })
      }
    })
  }

  private applyPaneStyles(): void {
    const blurMax = this.config.motion.switchBlur
    for (const g of this.groups) {
      const isActive = g.id === this.activeId
      // A tab that is not the active one, at rest, still on screen: it never got its
      // slide out (a tab was switched in by a path that did not move it) and would sit
      // visibly under the one you are on. Move it off.
      if (!isActive && g.slide.settled && Math.abs(g.slide.value) < 1) g.slide.set(-60)
      const off = g.slide.value
      const away = Math.min(1, Math.abs(off) / 60)
      const el = g.el

      // Strictly vertical. Any scale here reads as horizontal motion — a 5% shrink on
      // a 2300px pane moves each edge ~57px sideways — so the entrance is expressed
      // as a rise rather than a zoom, and the switch is a pure translate.
      const rise = (1 - g.pop.value) * 4
      el.style.transform = `translate3d(0, ${(off + rise).toFixed(2)}%, 0)`
      // Floored at 1% for a tab that is on its way in or out: at exactly 0 Chromium culls
      // the layer and drops the terminal's GPU surface, and bringing it back cost a 300ms
      // frame at the start of every entrance. A parked tab is hidden outright below.
      const parkedNow = !isActive && away >= 1
      const alpha = Math.max(0, 1 - away * 1.25) * Math.min(1, g.pop.value * 1.6)
      el.style.opacity = (parkedNow ? 0 : Math.max(0.01, alpha)).toFixed(3)
      el.style.filter = blurMax > 0 && away > 0.02 ? `blur(${(away * blurMax).toFixed(2)}px)` : ''
      el.classList.toggle('is-active', isActive)
      el.style.pointerEvents = isActive ? 'auto' : 'none'
      const parked = !isActive && away >= 1
      el.style.visibility = parked ? 'hidden' : 'visible'
      // A parked tab's terminals leave layout entirely. `visibility: hidden` alone is not
      // enough: xterm pauses its renderer on an IntersectionObserver, and a hidden element
      // still intersects, so every background tab kept drawing every damaged row into a
      // WebGL canvas nobody could see — and a session streaming in a tab you are not
      // looking at competed for the frame with the one you are typing into. Out of layout
      // it stops intersecting, xterm parks it, and only the parser keeps running. The
      // panel is left alone: a webview does not take kindly to display:none.
      g.setParked(parked && this.parking)
      el.style.zIndex = isActive ? '2' : '1'
    }
  }

  /** Fetch git status for any cwd we have not looked at recently. */
  private refreshGit(now: number): void {
    // Main caches git for 4s, so polling at the 5Hz activity rate meant nineteen of every
    // twenty round-trips were guaranteed cache hits — an IPC hop per session per tick to
    // be told what we already knew. Ask at the rate the answer can actually change.
    if (now - this.lastGitAt < App.GIT_POLL_MS) return
    this.lastGitAt = now

    for (const s of this.allSessions) {
      const cwd = s.cwd || s.initialCwd
      if (!cwd || this.gitPending.has(cwd)) continue
      this.gitPending.add(cwd)
      void window.ember
        .gitStatus(cwd)
        .then((st) => this.gitByCwd.set(cwd, st))
        .finally(() => this.gitPending.delete(cwd))
    }
  }

  private syncTabs(): void {
    const now = performance.now()
    this.refreshGit(now)
    this.showEmpty(this.groups.length === 0)
    this.ensureOnStage()

    // The tab you are watching cannot be waiting for you — you are already there.
    // Attention used to clear only when you switched *to* a group, so the session you
    // were sitting in front of went on claiming it needed you indefinitely.
    if (document.hasFocus()) this.activeGroup?.acknowledge()

    // Every tab is a card — sessions, and the todo list and notes as tabs
    // of their own — so all of them are switched between the same way.
    const models: CardModel[] = this.groups.map((g) => {
      const activity = g.aggregate(now)
      const focused = g.focused
      const cwd = focused?.cwd || focused?.initialCwd || ''
      // A tab running an agent on its canvas is that agent in a folder ("Claude Code · folder"),
      // not the shell under its canvas. A named session is just its name; the folder then goes
      // on the card's second line.
      const cc = !g.isSplit ? g.loom?.claudeCard : null
      const folder = cc ? folderName(cc.folder) : ''
      const named = !!cc && !g.customTitle && !!cc.title
      const proj = this.desk.card(g.id)
      const card: CardModel = {
        id: g.id,
        title: cc && !g.customTitle ? `${cc.title || `${cc.agent}${folder ? ` · ${folder}` : ''}`}${cc.cli ? ' (CLI)' : ''}` : g.displayTitle,
        folder: named ? folder : undefined,
        subtitle: cc ? folder : g.isSplit ? `${g.panes.length} panes` : (focused?.profile.name ?? ''),
        // A note or the todo list has no shell to take its colour from, so each takes a
        // theme colour of its own: a different kind of thing should read as one.
        accent: g.isTodo
          ? this.config.theme.cyan
          : g.isNote
            ? this.config.theme.yellow
            : (focused?.profile.accent ?? this.config.theme.cursor),
        kind: g.isTodo ? 'todo' : g.isNote ? 'note' : 'shell',
        activity,
        paneCount: g.panes.length,
        reaction: this.reactionFor(g, now),
        git: this.gitByCwd.get(cwd) ?? null,
        url: focused?.urls[focused.urls.length - 1] ?? null,
        unread: g.id === this.activeId ? 0 : g.panes.reduce((n, p) => n + p.unread, 0),
        // Only while Claude Code runs there: once it exits the tab is a terminal again.
        claude: this.config.claude.statusLine && (!g.loom || g.loom.isClaude) ? (this.claudeByTab.get(g.id) ?? null) : null,
        need: needOf(activity.state, activity.attention, !!g.loom?.asksQuestions),
      }
      // A tab of a project says what it is to it: "Coordinator", or the thread's title with
      // what it last reported. The tab's own need (a permission, a question) comes first.
      if (!proj) return card
      return { ...card, title: proj.title, folder: proj.folder, role: proj.role, need: card.need ?? proj.need }
    })
    this.sidebar.render(models, this.activeId)
    this.sidebar.renderNav(this.activePlace(), { todo: this.todoOpen })

    // Narration is only audible for the tab on screen, so the speech layer has to know
    // which that is — checked on the activity tick rather than only on switch, so it
    // cannot drift out of step with what is actually being shown.

    this.updateFocusRing()

    const needy = models.filter((m) => m.activity.state === 'attention' && m.id !== this.activeId)
    document.body.classList.toggle('has-attention', needy.length > 0)

    // No desktop toast and no taskbar flash: Ember is meant to be on screen all the
    // time, so the card's own amber state plus the chime is the signal. A duplicate
    // in the notification centre would just be noise to dismiss later.
    // One chime per session per minute, at most.
    //
    // The old code re-armed the moment a session left the attention state, so any
    // flicker in detection produced a fresh chime — which is what made it feel random.
    // A hard cooldown means even a mis-detection costs you one sound, not a stream,
    // and a session that genuinely still wants you is already saying so on its card.
    // And once per episode: a finished tab stays "finished" until you look at it, and must
    // not chime every minute while it waits. Back at work, it may chime again.
    for (const m of models) if (m.activity.state === 'working') this.chimedFor.delete(m.id)
    for (const m of needy) {
      const key = m.activity.attention ?? ''
      if (this.chimedFor.get(m.id) === key) continue
      const last = this.notifiedGroups.get(m.id) ?? 0
      if (now - last < App.ATTENTION_COOLDOWN_MS) continue
      this.notifiedGroups.set(m.id, now)
      this.chimedFor.set(m.id, key)
      sound.play('attention')
    }

    if (this.config.effects.ambient) {
      // Ambient tint tracks how much output is flowing right now.
      const busy = this.groups.filter((g) => g.aggregate(now).state === 'working').length
      this.ambient.to(Math.min(1, busy / Math.max(1, this.groups.length)))
      this.startPaneMotion()
    }
  }

  private reactionFor(g: Group, now: number): { kind: 'ok' | 'fail'; age: number } | null {
    const s = g.focused
    if (!s || !s.outcome) return null
    const age = (now - s.outcomeAt) / 1000
    if (age > 1.6) {
      s.outcome = null
      return null
    }
    return { kind: s.outcome, age }
  }

  private cycle(delta: number): void {
    if (this.groups.length < 2) return
    const cur = this.activeId ? this.indexOf(this.activeId) : 0
    const next = (cur + delta + this.groups.length) % this.groups.length
    void this.activate(this.groups[next]!.id)
  }

  private focusPane(delta: number): void {
    const group = this.activeGroup
    if (!group || !group.isSplit) return
    const idx = group.panes.findIndex((p) => p.id === group.focused?.id)
    const next = group.panes[Math.min(group.panes.length - 1, Math.max(0, idx + delta))]
    if (next) {
      group.focus(next.id)
      next.focus()
    }
  }

  /** Type into every pane of the active group at once. */
  private swallowPasteUntil = 0

  /**
   * Paste with terminal semantics: LF becomes CR, as xterm's own paste does.
   *
   * An image, though, cannot travel as text. When the clipboard holds one (a screenshot,
   * a copied picture) and Claude Code is in the tab, Claude is sent its own image-paste
   * key, Alt+V on Windows: it reads the clipboard itself and attaches the picture as
   * "[Image #n]", exactly as it would natively (Codex: its own Ctrl+V). The canvas shows
   * a thumbnail of it just above the divider
   * until the message goes.
   */
  private pasteClipboard(): void {
    void (async () => {
      const group = this.activeGroup
      const session = group?.focused
      const agent = group?.loom?.host.onAgent
      if (session && group?.loom && agent) {
        try {
          const items = await navigator.clipboard.read()
          const text = items.some((i) => i.types.includes('text/plain'))
          const img = items.find((i) => i.types.some((t) => t.startsWith('image/')))
          if (img && !text) {
            // The TUI reads the clipboard itself (Claude Code on Alt+V, Codex on Ctrl+V) and
            // attaches it as "[Image #n]"; the canvas keeps a thumbnail of it meanwhile.
            const blob = await img.getType(img.types.find((t) => t.startsWith('image/'))!)
            group.loom.addPasted(URL.createObjectURL(blob))
            window.ember.write(session.id, agent === 'codex' ? '\x16' : '\x1bv')
            return
          }
        } catch {
          /* no clipboard access: fall back to text */
        }
      }
      const text = await navigator.clipboard.readText()
      if (text) this.sendInput(text.replace(/\r?\n/g, '\r'))
    })()
  }

  private sendInput(text: string): void {
    const group = this.activeGroup
    if (!group) return
    const targets = this.broadcasting ? group.panes : [group.focused]
    for (const t of targets) if (t) window.ember.write(t.id, text)
  }

  /**
   * Files dropped on a terminal are typed into it as paths, the way Windows Terminal does.
   *
   * Every file drop is caught here, on the document, whether or not it lands on a pane:
   * one the page leaves alone is one Chromium answers by opening the file in the window
   * itself, and that page would get `window.ember`. Main refuses the navigation as well;
   * this is what makes it never come up. Each path is quoted for PowerShell — single
   * quotes, with any quote inside doubled — so a space or a `$` in a name stays a name.
   * Text dragged between inputs is not a file drop and goes through untouched, as do the
   * drops that a part of the page handles itself (the todo list's rows).
   */
  private wireDrop(): void {
    const files = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files')
    const paneAt = (target: EventTarget | null): { group: Group; session: Session } | null => {
      if (!(target instanceof Node)) return null
      for (const group of this.groups) {
        const session = group.panes.find((s) => s.el.contains(target))
        if (session) return { group, session }
        if (group.el.contains(target) && group.focused) return { group, session: group.focused }
      }
      return null
    }
    document.addEventListener('dragover', (e) => {
      if (!files(e)) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = paneAt(e.target) ? 'copy' : 'none'
    })
    document.addEventListener('drop', (e) => {
      if (!files(e)) return
      const handled = e.defaultPrevented
      e.preventDefault()
      if (handled) return
      const hit = paneAt(e.target)
      if (!hit) return
      const paths = [...(e.dataTransfer?.files ?? [])].map((f) => window.ember.platform.pathForFile(f)).filter(Boolean)
      if (!paths.length) return
      hit.group.focus(hit.session.id)
      hit.session.focus()
      // An agent in the tab: its prompt takes the paths (and a picture gets its thumbnail).
      if (hit.group.loom?.host.onAgent) {
        hit.group.loom.dropFiles([...(e.dataTransfer?.files ?? [])])
        return
      }
      window.ember.write(hit.session.id, `${paths.map((p) => `'${p.replace(/'/g, "''")}'`).join(' ')} `)
    })
  }

  /**
   * Everything the app can do, as one table.
   *
   * The palette shows the rows that are not hidden; `ember <words>` from a shell picks
   * the row whose `cli` matches and runs it with what follows. Titles are computed at
   * call time so a toggle reads as what it will do next.
   */
  private commandTable(): CommandSpec[] {
    return [
      ...this.contextRows(),
      { id: 'new', group: 'Session', title: 'New terminal tab', hint: 'Ctrl+Shift+T', cli: 'new [dir]', aliases: ['n', 'terminal', 'shell'], run: (a) => void this.newGroup(undefined, a.join(' ') || undefined) },
      { id: 'claude', group: 'Session', title: 'New Claude tab', cli: 'claude [dir]', aliases: ['cc', 'canvas'], run: (a) => void this.newClaudeTab(a.join(' ') || undefined) },
      { id: 'terminal', group: 'Session', title: 'New terminal', cli: 'terminal [dir]', aliases: ['shell'], run: (a) => void this.newGroup(undefined, a.join(' ') || undefined) },
      {
        id: 'project',
        group: 'Session',
        title: 'Open project…',
        hint: '@',
        cli: 'open [name]',
        aliases: ['proj'],
        run: async (a) => {
          if (!a.length) return this.palette.show('@')
          const q = a.join(' ').toLowerCase()
          const projects = await window.ember.listProjects()
          const p = projects.find((x) => x.name.toLowerCase() === q) ?? projects.find((x) => x.name.toLowerCase().includes(q))
          if (!p) throw new Error(`no project "${a.join(' ')}"`)
          await this.newGroup(undefined, p.path)
          return `Opened ${p.name}`
        },
      },
      ...this.projectRows(),
      {
        id: 'run',
        group: 'Terminal',
        title: 'Run in this pane…',
        hint: '>',
        cli: 'run <cmd>',
        run: (a) => {
          if (!a.length) return this.palette.show('>')
          const line = a.join(' ')
          this.shellHistory.unshift(line)
          this.sendInput(`${line}\r`)
        },
      },
      { id: 'split-right', group: 'Split', title: 'Split pane right', hint: 'Alt+Shift++', cli: 'split right', aliases: ['s', 'sr'], run: () => void this.splitActive('row') },
      { id: 'split-down', group: 'Split', title: 'Split pane down', hint: 'Alt+Shift+-', cli: 'split down', aliases: ['sd'], run: () => void this.splitActive('column') },
      { id: 'zoom', group: 'Split', title: 'Zoom focused pane', hint: 'Ctrl+Shift+Z', cli: 'zoom', aliases: ['z'], run: () => this.toggleZoom() },
      {
        id: 'rename',
        group: 'Session',
        title: 'Rename session',
        hint: 'F2',
        cli: 'rename [name]',
        aliases: ['r'],
        run: (a) => {
          if (!a.length) return this.beginRename()
          if (this.activeId) this.renameGroup(this.activeId, a.join(' '))
        },
      },
      { id: 'close-pane', group: 'Session', title: 'Close focused pane', hint: 'Ctrl+Shift+W', cli: 'close', aliases: ['x', 'q'], run: () => this.closeFocusedPane() },
      { id: 'find', group: 'Terminal', title: 'Find in scrollback', hint: 'Ctrl+F', cli: 'find', aliases: ['/'], run: () => this.search.show() },
      { id: 'find-all', group: 'Terminal', title: 'Search all sessions…', hint: '?', cli: 'search [text]', run: (a) => this.palette.show(`?${a.join(' ')}`) },
      { id: 'tasks', group: 'Terminal', title: 'Run a project task…', hint: '!', cli: 'task', run: () => this.palette.show('!') },
      {
        id: 'prev-cmd',
        group: 'Navigate',
        title: 'Previous command',
        hint: 'Ctrl+Up',
        run: () => this.jumpCommand(-1),
      },
      { id: 'next-cmd', group: 'Navigate', title: 'Next command', hint: 'Ctrl+Down', run: () => this.jumpCommand(1) },
      { id: 'copy-out', group: 'Terminal', title: 'Copy last command output', hint: 'Ctrl+Shift+O', cli: 'copy', aliases: ['cp'], run: () => this.copyLastOutput() },
      {
        id: 'broadcast',
        group: 'Terminal',
        title: this.broadcasting ? 'Stop broadcasting input' : 'Broadcast input to all panes',
        hint: 'Ctrl+Shift+A',
        cli: 'broadcast',
        aliases: ['bc'],
        run: () => this.toggleBroadcast(),
      },
      { id: 'sidebar', group: 'View', title: 'Toggle sidebar', hint: 'Ctrl+B', cli: 'sidebar', aliases: ['sb'], run: () => this.toggleSidebar() },
      {
        id: 'layout',
        group: 'View',
        title: this.config.agentLayout === 'side' ? 'Layout: canvas above, CLI below' : 'Layout: CLI and canvas side by side',
        hint: 'Ctrl+Shift+`',
        cli: 'layout side|stack',
        aliases: ['split', 'side'],
        run: (a) => this.setAgentLayout(a[0] === 'stack' ? 'stack' : a[0] === 'side' ? 'side' : this.config.agentLayout === 'side' ? 'stack' : 'side'),
      },
      {
        // `ember theme` names the looks; `ember theme smoke` puts one on.
        id: 'theme',
        group: 'View',
        title: 'Theme',
        hint: 'pick a look',
        cli: 'theme [name]',
        aliases: ['mode', 'th', 'look'],
        run: (a) => {
          if (!a.length) return void this.settings.show(this.config, 'Theme')
          const look = findLook(a.join(' '))
          if (!look) throw new Error(`no theme "${a.join(' ')}"; one of ${LOOKS.join(', ')}`)
          return this.setLook(look)
        },
      },
      ...LOOKS.map((look) => ({
        id: `theme-${look}`,
        group: 'View',
        title: `Theme: ${LOOK_INFO[look].name}`,
        cli: `theme ${look}`,
        hint: LOOK_INFO[look].about,
        run: () => this.setLook(look),
      })),
      {
        id: 'settings',
        group: 'View',
        title: 'Settings',
        hint: 'Ctrl+,',
        cli: 'settings [tab]',
        aliases: ['cfg'],
        run: (a) => {
          const asked = a[0]?.toLowerCase() === 'claude' ? 'agent' : a[0]?.toLowerCase()
          const tab = asked ? SETTINGS_TABS.find((t) => t.toLowerCase() === asked) : undefined
          if (a[0] && !tab) throw new Error(`no settings tab "${a[0]}"; one of ${SETTINGS_TABS.join(', ').toLowerCase()}`)
          this.settings.toggle(this.config, tab as SettingsTab | undefined)
        },
      },
      { id: 'welcome', group: 'Help', title: 'Welcome & setup', hint: 'pick your agent CLI', cli: 'welcome', aliases: ['onboarding', 'setup'], run: () => this.startFirstRun() },
      {
        id: 'agent',
        group: 'Agent',
        title: 'Choose your agent CLI',
        cli: 'agent [name]',
        run: (a) => {
          if (!a.length) return void this.settings.show(this.config, 'Agent')
          const want = a.join(' ').toLowerCase()
          const spec = Object.values(AGENTS).find((x) => x.id === want || x.bin === want || x.name.toLowerCase().includes(want))
          if (!spec) throw new Error(`no agent "${a.join(' ')}"; one of ${Object.values(AGENTS).map((x) => x.id).join(', ')}`)
          window.ember.saveConfig({ ...this.config, agent: { ...this.config.agent, default: spec.id } })
          return `Agent: ${spec.name}`
        },
      },
      { id: 'notes', group: 'Notes', title: 'All notes', cli: 'notes', run: () => void this.goPlace('notes') },
      { id: 'note-new', group: 'Notes', title: 'New note', cli: 'note [text]', run: (a) => void this.openNotesIn(this.activeGroup, 'new', a.join(' ') || undefined) },
      { id: 'assistant', group: 'Assistant', title: 'Assistant: talk to your sessions (start or end)', hint: 'Ctrl+Shift+Space', cli: 'assistant', aliases: ['voice'], run: () => this.assistant.toggle() },
      { id: 'slack', group: 'Slack', title: 'Slack: connect, or see how it is connected', cli: 'slack', run: () => this.slackSheet.show() },
      { id: 'todo', group: 'Todo', title: 'Todo list', hint: 'Ctrl+Shift+D', cli: 'todo', aliases: ['t'], run: () => void this.goPlace('todo') },
      { id: 'keys', group: 'View', title: 'Keyboard shortcuts', hint: 'F1', cli: 'keys', aliases: ['h'], run: () => this.cheatsheet.toggle() },
      {
        id: 'panel',
        group: 'View',
        title: this.activeGroup?.panel?.isOpen ? 'Hide the panel' : 'Show the panel',
        hint: 'Ctrl+Shift+J',
        cli: 'panel [show|hide]',
        aliases: ['p'],
        run: (a) => {
          const open = this.activeGroup?.panel?.isOpen ?? false
          if (a[0] === 'show' && open) return
          if (a[0] === 'hide' && !open) return
          this.togglePanel()
        },
      },
      {
        id: 'panel-pick',
        group: 'View',
        title: 'Point at something on the panel',
        hint: 'Ctrl+Shift+E',
        cli: 'pick',
        run: () => this.togglePanelPicking(),
      },
      // The phone link goes through a relay Deep Answer Labs runs; it is switched off (PHONE_LINK).
      ...(PHONE_LINK
        ? [
            {
              id: 'devices',
              group: 'Phone',
              title: this.remote.joined ? 'Connect your phone — your devices' : 'Connect your phone',
              cli: 'devices',
              run: () => {
                if (!this.config.labs?.enabled) return void this.flashToast('The phone link is a Labs feature — Settings › Labs')
                void this.pairSheet.show()
              },
            },
          ]
        : []),
      { id: 'zen', group: 'View', title: 'Zen mode', hint: 'Ctrl+Shift+Enter', cli: 'zen', run: () => this.toggleZen() },
      {
        id: 'clear',
        group: 'Terminal',
        title: 'Clear screen',
        cli: 'clear',
        aliases: ['cls'],
        run: () => {
          const s = this.activeGroup?.focused
          if (s) {
            s.term.clear()
            window.ember.write(s.id, '\r')
          }
        },
      },
      {
        id: 'reset-terminal',
        group: 'Terminal',
        title: 'Reset terminal modes',
        hint: 'fixes stray mouse codes',
        cli: 'reset',
        run: () => {
          this.activeGroup?.panes.forEach((p) => p.resetModes())
          this.flashToast('Terminal modes reset')
        },
      },
      { id: 'maximize', group: 'Window', title: 'Toggle maximize', cli: 'maximize', aliases: ['max'], run: () => window.ember.window.toggleMaximize() },
      {
        id: 'visualize',
        group: 'Claude',
        title: 'Visualize this',
        hint: 'asks the Claude in this tab',
        cli: 'visualize',
        aliases: ['v', 'viz'],
        run: () => this.visualizeHere(),
      },
      // Shell only: these need an argument, or print, which a palette row cannot.
      {
        id: 'list',
        group: 'Session',
        title: 'The open tabs',
        cli: 'list',
        aliases: ['ls'],
        hidden: true,
        run: () =>
          this.groups
            .map((g, i) => `${g.id === this.activeId ? '*' : ' '} ${i + 1}. ${g.displayTitle}${g.focused?.cwd ? `  ${g.focused.cwd}` : ''}`)
            .join('\n') || 'no sessions',
      },
      {
        id: 'focus',
        group: 'Session',
        title: 'Switch to a tab',
        cli: 'focus <n|name>',
        aliases: ['f', 'go'],
        run: async (a) => {
          const id = this.resolveTab(a.join(' '))
          if (!id) throw new Error(`no tab "${a.join(' ')}"; ember list shows them`)
          await this.activate(id)
        },
      },
    ]
  }

  /**
   * Rows that exist only where they make sense: `del` inside a note, `add` and `done` on
   * the todo list, `back` on either. They sit before the general rows, so inside the
   * notes `new` means a new note and `open` a note rather than a project.
   */
  /**
   * Projects in the palette and as `ember project …`: start one in this folder, and, in a
   * tab of one, a new thread, each thread to open, and the project's memory.
   */
  private projectRows(): CommandSpec[] {
    const here = () => this.activeGroup?.focused?.cwd || this.activeGroup?.focused?.initialCwd || ''
    const p = this.desk.projectOf(this.activeId)
    const rows: CommandSpec[] = [
      {
        id: 'project-open',
        group: 'Project',
        title: p ? `${p.name}: go to the coordinator` : 'Work on this folder as a project',
        cli: 'project [dir]',
        aliases: ['coordinator'],
        run: (a) => this.desk.open(a.join(' ') || p?.folder || here()),
      },
    ]
    if (!p) return rows
    rows.push(
      {
        id: 'project-thread',
        group: 'Project',
        title: `${p.name}: new thread…`,
        hint: 'brief',
        cli: 'thread <brief>',
        run: async (a) => {
          const brief = a.join(' ').trim()
          if (!brief) throw new Error('what should the thread do? ember thread fix the Safari export button')
          const t = await this.desk.startThread(p.id, brief.split(/\s+/).slice(0, 6).join(' '), brief)
          return `Thread started: ${t.title}`
        },
      },
      {
        id: 'project-memory',
        group: 'Project',
        title: `${p.name}: memory`,
        cli: 'memory',
        run: async () => {
          const id = await this.desk.memoryNote(p.id)
          if (!id) throw new Error('the memory note could not be opened')
          await this.openNotesIn(null, 'open', '', id)
        },
      },
      ...p.threads
        .filter((t) => t.state !== 'done')
        .map(
          (t): CommandSpec => ({
            id: `project-thread-${t.id}`,
            group: 'Project',
            title: `Thread: ${t.title}`,
            hint: t.state === 'review' ? 'review' : t.state,
            run: () => this.desk.show(p.id, t.id),
          }),
        ),
      {
        id: 'project-done',
        group: 'Project',
        title: 'Mark this thread done',
        cli: 'done',
        run: async () => {
          const card = this.activeId ? this.desk.card(this.activeId) : null
          const t = card?.role === 'thread' ? p.threads.find((x) => x.title === card.title) : null
          if (!t) throw new Error('this tab is not a thread')
          await this.desk.setState(p.id, t.id, 'done')
          return `${t.title}: done`
        },
      },
    )
    return rows
  }

  private contextRows(): CommandSpec[] {
    const g = this.activeGroup
    const note = g?.note
    if (note) {
      return [
        { id: 'note-back', group: 'Note', title: note.isEditing ? 'Back to the list' : 'Back to the shell', hint: 'Esc', cli: 'back', aliases: ['b'], run: () => note.leave() },
        { id: 'note-del', group: 'Note', title: note.isEditing ? 'Delete this note' : 'Delete a note', cli: 'del [name]', aliases: ['delete', 'rm'], run: (a) => note.deleteNamed(a.join(' ')) },
        { id: 'note-open', group: 'Note', title: 'Open a note', cli: 'open <name>', aliases: ['o', 'e'], run: (a) => note.openNamed(a.join(' ')) },
        { id: 'note-new-here', group: 'Note', title: 'New note', cli: 'new [text]', run: async (a) => void (await note.create(a.join(' '))) },
        { id: 'note-list', group: 'Note', title: 'All notes', cli: 'list', aliases: ['ls'], run: () => void note.showList() },
        { id: 'note-view', group: 'Note', title: 'Show as text or as a list of items', cli: 'view text|list', run: (a) => note.setView(a[0] === 'list' ? 'tasks' : 'text') },
        { id: 'note-folder', group: 'Note', title: 'Show in the folder', cli: 'folder', run: () => note.reveal() },
      ]
    }
    const todo = g?.todo
    if (todo) {
      return [
        { id: 'todo-back', group: 'Todo', title: 'Back to the shell', hint: 'Esc', cli: 'back', aliases: ['b'], run: () => todo.leave() },
        { id: 'todo-add', group: 'Todo', title: 'Add an item', cli: 'add <text>', aliases: ['a'], run: (a) => todo.add(a.join(' ')) },
        { id: 'todo-done', group: 'Todo', title: 'Tick an item', cli: 'done <words>', aliases: ['d'], run: (a) => todo.done(a.join(' ')) },
        { id: 'todo-check', group: 'Todo', title: 'Check todos: go through mail, Slack, Jira and GitHub with Claude', cli: 'check', run: () => void todo.checkTodos() },
        { id: 'todo-clear-done', group: 'Todo', title: 'Clear the ticked items into the archive', cli: 'clear done', aliases: ['purge'], run: () => todo.clearDone() },
        { id: 'todo-archive', group: 'Todo', title: 'Show or hide the archive', cli: 'archive', aliases: ['archived', 'history'], run: () => todo.toggleArchive() },
        { id: 'todo-claude', group: 'Todo', title: 'Hand an item to a new Claude session', cli: 'claude <words>', aliases: ['cl'], run: (a) => todo.handOff(a.join(' ')) },
        { id: 'todo-dismiss', group: 'Todo', title: 'Take an item off the list without ticking it', cli: 'dismiss <words>', aliases: ['x', 'rm'], run: (a) => todo.dismiss(a.join(' ')) },
        { id: 'todo-open', group: 'Todo', title: 'Open where an item came from', cli: 'open <words>', aliases: ['o'], run: (a) => todo.openSource(a.join(' ')) },
      ]
    }
    return []
  }

  /** A palette row ran: what it printed goes on a toast, and so does what went wrong. */
  private runRow(spec: CommandSpec, args: string[]): void {
    Promise.resolve()
      .then(() => spec.run(args))
      .then(
        (out) => {
          if (typeof out === 'string' && out) this.flashToast(out)
        },
        (err: unknown) => this.flashToast(err instanceof Error ? err.message : String(err)),
      )
  }

  /** `ember …` typed in a tab: run a row of the table there, and hand back what it printed. */
  private async runCli(words: string[], tabId: string): Promise<string> {
    const specs = this.commandTable()
    if (!words.length || words[0] === 'help') return helpText(specs)
    const hit = matchCli(specs, words)
    if (!hit) throw new Error(`unknown command "${words.join(' ')}". Run ember on its own to list them.`)
    // The tab that typed it is the tab it acts on; a command from a background tab
    // brings that tab forward first, which is also what typing there would have done.
    if (tabId && tabId !== this.activeId && this.groups.some((g) => g.id === tabId)) await this.activate(tabId, true)
    const out = await hit.spec.run(hit.args)
    return typeof out === 'string' ? out : ''
  }

  private async buildCommands(query: string): Promise<Command[]> {
    // '>' runs the rest of the line in the focused pane; '@' opens a project.
    if (query.startsWith('>')) {
      const line = query.slice(1).trim()
      const out: Command[] = []
      if (line) {
        out.push({
          id: 'run',
          group: 'Run',
          title: line,
          hint: 'Enter',
          skipFilter: true,
          run: () => {
            this.shellHistory.unshift(line)
            this.sendInput(`${line}\r`)
          },
        })
      }
      for (const [i, past] of this.shellHistory.slice(0, 12).entries()) {
        if (past === line) continue
        if (line && !past.toLowerCase().includes(line.toLowerCase())) continue
        out.push({
          id: `hist-${i}`,
          group: 'History',
          title: past,
          skipFilter: true,
          run: () => this.sendInput(`${past}\r`),
        })
      }
      return out
    }

    // '?' searches every open session's scrollback and jumps to the hit.
    if (query.startsWith('?')) {
      const q = query.slice(1).trim()
      if (q.length < 2) {
        return [{ id: 'hint', group: 'Search', title: 'Type at least two characters…', skipFilter: true, run: () => {} }]
      }
      const hits: Command[] = []
      for (const g of this.groups) {
        for (const s of g.panes) {
          const buf = s.term.buffer.active
          const total = buf.baseY + s.term.rows
          for (let row = total - 1; row >= 0 && hits.length < 40; row--) {
            const text = buf.getLine(row)?.translateToString(true) ?? ''
            if (!text.toLowerCase().includes(q.toLowerCase())) continue
            hits.push({
              id: `hit-${s.id}-${row}`,
              group: g.displayTitle.slice(0, 14),
              title: text.trim().slice(0, 90),
              hint: `line ${row}`,
              skipFilter: true,
              run: () => {
                void this.activate(g.id).then(() => {
                  g.focus(s.id)
                  s.jumpToRow(Math.max(0, row - 2))
                })
              },
            })
          }
        }
      }
      return hits.length
        ? hits
        : [{ id: 'none', group: 'Search', title: `No match for "${q}"`, skipFilter: true, run: () => {} }]
    }

    // '!' lists runnable tasks from the focused session's directory.
    if (query.startsWith('!')) {
      const q = query.slice(1).trim().toLowerCase()
      const s = this.activeGroup?.focused
      const cwd = s?.cwd || s?.initialCwd || ''
      const tasks = await window.ember.listTasks(cwd)
      if (!tasks.length) {
        return [
          {
            id: 'no-tasks',
            group: 'Tasks',
            title: cwd ? 'No package.json scripts or Makefile targets here' : 'Unknown working directory',
            skipFilter: true,
            run: () => {},
          },
        ]
      }
      return tasks
        .filter((t) => !q || t.name.toLowerCase().includes(q))
        .map((t) => ({
          id: `task-${t.source}-${t.name}`,
          group: t.source === 'Makefile' ? 'make' : 'script',
          title: t.name,
          hint: t.detail,
          skipFilter: true,
          run: () => {
            this.shellHistory.unshift(t.command)
            this.sendInput(`${t.command}\r`)
          },
        }))
    }

    if (query.startsWith('@')) {
      const q = query.slice(1).trim().toLowerCase()
      const projects = await window.ember.listProjects()
      return projects
        .filter((p) => !q || p.name.toLowerCase().includes(q))
        .slice(0, 30)
        .map((p) => ({
          id: `proj-${p.path}`,
          group: p.git ? 'Repo' : 'Folder',
          title: p.name,
          hint: p.path,
          skipFilter: true,
          run: () => void this.newGroup(undefined, p.path),
        }))
    }

    const cmds: Command[] = this.commandTable()
      .filter((c) => !c.hidden)
      .map((c) => ({
        id: c.id,
        group: c.group,
        title: c.title,
        ...(c.hint ? { hint: c.hint } : {}),
        ...(c.cli ? { cli: c.cli } : {}),
        ...(c.aliases ? { aliases: c.aliases } : {}),
        run: (args: string[] = []) => this.runRow(c, args),
      }))

    // Offered only when a port collision actually happened, so it is a rescue rather
    // than a permanently-listed footgun.
    const busy = this.activeGroup?.focused?.busyPort
    if (busy) {
      cmds.unshift({
        id: 'free-port',
        group: 'Rescue',
        title: `Free port ${busy}`,
        hint: 'kills the listener',
        run: () => {
          void window.ember.killPort(busy).then((r) => {
            const s = this.activeGroup?.focused
            if (s) s.busyPort = 0
            this.flashToast(
              r.killed.length ? `Freed port ${busy} (pid ${r.killed.join(', ')})` : `Nothing was listening on ${busy}`,
            )
          })
        },
      })
    }

    for (const profile of this.config.profiles) {
      cmds.push({ id: `new-${profile.id}`, group: 'Session', title: `New ${profile.name}`, run: () => void this.newGroup(profile.id) })
      cmds.push({ id: `split-${profile.id}`, group: 'Split', title: `Split with ${profile.name}`, run: () => void this.splitActive('row', profile.id) })
    }

    this.groups.forEach((g, i) => {
      cmds.push({
        id: `go-${g.id}`,
        group: 'Go to',
        title: g.focused?.title ?? 'Session',
        hint: i < 9 ? `Ctrl+Alt+${i + 1}` : undefined,
        run: () => void this.activate(g.id),
      })
    })

    return cmds
  }

  private toggleBroadcast(): void {
    this.broadcasting = !this.broadcasting
    sound.play('toggle')

    document.body.classList.toggle('is-broadcasting', this.broadcasting)
    this.flashToast(this.broadcasting ? 'Broadcasting to all panes' : 'Broadcast off')
  }

  private wireGlobalKeys(): void {
    // Capture phase: xterm binds on the textarea, so without capture these chords
    // would be swallowed and forwarded to the shell as control codes.
    window.addEventListener(
      'keydown',
      (e) => {
        const ctrl = e.ctrlKey && !e.altKey
        const active = this.activeGroup?.focused ?? null

        // Ctrl+K is the command line, by request; Ctrl+Shift+P stays as the chord that
        // steals nothing from the program underneath (a terminal cannot transmit a shifted
        // control chord as a distinct sequence). Ctrl+K is kill-line in readline, which
        // is the one thing this costs the shell.
        if ((ctrl && e.shiftKey && e.code === 'KeyP') || (ctrl && !e.shiftKey && !e.altKey && e.code === 'KeyK')) {
          e.preventDefault()
          this.palette.toggle()
          return
        }
        if (ctrl && !e.shiftKey && e.code === 'Comma') {
          e.preventDefault()
          this.settings.toggle(this.config)
          return
        }
        if (ctrl && e.shiftKey && e.code === 'Space') {
          e.preventDefault()
          this.assistant.toggle()
          return
        }
        if (e.code === 'F1') {
          e.preventDefault()
          this.cheatsheet.toggle()
          return
        }
        if (ctrl && e.shiftKey && e.code === 'Enter') {
          e.preventDefault()
          this.toggleZen()
          return
        }
        if (ctrl && e.shiftKey && e.code === 'KeyD') {
          e.preventDefault()
          this.toggleTodo()
          return
        }
        if (this.settings.isOpen || this.cheatsheet.isOpen) {
          if (e.code === 'Escape') {
            this.settings.close()
            this.cheatsheet.close()
          }
          return
        }
        if (this.palette.isOpen) return

        // Ctrl+Up/Down navigates by command instead of by line — except where an agent's
        // canvas is up, where Ctrl+Up takes the keyboard into the results instead.
        if (ctrl && !e.shiftKey && (e.code === 'ArrowUp' || e.code === 'ArrowDown') && !this.activeGroup?.loom?.onCanvas) {
          e.preventDefault()
          this.jumpCommand(e.code === 'ArrowUp' ? -1 : 1)
          return
        }
        if (ctrl && !e.shiftKey && e.code === 'KeyF') {
          e.preventDefault()
          this.search.show(active?.term.getSelection() ?? '')
          return
        }
        if (this.search.isOpen && e.code === 'Escape') return

        if (ctrl && e.shiftKey && e.code === 'KeyT') {
          e.preventDefault()
          void this.newGroup(undefined, active?.cwd || undefined)
          return
        }
        // Ctrl+Shift+L was "new Loom session"; every session is one now, so it opens one
        // in the same directory, as it always did.
        if (ctrl && e.shiftKey && e.code === 'KeyL') {
          e.preventDefault()
          void this.newGroup(undefined, active?.cwd || undefined)
          return
        }
        if (ctrl && e.shiftKey && e.code === 'KeyW') {
          e.preventDefault()
          this.closeFocusedPane()
          return
        }
        if (e.code === 'F2' && !e.ctrlKey && !e.altKey) {
          e.preventDefault()
          this.beginRename()
          return
        }
        if (ctrl && e.shiftKey && e.code === 'KeyZ') {
          e.preventDefault()
          this.toggleZoom()
          return
        }
        if (ctrl && e.shiftKey && e.code === 'KeyA') {
          e.preventDefault()
          this.toggleBroadcast()
          return
        }
        if (ctrl && e.shiftKey && e.code === 'KeyE') {
          e.preventDefault()
          this.togglePanelPicking()
          return
        }
        if (ctrl && e.shiftKey && e.code === 'KeyO') {
          e.preventDefault()
          this.copyLastOutput()
          return
        }
        if (ctrl && !e.shiftKey && e.code === 'KeyB') {
          e.preventDefault()
          this.toggleSidebar()
          return
        }
        // Alt+Shift +/- mirrors Windows Terminal's split bindings, and neither chord
        // collides with anything a shell expects.
        if (e.altKey && e.shiftKey && (e.code === 'Equal' || e.code === 'NumpadAdd')) {
          e.preventDefault()
          void this.splitActive('row')
          return
        }
        if (e.altKey && e.shiftKey && (e.code === 'Minus' || e.code === 'NumpadSubtract')) {
          e.preventDefault()
          void this.splitActive('column')
          return
        }
        if (e.altKey && !e.ctrlKey && !e.shiftKey && (e.code === 'ArrowLeft' || e.code === 'ArrowUp')) {
          if (this.activeGroup?.isSplit) {
            e.preventDefault()
            this.focusPane(-1)
            return
          }
        }
        if (e.altKey && !e.ctrlKey && !e.shiftKey && (e.code === 'ArrowRight' || e.code === 'ArrowDown')) {
          if (this.activeGroup?.isSplit) {
            e.preventDefault()
            this.focusPane(1)
            return
          }
        }
        if (ctrl && e.code === 'Tab') {
          e.preventDefault()
          this.cycle(e.shiftKey ? -1 : 1)
          return
        }
        if (e.ctrlKey && e.altKey && /^Digit[1-9]$/.test(e.code)) {
          e.preventDefault()
          const idx = Number(e.code.slice(5)) - 1
          const target = this.groups[idx]
          if (target) void this.activate(target.id)
          return
        }
        if (ctrl && e.shiftKey && e.code === 'KeyC') {
          const sel = active?.term.getSelection()
          if (sel) {
            e.preventDefault()
            void navigator.clipboard.writeText(sel)
          }
          return
        }
        if (ctrl && e.code === 'KeyV') {
          // Plain Ctrl+V pastes, like Windows Terminal — but only into the
          // terminal. xterm's hidden textarea *is* the terminal; any other
          // input or textarea keeps the browser's native paste.
          const t = e.target as HTMLElement | null
          const inField =
            !!t &&
            (t.tagName === 'INPUT' ||
              (t.tagName === 'TEXTAREA' && !t.classList.contains('xterm-helper-textarea')))
          if (!inField) {
            e.preventDefault()
            this.pasteClipboard()
            // Electron's built-in Edit menu also pastes on Ctrl+V, natively, into the same
            // terminal: that second paste is what doubled every paste. Swallow it.
            this.swallowPasteUntil = performance.now() + 400
          }
        }
      },
      { capture: true },
    )
    window.addEventListener(
      'paste',
      (e) => {
        const t = e.target as HTMLElement | null
        if (performance.now() < this.swallowPasteUntil && t?.classList.contains('xterm-helper-textarea')) {
          e.preventDefault()
          e.stopImmediatePropagation()
        }
      },
      { capture: true },
    )
  }

  dispose(): void {
    if (this.activityTimer !== null) window.clearInterval(this.activityTimer)
    this.paneUnsub?.()
    this.vitals.dispose()
    this.sidebar.dispose()
  }
}

/** The last part of a folder path, for a card: 'C:\\work\\ember' → 'ember'. */
function folderName(path: string): string {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || path
}

/**
 * Why a tab wants you, said outright on its card: a dot's colour was not enough to tell a
 * question from a permission from a finished turn, nor a tab that wants you from the one
 * you are on (2026-11-19).
 */
function needOf(state: string, attention: string | null, asks: boolean): { kind: 'blocked' | 'done'; text: string } | null {
  if (state === 'exited') return { kind: 'done', text: 'Ended' }
  if (state !== 'attention') return null
  switch (attention) {
    case 'permission':
      return { kind: 'blocked', text: 'Needs your permission' }
    case 'question':
      return { kind: 'blocked', text: 'Has a question for you' }
    case 'handoff':
      return asks ? { kind: 'blocked', text: 'Has questions for you' } : { kind: 'done', text: 'Finished, your turn' }
    default:
      return { kind: 'blocked', text: 'Wants your attention' }
  }
}
