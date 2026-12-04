[Slicemap](https://slicemap.dev) is a product map for building with a coding agent. The agent plans stories with acceptance criteria, takes the next one and closes it once every criterion is checked. This plugin puts that map next to the bb threads where your agents work.

## What you get

- **The story under the thread header.** Its number, title, stage and how many acceptance criteria are done.
- **The story card.** Click the row to tick criteria, check the current stage’s checklist, read linked notes and compare the agent’s estimate with the minutes it worked. Open in Slicemap, Change story and Unlink are on the card.
- **What’s next.** **Что дальше?** in the card asks the agent in the same thread for the next step on this story. It needs the Slicemap navigator on your server; without it, the card says the navigator is unavailable.
- **The Slicemap page in bb’s sidebar.** For each bb project: a release grouped by stage, the next story, and **Start thread** next to every story. The new thread is linked to its story and starts with your prompt. By default the agent loads Slicemap’s `sm-walk` workflow for that story.
- **Choices inside the conversation.** When an agent needs your decision, its reply shows a card: buttons for a simple choice, or options scored against criteria whose weights you can change. Your pick goes to the same thread.
- **For agents.** `bb slicemap story | link | unlink | next` and a skill that tells agents when to link a thread to its story.

## How a thread gets its story

1. Start thread on the Slicemap page.
2. A branch that names the story as its own segment, such as `fix/sm-98-tz`.
3. A thread title with the number in capitals, such as `SM-98: fix tz`.
4. Linked by hand from the header row or with `bb slicemap link`. Unlink stops detection for that thread.

## Get started

1. Create an account at [app.slicemap.dev](https://app.slicemap.dev). The beta is free.
2. In bb, open **Settings → Plugins → Slicemap**, choose **Connect Slicemap**, sign in in the browser and pick your workspaces.
3. Connect each agent you run in bb, such as Claude Code or Codex, to Slicemap, so it can change stories, stages and notes. [The guide](https://slicemap.dev/docs/agent/bb/) has the steps.
4. Link a repository to its Slicemap project: choose the project on the Slicemap page, or ask your agent to add `.slicemap.json` with Slicemap’s `sm-init` workflow.

## Requirements

- A Slicemap account. The plugin signs in through the browser; tokens stay on your bb server and renew on their own. Disconnect revokes access.
- The plugin links threads, shows stories and ticks criteria. Agents change the map through their own Slicemap connection.
- A self-hosted Slicemap server goes under **Advanced** in the plugin settings. It must support browser sign-in for apps (OAuth 2.1 with dynamic client registration).
