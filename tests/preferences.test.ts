import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { DEFAULT_START_PROMPT } from "../lib/refs.ts";
import plugin from "../server.ts";

async function setup(t: TestContext, legacy: Record<string, unknown>, current?: Record<string, unknown>) {
  const root = await mkdtemp(join(tmpdir(), "slicemap-preferences-"));
  const path = join(root, "bb.db");
  const db = new Database(path);
  db.exec("CREATE TABLE plugin_settings (plugin_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (plugin_id, key))");
  const insert = db.prepare("INSERT INTO plugin_settings VALUES (?, ?, ?, 0)");
  for (const [key, value] of Object.entries(legacy)) insert.run("slicemap", key, JSON.stringify(value));
  insert.run("another-plugin", "appUrl", JSON.stringify("https://another.invalid"));
  db.close();
  const original = await readFile(path);
  const { bb, harness } = createFakePluginHost({ pluginId: "slicemap", dataDir: root });
  // Migration cannot declare legacy settings: that would add visible fields
  // and might ask the SDK to read unrelated credential settings.
  bb.settings.define = () => { throw new Error("Legacy settings must not be declared"); };
  if (current !== undefined) await bb.storage.kv.set("connection-preferences", current);
  const mapping = { workspace: "kept", slug: "kept-project" };
  await bb.storage.kv.set("project-link:project", mapping);
  t.after(async () => { await harness.lifecycle.dispose(); await rm(root, { recursive: true, force: true }); });
  return { bb, harness, path, original, mapping };
}

test("upgrade keeps only the two validated legacy preferences without changing bb settings or project links", async (t) => {
  const { bb, harness, path, original, mapping } = await setup(t, {
    appUrl: "https://self-hosted.example.test/", startPrompt: "Build {number}: {title}", unrelated: "do not migrate",
  });
  await plugin(bb);
  const connection = await harness.behavior.callRpc("connection", null) as any;
  assert.equal(connection.appUrl, "https://self-hosted.example.test");
  assert.equal(connection.startPrompt, "Build {number}: {title}");
  assert.deepEqual(await bb.storage.kv.get("connection-preferences"), { promptVersion: 2, appUrl: "https://self-hosted.example.test", startPrompt: "Build {number}: {title}" });
  assert.deepEqual(await bb.storage.kv.get("project-link:project"), mapping);
  assert.deepEqual(await readFile(path), original);
  assert.deepEqual(harness.inspection.sdk.calls, [], "migration does not request generic settings or edit thread metadata");
  assert.deepEqual(harness.inspection.registrations.settingsDescriptors, {});
});

test("new preferences take precedence, including an intentional empty prompt", async (t) => {
  const { bb, harness } = await setup(t,
    { appUrl: "https://old.example.test", startPrompt: "Old {number}" },
    { appUrl: "https://new.example.test", startPrompt: "" });
  // Complete new preferences must not even need access to the old bb database.
  Object.defineProperty(bb.server, "experimental_dataDir", { get() { throw new Error("Legacy database must not be opened"); } });
  await plugin(bb);
  const connection = await harness.behavior.callRpc("connection", null) as any;
  assert.equal(connection.appUrl, "https://new.example.test");
  assert.equal(connection.startPrompt, "");
});

test("partial new preferences keep their values and inherit only missing legacy values", async (t) => {
  const { bb, harness } = await setup(t,
    { appUrl: "http://127.0.0.1:3100/", startPrompt: "Old {number}" },
    { startPrompt: "New {number}" });
  await plugin(bb);
  assert.deepEqual(await bb.storage.kv.get("connection-preferences"), { promptVersion: 2, appUrl: "http://127.0.0.1:3100", startPrompt: "New {number}" });
  assert.equal((await harness.behavior.callRpc("connection", null) as any).appUrl, "http://127.0.0.1:3100");
});

test("invalid legacy values use defaults and subsequent loads keep the migrated preferences", async (t) => {
  const { bb, harness, path } = await setup(t, { appUrl: "https://name:password@example.test", startPrompt: 123 });
  await plugin(bb);
  const migrated = await bb.storage.kv.get("connection-preferences");
  assert.deepEqual(migrated, { promptVersion: 2, appUrl: "https://app.slicemap.dev", startPrompt: DEFAULT_START_PROMPT });
  const db = new Database(path);
  db.prepare("UPDATE plugin_settings SET value = ? WHERE plugin_id = ? AND key = ?").run(JSON.stringify("https://later.example.test"), "slicemap", "appUrl");
  db.close();
  const replacement = await harness.lifecycle.reload(plugin);
  t.after(() => replacement.harness.lifecycle.dispose());
  assert.deepEqual(await replacement.bb.storage.kv.get("connection-preferences"), migrated);
});

test("a clean installation uses defaults without creating a host database", async (t) => {
  const { bb, path } = await setup(t, {});
  await rm(path);
  await plugin(bb);
  assert.deepEqual(await bb.storage.kv.get("connection-preferences"), { promptVersion: 2, appUrl: "https://app.slicemap.dev", startPrompt: DEFAULT_START_PROMPT });
  await assert.rejects(stat(path), { code: "ENOENT" });
});

test("a failed legacy read cannot silently commit replacement defaults", async (t) => {
  const { bb, path, mapping } = await setup(t, {});
  const db = new Database(path);
  db.exec("DROP TABLE plugin_settings");
  db.close();
  await assert.rejects(plugin(bb), { code: "preferences_migration_failed" });
  assert.equal(await bb.storage.kv.get("connection-preferences"), undefined);
  assert.deepEqual(await bb.storage.kv.get("project-link:project"), mapping);
});

test("an upgrade replaces the former default once and preserves a later explicit choice", async (t) => {
  const old = { appUrl: "https://app.slicemap.dev", startPrompt: "/sm-walk {number}" };
  const { bb, harness } = await setup(t, {}, old);
  await plugin(bb);
  assert.equal((await harness.behavior.callRpc("connection", null) as any).startPrompt, DEFAULT_START_PROMPT);
  await harness.behavior.callRpc("save_preferences", old);
  const saved = await bb.storage.kv.get("connection-preferences");
  const reopened = await setup(t, {}, saved as Record<string, unknown>);
  await plugin(reopened.bb);
  assert.equal((await reopened.harness.behavior.callRpc("connection", null) as any).startPrompt, old.startPrompt);
});
