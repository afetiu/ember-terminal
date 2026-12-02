/**
 * The folded sidebar (the rail) in every look: three tabs, one active, one working, one
 * waiting for you. Crops of the rail, side by side, so the looks can be compared at a glance.
 *
 *   npm run build; node scripts/probe-mini-rail.mjs [out-dir] [look,look]
 *
 * No agent runs; nothing is typed into a terminal.
 */
import { spawn, execSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const REPO = new URL('..', import.meta.url).pathname.slice(1).replace(/\/$/, '')
const OUT = process.argv[2] ?? join(process.env.TEMP ?? '.', 'ember-rail-shots')
const LOOKS = (process.argv[3] ?? 'basalt,smoke,lacquer,patina,hearth,lamp,snowfall,tide,terrarium').split(',')
mkdirSync(OUT, { recursive: true })
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

const kill = (pid, port) => {
  try {
    execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' })
  } catch {}
  try {
    const ps = `Get-CimInstance Win32_Process -Filter \\"name='electron.exe'\\" | ? { $_.CommandLine -match 'remote-debugging-port=${port}' -and $_.CommandLine -notmatch '--type=' } | % { taskkill /PID $_.ProcessId /T /F }`
    execSync(`powershell -NoProfile -Command "${ps}"`, { stdio: 'ignore' })
  } catch {}
}

for (const look of LOOKS) {
  const EMBER_HOME = join(process.env.TEMP ?? '.', 'ember-probe-rail')
  rmSync(EMBER_HOME, { recursive: true, force: true })
  mkdirSync(EMBER_HOME, { recursive: true })
  writeFileSync(join(EMBER_HOME, 'config.json'), JSON.stringify({ agent: { onboarded: true }, brain: { sync: false }, agentLayout: 'side', look }))
  const PORT = 9394
  const child = spawn(join(REPO, 'node_modules/electron/dist/electron.exe'), ['.', `--remote-debugging-port=${PORT}`], {
    cwd: REPO,
    stdio: 'ignore',
    env: { ...process.env, EMBER_HOME, EMBER_PROBE_BOUNDS: '1200x800', EMBER_PROBE_INACTIVE: '1' },
  })
  try {
    let target
    for (let i = 0; i < 60 && !target; i++) {
      await wait(500)
      try {
        target = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page' && !t.url.startsWith('devtools'))
      } catch {}
    }
    if (!target) throw new Error('no page')
    const ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((r) => ws.addEventListener('open', r, { once: true }))
    let id = 0
    const pending = new Map()
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data)
      pending.get(m.id)?.(m.result ?? m.error)
      pending.delete(m.id)
    })
    const send = (method, params = {}) =>
      new Promise((r) => {
        pending.set(++id, r)
        ws.send(JSON.stringify({ id, method, params }))
      })
    const ev = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }))?.result?.value
    await wait(2500)
    await ev(`window.__ember.newTab()`)
    await wait(600)
    await ev(`window.__ember.newTab()`)
    await wait(1200)
    // One working, one waiting for you, as the cards show those states.
    await ev(`(() => { const c = [...document.querySelectorAll('.ember-card')]; c[1]?.classList.add('is-working'); c[1] && (c[1].dataset.state = 'working'); c[2] && (c[2].dataset.state = 'attention'); window.__noSync = true; })()`)
    await wait(800)
    const r = await ev(`(() => { const r = document.querySelector('.ember-sidebar').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: Math.min(r.height, 420) } })()`)
    const shot = await send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: r.x + r.w + 40, height: r.y + r.h, scale: 2 } })
    writeFileSync(join(OUT, `rail-${look}.png`), Buffer.from(shot.data, 'base64'))
    const dom = await ev(`['.ember-sidebar', '.ember-cards', '.ember-card', '.ember-sidebar-head'].map((q) => { const e = document.querySelector(q); const b = e.getBoundingClientRect(); const cs = getComputedStyle(e); return q + ' ' + [b.left, b.width].map(Math.round).join('/') + ' pad:' + cs.padding + ' mar:' + cs.margin + ' ov:' + cs.overflow })`)
    console.log(look, JSON.stringify(dom))
    ws.close()
  } finally {
    kill(child.pid, 9394)
    await wait(800)
  }
}
console.log('saved to', OUT)
