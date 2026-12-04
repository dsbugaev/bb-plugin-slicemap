# bb-plugin-slicemap

A [bb](https://getbb.app) plugin for [Slicemap](https://slicemap.dev): each thread shows the story it works on, and the release's stories start threads. See [PLUGIN_OVERVIEW.md](PLUGIN_OVERVIEW.md) for what it does.

## Setup

Install it from the bb marketplace ([listing](https://getbb.app/marketplace/slicemap)):

```sh
bb plugin install slicemap
```

A marketplace install follows new releases. To pin one release instead, install its tag from GitHub:
`bb plugin install git:https://github.com/dsbugaev/bb-plugin-slicemap.git@v0.3.1`. A pinned install stays on that release.

Open **Settings → Plugins → Slicemap → Connect Slicemap**. Sign in or register
in the browser, choose one or more workspaces and allow access. bb exchanges
the returned code automatically and shows workspace names and the account's
display name when the server supplies it. **Change workspaces**
starts a new consent without discarding the previous connection on cancellation;
**Disconnect** revokes the grant in Slicemap before removing the local session.

**Start thread prompt** asks the agent to load the `sm-walk` skill through the Slicemap tool `slicemap_skill` for the selected story and workspace. Connect the agent to Slicemap to use this default. Custom prompts can include `{number}`, `{title}` and `{workspace}`. The server address
defaults to `https://app.slicemap.dev`; a closed **Advanced** section contains
the override for another instance. Use HTTPS, or loopback HTTP for local testing.
Disconnect before changing servers. No keys or tokens are entered in settings.

The configured Slicemap instance must support browser sign-in with dynamic
client registration and PKCE S256.

## Ask what to do next

Open the linked story under the thread header and click **Что дальше?** (What's next?). The plugin asks the agent in that thread for the next step on that specific story. If the agent is busy, bb queues your question. Connect the agent to the same Slicemap server. The server needs the `sm-next` skill and `slicemap_flow_state` tool. On an older server the card explains that the navigator is unavailable.

## Decisions inside a thread

When a Slicemap workflow needs your input, the agent can show a choice right in its reply. For a comparison you can adjust the weights and see the scores change. Choose an option to reply in the same thread. The plugin includes the renderer and the skill that guides agents to use it.

## How it works

- `server.ts` calls Slicemap's agent door, `POST <appUrl>/api/agent/rpc` with `{ tool, params }` and an OAuth bearer token. Results use the Model Context Protocol (MCP) text envelope and are unwrapped by `unwrapToolResult`. The board snapshot is cached for a minute per workspace/project.
- `lib/oauth.ts` performs dynamic client registration, browser authorization, PKCE S256 (a one-use verifier that binds the authorization code to bb), state validation, code exchange, automatic token rotation and revocation. Endpoints are checked against the configured issuer; redirects on credential-bearing requests are refused.
- Registration opts into the `slicemap_account_name` extension. Only a new authorization-code exchange can set the optional account display name. Refresh preserves the saved name; a later sign-in that omits it uses the neutral Slicemap label. No identity is inferred from email or workspaces.
- A grant can open any number of selected workspaces. Their names and projects come from `slicemap_workspace_overview`. Its aggregate response identifies a multi-workspace grant even after membership loss leaves one workspace; scoped commands retain the `workspace` slug. A single-workspace response keeps the existing command shape. An ambiguous project slug requires an explicit mapping. A saved workspace never falls back to another workspace silently.
- Callback: `<bb.server.loopbackBaseUrl>/api/v1/plugins/slicemap/http/oauth/callback`. The port is taken from the running bb server, not hardcoded. Browser return and code exchange happen entirely on the local server.
- Tokens and the client registration are stored in `.oauth/session.json` beside the SDK-managed plugin database. The directory is `0700`; atomic file writes use `0600`. No token is stored in settings, bb's database or frontend state. A shared server-process queue serializes overlapping plugin generations; an on-disk rotation marker prevents reuse after an interrupted refresh.
- The thread ↔ story link lives in the thread's plugin metadata: `{ storyId, number, workspace, source, branch }` or `{ unlinked: true }`.
- `app.tsx` registers the connection settings, a thread header row (`experimental_threadHeaderRow`) and a nav panel with its own sidebar.
- `lib/refs.ts` holds the pure rules (story numbers in branches and titles, URLs); `npm test` runs `tests/`.

The previous key settings are not deleted or read by the new client. Existing
project mappings and thread metadata remain in their original SDK storage.
The previous server address and start-thread prompt are imported once when
missing from the new preferences; valid new values take precedence. Only
these two nonsecret settings are read from the old bb database, in readonly
mode, without adding legacy fields to the connection settings.
After installing this branch, connect through the browser; legacy keys are not
automatically converted into an OAuth grant.

## Develop

```sh
npm ci
npm run typecheck && npm test
bb plugin types . --check
bb plugin build .
```

Tests use their own loopback issuer, temporary credential directories and the
installed SDK's backend/frontend harnesses. They do not access the user's
installed plugin or Slicemap account. `bb plugin dev` reloads the installed
plugin: use it only after authorizing local installation.
