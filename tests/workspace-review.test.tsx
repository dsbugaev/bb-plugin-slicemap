import { afterEach, expect, it } from "vitest";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import app from "../app";

afterEach(cleanup);

it("stops showing a map after Change workspaces removes its saved workspace", async () => {
  const captured = await loadPluginApp(app);
  let selected = true;
  const reads: string[] = [];
  const slot = renderSlot(captured.navPanels[0]!, { subPath: "p1" }, {
    rpc: {
      status: () => ({ configured: true, appUrl: "https://app.example.test", workspaces: selected ? [
        { slug: "alpha", name: "Alpha" }, { slug: "beta", name: "Beta" },
      ] : [{ slug: "beta", name: "Beta" }], errors: [] }),
      projects: () => ({ links: [{ bbProjectId: "p1", bbProjectName: "Synthetic project",
        slug: "demo", workspace: selected ? "alpha" : null, workspaceName: selected ? "Alpha" : null,
        source: "manual", fileError: null }], slicemapProjects: [
          ...(selected ? [{ workspace: "alpha", workspaceName: "Alpha", slug: "demo", name: "Demo" }] : []),
          { workspace: "beta", workspaceName: "Beta", slug: "demo", name: "Demo" },
        ] }),
      board: () => {
        reads.push(selected ? "alpha" : "unavailable");
        if (!selected) throw new Error("Choose the workspace for project demo on the Slicemap page.");
        return { workspace: "alpha", projectSlug: "demo", projectUrl: "https://app.example.test/w/alpha/p/demo",
          releases: [{ name: "Release", active: true }], release: "Release", statuses: ["Ready"], next: null,
          stories: [{ id: "alpha-story", number: "AA-1", title: "Alpha story", status: "Ready", done: false,
            release: "Release", epic: "Step", estimateMinutes: null }], threads: {} };
      },
    },
  });
  await slot.findByText("Alpha story");
  selected = false;
  // createOAuthClient.changed publishes this exact unscoped event after a
  // successful new consent. No real login, database or credentials are used.
  await slot.behavior.emitRealtime("slicemap-changed", {});
  await waitFor(() => expect(slot.inspection.rpcCalls.filter((call) => call.method === "projects").length).toBeGreaterThan(1));
  await waitFor(() => expect(slot.queryByText("Alpha story")).toBeNull());
  expect(reads).toEqual(["alpha", "unavailable"]);
  slot.lifecycle.unmount();
});

it("offers a retry when the connection exists but the first workspace read failed", async () => {
  const captured = await loadPluginApp(app);
  let restored = false;
  const slot = renderSlot(captured.settingsSections[0]!, {}, {
    rpc: {
      connection: () => ({
        configured: true, connected: true, accountName: "Synthetic account",
        canDisconnect: true, pending: false, error: null,
        appUrl: "https://app.example.test", startPrompt: "/sm-walk {number}",
        workspaces: restored ? [{ slug: "alpha", name: "Alpha" }] : [],
        errors: restored ? [] : ["Slicemap did not answer. Check the server and try again."],
      }),
    },
  });
  await slot.findByRole("alert");
  restored = true;
  // This is the ordinary structured error returned by server.ts connection,
  // rather than a failure of bb's transport to the plugin.
  const retry = slot.getByRole("button", { name: "Retry" });
  fireEvent.click(retry);
  await slot.findByText("Alpha");
  expect(slot.queryByRole("alert")).toBeNull();
  slot.lifecycle.unmount();
});

it("reloads the displayed map after choosing another workspace with the same project slug", async () => {
  const captured = await loadPluginApp(app);
  let workspace = "alpha";
  const reads: string[] = [];
  const projects = ["alpha", "beta"].map((slug) => ({
    workspace: slug, workspaceName: slug === "alpha" ? "Alpha" : "Beta",
    slug: "demo", name: "Demo",
  }));
  const slot = renderSlot(captured.navPanels[0]!, { subPath: "p1" }, {
    rpc: {
      status: () => ({ configured: true, appUrl: "https://app.example.test", workspaces: [
        { slug: "alpha", name: "Alpha" }, { slug: "beta", name: "Beta" },
      ], errors: [] }),
      projects: () => ({ links: [{ bbProjectId: "p1", bbProjectName: "Synthetic project",
        slug: "demo", workspace, workspaceName: workspace === "alpha" ? "Alpha" : "Beta",
        source: "manual", fileError: null }], slicemapProjects: projects }),
      set_project_link: (input: any) => { workspace = input.link.workspace; return {
        bbProjectId: "p1", bbProjectName: "Synthetic project", slug: "demo", workspace,
        workspaceName: "Beta", source: "manual", fileError: null,
      }; },
      board: () => {
        reads.push(workspace);
        return { workspace, projectSlug: "demo", projectUrl: `https://app.example.test/w/${workspace}/p/demo`,
          releases: [{ name: "Release", active: true }], release: "Release", statuses: ["Ready"], next: null,
          stories: [{ id: `${workspace}-story`, number: workspace === "alpha" ? "AA-1" : "BB-1",
            title: workspace === "alpha" ? "Alpha story" : "Beta story", status: "Ready", done: false,
            release: "Release", epic: "Step", estimateMinutes: null }], threads: {} };
      },
    },
  });
  await slot.findByText("Alpha story");
  fireEvent.click(slot.getByRole("button", { name: "Change", exact: true }));
  fireEvent.change(slot.getByLabelText("Slicemap project for Synthetic project"), {
    target: { value: "beta\u0000demo" },
  });
  fireEvent.click(slot.getByRole("button", { name: "Link", exact: true }));
  await waitFor(() => expect(workspace).toBe("beta"));
  await slot.findByText(/in Beta/);
  await slot.findByText("Beta story");
  expect(slot.queryByText("Alpha story")).toBeNull();
  expect(reads).toEqual(["alpha", "beta"]);
  slot.lifecycle.unmount();
});
