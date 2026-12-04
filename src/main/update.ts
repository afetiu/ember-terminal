import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { app, powerMonitor, shell } from 'electron'
import type { EmberConfig, UpdateState } from '../shared/types.js'
import { loadConfig, watchConfig } from './config.js'

/**
 * Ember updates itself from its own GitHub releases.
 *
 * It asks the releases API which version is latest — at start and every few hours — and
 * when that is newer than this build, the version at the foot of the sidebar becomes an
 * Update button. Installing downloads the same installer the website links to, checks it
 * against the release's SHA256SUMS.txt (as site/install.ps1 does), runs it silently with
 * `--force-run` so the new version starts by itself, and quits to let it replace the
 * files. A portable copy (unzipped, no installer of its own) cannot be replaced that way:
 * for it the button opens the download page instead.
 *
 * `updates.check: false` stops the background look. Clicking the version still checks,
 * because that is a request.
 *
 * No dependency: electron-updater would need extra files in every release and the release
 * workflow publishes with `--publish never`.
 */

const REPO = 'afetiu/ember-terminal'
const LATEST = `https://api.github.com/repos/${REPO}/releases/latest`
const DOWNLOAD = `https://github.com/${REPO}/releases/latest/download`
/** Every release, pre-releases (preview builds of open PRs) included, newest first. */
const ALL = `https://api.github.com/repos/${REPO}/releases?per_page=30`
const SETUP = 'Ember-Setup-win-x64.exe'
const SITE = 'https://ember.deepanswerlabs.com'
/**
 * The first look waits for the window to settle; after that, every hour. Ember stays open
 * for days, so a few times a day left a release unseen for half a working day. A look that
 * failed is tried again sooner, and coming back to the window or waking the machine looks
 * again once the last look is half an hour old.
 */
const FIRST_MS = 20_000
const EVERY_MS = 60 * 60_000
const RETRY_MS = 10 * 60_000
const STALE_MS = 30 * 60_000

/**
 * 1.4.10 > 1.4.9: compared number by number, not as text. A preview (1.15.0-preview.7)
 * comes before its release (1.15.0) and after the release before it; two previews of one
 * version go by their build number.
 */
export function newer(a: string, b: string): boolean {
  const [ca = '', pa = ''] = a.split('-', 2)
  const [cb = '', pb = ''] = b.split('-', 2)
  const na = ca.split('.').map((n) => parseInt(n, 10) || 0)
  const nb = cb.split('.').map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(na.length, nb.length); i++) {
    const d = (na[i] ?? 0) - (nb[i] ?? 0)
    if (d) return d > 0
  }
  if (!pa || !pb) return !pa && !!pb
  const ra = parseInt(/(\d+)$/.exec(pa)?.[1] ?? '0', 10)
  const rb = parseInt(/(\d+)$/.exec(pb)?.[1] ?? '0', 10)
  return ra > rb
}

export class Updater {
  state: UpdateState
  private timer: NodeJS.Timeout | null = null
  private auto = false
  private unwatch: (() => void) | null = null
  /** When the last look started, whether or not it got an answer. */
  private triedAt = 0

  constructor(private readonly emit: (s: UpdateState) => void) {
    this.state = { current: app.getVersion(), latest: null, available: false, installed: Updater.installedCopy(), phase: 'idle', error: '', checkedAt: 0 }
    // A dev build is not a release: it never offers to replace itself.
    if (!app.isPackaged) return
    this.setAuto(Updater.wanted(loadConfig()), FIRST_MS)
    this.unwatch = watchConfig((config) => this.setAuto(Updater.wanted(config), FIRST_MS))
    const again = (): void => {
      if (this.auto && this.triedAt && Date.now() - this.triedAt > STALE_MS) void this.check()
    }
    app.on('browser-window-focus', again)
    powerMonitor.on('resume', again)
  }

  private static wanted(config: EmberConfig): boolean {
    return config.updates?.check !== false
  }

  /** Whether pre-releases are offered: as set, or, unset, whether this build is one. */
  private static preview(): boolean {
    const set = loadConfig().updates?.preview
    return set ?? app.getVersion().includes('-')
  }

  /** Where the chosen release's files are: latest, or a pre-release's own tag. */
  private download = DOWNLOAD

  /** Start or stop the background look. Turning it on waits `delay` before the first one. */
  private setAuto(on: boolean, delay: number): void {
    if (on === this.auto) return
    this.auto = on
    if (this.timer) clearTimeout(this.timer)
    this.timer = on ? setTimeout(() => void this.check(), delay) : null
  }

  /** Installed by the NSIS installer (it leaves its uninstaller next to the exe), not unzipped. */
  private static installedCopy(): boolean {
    return app.isPackaged && existsSync(join(dirname(process.execPath), 'Uninstall Ember.exe'))
  }

  private set(patch: Partial<UpdateState>): void {
    this.state = { ...this.state, ...patch }
    this.emit(this.state)
  }

  /** Ask which release is latest. Quiet on failure: the next look tries again. */
  async check(): Promise<UpdateState> {
    if (this.timer) clearTimeout(this.timer)
    this.timer = this.auto ? setTimeout(() => void this.check(), EVERY_MS) : null
    if (this.state.phase === 'downloading' || this.state.phase === 'installing') return this.state
    this.triedAt = Date.now()
    this.set({ phase: 'checking', error: '' })
    try {
      const headers = { 'user-agent': `ember/${app.getVersion()}`, accept: 'application/vnd.github+json' }
      let tag = ''
      if (Updater.preview()) {
        const r = await fetch(ALL, { headers })
        if (!r.ok) throw new Error(`GitHub said ${r.status}`)
        const all = ((await r.json()) as Array<{ tag_name?: string; draft?: boolean }>).filter((x) => !x.draft && x.tag_name)
        tag = all.map((x) => String(x.tag_name).replace(/^v/, '')).reduce((best, v) => (!best || newer(v, best) ? v : best), '')
        this.download = tag ? `https://github.com/${REPO}/releases/download/v${tag}` : DOWNLOAD
      } else {
        const r = await fetch(LATEST, { headers })
        if (!r.ok) throw new Error(`GitHub said ${r.status}`)
        tag = String(((await r.json()) as { tag_name?: string }).tag_name ?? '').replace(/^v/, '')
        this.download = DOWNLOAD
      }
      this.set({ phase: 'idle', latest: tag || null, available: !!tag && newer(tag, this.state.current), checkedAt: Date.now() })
    } catch (err) {
      this.set({ phase: 'idle', checkedAt: Date.now(), error: err instanceof Error ? err.message : String(err) })
      if (this.auto) {
        if (this.timer) clearTimeout(this.timer)
        this.timer = setTimeout(() => void this.check(), RETRY_MS)
      }
    }
    return this.state
  }

  /** Download, check, install silently and restart into the new version. */
  async install(): Promise<void> {
    if (!this.state.available || this.state.phase === 'downloading' || this.state.phase === 'installing') return
    if (!this.state.installed) {
      void shell.openExternal(SITE)
      return
    }
    try {
      this.set({ phase: 'downloading', error: '' })
      const [exe, sums] = await Promise.all([fetch(`${this.download}/${SETUP}`), fetch(`${this.download}/SHA256SUMS.txt`)])
      if (!exe.ok || !sums.ok) throw new Error(`the download failed (${exe.status}, ${sums.status})`)
      const bytes = Buffer.from(await exe.arrayBuffer())
      const line = (await sums.text()).split('\n').find((l) => l.includes(SETUP))
      const want = line?.trim().split(/\s+/)[0]?.toLowerCase()
      const got = createHash('sha256').update(bytes).digest('hex')
      if (!want || want !== got) throw new Error('the download does not match the release checksum')
      const dir = join(app.getPath('temp'), `ember-update-${this.state.latest ?? 'latest'}`)
      mkdirSync(dir, { recursive: true })
      const file = join(dir, SETUP)
      writeFileSync(file, bytes)
      this.set({ phase: 'installing' })
      // Detached, so it outlives this process; --force-run starts the new Ember when done.
      spawn(file, ['/S', '--force-run'], { detached: true, stdio: 'ignore' }).unref()
      setTimeout(() => app.quit(), 600)
    } catch (err) {
      this.set({ phase: 'error', error: err instanceof Error ? err.message : String(err) })
    }
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer)
    this.unwatch?.()
  }
}
