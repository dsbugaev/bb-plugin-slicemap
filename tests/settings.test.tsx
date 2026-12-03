import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import app from "../app";

afterEach(cleanup);

const disconnected = () => ({ configured: false, connected: false, accountName: null as string | null, canDisconnect: false, pending: false, error: null, appUrl: "https://app.slicemap.dev", startPrompt: "/sm-walk {number}", workspaces: [] as Array<{ slug: string; name: string }>, errors: [] as string[] });

type State = ReturnType<typeof disconnected>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function settings(initial = disconnected(), options: { read?: () => State | Promise<State>; ready?: boolean } = {}) {
  let state = initial;
  const captured = await loadPluginApp(app);
  const opened: string[] = [];
  const slot = renderSlot(captured.settingsSections[0]!, {}, {
    rpc: {
      connection: () => options.read ? options.read() : state,
      connect: () => { state = { ...state, pending: true }; return { authorizeUrl: "https://app.slicemap.dev/oauth/authorize?state=fixture" }; },
      cancel_connect: () => { state = { ...state, pending: false }; return { ok: true }; },
      disconnect: () => { state = disconnected(); return { ok: true }; },
      save_preferences: (next: any) => { state = { ...state, ...next, appUrl: next.appUrl.replace(/\/+$/, "") }; return { ok: true }; },
    },
    openUrl: (url) => { opened.push(url); return true; },
  });
  if (options.ready !== false) await slot.findByText("Not connected.").catch(() => slot.findByText("● Connected"));
  return { slot, opened, set: (next: typeof state) => { state = next; } };
}

describe("Slicemap browser connection settings", () => {
  it("recovers from the first request failure on the same screen and clears the error", async () => {
    let calls = 0;
    const restored = { ...disconnected(), appUrl: "https://self-hosted.example.test", startPrompt: "Build {number}" };
    const { slot } = await settings(disconnected(), {
      ready: false,
      read: () => ++calls === 1 ? Promise.reject(new Error("Temporary settings failure")) : restored,
    });
    await slot.findByText("Temporary settings failure");
    fireEvent.click(slot.getByRole("button", { name: "Retry" }));
    await slot.findByText("Not connected.");
    expect(slot.queryByText("Temporary settings failure")).toBeNull();
    expect((slot.getByLabelText("Start thread prompt") as HTMLInputElement).value).toBe("Build {number}");
    expect((slot.getByLabelText("Slicemap server") as HTMLInputElement).value).toBe("https://self-hosted.example.test");
    slot.lifecycle.unmount();
  });

  it("retries a later loading failure without discarding edited inputs", async () => {
    let rejectNext = false;
    const { slot } = await settings(disconnected(), {
      read: () => rejectNext ? Promise.reject(new Error("Temporary reload failure")) : disconnected(),
    });
    fireEvent.change(slot.getByLabelText("Start thread prompt"), { target: { value: "My unsaved prompt" } });
    fireEvent.change(slot.getByLabelText("Slicemap server"), { target: { value: "https://my-unsaved.example.test" } });
    rejectNext = true;
    await slot.behavior.emitRealtime("slicemap-changed", {});
    await slot.findByText("Temporary reload failure");
    rejectNext = false;
    fireEvent.click(slot.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(slot.queryByText("Temporary reload failure")).toBeNull());
    expect((slot.getByLabelText("Start thread prompt") as HTMLInputElement).value).toBe("My unsaved prompt");
    expect((slot.getByLabelText("Slicemap server") as HTMLInputElement).value).toBe("https://my-unsaved.example.test");
    slot.lifecycle.unmount();
  });

  it("ignores stale failures and successes after a newer response without resetting edits", async () => {
    const queue: Array<Promise<State>> = [];
    const { slot } = await settings(disconnected(), { read: () => queue.shift() ?? disconnected() });
    fireEvent.change(slot.getByLabelText("Start thread prompt"), { target: { value: "Unsaved {number}" } });
    fireEvent.change(slot.getByLabelText("Slicemap server"), { target: { value: "https://unsaved.example.test" } });
    const older = deferred<State>();
    const newest = deferred<State>();
    queue.push(older.promise, newest.promise);
    await slot.behavior.emitRealtime("slicemap-changed", {});
    await slot.behavior.emitRealtime("slicemap-changed", {});
    await act(async () => { newest.resolve({ ...disconnected(), connected: true, configured: true, accountName: "Newest Person" }); });
    await slot.findByText("Newest Person");
    await act(async () => { older.reject(new Error("Stale failure")); });
    expect(slot.queryByText("Stale failure")).toBeNull();
    const oldSuccess = deferred<State>();
    const newSuccess = deferred<State>();
    queue.push(oldSuccess.promise, newSuccess.promise);
    await slot.behavior.emitRealtime("slicemap-changed", {});
    await slot.behavior.emitRealtime("slicemap-changed", {});
    await act(async () => { newSuccess.resolve({ ...disconnected(), connected: true, configured: true, accountName: "Last Person" }); });
    await act(async () => { oldSuccess.resolve(disconnected()); });
    expect(slot.getByText("Last Person")).toBeTruthy();
    expect(slot.queryByText("Not connected.")).toBeNull();
    expect((slot.getByLabelText("Start thread prompt") as HTMLInputElement).value).toBe("Unsaved {number}");
    expect((slot.getByLabelText("Slicemap server") as HTMLInputElement).value).toBe("https://unsaved.example.test");
    slot.lifecycle.unmount();
  });

  it("keeps server in closed Advanced and opens the browser without exposing any key fields", async () => {
    const { slot, opened } = await settings();
    const advanced = slot.getByText("Advanced").closest("details")!;
    expect(advanced.open).toBe(false);
    expect(slot.queryByText(/Agent key/)).toBeNull();
    fireEvent.click(slot.getByRole("button", { name: "Connect Slicemap" }));
    await slot.findByText("Waiting for sign-in in your browser…");
    expect(opened).toEqual(["https://app.slicemap.dev/oauth/authorize?state=fixture"]);
    fireEvent.click(slot.getByRole("button", { name: "Open browser again" }));
    expect(opened).toHaveLength(2);
    fireEvent.click(slot.getByRole("button", { name: "Cancel sign-in" }));
    await waitFor(() => expect(slot.queryByText("Waiting for sign-in in your browser…")).toBeNull());
    slot.lifecycle.unmount();
  });

  it("automatically shows workspace names after callback and offers Change workspaces and Disconnect", async () => {
    const { slot, set } = await settings();
    fireEvent.click(slot.getByRole("button", { name: "Connect Slicemap" }));
    await slot.findByText("Waiting for sign-in in your browser…");
    set({ ...disconnected(), connected: true, configured: true, workspaces: [{ slug: "a", name: "My workspace" }, { slug: "b", name: "Юайти" }] });
    await slot.behavior.emitRealtime("slicemap-changed", {});
    await slot.findByText("● Connected");
    expect(slot.getByText("Slicemap")).toBeTruthy();
    expect(slot.getByText("My workspace")).toBeTruthy();
    expect(slot.getByText("Юайти")).toBeTruthy();
    expect(slot.getByRole("button", { name: "Change workspaces" })).toBeTruthy();
    expect((slot.getByLabelText("Slicemap server") as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(slot.getByRole("button", { name: "Disconnect" }));
    await slot.findByText("Not connected.");
    slot.lifecycle.unmount();
  });

  it("shows only the current account name next to Connected and returns to a neutral fallback when absent", async () => {
    const { slot, set } = await settings({ ...disconnected(), connected: true, configured: true, accountName: "First Person", workspaces: [{ slug: "a", name: "My workspace" }] });
    const name = slot.getByText("First Person");
    expect(name.parentElement?.textContent).toContain("● Connected");
    set({ ...disconnected(), connected: true, configured: true, accountName: "<b>Second Person</b>" });
    await slot.behavior.emitRealtime("slicemap-changed", {});
    await slot.findByText("<b>Second Person</b>");
    expect(slot.queryByText("First Person")).toBeNull();
    expect(slot.container.querySelector("b")).toBeNull();
    set({ ...disconnected(), connected: true, configured: true, workspaces: [{ slug: "a", name: "My workspace" }] });
    await slot.behavior.emitRealtime("slicemap-changed", {});
    await slot.findByText("Slicemap");
    expect(slot.queryByText("<b>Second Person</b>")).toBeNull();
    slot.lifecycle.unmount();
  });

  it("saves the start-thread prompt and local server through validated server preferences", async () => {
    const { slot } = await settings();
    fireEvent.change(slot.getByLabelText("Start thread prompt"), { target: { value: "/sm-implement {number}" } });
    fireEvent.change(slot.getByLabelText("Slicemap server"), { target: { value: "http://127.0.0.1:3100/" } });
    fireEvent.submit(slot.getByRole("button", { name: "Save" }).closest("form")!);
    await waitFor(() => expect((slot.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true));
    expect(slot.inspection.rpcCalls.some((call) => call.method === "save_preferences")).toBe(true);
    slot.lifecycle.unmount();
  });
});
