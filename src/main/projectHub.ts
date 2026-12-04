import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { CONFIG_DIR } from './config.js'
import { createNote, listNotes, readNote, saveNote } from './notes.js'
import { boundSession } from './transcript.js'
import type { EmberProject, ProjectRole, ProjectThread, ThreadState } from '../shared/types.js'

/**
 * Projects: one coordinator you always talk to, and threads that do the work.
 *
 * A project is a folder and nothing more to set up. Its coordinator is an ordinary Claude
 * tab in that folder; its threads are ordinary agent tabs, each on its own git worktree
 * and branch so two of them never edit the same checkout. What Ember adds is only what a
 * tab cannot know by itself: which tabs belong together, what each thread last reported,
 * and which Claude session to resume when a tab comes back after a restart.
 *
 * Durable facts go in a note (`<name> memory`), so the person reads and edits them in the
 * Notes tab like anything else, and every agent reads them with the same tool.
 *
 * Stored in ~/.ember/projects/<id>.json, one file per project, written whole.
 */

const run = promisify(execFile)
const DIR = join(CONFIG_DIR, 'projects')
const TREES = join(CONFIG_DIR, 'worktrees')

/** tabId → which project, and which thread (none: the coordinator). Lives as long as the tab. */
const roles = new Map<string, { projectId: string; threadId: string | null }>()

function file(id: string): string {
  return join(DIR, `${id}.json`)
}

function idFor(folder: string): string {
  const name = basename(folder).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project'
  const hash = createHash('sha1').update(resolve(folder).toLowerCase()).digest('hex').slice(0, 6)
  return `${name}-${hash}`
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'thread'
}

function read(id: string): EmberProject | null {
  if (!/^[a-z0-9-]+$/.test(id)) return null
  try {
    return JSON.parse(readFileSync(file(id), 'utf8')) as EmberProject
  } catch {
    return null
  }
}

function write(p: EmberProject): void {
  mkdirSync(DIR, { recursive: true })
  writeFileSync(file(p.id), JSON.stringify(p, null, 2) + '\n', 'utf8')
}

/** Every project, most recently touched first. */
export function listProjects(): EmberProject[] {
  if (!existsSync(DIR)) return []
  return readdirSync(DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => read(f.slice(0, -5)))
    .filter((p): p is EmberProject => !!p)
    .sort((a, b) => b.touchedAt - a.touchedAt)
}

export function getProject(id: string): EmberProject | null {
  const p = read(id)
  if (p) captureSessions(p)
  return p
}

/** The project for a folder, made on first use with its memory note. */
export function openProject(folder: string): EmberProject {
  const full = resolve(folder)
  const id = idFor(full)
  const have = read(id)
  if (have) {
    have.touchedAt = Date.now()
    write(have)
    return have
  }
  const name = basename(full) || full
  const note = createNote(
    `# ${name} memory\n\n` +
      'What every thread of this project should know: decisions, conventions, how things are run here. ' +
      'The coordinator and its threads add to it; edit it like any note.\n',
  )
  const p: EmberProject = {
    id,
    name,
    folder: full,
    memoryNote: note?.id ?? '',
    coordinator: { sessionId: null },
    threads: [],
    createdAt: Date.now(),
    touchedAt: Date.now(),
  }
  write(p)
  return p
}

/** A tab joins a project: as its coordinator (threadId null) or as one of its threads. */
export function attachTab(tabId: string, projectId: string, threadId: string | null): void {
  roles.set(tabId, { projectId, threadId })
}

/** The tab is closing: keep the session it ran, so the thread can be resumed later. */
export function detachTab(tabId: string): void {
  const r = roles.get(tabId)
  if (!r) return
  const p = read(r.projectId)
  if (p) captureSessions(p)
  roles.delete(tabId)
}

export function roleOf(tabId: string): ProjectRole | null {
  const r = roles.get(tabId)
  if (!r) return null
  const p = read(r.projectId)
  if (!p) return null
  const thread = r.threadId ? (p.threads.find((t) => t.id === r.threadId) ?? null) : null
  return { project: p, thread, tabId }
}

export function tabOf(projectId: string, threadId: string | null): string | null {
  for (const [tab, r] of roles) if (r.projectId === projectId && r.threadId === threadId) return tab
  return null
}

/** Record which Claude session each open tab of the project is running. */
function captureSessions(p: EmberProject): void {
  let changed = false
  for (const [tab, r] of roles) {
    if (r.projectId !== p.id) continue
    const sid = boundSession(tab)
    if (!sid) continue
    const holder = r.threadId ? p.threads.find((x) => x.id === r.threadId) : p.coordinator
    if (!holder || holder.sessionId === sid) continue
    holder.sessionId = sid
    changed = true
  }
  if (changed) write(p)
}

/**
 * A new thread: its record, and a worktree on its own branch when the folder is a repo.
 * A folder that is not a repo (or a worktree that will not come up) shares the folder.
 */
export async function createThread(projectId: string, title: string, brief: string, agent: string): Promise<ProjectThread> {
  const p = read(projectId)
  if (!p) throw new Error('no such project')
  let base = slug(title)
  while (p.threads.some((t) => t.id === base)) base = `${slug(title)}-${Math.random().toString(36).slice(2, 5)}`
  const t: ProjectThread = {
    id: base,
    title: title.slice(0, 60),
    brief,
    agent,
    folder: p.folder,
    branch: null,
    state: 'working',
    note: '',
    sessionId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
  if (existsSync(join(p.folder, '.git'))) {
    const tree = join(TREES, p.id, t.id)
    const branch = `ember/${t.id}`
    try {
      mkdirSync(join(TREES, p.id), { recursive: true })
      await run('git', ['-C', p.folder, 'worktree', 'add', '-b', branch, tree], { timeout: 60_000, windowsHide: true })
      t.folder = tree
      t.branch = branch
    } catch (err) {
      console.error(`[ember] worktree for ${t.id} failed, sharing the folder: ${(err as Error).message}`)
    }
  }
  p.threads.push(t)
  p.touchedAt = Date.now()
  write(p)
  return t
}

const STATES = new Set<ThreadState>(['working', 'blocked', 'review', 'done'])

/** A thread says where it stands. Returns the thread, or null when the tab is no thread. */
export function reportThread(tabId: string, state: string, note: string): { project: EmberProject; thread: ProjectThread } | null {
  const r = roles.get(tabId)
  if (!r?.threadId) return null
  const p = read(r.projectId)
  const t = p?.threads.find((x) => x.id === r.threadId)
  if (!p || !t) return null
  if (!STATES.has(state as ThreadState)) throw new Error('state is working, blocked, review or done')
  t.state = state as ThreadState
  t.note = note.trim().slice(0, 500)
  t.updatedAt = Date.now()
  captureSessions(p)
  write(p)
  return { project: p, thread: t }
}

/** The person (or the coordinator) closes a thread out, or reopens it. */
export function setThreadState(projectId: string, threadId: string, state: ThreadState): void {
  const p = read(projectId)
  const t = p?.threads.find((x) => x.id === threadId)
  if (!p || !t) return
  t.state = state
  t.updatedAt = Date.now()
  write(p)
}

/** Find a thread by id or by words of its title. */
export function findThread(p: EmberProject, said: string): ProjectThread | null {
  const q = said.trim().toLowerCase()
  if (!q) return null
  return p.threads.find((t) => t.id === q) ?? p.threads.find((t) => t.title.toLowerCase() === q) ?? p.threads.find((t) => t.title.toLowerCase().includes(q) || t.id.includes(q)) ?? null
}

/** The memory note's id, made again if the person deleted it. */
function memoryNote(p: EmberProject): string {
  if (p.memoryNote && readNote(p.memoryNote) !== null) return p.memoryNote
  const found = listNotes().find((n) => n.title.toLowerCase() === `${p.name} memory`.toLowerCase())
  const id = found?.id ?? createNote(`# ${p.name} memory\n\n`)?.id ?? ''
  p.memoryNote = id
  write(p)
  return id
}

export function memoryNoteId(projectId: string): string {
  const p = read(projectId)
  return p ? memoryNote(p) : ''
}

export function readMemory(p: EmberProject): string {
  return readNote(memoryNote(p)) ?? ''
}

/** One fact, one bullet, at the end of the note. */
export function rememberFact(p: EmberProject, fact: string, by: string): void {
  const id = memoryNote(p)
  if (!id) throw new Error('could not open the memory note')
  const line = `- ${fact.replace(/\s+/g, ' ').trim()} _(${by}, ${new Date().toISOString().slice(0, 10)})_`
  saveNote(id, `${(readNote(id) ?? '').replace(/\s*$/, '')}\n${line}\n`)
}
