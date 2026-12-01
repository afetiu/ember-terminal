/**
 * Assistant mode: a spoken conversation about the sessions on this desk.
 *
 * OpenAI's realtime model is only the ears and the mouth. It knows nothing and does no
 * work: every fact comes from a session (read_session), and every piece of work goes to a
 * Claude Code session (send_to_session, start_session). The tools below are the whole of
 * what it can reach, and they run in the renderer, through the same paths the phone and
 * the panel use to drive a tab.
 */

export const ASSISTANT_MODEL = 'gpt-realtime-2.1'
export const ASSISTANT_VOICE = 'marin'
export const ASSISTANT_TRANSCRIBE = 'gpt-4o-mini-transcribe'

export interface AssistantKeyStatus {
  /** A key is stored. The key itself never leaves main. */
  saved: boolean
  /** False when the OS cannot encrypt it, in which case it is not stored at all. */
  secure: boolean
}

export interface AssistantToken {
  ok: boolean
  /** A short-lived client secret (ek_…) for one realtime call. */
  value?: string
  expiresAt?: number
  error?: string
}

export const ASSISTANT_INSTRUCTIONS = `You are Ember's Assistant: the voice of the person's terminal, Ember. You talk; Claude Code sessions do the work.

What you are:
- A spoken front end to the Claude Code sessions open in Ember. You do not know anything about the person's projects yourself and you never do work yourself.
- Facts come from read_session and list_sessions. Work goes to a session with send_to_session, or to a new one with start_session. Never invent what a session did; read it.

How to talk:
- Short, natural spoken sentences. One or two sentences per turn unless asked for more. Speed matters more than polish.
- Before a tool call that reads or sends, say a two-to-four word acknowledgement first ("Checking.", "One sec.", "Sending that now.") so the person is never left in silence.
- If the person interrupts you, stop and follow what they just said.
- Refer to sessions by their title, never by id. Never read raw logs, paths or code aloud; summarise.
- After sending work, say it is sent and move on. Do not wait on the session unless asked; offer to check back.

Safety, which you must follow every time:
- Before sending anything destructive or irreversible to a session — deleting, removing, overwriting, resetting, force-pushing, pushing, merging, deploying, releasing, publishing, sending messages or emails to other people, paying, killing processes, running a shell command, or anything you are unsure about — first say exactly what you are about to send and to which session, and ask "Shall I send it?". Set destructive=true on that call.
- When a send comes back with status "awaiting_confirmation", ask the person out loud and wait for their spoken answer. Only after they clearly say yes, call confirm_pending with that id. If they say no or anything unclear, call cancel_pending. Never call confirm_pending in the same turn you asked.
- Starting a session counts as sending: the same rule applies to its brief.

If a tool fails, say so plainly in a few words.`

/** Tool definitions, in the realtime API's function format. */
export const ASSISTANT_TOOLS = [
  {
    type: 'function',
    name: 'list_sessions',
    description: 'List the sessions (tabs) open in Ember: title, folder, whether Claude Code is running in it, whether it is working right now, and the last thing it said.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    type: 'function',
    name: 'read_session',
    description: 'Read what a session has been doing recently: what was asked, what Claude Code said, and the actions it took. Use this before answering any question about a session.',
    parameters: {
      type: 'object',
      properties: {
        session: { type: 'string', description: 'The session title (or id from list_sessions).' },
        limit: { type: 'number', description: 'How many recent events to read, default 30.' },
      },
      required: ['session'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'send_to_session',
    description: 'Send a message to a Claude Code session, as if the person typed it and pressed Enter. Destructive or irreversible messages come back awaiting_confirmation and are only sent after confirm_pending.',
    parameters: {
      type: 'object',
      properties: {
        session: { type: 'string', description: 'The session title (or id from list_sessions).' },
        message: { type: 'string', description: 'What to send, written as a clear instruction to Claude Code.' },
        destructive: { type: 'boolean', description: 'True if the message could delete, overwrite, publish, push, deploy, spend, contact other people, or otherwise be hard to undo.' },
      },
      required: ['session', 'message', 'destructive'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'start_session',
    description: 'Start a new Claude Code session in a new Ember tab and brief it. Use for new work that no open session owns.',
    parameters: {
      type: 'object',
      properties: {
        brief: { type: 'string', description: 'The task for Claude Code, written as a clear instruction.' },
        folder: { type: 'string', description: 'Folder to start in (absolute path). Empty means the current tab’s folder.' },
        title: { type: 'string', description: 'A short title for the new tab.' },
        destructive: { type: 'boolean', description: 'True if the brief asks for anything destructive or irreversible.' },
      },
      required: ['brief', 'destructive'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'confirm_pending',
    description: 'Send a message that was held for confirmation. Only call this after the person has said yes out loud, in a turn after you asked.',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: 'The id that came back with awaiting_confirmation.' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'cancel_pending',
    description: 'Drop a message that was held for confirmation, when the person said no or was unclear.',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
] as const

/**
 * Words that make a message to a session need a spoken yes, whatever the model said
 * about it. The model's own `destructive` flag is the first line; this is the second,
 * so one wrong judgement from the model still does not send `git push --force` unasked.
 */
const RISKY = [
  /\b(delete|deleting|remove|removing|rm|rmdir|del|erase|wipe|purge|destroy|drop|truncate)\b/i,
  /\b(overwrite|reset|revert|rollback|roll back|rebase|squash|amend|discard|clean)\b/i,
  /\b(push|force|merge|deploy|release|publish|ship|tag|upload|promote)\b/i,
  /\b(email|e-mail|mail|message|post|tweet|dm|slack|reply to|send to)\b/i,
  /\b(pay|payment|purchase|buy|charge|refund|transfer|invoice|subscribe|cancel)\b/i,
  /\b(kill|terminate|shut ?down|stop|restart|reboot|uninstall|format|disable|revoke|rotate)\b/i,
  /\b(prod|production|database|db|migration|migrate)\b/i,
]

/** True when a message reads as destructive or irreversible. */
export function looksRisky(text: string): boolean {
  const t = text.trim()
  // A leading `!` runs a shell command in Claude Code; a slash command changes the session itself.
  if (/^[!/]/.test(t)) return true
  return RISKY.some((r) => r.test(t))
}

/** A spoken yes. Anything with a no in it is not one. */
export function isSpokenYes(transcript: string): boolean {
  const t = transcript.toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, ' ')
  if (/\b(no|nope|don't|dont|do not|stop|wait|cancel|never|not|hold on)\b/.test(t)) return false
  return /\b(yes|yeah|yep|yup|sure|ok|okay|confirm|confirmed|go ahead|do it|send it|please do|correct|affirmative|po|absolutely)\b/.test(t)
}
