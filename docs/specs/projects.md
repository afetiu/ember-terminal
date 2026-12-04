# Projects: one coordinator, many threads

Status: built (2026-12-04). Code: `src/main/projectHub.ts` (records, worktrees, memory),
`src/renderer/src/core/Projects.ts` (tabs), tools in `resources/mcp-panel.mjs`, routes
under `/project/` in `src/main/bridge.ts`.

## The idea

A project is a folder. `ember project` (or the palette: *Work on this folder as a project*)
opens a **Coordinator** tab there: an ordinary Claude tab, the one conversation you keep
coming back to. Claude Code summarizes it as it grows; Ember remembers its session and
resumes it (`claude --resume`) the next time you open the project.

The coordinator does not do the work. It hands each piece to a **thread** with
`start_thread`: a new tab under it in the sidebar, running Claude (or Codex, Gemini, any
agent Ember knows) on its own git worktree (`~/.ember/worktrees/<project>/<thread>`, branch
`ember/<thread>`). You can open a thread and steer it like any tab.

A thread calls `report` when it is blocked, ready for review or done. Its card says so
("Ready for review", "Blocked: …"), and the coordinator gets one line about it, typed into
its prompt like a message, so it can tell you what needs you.

**Memory** is a note: `<project> memory` in the Notes folder. Every agent reads it with
`project_memory` and adds to it with `remember_project`; you read and edit it in the Notes
tab (`ember memory`). Ember Brain (shared memory across projects) is unchanged.

## What is stored

`~/.ember/projects/<id>.json`: name, folder, memory note id, the coordinator's session id,
and each thread's title, brief, agent, worktree, branch, last report and session id. Tab ids
are not stored: tabs do not survive a restart, sessions do.

## Tools

| Who | Tools |
| --- | --- |
| Coordinator | `start_thread`, `threads`, `message_thread`, `read_thread`, `close_thread`, `project_memory`, `remember_project` |
| Thread | `report`, `project_memory`, `remember_project` |

The MCP server asks the bridge what its tab is (`/project/role`) when it starts, and only a
project's tabs see these tools and the instructions that go with them.

## Commands

`ember project [dir]`, `ember thread <brief>`, `ember memory`, `ember done`, and one palette
row per open thread.
