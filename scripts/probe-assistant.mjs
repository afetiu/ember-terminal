/**
 * Assistant mode, end to end in the real app with no call: the OpenAI key's storage (encrypted,
 * never handed back), the token mint reaching OpenAI, every tool against real tabs, the
 * spoken-yes rule, and the overlay.
 *
 *   npm run build; node scripts/probe-assistant.mjs [out-dir]
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { seedHome } from './probelib.mjs'

const REPO = new URL('..', import.meta.url).pathname.slice(1).replace(/\/$/, '')
const OUT = process.argv[2] ?? join(process.env.TEMP ?? '.', 'ember-assistant-shots')
const TMP = realpathSync.native(process.env.TEMP ?? '.')
const EMBER_HOME = join(TMP, `ember-probe-assistant-${Date.now()}`)
// A fresh home per run: a folder an earlier run's session sat in can stay locked a while.
mkdirSync(OUT, { recursive: true })
seedHome(EMBER_HOME)
const WORK = join(EMBER_HOME, 'work')
mkdirSync(WORK, { recursive: true })
const PORT = Number(process.env.PROBE_PORT) || 9681
const child = spawn(join(REPO, 'node_modules/electron/dist/electron.exe'), ['.', `--remote-debugging-port=${PORT}`, `--user-data-dir=${join(EMBER_HOME, 'ud')}`], {
  cwd: REPO,
  stdio: 'ignore',
  env: { ...process.env, EMBER_HOME, EMBER_NOTES_DIR: join(EMBER_HOME, 'notes'), EMBER_PROBE_BOUNDS: '1280x800', EMBER_PROBE_INACTIVE: '1' },
})
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
let failed = 0
const check = (name, ok, extra = '') => {
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? `  ${extra}` : ''}`)
}

try {
  let target
  for (let i = 0; i < 60 && !target; i++) {
    await wait(500)
    try {
      target = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((x) => x.type === 'page')
    } catch {}
  }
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
  const ev = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r?.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400))
    return r?.result?.value
  }
  const tool = (name, args) => ev(`window.__ember.assistantTool(${JSON.stringify(name)}, ${JSON.stringify(args)})`)
  const shot = async (name) => {
    const r = await send('Page.captureScreenshot', { format: 'png' })
    const file = join(OUT, `${name}.png`)
    writeFileSync(file, Buffer.from(r.data, 'base64'))
    console.log(`shot ${file}`)
  }

  await wait(5000)

  // ---- the key
  const FAKE = 'sk-probe-' + 'x'.repeat(40)
  check('no key at start', (await ev('window.ember.assistant.keyStatus()')).saved === false)
  const bad = await ev(`window.ember.assistant.setKey('hello')`)
  check('a non-key is refused', !!bad.error && bad.saved === false, bad.error)
  const saved = await ev(`window.ember.assistant.setKey(${JSON.stringify(FAKE)})`)
  check('key saves', saved.saved === true && !saved.error, JSON.stringify(saved))
  const onDisk = readFileSync(join(EMBER_HOME, 'assistant.json'), 'utf8')
  check('key is encrypted on disk', onDisk.includes('"enc:') && !onDisk.includes(FAKE))
  check('status never returns the key', !JSON.stringify(await ev('window.ember.assistant.keyStatus()')).includes('sk-'))
  const minted = await ev('window.ember.assistant.token()')
  check('mint reaches OpenAI (fake key is rejected by OpenAI)', minted.ok === false && /api key|incorrect|401|invalid/i.test(minted.error ?? ''), minted.error)
  check('remove key', (await ev('window.ember.assistant.clearKey()')).saved === false)
  const noKey = await ev('window.ember.assistant.token()')
  check('no key -> clear message', /Settings/.test(noKey.error ?? ''), noKey.error)

  // ---- start a real Claude Code session through the tool, and read its real reply
  const shellTab = await ev('window.__ember.activeTab()')
  const before = (await tool('list_sessions', {})).count
  const heldStart = await tool('start_session', { brief: 'Delete the old logs folder', folder: WORK, title: 'Logs', destructive: false })
  check('a risky brief is held', heldStart.status === 'awaiting_confirmation')
  await tool('cancel_pending', { id: heldStart.id })
  check('a held brief opens nothing', (await tool('list_sessions', {})).count === before)
  const started = await tool('start_session', { brief: 'Reply with exactly the word probe-ok and nothing else. Do not use any tools.', folder: WORK, title: 'Probe start', destructive: false })
  await wait(1500)
  const after = await tool('list_sessions', {})
  check('start_session opens a new tab', started.status === 'started' && after.count === before + 1 && after.sessions.some((s) => s.title === 'Probe start'), JSON.stringify(started))
  let row = null
  let read = null
  for (let i = 0; i < 120; i++) {
    await wait(1000)
    row = (await tool('list_sessions', {})).sessions.find((s) => s.title === 'Probe start')
    read = await tool('read_session', { session: 'probe' })
    if (/CLAUDE: .*probe-ok/.test(read.activity ?? '')) break
  }
  check('the new tab runs Claude Code (whatever the default agent)', row?.claude_code === true, JSON.stringify(row))
  check('read_session reads its real transcript', /ASKED: Reply with exactly/.test(read?.activity ?? '') && /CLAUDE: .*probe-ok/.test(read?.activity ?? ''), (read?.activity ?? read?.error ?? '').slice(-200).replace(/\s+/g, ' '))
  check('list_sessions carries its last words', /probe-ok/.test(row?.last ?? ''), row?.last)
  check('the plain shell tab is not Claude', (await tool('list_sessions', {})).sessions.find((s) => s.id === shellTab)?.claude_code === false)
  const readShell = await tool('read_session', { session: shellTab })
  check('read_session of a shell falls back to its screen', /^SCREEN:/.test(readShell.activity ?? ''), (readShell.activity ?? readShell.error ?? '').slice(0, 60))
  const missing = await tool('read_session', { session: 'nope nothing' })
  check('unknown session names the open ones', /no session called/.test(missing.error ?? ''), missing.error)

  // ---- sends: recorded rather than typed from here on, so the session is not driven further
  await ev('window.__ember.recordSends()')
  const shellSend = await tool('send_to_session', { session: shellTab, message: 'echo hi', destructive: false })
  check('refuses to type into a shell (Claude Code is the worker)', /not running Claude Code/.test(shellSend.error ?? ''), shellSend.error)

  const ok = await tool('send_to_session', { session: 'Probe start', message: 'Now list the files here.', destructive: false })
  let sends = await ev('window.__ember.sends()')
  check('a safe message is sent at once', ok.status === 'sent' && sends.some((s) => /list the files/.test(s.text)), JSON.stringify(ok))

  // The model says it is safe; the words say otherwise.
  const risky = await tool('send_to_session', { session: 'probe', message: 'Then git push --force to main.', destructive: false })
  check('risky words are held even when the model says safe', risky.status === 'awaiting_confirmation' && !!risky.id, JSON.stringify(risky))
  const early = await tool('confirm_pending', { id: risky.id })
  check('confirm before the person answered is refused', early.status === 'refused', early.reason)
  await ev(`window.__ember.assistantHeard('item-no', 'No, wait, not yet')`)
  const onNo = await tool('confirm_pending', { id: risky.id })
  check('a "no" does not confirm', onNo.status === 'refused', onNo.reason)
  sends = await ev('window.__ember.sends()')
  check('nothing risky went out yet', !sends.some((s) => /push --force/.test(s.text)))
  await ev(`window.__ember.assistantHeard('item-yes', 'Yes, go ahead.')`)
  const onYes = await tool('confirm_pending', { id: risky.id })
  sends = await ev('window.__ember.sends()')
  check('a spoken yes after the question sends it', onYes.status === 'sent' && sends.some((s) => /push --force/.test(s.text)), JSON.stringify(onYes))
  const again = await tool('confirm_pending', { id: risky.id })
  check('a confirmation cannot be replayed', !!again.error)

  const flagged = await tool('send_to_session', { session: 'probe', message: 'Tidy up the helpers module.', destructive: true })
  check('model-flagged destructive is held', flagged.status === 'awaiting_confirmation')
  const cancelled = await tool('cancel_pending', { id: flagged.id })
  check('cancel drops it', cancelled.status === 'cancelled')
  const bang = await tool('send_to_session', { session: 'probe', message: '!dir', destructive: false })
  check('a shell escape (!) is held', bang.status === 'awaiting_confirmation')

  // ---- the overlay, with no key: one press opens it and says why it cannot call
  await ev('window.__ember.assistantToggle()')
  await wait(1200)
  const overlay = await ev(`(() => { const el = document.querySelector('.ember-assistant'); return el && !el.hidden ? el.innerText : '' })()`)
  check('one press opens the overlay; no key explains itself', /OpenAI API key/.test(overlay), overlay.replace(/\s+/g, ' ').slice(0, 140))
  check('mic button is lit', await ev(`document.querySelector('.ember-assistant-btn')?.classList.contains('is-on')`))
  await shot('assistant-nokey')
  await ev('window.__ember.assistantToggle()')
  await wait(300)
  check('second press closes it', await ev(`document.querySelector('.ember-assistant').hidden === true`))

  // ---- settings: the key field
  await ev('window.__ember.openSettings()')
  await wait(500)
  await ev(`[...document.querySelectorAll('.ember-settings-tabs button, [data-tab]')].find((b) => b.dataset.tab === 'Agent')?.click()`)
  await wait(700)
  const hasField = await ev(`(() => { const f = document.querySelector('.ember-assistant-key input'); f?.scrollIntoView(); return !!f && f.type === 'password' })()`)
  check('Settings › Agent has a password field for the key', hasField)
  await wait(300)
  await shot('assistant-settings')
} catch (err) {
  failed++
  console.log('FAIL  probe threw', err)
} finally {
  spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  console.log(failed ? `\n${failed} failed` : '\nall passed')
  process.exit(failed ? 1 : 0)
}
