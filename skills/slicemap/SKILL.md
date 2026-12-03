---
name: slicemap
description: Link a bb thread to the Slicemap story it works on and read that story with the `bb slicemap` CLI. Use when a thread starts work on a story (SM-142 and the like), when the user asks which story a thread is about, or to see the next story of the active release.
---

# Slicemap stories in bb threads

The Slicemap plugin shows, under each thread's header, the story the thread
works on: its status, acceptance criteria, stage checklist and notes. A thread
gets its story in one of four ways:

1. Start thread on the Slicemap page in bb's sidebar.
2. A git branch that names the story as its own segment: `fix/sm-98-tz`.
3. A thread title that names it in capitals: `SM-98: fix tz`.
4. `bb slicemap link <number>` or the picker in the header row.

Branch and title links follow the branch or title. A link made by hand or by
Start thread stays until someone changes or unlinks it.

## Commands

| Command | Effect |
| --- | --- |
| `bb slicemap story` | The current thread's story with its criteria. |
| `bb slicemap story SM-142` | Any story by number. |
| `bb slicemap link SM-142` | Link the current thread to that story. |
| `bb slicemap unlink` | Unlink it and stop branch/title detection for the thread. |
| `bb slicemap next` | The next story of the active release of this bb project. |

Each command takes `--thread <id>` for another thread and `--json` for
output that code reads.
`story` and `link` also accept `--workspace <slug>` to choose an explicit
workspace; `next` accepts it together with `--project <slug>`. This disambiguates
matching story numbers or project addresses across workspaces. An explicit
workspace never falls back to another one.

## Rules

- When you start work on a story in a thread that shows no story, run
  `bb slicemap link <number>` so the owner sees it in the header.
- The plugin only links and shows. Change the map itself — statuses,
  criteria, estimates, notes — with the Slicemap MCP tools
  (`slicemap_get_story`, `slicemap_toggle_ac_done`, `slicemap_update_story_status`, …).
- If Slicemap is disconnected, tell the owner to open Settings → Plugins →
  Slicemap → Connect Slicemap. The browser handles sign-in or registration and
  consent; a single connection opens all selected workspaces. Never look for,
  print or ask the owner to paste tokens or keys.
- A workspace that is no longer available needs Change workspaces in those
  settings. An ambiguous project slug needs an explicit workspace/project
  mapping on the Slicemap page. Do not silently link another workspace.
- Disconnect revokes access in Slicemap and removes local tokens only after
  the server confirms the revocation. A failed revocation can be retried.
- The server address is under Advanced; disconnect before changing instances.
  Start thread prompt is edited in the same settings section. The CLI has no
  credential settings. Existing legacy keys are left untouched when upgrading.
