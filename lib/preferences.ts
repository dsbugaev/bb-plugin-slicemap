import Database from "better-sqlite3";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { DEFAULT_APP_URL, serverUrl, SlicemapError } from "./oauth.ts";
import { DEFAULT_START_PROMPT } from "./refs.ts";

const address = z.string().max(2048);
const prompt = z.string().max(4000);
export const preferencesSchema = z.object({
  appUrl: address.default(DEFAULT_APP_URL),
  startPrompt: prompt.default(DEFAULT_START_PROMPT),
});
type Preferences = z.infer<typeof preferencesSchema>;

function validFields(value: unknown): Partial<Preferences> {
  const record = typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const result: Partial<Preferences> = {};
  const base = address.safeParse(record.appUrl);
  if (base.success) {
    try { result.appUrl = serverUrl(base.data); } catch { /* Invalid addresses are not migrated. */ }
  }
  const template = prompt.safeParse(record.startPrompt);
  if (template.success) result.startPrompt = template.data;
  return result;
}

async function legacyPreferences(bb: BbPluginApi): Promise<Partial<Preferences>> {
  // SDK 0.6.157 filters settings reads to registered descriptors, and every
  // descriptor creates a visible field. For this one-time migration only,
  // read the two NONSECRET rows from bb 0.50.1's existing database. The SDK
  // supplies the real data directory; never guess ~/.bb or open secrets/.
  const path = join(bb.server.experimental_dataDir, "bb.db");
  let db: Database.Database | undefined;
  try {
    try { await stat(path); }
    catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return {}; throw cause; }
    db = new Database(path, { readonly: true, fileMustExist: true });
    const rows = db.prepare("SELECT key, value FROM plugin_settings WHERE plugin_id = ? AND key IN ('appUrl', 'startPrompt')")
      .all(bb.pluginId) as Array<{ key: "appUrl" | "startPrompt"; value: string }>;
    const values: Record<string, unknown> = {};
    for (const row of rows) {
      try { values[row.key] = JSON.parse(row.value); } catch { /* Ignore malformed legacy values. */ }
    }
    return validFields(values);
  } catch {
    // Do not silently switch a configured instance to the default on failure.
    throw new SlicemapError("preferences_migration_failed", "Previous Slicemap preferences could not be read safely. Check the local bb database before updating.");
  } finally { db?.close(); }
}

export async function saveConnectionPreferences(bb: BbPluginApi, preferences: Preferences) {
  await bb.storage.kv.set("connection-preferences", { ...preferences, promptVersion: 2 });
}

export async function loadConnectionPreferences(bb: BbPluginApi): Promise<Preferences> {
  const stored = await bb.storage.kv.get("connection-preferences");
  const current = validFields(stored);
  const complete = current.appUrl !== undefined && current.startPrompt !== undefined;
  const upgraded = typeof stored === "object" && stored !== null && "promptVersion" in stored && stored.promptVersion === 2;
  if (complete && upgraded) return preferencesSchema.parse(current);
  const legacy = complete ? {} : await legacyPreferences(bb);
  const next = preferencesSchema.parse({ ...legacy, ...current });
  // Only the exact former factory value is replaced, and only on the first upgrade.
  if (!upgraded && next.startPrompt === "/sm-walk {number}") next.startPrompt = DEFAULT_START_PROMPT;
  await saveConnectionPreferences(bb, next);
  return next;
}
