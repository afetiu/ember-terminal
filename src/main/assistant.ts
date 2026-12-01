import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ipcMain, safeStorage } from 'electron'
import { CONFIG_DIR } from './config.js'
import {
  ASSISTANT_INSTRUCTIONS,
  ASSISTANT_MODEL,
  ASSISTANT_TOOLS,
  ASSISTANT_TRANSCRIBE,
  ASSISTANT_VOICE,
  type AssistantKeyStatus,
  type AssistantToken,
} from '../shared/assistant.js'

/**
 * Assistant mode's OpenAI key (src/shared/assistant.ts).
 *
 * The key lives in ~/.ember/assistant.json, encrypted by the OS (Electron safeStorage,
 * DPAPI on Windows) — outside every repo, so it cannot be committed. It never reaches the
 * renderer: the renderer asks for a short-lived client secret for one realtime call, and
 * main mints it here with the session (model, voice, instructions, tools) fixed, so a page
 * holding that secret cannot turn it into a different kind of session either.
 *
 * If the OS cannot encrypt, the key is not stored at all rather than stored in plain text.
 */

const STORE = join(CONFIG_DIR, 'assistant.json')

function readKey(): string {
  try {
    const j = JSON.parse(readFileSync(STORE, 'utf8')) as { openai?: string }
    if (!j.openai?.startsWith('enc:')) return ''
    return safeStorage.decryptString(Buffer.from(j.openai.slice(4), 'base64'))
  } catch {
    return ''
  }
}

export function keyStatus(): AssistantKeyStatus {
  return { saved: !!readKey(), secure: safeStorage.isEncryptionAvailable() }
}

export function setKey(raw: string): AssistantKeyStatus & { error?: string } {
  const key = String(raw ?? '').trim()
  if (!key) return { ...keyStatus(), error: 'empty key' }
  if (!/^sk-[A-Za-z0-9_-]{20,}$/.test(key)) return { ...keyStatus(), error: 'that does not look like an OpenAI API key (sk-…)' }
  if (!safeStorage.isEncryptionAvailable()) return { ...keyStatus(), error: 'this system cannot encrypt secrets, so the key was not saved' }
  mkdirSync(CONFIG_DIR, { recursive: true })
  writeFileSync(STORE, JSON.stringify({ openai: `enc:${safeStorage.encryptString(key).toString('base64')}` }, null, 1), { encoding: 'utf8', mode: 0o600 })
  return keyStatus()
}

export function clearKey(): AssistantKeyStatus {
  try {
    if (existsSync(STORE)) unlinkSync(STORE)
  } catch {
    /* nothing to remove */
  }
  return keyStatus()
}

/** A client secret for one realtime call, with the whole session fixed by main. */
export async function mintToken(): Promise<AssistantToken> {
  const key = readKey()
  if (!key) return { ok: false, error: 'No OpenAI key. Add one in Settings → Agent → Assistant.' }
  try {
    const res = await fetch('https://api.openai.com/v1/realtime/client_secrets', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expires_after: { anchor: 'created_at', seconds: 120 },
        session: {
          type: 'realtime',
          model: ASSISTANT_MODEL,
          instructions: ASSISTANT_INSTRUCTIONS,
          output_modalities: ['audio'],
          audio: {
            input: {
              transcription: { model: ASSISTANT_TRANSCRIBE },
              noise_reduction: { type: 'near_field' },
              // Barge-in: speech from the person cancels the reply in flight.
              turn_detection: { type: 'semantic_vad', eagerness: 'high', create_response: true, interrupt_response: true },
            },
            output: { voice: ASSISTANT_VOICE },
          },
          tools: ASSISTANT_TOOLS,
          tool_choice: 'auto',
        },
      }),
    })
    const body = (await res.json().catch(() => ({}))) as { value?: string; expires_at?: number; error?: { message?: string } }
    if (!res.ok || !body.value) return { ok: false, error: body.error?.message ?? `OpenAI answered ${res.status}` }
    return { ok: true, value: body.value, expiresAt: body.expires_at }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export function registerAssistant(): void {
  ipcMain.handle('ember:assistant:keyStatus', () => keyStatus())
  ipcMain.handle('ember:assistant:setKey', (_e, key: string) => setKey(key))
  ipcMain.handle('ember:assistant:clearKey', () => clearKey())
  ipcMain.handle('ember:assistant:token', () => mintToken())
}
