import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { readFile, stat } from "node:fs/promises";
import { createFakePluginHost, experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import { oauthFixture } from "./fixtures/oauth-server.ts";

async function setup(t: TestContext, fileServer?: string | (() => string | undefined)) {
  const fixture = await oauthFixture();
  t.after(() => fixture.close());
  let metadata: Record<string, unknown> = {};
  const { bb, harness } = createFakePluginHost({
    pluginId: "slicemap",
    sdk: {
      projects: { list: async () => [{ id: "p1", name: "My project", sources: [{ isDefault: true, hostId: "h1", path: "/fixture" }] }] },
      files: { read: async () => ({ content: JSON.stringify({ projectSlug: "project-a", url: (typeof fileServer === "function" ? fileServer() : fileServer) ?? fixture.base }) }) },
      threads: {
        get: async () => ({ thread: { id: "t1", projectId: "p1", title: "AA-1: implementation", environmentId: null } }),
        getPluginMetadata: async () => metadata,
        updatePluginMetadata: async ({ set, remove }) => { metadata = { ...metadata, ...set }; for (const key of remove ?? []) delete metadata[key]; return metadata; },
        list: async () => [],
        spawn: async () => ({ id: "new-thread" }),
        send: async () => ({}),
      },
    },
  });
  await bb.storage.kv.set("connection-preferences", { appUrl: fixture.base, startPrompt: "/sm-walk {number}" });
  await plugin(bb);
  t.after(() => harness.lifecycle.dispose());
  async function connect(options?: { workspaces?: string[] }) {
    const begun = await harness.behavior.callRpc("connect", null) as { authorizeUrl: string };
    const back = await fixture.authorize(begun.authorizeUrl, options);
    const response = await harness.behavior.fetchHttp("GET", `/oauth/callback${back.search}`);
    assert.equal(response.status, 200);
    return response;
  }
  return { fixture, bb, harness, connect };
}

test("real SDK routes, private persistence, several spaces, map/card actions and reload work on isolated fixtures", async (t) => {
  const { fixture, bb, harness, connect } = await setup(t);
  fixture.controls.accountName = "Fixture Account";
  const response = await connect();
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.match(response.headers.get("content-security-policy")!, /default-src 'none'/);
  assert.doesNotMatch(await response.text(), /sm_oat_|sm_ort_|fixture_code_|code_verifier/);
  const connection = await harness.behavior.callRpc("connection", null) as any;
  assert.equal(connection.connected, true);
  assert.equal(connection.accountName, "Fixture Account");
  assert.deepEqual(connection.workspaces.map((w: any) => w.name), ["My workspace", "Юайти"]);
  assert.doesNotMatch(JSON.stringify(connection), /sm_oat_|sm_ort_/);
  const path = join(dirname(bb.storage.database().name), ".oauth/session.json");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.match(await readFile(path, "utf8"), /sm_ort_fixture_/);
  assert.equal(JSON.parse(await readFile(path, "utf8")).session.accountName, "Fixture Account");
  // Nonsecret preferences and mappings never contain OAuth credentials.
  for (const key of await bb.storage.kv.list()) assert.doesNotMatch(JSON.stringify(await bb.storage.kv.get(key)), /sm_oat_|sm_ort_/);
  let projects = await harness.behavior.callRpc("projects", null) as any;
  assert.equal(projects.links[0].workspace, "alpha");
  assert.equal(projects.slicemapProjects.length, 2);
  await harness.behavior.callRpc("set_project_link", { bbProjectId: "p1", link: { workspace: "beta", slug: "project-b" } });
  projects = await harness.behavior.callRpc("projects", null) as any;
  assert.equal(projects.links[0].workspace, "beta");
  const board = await harness.behavior.callRpc("board", { bbProjectId: "p1", release: null }) as any;
  assert.equal(board.workspace, "beta");
  assert.equal(board.stories[0].number, "BB-1");
  assert.match(board.projectUrl, /\/w\/beta\/p\/project-b$/);
  assert.equal(board.next.story.number, "BB-1");
  assert.equal(board.next.story.estimateMinutes, 45, "Next up shows the estimate from the board");
  const card = await harness.behavior.callRpc("link_story", { threadId: "t1", story: "BB-1", workspace: "beta" }) as any;
  assert.equal(card.state, "linked");
  assert.equal(card.story.criteria.length, 1);
  assert.equal(card.story.notes.length, 1);
  await harness.behavior.callRpc("toggle_criterion", { workspace: "beta", storyId: "story-beta", criteriaId: "00000000-0000-4000-8000-000000000001", done: true });
  assert.equal(fixture.calls.at(-1)?.params.workspace, "beta");
  assert.deepEqual(await harness.behavior.callRpc("start_thread", { bbProjectId: "p1", storyId: "story-beta" }), { threadId: "new-thread" });
  const spawned = harness.inspection.sdk.callsTo("threads.spawn").at(-1)?.[0] as any;
  assert.equal(spawned.pluginMetadata.workspace, "beta");
  assert.equal(spawned.prompt, 'Call the Slicemap tool slicemap_skill with name "sm-walk". Follow that skill for story BB-1 in workspace beta.');
  const cliStory = await harness.behavior.runCli(["story", "AA-1", "--json"], { projectId: "p1" });
  assert.equal(cliStory.exitCode, 0);
  assert.equal(JSON.parse(cliStory.stdout).story.workspace, "alpha", "an inferred bb-project preference still allows another workspace's story");
  const explicit = await harness.behavior.runCli(["story", "AA-1", "--workspace", "beta", "--json"], { projectId: "p1" });
  assert.equal(explicit.exitCode, 1, "an explicit workspace is a boundary");
  const cliNext = await harness.behavior.runCli(["next", "--project", "project-a", "--workspace", "alpha", "--json"]);
  assert.equal(cliNext.exitCode, 0);
  assert.equal(JSON.parse(cliNext.stdout).story.number, "AA-1");
  const replacement = await harness.lifecycle.reload(plugin);
  t.after(() => replacement.harness.lifecycle.dispose());
  assert.equal((await replacement.harness.behavior.callRpc("connection", null) as any).connected, true);
  assert.equal((await replacement.harness.behavior.callRpc("connection", null) as any).accountName, "Fixture Account");
  assert.equal(fixture.counts.registrations, 1);
  await replacement.harness.behavior.callRpc("disconnect", null);
  assert.equal((await replacement.harness.behavior.callRpc("status", null) as any).configured, false);
});

test("ambiguous project slugs require an explicit workspace; removed selections never fall back", async (t) => {
  const { fixture, harness, connect } = await setup(t);
  fixture.controls.sameProjectSlug = true;
  await connect();
  const projects = await harness.behavior.callRpc("projects", null) as any;
  assert.equal(projects.links[0].workspace, null);
  await harness.behavior.callRpc("set_project_link", { bbProjectId: "p1", link: { workspace: "beta", slug: "project-a" } });
  assert.equal((await harness.behavior.callRpc("projects", null) as any).links[0].workspace, "beta");
  await connect({ workspaces: ["alpha"] });
  assert.equal((await harness.behavior.callRpc("projects", null) as any).links[0].workspace, null);
  await assert.rejects(harness.behavior.callRpc("board", { bbProjectId: "p1", release: null }), /Choose the workspace/);
  await assert.rejects(harness.behavior.callRpc("link_story", { threadId: "t1", story: "BB-1", workspace: "beta" }));
});

test("a file naming another server cannot open the same slug or start a thread without an explicit project choice", async (t) => {
  const { fixture, harness, connect } = await setup(t, "https://other.example.test");
  await connect();
  const { links } = await harness.behavior.callRpc("projects", null) as any;
  assert.equal(links[0].slug, null);
  assert.equal(links[0].workspace, null);
  assert.match(links[0].fileError, /other.example.test/);
  await assert.rejects(harness.behavior.callRpc("board", { bbProjectId: "p1", release: null }), /other.example.test/);
  await assert.rejects(harness.behavior.callRpc("start_thread", { bbProjectId: "p1", storyId: "story-alpha" }));
  assert.equal((await harness.behavior.callRpc("thread_story", { threadId: "t1" }) as any).state, "off");
  assert.ok(fixture.calls.every(({ tool }) => tool === "slicemap_workspace_overview"));
  assert.equal(harness.inspection.sdk.callsTo("threads.spawn").length, 0);
  await harness.behavior.callRpc("set_project_link", { bbProjectId: "p1", link: { workspace: "alpha", slug: "project-a" } });
  assert.equal((await harness.behavior.callRpc("board", { bbProjectId: "p1", release: null }) as any).workspace, "alpha");
  await harness.behavior.callRpc("set_project_link", { bbProjectId: "p1", link: null });
  await assert.rejects(harness.behavior.callRpc("board", { bbProjectId: "p1", release: null }));
});

test("file edits take effect before acting on a cached map", async (t) => {
  let server: string | undefined;
  const { fixture, harness, connect } = await setup(t, () => server);
  server = fixture.base + "/";
  await connect();
  const map = { bbProjectId: "p1", release: null };
  assert.equal((await harness.behavior.callRpc("board", map) as any).workspace, "alpha");
  server = "https://other.example.test";
  await assert.rejects(harness.behavior.callRpc("start_thread", { bbProjectId: "p1", storyId: "story-alpha" }));
  await assert.rejects(harness.behavior.callRpc("board", map), /other.example.test/);
});

test("saved project and story links, including old ones, stay with their original server after reconnecting elsewhere", async (t) => {
  const { bb, harness, connect } = await setup(t, "https://other.example.test");
  await bb.storage.kv.set("project-link:p1", { workspace: "alpha", slug: "project-a" });
  await connect();
  await harness.behavior.callRpc("link_story", { threadId: "t1", workspace: "alpha", story: "AA-1" });
  await bb.sdk.threads.updatePluginMetadata({ threadId: "t1", remove: ["server"] });
  assert.equal((await harness.behavior.callRpc("board", { bbProjectId: "p1", release: null }) as any).workspace, "alpha");
  await harness.behavior.callRpc("disconnect", null);
  const other = await oauthFixture();
  t.after(() => other.close());
  await harness.behavior.callRpc("save_preferences", { appUrl: other.base, startPrompt: "{number}" });
  const { authorizeUrl } = await harness.behavior.callRpc("connect", null) as { authorizeUrl: string };
  const redirect = await other.authorize(authorizeUrl);
  const response = await harness.behavior.fetchHttp("GET", `/oauth/callback${redirect.search}`);
  assert.equal(response.status, 200);
  const replacement = await harness.lifecycle.reload(plugin);
  t.after(() => replacement.harness.lifecycle.dispose());
  const rpc = replacement.harness.behavior;
  assert.equal((await rpc.callRpc("projects", null) as any).links[0].workspace, null);
  await assert.rejects(rpc.callRpc("board", { bbProjectId: "p1", release: null }));
  assert.match((await rpc.callRpc("thread_story", { threadId: "t1" }) as any).message, /another Slicemap server/);
  assert.ok(other.calls.every(({ tool }) => tool === "slicemap_workspace_overview"));
});

test("the navigator checks the exact linked story before sending the same thread a provider-neutral request", async (t) => {
  const { fixture, harness, connect } = await setup(t);
  await connect({ workspaces: ["beta"] });
  const { story } = await harness.behavior.callRpc("link_story", { threadId: "t1", story: "BB-1", workspace: "beta" }) as any;
  const click = (storyUrl = story.url) => harness.behavior.callRpc("story_next", { threadId: "t1", storyUrl });
  await assert.rejects(click(story.url + "different"), /linked story has changed/);
  fixture.controls.navigator = "unsupported";
  await assert.rejects(click(), /navigator is unavailable/);
  fixture.controls.navigator = "wrong-focus";
  await assert.rejects(click(), /could not confirm the linked story/);
  assert.equal(harness.inspection.sdk.callsTo("threads.send").length, 0);
  fixture.controls.navigator = "read-only";
  await click();
  const target = { workspace: "beta", projectSlug: "project-b", storyMapId: story.storyMapId, storyId: story.id };
  assert.deepEqual(fixture.calls.filter((c) => c.tool === "slicemap_flow_state").at(-1)?.params, target);
  const calls = harness.inspection.sdk.callsTo("threads.send");
  assert.equal(calls.length, 1);
  const send = calls[0]![0] as any;
  assert.equal(send.threadId, "t1");
  assert.equal(send.mode, "queue-if-active");
  const text = send.input[0].text;
  for (const part of ["slicemap_skill", "sm-next", "slicemap_flow_state", fixture.base, JSON.stringify(target), "read-only", "language the user has been using"]) assert.ok(text.includes(part), part);
  assert.doesNotMatch(text, /sm_oat_|sm_ort_|\/sm-next/);
});

test("relinking during the flow check cancels dispatch from the obsolete card", async (t) => {
  const { fixture, harness, connect } = await setup(t);
  await connect();
  const { story } = await harness.behavior.callRpc("link_story", { threadId: "t1", story: "BB-1", workspace: "beta" }) as any;
  fixture.controls.beforeFlow = async () => {
    await harness.behavior.callRpc("link_story", { threadId: "t1", story: "AA-1", workspace: "alpha" });
  };
  await assert.rejects(harness.behavior.callRpc("story_next", { threadId: "t1", storyUrl: story.url }), /linked story has changed/);
  assert.equal(harness.inspection.sdk.callsTo("threads.send").length, 0);
});
test("a removed story workspace offers only available replacement projects and allows unlinking", async (t) => {
  const { harness, connect } = await setup(t);
  await connect();
  await harness.behavior.callRpc("set_project_link", { bbProjectId: "p1", link: { workspace: "beta", slug: "project-b" } });
  await harness.behavior.callRpc("link_story", { threadId: "t1", story: "BB-1", workspace: "beta" });
  await connect({ workspaces: ["alpha"] });
  const row = await harness.behavior.callRpc("thread_story", { threadId: "t1" }) as any;
  assert.equal(row.state, "error");
  assert.equal(row.number, "BB-1");
  assert.match(row.message, /workspace.*unavailable/i);
  assert.doesNotMatch(row.message, /story-beta/);
  assert.deepEqual(row.recoveryProjects.map((p: any) => [p.workspace, p.slug]), [["alpha", "project-a"]]);
  const replacement = await harness.behavior.callRpc("link_story", { threadId: "t1", story: "story-alpha", workspace: "alpha" }) as any;
  assert.equal(replacement.story.number, "AA-1");
  await connect({ workspaces: ["beta"] });
  await harness.behavior.callRpc("unlink_story", { threadId: "t1" });
  assert.equal((await harness.behavior.callRpc("thread_story", { threadId: "t1" }) as any).state, "none");
});

test("a multi-workspace grant keeps scoped card and board calls after only one membership remains", async (t) => {
  const { fixture, harness, connect } = await setup(t);
  await connect();
  await harness.behavior.callRpc("set_project_link", { bbProjectId: "p1", link: { workspace: "beta", slug: "project-b" } });
  await harness.behavior.callRpc("link_story", { threadId: "t1", story: "BB-1", workspace: "beta" });
  fixture.controls.availableWorkspaces = ["beta"];
  // Reload clears the overview cache and exercises the now-one-entry aggregate.
  const replacement = await harness.lifecycle.reload(plugin);
  t.after(() => replacement.harness.lifecycle.dispose());
  const connection = await replacement.harness.behavior.callRpc("connection", null) as any;
  assert.deepEqual(connection.workspaces, [{ slug: "beta", name: "Юайти" }]);
  const card = await replacement.harness.behavior.callRpc("thread_story", { threadId: "t1" }) as any;
  assert.equal(card.state, "linked");
  assert.equal(card.story.workspace, "beta");
  const board = await replacement.harness.behavior.callRpc("board", { bbProjectId: "p1", release: null }) as any;
  assert.equal(board.stories[0].number, "BB-1");
  await replacement.harness.behavior.callRpc("toggle_criterion", { workspace: "beta", storyId: "story-beta", criteriaId: "00000000-0000-4000-8000-000000000001", done: true });
  assert.equal(fixture.calls.at(-1)?.params.workspace, "beta");
});

test("the real single-workspace response shape loads a card and board without adding a workspace selector", async (t) => {
  const { fixture, harness, connect } = await setup(t);
  await connect({ workspaces: ["alpha"] });
  const connection = await harness.behavior.callRpc("connection", null) as any;
  assert.equal(connection.connected, true);
  assert.deepEqual(connection.errors, []);
  assert.deepEqual(connection.workspaces, [{ slug: "alpha", name: "My workspace" }]);
  const card = await harness.behavior.callRpc("link_story", { threadId: "t1", story: "AA-1", workspace: "alpha" }) as any;
  assert.equal(card.state, "linked");
  const board = await harness.behavior.callRpc("board", { bbProjectId: "p1", release: null }) as any;
  assert.equal(board.stories[0].number, "AA-1");
  const scoped = fixture.calls.filter((call) => call.tool !== "slicemap_workspace_overview");
  assert.ok(scoped.length > 0);
  assert.equal(scoped.every((call) => !("workspace" in call.params)), true);
});

test("callback ignores hostile query text and private fields never appear in RPC, logs or realtime", async (t) => {
  const { harness, connect } = await setup(t);
  await connect();
  const response = await harness.behavior.fetchHttp("GET", "/oauth/callback?state=wrong&error_description=%3Cscript%3Esecret%3C/script%3E");
  assert.equal(response.status, 400);
  assert.doesNotMatch(await response.text(), /<script>|secret/);
  assert.doesNotMatch(JSON.stringify({ logs: harness.inspection.logEntries, events: harness.inspection.realtimeSignals }), /sm_oat_|sm_ort_|fixture_code_/);
});

test("uses the public SDK surface and declared dependencies only", async () => {
  const result = experimental_scanPublicSdkOnly(new URL("..", import.meta.url).pathname, {
    allow: [/^react(?:-dom)?(?:\/.*)?$/, /^@radix-ui\//, /^@\/(?:components|lib)\//,
      /^(?:better-sqlite3|class-variance-authority|clsx|tailwind-merge)$/, /^@testing-library\/react$/, /^vitest(?:\/.*)?$/],
  });
  assert.deepEqual(result.violations, []);
  assert.deepEqual(result.privateDependencies, []);
});
