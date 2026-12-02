/**
 * Side by side: a real Claude Code tab laid out as the whole CLI on the left and the canvas on
 * the right, the sidebar folded to its rail. Then the switch: Canvas (stacked) and back to Split,
 * the seam dragged, and Ctrl+Shift+` . A made-up transcript fills the canvas (no prompt is sent).
 *
 *   npm run build; node scripts/probe-side-by-side.mjs [out-dir]
 *
 * Nothing is typed into the terminal.
 */
import { spawn, execSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const REPO = new URL('..', import.meta.url).pathname.slice(1).replace(/\/$/, '')
const OUT = process.argv[2] ?? join(process.env.TEMP ?? '.', 'ember-side-shots')
const EMBER_HOME = join(process.env.TEMP ?? '.', 'ember-probe-side')
rmSync(EMBER_HOME, { recursive: true, force: true })
mkdirSync(EMBER_HOME, { recursive: true })
mkdirSync(OUT, { recursive: true })
writeFileSync(
  join(EMBER_HOME, 'config.json'),
  JSON.stringify({ agent: { default: 'claude', onboarded: true }, brain: { sync: false }, agentLayout: 'side' }),
)
const PORT = Number(process.env.PROBE_PORT) || 9393
const child = spawn(join(REPO, 'node_modules/electron/dist/electron.exe'), ['.', `--remote-debugging-port=${PORT}`], {
  cwd: REPO,
  stdio: 'ignore',
  env: { ...process.env, EMBER_HOME, EMBER_PROBE_BOUNDS: '1600x900', EMBER_PROBE_INACTIVE: '1' },
})
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

let n = 0
const t0 = Date.parse('2026-12-02T09:00:00Z')
const at = () => new Date(t0 + n * 240_000).toISOString()
const u = (content) => ({ type: 'user', uuid: `u${++n}`, timestamp: at(), message: { role: 'user', content } })
const a = (text) => ({ type: 'assistant', uuid: `a${++n}`, timestamp: at(), message: { role: 'assistant', content: [{ type: 'text', text }] } })
const lines = [
  u('why does checkout return 503 under load? check the open PRs too'),
  a('Checking the gateway logs and the open pull requests…'),
  a(
    '## What I found\n\nThe payment client opens a new connection per request, and the pool caps at **20**. Under load the queue fills and the gateway times out at 30 s.\n\n' +
      '- [#412](https://github.com/acme/checkout/pull/412): raises the pool, still open\n- [#415](https://github.com/acme/checkout/pull/415): keep-alive agent, draft\n- Runbook: https://wiki.example.com/checkout/503\n\n' +
      '| Step | Time | Note |\n|---|---|---|\n| Gateway | 4 ms | fine |\n| Payment client | 29.8 s | waits for a socket |\n| Store write | 12 ms | fine |\n\n' +
      '1. Next step: A) merge #415 and raise the pool to 100, B) load-test first, or C) something else?',
  ),
]

let failed = 0
let tab = ''
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failed++
}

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
  const shot = async (name) => {
    const r = await send('Page.captureScreenshot', { format: 'png' })
    writeFileSync(join(OUT, `${name}.png`), Buffer.from(r.data, 'base64'))
    console.log(`     saved ${join(OUT, name)}.png`)
  }
  const geo = () =>
    ev(`(() => { const TAB = ${JSON.stringify(tab)};
      const panes = document.querySelector('.loom[data-tab-id="' + TAB + '"]')?.parentElement
      const loom = panes?.querySelector('.loom')
      const pane = panes?.querySelector('.ember-pane')
      const seam = panes?.querySelector('.loom-splitter')
      const live = panes?.querySelector('.loom-live')
      const pr = panes?.getBoundingClientRect(), lr = loom?.getBoundingClientRect(), tr = pane?.getBoundingClientRect()
      const d = window.__ember.loom()
      return {
        side: panes?.classList.contains('is-side'), mode: d?.mode, raw: d?.raw,
        panesW: pr?.width, termW: tr?.width, termH: tr?.height, termOpacity: pane && getComputedStyle(pane).opacity,
        loomL: lr && lr.left - pr.left, loomW: lr?.width, loomH: lr?.height, loomOn: loom?.classList.contains('is-on'),
        seam: !!seam?.classList.contains('is-on'), liveOn: !!live?.classList.contains('is-on'),
        mini: document.body.classList.contains('sidebar-mini'),
        sidebarW: document.querySelector('.ember-sidebar')?.getBoundingClientRect().width,
        lit: [...document.querySelectorAll('.loom-sign button.is-on, .loom-rawpill button.is-on')].map((b) => b.dataset.view),
      }
    })()`)

  await wait(2500)
  tab = await ev(`window.__ember.newClaude(${JSON.stringify(REPO)})`)
  for (let i = 0; i < 40; i++) {
    if ((await ev(`window.__ember.loom()?.mode`)) === 'claude') break
    await wait(1000)
  }
  await wait(2500)
  await ev(`window.__ember.loomFeed(${JSON.stringify(tab)}, ${JSON.stringify(lines)})`)
  await wait(1200)
  let g = await geo()
  console.log(JSON.stringify(g))
  check('starts side by side', g.side && g.mode === 'claude' && g.loomOn && g.seam && !g.liveOn)
  check('CLI about 30%', Math.abs(g.termW / g.panesW - 0.3) < 0.02, `${(g.termW / g.panesW * 100).toFixed(1)}%`)
  check('canvas right of the CLI', g.loomL >= g.termW && g.loomL + g.loomW <= g.panesW + 1)
  check('terminal visible', g.termOpacity === '1')
  check('sidebar folded', g.mini && g.sidebarW < 80, `${g.sidebarW}px`)
  check('Split is lit', g.lit.includes('side'))
  await shot('1-side')

  await ev(`document.querySelector('.loom[data-tab-id="${tab}"] .loom-sign [data-view="canvas"]').click()`)
  await wait(1200)
  g = await geo()
  console.log(JSON.stringify(g))
  check('Canvas: stacked', !g.side && g.mode === 'claude' && g.liveOn && !g.seam && g.loomL < 1)
  check('Canvas: sidebar back open', !g.mini, `${g.sidebarW}px`)
  check('Canvas is lit', g.lit.includes('canvas'))
  await shot('2-stacked')

  await ev(`document.querySelector('.loom[data-tab-id="${tab}"] .loom-sign [data-view="side"]').click()`)
  await wait(1200)
  g = await geo()
  check('Split again', g.side && g.mini && g.lit.includes('side'))

  // Drag the seam to 40%.
  const box = await ev(`(() => { const p0 = document.querySelector('.loom[data-tab-id="${tab}"]').parentElement; const s = p0.querySelector('.loom-splitter').getBoundingClientRect(); const p = p0.getBoundingClientRect(); return { x: s.left + s.width / 2, y: s.top + 200, pl: p.left, pw: p.width } })()`)
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 })
  const to = box.pl + box.pw * 0.4
  for (let i = 1; i <= 8; i++) {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x + ((to - box.x) * i) / 8, y: box.y, button: 'left', buttons: 1 })
    await wait(30)
  }
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to, y: box.y, button: 'left', clickCount: 1 })
  await wait(900)
  g = await geo()
  check('seam drag to ~40%', Math.abs(g.termW / g.panesW - 0.4) < 0.03, `${(g.termW / g.panesW * 100).toFixed(1)}%`)
  await shot('3-dragged')
  const saved = await ev(`window.ember.getConfig ? window.ember.getConfig().then(c => [c.agentLayout, c.agentSplit]) : null`)
  if (saved) check('layout saved', saved[0] === 'side' && Math.abs(saved[1] - 0.4) < 0.03, JSON.stringify(saved))

  // Ctrl+` = whole CLI, and back to Split.
  await ev(`document.querySelector('.loom[data-tab-id="${tab}"] .loom-sign [data-view="cli"]').click()`)
  await wait(800)
  g = await geo()
  check('CLI: whole tab', g.mode === 'raw' && !g.loomOn && g.termW > g.panesW - 2)
  await ev(`document.querySelector('.loom[data-tab-id="${tab}"]').parentElement.querySelector('.loom-rawpill [data-view="side"]').click()`)
  await wait(800)
  g = await geo()
  check('CLI → Split', g.side && g.mode === 'claude' && g.lit.includes('side'))

  // Ctrl+Shift+` from the terminal: stacked, then side by side again.
  const key = async () => {
    const k = { key: '~', code: 'Backquote', windowsVirtualKeyCode: 192, modifiers: 2 | 8 }
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...k })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...k })
    await wait(800)
  }
  await key()
  g = await geo()
  check('Ctrl+Shift+` → stacked', !g.side && g.mode === 'claude' && g.liveOn)
  await key()
  g = await geo()
  check('Ctrl+Shift+` → side by side', g.side && g.mode === 'claude')

  ws.close()
} finally {
  try {
    execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore' })
  } catch {}
  // Electron may relaunch itself for the GPU under a new PID: end the one on this probe's port, with its tree.
  try {
    const ps = `Get-CimInstance Win32_Process -Filter \\"name='electron.exe'\\" | ? { $_.CommandLine -match 'remote-debugging-port=${PORT}' -and $_.CommandLine -notmatch '--type=' } | % { taskkill /PID $_.ProcessId /T /F }`
    execSync(`powershell -NoProfile -Command "${ps}"`, { stdio: 'ignore' })
  } catch {}
}
console.log(failed ? `${failed} failed` : 'all passed')
process.exit(failed ? 1 : 0)
