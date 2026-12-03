Slicemap inside bb: every thread knows which story of your product map it works on, and the release's stories start threads.

## What you get

- A row under each thread's header with the story number, title, stage and how many acceptance criteria are done.
- Click it for the story card: criteria you can tick, the current stage checklist, linked notes, estimate and actual minutes, Open in Slicemap, Change story and Unlink.
- In the story card, **Что дальше?** (What's next?) asks the agent for the next step in the same thread. The plugin checks the linked workspace, project, map and story with Slicemap before sending. With read-only access the agent is asked to explain the next step without changing the map.
- If the linked workspace becomes unavailable, use Change story in the row to pick a replacement from an available project, or Unlink to remove the link.
- A thread without a story offers Link a story: the active release first, or search the whole map by number or title.
- A Slicemap page in the sidebar: per bb project, the stories of a release grouped by stage, the next story, and Start thread, which opens a thread with your prompt (by default, load the Slicemap `sm-walk` skill for the selected story and workspace) already linked to the story.
- Choices inside the conversation. A simple question has buttons. For a comparison you can change the criteria weights, see the ranking update and send your choice to the same thread.
- `bb slicemap story | link | unlink | next` for agents, and a skill that tells them when to link.

## How a thread gets its story

1. Start thread on the Slicemap page.
2. A branch that names the story as its own segment, such as `fix/sm-98-tz`.
3. A thread title with the number in capitals, such as `SM-98: fix tz`.
4. Linked by hand from the header row or with `bb slicemap link`. Unlink stops detection for that thread.

## Requirements

- Connect Slicemap once through the browser in the plugin settings and select your workspaces. Tokens stay on the local bb server and renew automatically. Use Change workspaces to choose again, or Disconnect to revoke access.
- The Slicemap instance must provide browser sign-in with dynamic client registration and PKCE S256. The default server is app.slicemap.dev; an address override lives in the closed Advanced settings.
- bb projects find their Slicemap project through `.slicemap.json` in the repository (created when you ask your Slicemap agent to link the repository), or you choose it on the Slicemap page. If the file names a different server, the page asks you to choose before opening a map.
