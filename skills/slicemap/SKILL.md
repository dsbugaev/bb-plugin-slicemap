---
name: slicemap
description: Link a bb thread to the Slicemap story it works on and read that story with the `bb slicemap` CLI. Use when a thread starts work on a story (SM-142 and the like), when the user asks which story a thread is about, to see the next story of the active release, or when a Slicemap workflow needs the builder to choose between options in the conversation.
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

## When the builder clicks “What's next?”

The story card sends a request to the current thread. Load the `sm-next` skill through `slicemap_skill` on the named Slicemap server. Pass the supplied `workspace`, `projectSlug`, `storyMapId` and `storyId` to `slicemap_flow_state`. If your connection points elsewhere or the story is unavailable, tell the builder. Respect read-only access and use the navigator's recommendation for this story. When the builder needs to choose, use the decision card below.

## Ask the builder in the conversation

When a Slicemap workflow calls for a decision, the plugin renders a
`slicemap-decision` fenced JSON block in your final message. Put the real
question and options in the builder's language (`lang` can be `ru` or `en`).
Wait for the builder's reply. A button sends their choice to this thread.
Changing a weight only updates the comparison on screen.

For a simple choice (the navigator, a release or the next story), use just the
question and 2–5 distinct options. For example, with these illustrative stories:

```slicemap-decision
{"lang":"en","question":"Which onboarding story should we refine first?","options":[{"label":"Connect the first account","detail":"A new user can sign in."},{"label":"Invite a colleague","detail":"A signed-in user can share a project."}]}
```

For a real trade-off in sm-grill, sm-map or sm-walk, name the criteria and the
evidence for the suggested scores. Each option has one integer score from 0
to 5 per criterion; a higher score is always better. The owner can change
each weight from 0 to 5 and choose any option, including one with a lower
score. Use a simple choice if the scores would be guesses without a basis.
A review or acceptance decision can use plain choices with the evidence in
`detail`. Never manufacture options for a step that needs no owner decision.

```slicemap-decision
{"lang":"en","question":"How should the pilot team import its first list?","criteria":["Ready for the pilot","Handles a large list"],"options":[{"label":"Paste a list","detail":"The pilot fixture accepts pasted rows. Bulk imports would need batching.","scores":[5,2],"pros":["Already tested with the pilot fixture"]},{"label":"Import a file","detail":"The file reader handles the large fixture. Its review screen still needs work.","scores":[2,5],"cons":["Review screen is unfinished"]}]}
```

These examples show the shape. Use current story titles and facts from the
map in an actual thread. The selected reply names the question and option,
and includes the weights and weighted averages for a comparison. The first submitted choice is kept with the original thread message across tabs and devices. Check the current story, role and
any required confirmation before editing the map. Outside a bb session with
this renderer available, use the host's supported question form or ordinary
numbered options; never print the JSON as the user's questionnaire.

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
- If a linked story’s workspace becomes unavailable, the owner can use Change story or Unlink in the thread row. To restore the original workspace, use Change workspaces in settings. An ambiguous project slug needs an explicit workspace/project
  mapping on the Slicemap page. If the repository names a different server, leave the map unlinked until the owner selects a project or switches servers.
- Disconnect revokes access in Slicemap and removes local tokens only after
  the server confirms the revocation. A failed revocation can be retried.
- The server address is under Advanced; disconnect before changing instances.
  Start thread prompt is edited in the same settings section. The CLI has no
  credential settings. Existing legacy keys are left untouched when upgrading.
