import { afterEach, expect, it } from "vitest";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { Board, StoryView, ThreadStory } from "../server";
import app from "../app";

afterEach(cleanup);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const spaces = [{ slug: "alpha", name: "Alpha" }, { slug: "beta", name: "Beta" }];
function projects(workspace: string | null) {
  return { links: [{ bbProjectId: "p1", bbProjectName: "Synthetic project", slug: "demo", workspace,
    workspaceName: spaces.find((space) => space.slug === workspace)?.name ?? null, source: "manual", fileError: null }],
    slicemapProjects: spaces.map((space) => ({ workspace: space.slug, workspaceName: space.name, slug: "demo", name: "Demo" })) };
}
function status() { return { configured: true, appUrl: "https://app.example.test", workspaces: spaces, errors: [] as string[] }; }
function board(workspace: string, title?: string): Board {
  const name = workspace === "alpha" ? "Alpha" : "Beta";
  return { workspace, projectSlug: "demo", projectUrl: `https://app.example.test/w/${workspace}/p/demo`,
    releases: [{ name: "Release", active: true }], release: "Release", statuses: ["Ready"], next: null,
    stories: [{ id: `${workspace}-story`, number: workspace === "alpha" ? "AA-1" : "BB-1", title: title ?? `${name} story`,
      status: "Ready", done: false, release: "Release", epic: "Step", estimateMinutes: null }], threads: {} };
}

it("hides the old map immediately on a connection event and ignores its late board response", async () => {
  const captured = await loadPluginApp(app);
  let workspace = "alpha";
  const boards: Array<Promise<Board>> = [];
  const old = deferred<Board>();
  const changedProjects = deferred<ReturnType<typeof projects>>();
  let pendingProjects = false;
  const slot = renderSlot(captured.navPanels[0]!, { subPath: "p1" }, { rpc: {
    status,
    projects: () => pendingProjects ? changedProjects.promise : projects(workspace),
    board: () => boards.shift() ?? board(workspace),
  } });
  await slot.findByText("Alpha story");
  boards.push(old.promise);
  await slot.behavior.emitRealtime("slicemap-changed", { storyId: "alpha-story" });
  pendingProjects = true;
  workspace = "beta";
  await slot.behavior.emitRealtime("slicemap-changed", {});
  expect(slot.queryByText("Alpha story")).toBeNull();
  expect(slot.queryByRole("button", { name: "Open in Slicemap" })).toBeNull();
  expect(slot.queryByRole("button", { name: "Start a thread for AA-1" })).toBeNull();
  await act(async () => { changedProjects.resolve(projects("beta")); });
  await slot.findByText("Beta story");
  await act(async () => { old.resolve(board("alpha")); });
  expect(slot.queryByText("Alpha story")).toBeNull();
  expect(slot.getByText("Beta story")).toBeTruthy();
  expect(slot.inspection.rpcCalls.some((call) => call.method === "set_project_link")).toBe(false);
  expect(slot.inspection.navigateCalls).toEqual([]);
  slot.lifecycle.unmount();
});

it("keeps the newest board when an earlier read fails after a newer read succeeds", async () => {
  const captured = await loadPluginApp(app);
  const reads: Array<Promise<Board>> = [];
  const slot = renderSlot(captured.navPanels[0]!, { subPath: "p1" }, { rpc: {
    status, projects: () => projects("beta"), board: () => reads.shift() ?? board("beta"),
  } });
  await slot.findByText("Beta story");
  const old = deferred<Board>();
  const latest = deferred<Board>();
  reads.push(old.promise, latest.promise);
  await slot.behavior.emitRealtime("slicemap-changed", { storyId: "beta-story" });
  await slot.behavior.emitRealtime("slicemap-changed", { storyId: "beta-story" });
  await act(async () => { latest.resolve(board("beta", "Newest Beta story")); });
  await slot.findByText("Newest Beta story");
  await act(async () => { old.reject(new Error("Old board failure")); });
  expect(slot.queryByText("Old board failure")).toBeNull();
  expect(slot.getByText("Newest Beta story")).toBeTruthy();
  slot.lifecycle.unmount();
});

it("still opens the new thread when its ordinary scoped event refreshes the map before the spawn reply", async () => {
  const captured = await loadPluginApp(app);
  const started = deferred<{ threadId: string }>();
  const slot = renderSlot(captured.navPanels[0]!, { subPath: "p1" }, { rpc: {
    status, projects: () => projects("beta"), board: () => board("beta"), start_thread: () => started.promise,
  } });
  fireEvent.click(await slot.findByRole("button", { name: "Start a thread for BB-1" }));
  await slot.behavior.emitRealtime("slicemap-changed", { threadId: "new-thread", storyId: "beta-story" });
  await slot.findByText("Beta story");
  await act(async () => { started.resolve({ threadId: "new-thread" }); });
  expect(slot.inspection.navigateCalls.some((call) => call.method === "toThread")).toBe(true);
  slot.lifecycle.unmount();
});

it("ignores obsolete project and status responses after a newer workspace refresh", async () => {
  const captured = await loadPluginApp(app);
  let workspace = "alpha";
  const projectReads: Array<Promise<ReturnType<typeof projects>>> = [];
  const statusReads: Array<Promise<ReturnType<typeof status>>> = [];
  const slot = renderSlot(captured.navPanels[0]!, { subPath: "p1" }, { rpc: {
    status: () => statusReads.shift() ?? status(),
    projects: () => projectReads.shift() ?? projects(workspace),
    board: () => board(workspace),
  } });
  await slot.findByText("Alpha story");
  const oldProjects = deferred<ReturnType<typeof projects>>();
  const oldStatus = deferred<ReturnType<typeof status>>();
  projectReads.push(oldProjects.promise);
  statusReads.push(oldStatus.promise);
  await slot.behavior.emitRealtime("slicemap-changed", {});
  workspace = "beta";
  await slot.behavior.emitRealtime("slicemap-changed", {});
  await slot.findByText("Beta story");
  await act(async () => { oldProjects.resolve(projects("alpha")); oldStatus.reject(new Error("Old status failure")); });
  expect(slot.queryByText("Old status failure")).toBeNull();
  expect(slot.queryByText("Alpha story")).toBeNull();
  expect(slot.getByText(/in Beta/)).toBeTruthy();
  expect(slot.inspection.navigateCalls).toEqual([]);
  slot.lifecycle.unmount();
});

it("retries a structured workspace error from the map page without changing its saved project", async () => {
  const captured = await loadPluginApp(app);
  let restored = false;
  const slot = renderSlot(captured.navPanels[0]!, { subPath: "p1" }, { rpc: {
    status: () => restored ? status() : { ...status(), workspaces: [], errors: ["Workspace temporarily unavailable"] },
    projects: () => projects(restored ? "beta" : null),
    board: () => board("beta"),
  } });
  await slot.findByText("Workspace temporarily unavailable");
  restored = true;
  fireEvent.click(slot.getByRole("button", { name: "Retry" }));
  await slot.findByText("Beta story");
  expect(slot.queryByText("Workspace temporarily unavailable")).toBeNull();
  expect(slot.inspection.rpcCalls.some((call) => call.method === "set_project_link")).toBe(false);
  expect(slot.inspection.navigateCalls).toEqual([]);
  slot.lifecycle.unmount();
});

it("uses connection wording for unavailable workspace mappings in the sidebar", async () => {
  const captured = await loadPluginApp(app);
  const slot = renderSlot({ component: captured.navPanels[0]!.experimental_sidebar! }, { subPath: "p1" }, {
    rpc: { projects: () => projects(null) },
  });
  await slot.findByText("Workspace unavailable");
  expect(slot.queryByText("No key for their workspace")).toBeNull();
  expect(slot.getByRole("button", { name: /Synthetic project/ }).getAttribute("aria-current")).toBe("page");
  slot.lifecycle.unmount();
});

function linked(workspace: string): ThreadStory {
  const row = board(workspace).stories[0];
  const story: StoryView = { ...row, estimate: null, actualMinutes: null,
    criteria: [{ id: "00000000-0000-4000-8000-000000000001", text: `${workspace} criterion`, done: false }],
    stage: null, notes: [], url: null, storyMapId: null, workspace, projectSlug: "demo" };
  return { state: "linked", story, source: "manual", branch: null };
}

it("clears an open card on new consent and cannot restore it through an old read or failed criterion update", async () => {
  const captured = await loadPluginApp(app);
  const reads: Array<Promise<ThreadStory>> = [];
  const mutation = deferred<{ ok: boolean }>();
  const slot = renderSlot(captured.threadHeaderRows[0]!, { threadId: "t1" }, { rpc: {
    thread_story: () => reads.shift() ?? linked("alpha"),
    toggle_criterion: () => mutation.promise,
  } });
  fireEvent.click(await slot.findByRole("button", { name: "Slicemap story AA-1: Alpha story" }));
  fireEvent.click(slot.getByRole("checkbox", { name: "alpha criterion" }));
  const old = deferred<ThreadStory>();
  const latest = deferred<ThreadStory>();
  reads.push(old.promise, latest.promise);
  await slot.behavior.emitRealtime("slicemap-changed", {});
  expect(slot.queryByRole("region", { name: "Story AA-1" })).toBeNull();
  expect(slot.queryByText("Alpha story")).toBeNull();
  await slot.behavior.emitRealtime("slicemap-changed", { threadId: "t1" });
  await act(async () => { latest.resolve(linked("beta")); });
  await slot.findByRole("region", { name: "Story BB-1" });
  await act(async () => { old.resolve(linked("alpha")); mutation.reject(new Error("Old criterion failure")); });
  expect(slot.queryByText("Alpha story")).toBeNull();
  expect(slot.queryByText("Old criterion failure")).toBeNull();
  expect(slot.getByRole("region", { name: "Story BB-1" })).toBeTruthy();
  expect(slot.inspection.rpcCalls.some((call) => call.method === "unlink_story" || call.method === "link_story")).toBe(false);
  slot.lifecycle.unmount();
});

it("still opens a newly linked story when its scoped event arrives before the link reply", async () => {
  const captured = await loadPluginApp(app);
  let current = linked("alpha");
  const next = linked("alpha");
  if (next.state !== "linked") throw new Error("Invalid test story");
  next.story = { ...next.story, id: "alpha-next-story", number: "AA-2", title: "Next Alpha story" };
  const changed = deferred<ThreadStory>();
  const slot = renderSlot(captured.threadHeaderRows[0]!, { threadId: "t1" }, { rpc: {
    thread_story: () => current,
    search_stories: () => ({ release: "Release", stories: [{ ...board("alpha").stories[0], id: "alpha-next-story", number: "AA-2", title: "Next Alpha story" }] }),
    link_story: () => changed.promise,
  } });
  fireEvent.click(await slot.findByRole("button", { name: "Slicemap story AA-1: Alpha story" }));
  fireEvent.click(slot.getByRole("button", { name: "Change story" }));
  fireEvent.click(await slot.findByRole("button", { name: /AA-2.*Next Alpha story/ }));
  current = next;
  await slot.behavior.emitRealtime("slicemap-changed", { threadId: "t1", storyId: "alpha-next-story" });
  await act(async () => { changed.resolve(current); });
  await slot.findByRole("region", { name: "Story AA-2" });
  expect(slot.queryByRole("region", { name: "Story AA-1" })).toBeNull();
  slot.lifecycle.unmount();
});

it("asks for an explicit project before opening a map from a different server", async () => {
  const captured = await loadPluginApp(app);
  const mismatch = ".slicemap.json points to https://other.example.test. The plugin uses https://app.example.test.";
  const slot = renderSlot(captured.navPanels[0]!, { subPath: "p1" }, { rpc: {
    status,
    projects: () => ({ ...projects(null), links: [{ ...projects(null).links[0], slug: null, source: null, fileError: mismatch }] }),
    board: () => board("alpha"),
  } });
  await slot.findByText(mismatch);
  expect(slot.getByRole("button", { name: /^Link$/ }).hasAttribute("disabled")).toBe(true);
  expect(slot.queryByText("Alpha story")).toBeNull();
  expect(slot.inspection.rpcCalls.some((call) => call.method === "board")).toBe(false);
  slot.lifecycle.unmount();
});

it("changes an unavailable story from the row, scoped to the selected workspace even with equal project slugs", async () => {
  const captured = await loadPluginApp(app);
  const choices = projects(null).slicemapProjects;
  const slot = renderSlot(captured.threadHeaderRows[0]!, { threadId: "t1" }, { rpc: {
    thread_story: () => ({ state: "error", number: "OLD-1", message: "Story workspace unavailable.", recoveryProjects: choices }),
    search_stories: ({ workspace, projectSlug }: { workspace: string; projectSlug: string }) => {
      expect([workspace, projectSlug]).toEqual(["beta", "demo"]);
      return { release: "Release", stories: board("beta").stories };
    },
    link_story: (input: unknown) => {
      expect(input).toEqual({ threadId: "t1", workspace: "beta", story: "beta-story" });
      return linked("beta");
    },
  } });
  fireEvent.click(await slot.findByRole("button", { name: "Change story" }));
  expect(slot.queryByLabelText("Find a story")).toBeNull();
  fireEvent.change(slot.getByLabelText("Project for the replacement story"), { target: { value: JSON.stringify(["beta", "demo"]) } });
  fireEvent.click(await slot.findByRole("button", { name: /BB-1.*Beta story/ }));
  await slot.findByRole("region", { name: "Story BB-1" });
  slot.lifecycle.unmount();
});

it("unlinks from the error row even with no available replacement project", async () => {
  const captured = await loadPluginApp(app);
  let unlinked = false;
  const slot = renderSlot(captured.threadHeaderRows[0]!, { threadId: "t1" }, { rpc: {
    thread_story: () => unlinked ? { state: "off", reason: "unlinked" } :
      { state: "error", number: "OLD-1", message: "Story workspace unavailable.", recoveryProjects: [] },
    unlink_story: () => { unlinked = true; return { ok: true }; },
  } });
  fireEvent.click(await slot.findByRole("button", { name: "Change story" }));
  await slot.findByText(/No available projects/);
  fireEvent.click(slot.getByRole("button", { name: "Unlink" }));
  await act(async () => {});
  expect(slot.queryByText(/Story workspace unavailable/)).toBeNull();
  expect(unlinked).toBe(true);
  slot.lifecycle.unmount();
});

it("opens the navigator only on click, retries a failed request and sends once while waiting", async () => {
  const captured = await loadPluginApp(app);
  const card = linked("alpha");
  if (card.state !== "linked") throw new Error("Missing test card");
  card.story.storyMapId = "map-alpha";
  card.story.url = "https://app.example.test/w/alpha/p/demo/m/map-alpha?story=alpha-story";
  const request = deferred<{ sent: true }>();
  let count = 0;
  const slot = renderSlot(captured.threadHeaderRows[0]!, { threadId: "t1" }, { rpc: {
    thread_story: () => card,
    story_next: (input: unknown) => {
      expect(input).toEqual({ threadId: "t1", storyUrl: card.story.url });
      if (++count === 1) throw new Error("The story navigator is unavailable on this Slicemap server.");
      return request.promise;
    },
  } });
  fireEvent.click(await slot.findByRole("button", { name: /Slicemap story AA-1/ }));
  const next = await slot.findByRole("button", { name: "What's next?" });
  expect(count).toBe(0);
  fireEvent.click(next);
  expect((await slot.findByRole("alert")).textContent).toBe("The story navigator is unavailable on this Slicemap server.");
  fireEvent.click(next);
  const pending = await slot.findByRole("button", { name: "Sending…" });
  fireEvent.click(pending);
  expect(count).toBe(2);
  await act(async () => { request.resolve({ sent: true }); });
  expect((await slot.findByRole("button", { name: "Sent to thread" })).hasAttribute("disabled")).toBe(true);
  slot.lifecycle.unmount();
});
