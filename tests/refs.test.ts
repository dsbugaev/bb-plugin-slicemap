import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_START_PROMPT,
  fillPromptTemplate,
  keyOfStoryNumber,
  normalizeAppUrl,
  normalizeStoryNumber,
  shortReleaseName,
  storyNumberFromBranch,
  storyNumberFromTitle,
  storyUrl,
  unwrapToolResult,
} from "../lib/refs.ts";

test("door results unwrap from MCP text content", () => {
  assert.deepEqual(
    unwrapToolResult({ content: [{ type: "text", text: '{"workspace":{"slug":"ws"}}' }] }),
    { workspace: { slug: "ws" } },
  );
  assert.equal(unwrapToolResult({ content: [{ type: "text", text: "plain" }] }), "plain");
  assert.deepEqual(unwrapToolResult({ stories: [] }), { stories: [] });
  assert.equal(unwrapToolResult(null), null);
});

test("branch names a story as its own segment", () => {
  assert.equal(storyNumberFromBranch("fix/sm-98-version-tz"), "SM-98");
  assert.equal(storyNumberFromBranch("feature/SM-142"), "SM-142");
  assert.equal(storyNumberFromBranch("sm-7"), "SM-7");
  assert.equal(storyNumberFromBranch("dima/sc-160_skills"), "SC-160");
  assert.equal(storyNumberFromBranch("feature/sm-240-migrations-log"), "SM-240");
});

test("branch without a story number links nothing", () => {
  assert.equal(storyNumberFromBranch("main"), null);
  assert.equal(storyNumberFromBranch(null), null);
  assert.equal(storyNumberFromBranch("release-2-3"), null);
  assert.equal(storyNumberFromBranch("feature/v2-10-cleanup"), null);
  assert.equal(storyNumberFromBranch("feature/sm-98x"), null);
  assert.equal(storyNumberFromBranch("feature/sm-0"), null);
  assert.equal(storyNumberFromBranch("fix/sm-98-2"), null, "a number continuing after the dash is not a story");
});

test("project keys restrict what counts", () => {
  assert.equal(storyNumberFromBranch("fix/sm-98", ["SM"]), "SM-98");
  assert.equal(storyNumberFromBranch("fix/ab-98", ["SM"]), null);
  assert.equal(storyNumberFromTitle("ENG-3 and SM-12", ["SM"]), "SM-12");
});

test("title names a story in capitals", () => {
  assert.equal(storyNumberFromTitle("SM-98: fix timezone"), "SM-98");
  assert.equal(storyNumberFromTitle("Fix (SM-98)"), "SM-98");
  assert.equal(storyNumberFromTitle("sm-98 lower case"), null);
  // Without project keys "UTF-8" looks like a story number; the server always
  // passes the project's key, so it never links.
  assert.equal(storyNumberFromTitle("Bump to UTF-8"), "UTF-8");
  assert.equal(storyNumberFromTitle("Bump to UTF-8", ["SM"]), null);
  assert.equal(storyNumberFromTitle("SM-98x"), null);
});

test("story numbers normalize and give their key", () => {
  assert.equal(normalizeStoryNumber(" sm-98 "), "SM-98");
  assert.equal(normalizeStoryNumber("98"), null);
  assert.equal(normalizeStoryNumber("toolong1-3"), null);
  assert.equal(keyOfStoryNumber("SM-98"), "SM");
});

test("app URL keeps only http(s) without a trailing slash", () => {
  assert.equal(normalizeAppUrl("https://app.slicemap.dev/"), "https://app.slicemap.dev");
  assert.equal(normalizeAppUrl("javascript:alert(1)"), null);
  assert.equal(normalizeAppUrl("not a url"), null);
});

test("story URL opens the story on its map", () => {
  assert.equal(
    storyUrl({
      appUrl: "https://app.slicemap.dev",
      workspaceSlug: "ws",
      projectSlug: "slicemap-cloud",
      storyMapId: "map-1",
      storyId: "story-1",
    }),
    "https://app.slicemap.dev/w/ws/p/slicemap-cloud/m/map-1?story=story-1",
  );
});

test("prompt template fills number and title, falls back to the server skill", () => {
  assert.equal(fillPromptTemplate("/sm-walk {number}", { number: "SM-98", title: "T", workspace: "demo" }), "/sm-walk SM-98");
  assert.equal(fillPromptTemplate("{number}: {title}", { number: "SM-1", title: "Do it", workspace: "demo" }), "SM-1: Do it");
  assert.equal(
    fillPromptTemplate("{workspace}: {title}", { number: "SM-1", title: "$& and {number}", workspace: "demo" }),
    "demo: $& and {number}",
  );
  assert.equal(fillPromptTemplate("  ", { number: "SM-1", title: "x", workspace: "demo" }), DEFAULT_START_PROMPT.replace("{number}", "SM-1").replace("{workspace}", "demo"));
});

test("release name shortens to its head", () => {
  assert.equal(shortReleaseName("Нед. 48–49 · 23 ноября – 6 декабря"), "Нед. 48–49");
  assert.equal(shortReleaseName(null), null);
});
