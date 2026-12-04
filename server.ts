// bb-plugin-slicemap — server entry.
//
// The plugin talks to Slicemap through the same door the agent uses:
// POST <app>/api/agent/rpc with `Authorization: Bearer <key>` and
// `{ tool, params }`, answered with `{ result }` or `{ error: { code, message } }`.
// Browser sign-in opens the selected workspaces. Tokens stay on the bb server;
// each scoped door call includes the workspace that holds the project/story.
//
// What a thread works on is kept in the thread's plugin metadata:
// { storyId, number, workspace, source: "manual" | "spawn" | "branch" | "title", branch? }
// or { unlinked: true } after the user unlinks it. A branch or title link is
// re-detected when the branch or title changes; a manual or spawned link stays.
import {
  PluginCliError,
  cliCommand,
  defineCli,
  defineRpcContract,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { decisionAnswer, decisionRef, decisionSubmission } from "./lib/decision.ts";
import { decisionStore } from "./lib/decision-store.ts";
import { createOAuthClient, callbackUrl, CALLBACK_PATH, parseWorkspaceOverview, serverUrl, SlicemapError } from "./lib/oauth.ts";
import { privateStore } from "./lib/private-store.ts";
import { loadConnectionPreferences, preferencesSchema, saveConnectionPreferences } from "./lib/preferences.ts";
import {
  fillPromptTemplate,
  keyOfStoryNumber,
  normalizeAppUrl,
  normalizeStoryNumber,
  noteUrl,
  shortReleaseName,
  storyNumberFromBranch,
  storyNumberFromTitle,
  storyUrl,
} from "./lib/refs.ts";

// ── Wire shapes shared with app.tsx ─────────────────────────────────────────

const criterionSchema = z.object({
  id: z.string(),
  text: z.string(),
  done: z.boolean(),
});

const storySchema = z.object({
  id: z.string(),
  number: z.string(),
  title: z.string(),
  status: z.string().nullable(),
  done: z.boolean(),
  release: z.string().nullable(),
  epic: z.string().nullable(),
  estimate: z
    .object({ minutes: z.number(), min: z.number().nullable(), max: z.number().nullable() })
    .nullable(),
  actualMinutes: z.number().nullable(),
  criteria: z.array(criterionSchema),
  stage: z.object({ name: z.string(), items: z.array(criterionSchema) }).nullable(),
  notes: z.array(z.object({ id: z.string(), title: z.string(), url: z.string().nullable() })),
  url: z.string().nullable(),
  storyMapId: z.string().nullable(),
  workspace: z.string(),
  projectSlug: z.string().nullable(),
});
export type StoryView = z.infer<typeof storySchema>;

const linkSourceSchema = z.enum(["manual", "spawn", "branch", "title"]);
export type LinkSource = z.infer<typeof linkSourceSchema>;

const slicemapProjectSchema = z.object({
  workspace: z.string(),
  workspaceName: z.string(),
  slug: z.string(),
  name: z.string(),
});
export type SlicemapProject = z.infer<typeof slicemapProjectSchema>;

const threadStorySchema = z.discriminatedUnion("state", [
  // Not configured, or the thread's project is not tied to a Slicemap project
  // and the thread has no story: the header row takes no space.
  z.object({ state: z.literal("off"), reason: z.string() }),
  z.object({ state: z.literal("none"), workspace: z.string(), projectSlug: z.string() }),
  z.object({
    state: z.literal("linked"),
    story: storySchema,
    source: linkSourceSchema,
    branch: z.string().nullable(),
  }),
  z.object({
    state: z.literal("error"), message: z.string(), number: z.string().nullable(),
    recoveryProjects: z.array(slicemapProjectSchema).optional(),
  }),
]);
export type ThreadStory = z.infer<typeof threadStorySchema>;

const storyRowSchema = z.object({
  id: z.string(),
  number: z.string(),
  title: z.string(),
  status: z.string().nullable(),
  done: z.boolean(),
  release: z.string().nullable(),
  epic: z.string().nullable(),
  estimateMinutes: z.number().nullable(),
});
export type StoryRow = z.infer<typeof storyRowSchema>;

const linkedThreadSchema = z.object({
  threadId: z.string(),
  title: z.string().nullable(),
  status: z.string(),
});
export type LinkedThread = z.infer<typeof linkedThreadSchema>;

const projectLinkSchema = z.object({
  bbProjectId: z.string(),
  bbProjectName: z.string(),
  slug: z.string().nullable(),
  /** The workspace that holds `slug`; null when it is unavailable. */
  workspace: z.string().nullable(),
  workspaceName: z.string().nullable(),
  source: z.enum(["file", "manual"]).nullable(),
  fileError: z.string().nullable(),
});
export type ProjectLink = z.infer<typeof projectLinkSchema>;

const boardSchema = z.object({
  workspace: z.string(),
  projectSlug: z.string(),
  projectUrl: z.string().nullable(),
  releases: z.array(z.object({ name: z.string(), active: z.boolean() })),
  release: z.string(),
  statuses: z.array(z.string()),
  next: z
    .object({
      story: storyRowSchema,
      criteriaDone: z.number(),
      criteriaTotal: z.number(),
    })
    .nullable(),
  stories: z.array(storyRowSchema),
  threads: z.record(z.string(), z.array(linkedThreadSchema)),
});
export type Board = z.infer<typeof boardSchema>;

const statusSchema = z.object({
  configured: z.boolean(),
  appUrl: z.string(),
  workspaces: z.array(z.object({ slug: z.string(), name: z.string() })),
  errors: z.array(z.string()),
});

const connectionSchema = statusSchema.extend({
  connected: z.boolean(),
  accountName: z.string().nullable(),
  canDisconnect: z.boolean(),
  pending: z.boolean(),
  error: z.string().nullable(),
  startPrompt: z.string(),
});
export type Connection = z.infer<typeof connectionSchema>;

export const BACKLOG = "__backlog__";

export const rpcContract = defineRpcContract({
  story_next: {
    input: z.object({ threadId: z.string().min(1), storyUrl: z.string().min(1).max(8192) }),
    output: z.object({ sent: z.literal(true) }),
  },
  decision_state: { input: decisionRef, output: decisionAnswer.nullable() },
  choose_decision: { input: decisionSubmission, output: decisionAnswer },
  status: { input: z.null(), output: statusSchema },
  connection: { input: z.null(), output: connectionSchema },
  connect: { input: z.null(), output: z.object({ authorizeUrl: z.string() }) },
  cancel_connect: { input: z.null(), output: z.object({ ok: z.literal(true) }) },
  disconnect: { input: z.null(), output: z.object({ ok: z.literal(true) }) },
  save_preferences: { input: preferencesSchema, output: z.object({ ok: z.literal(true) }) },
  thread_story: {
    input: z.object({ threadId: z.string().min(1), refresh: z.boolean().optional() }),
    output: threadStorySchema,
  },
  link_story: {
    input: z.object({
      threadId: z.string().min(1),
      story: z.string().trim().min(1).max(80),
      workspace: z.string().max(200).nullable(),
    }),
    output: threadStorySchema,
  },
  unlink_story: {
    input: z.object({ threadId: z.string().min(1) }),
    output: z.object({ ok: z.literal(true) }),
  },
  toggle_criterion: {
    input: z.object({
      workspace: z.string().min(1),
      storyId: z.string().min(1),
      criteriaId: z.string().uuid(),
      done: z.boolean(),
    }),
    output: z.object({ ok: z.literal(true) }),
  },
  search_stories: {
    input: z.object({ workspace: z.string().min(1), projectSlug: z.string().min(1), query: z.string().max(200) }),
    output: z.object({ stories: z.array(storyRowSchema), release: z.string().nullable() }),
  },
  projects: {
    input: z.null(),
    output: z.object({ links: z.array(projectLinkSchema), slicemapProjects: z.array(slicemapProjectSchema) }),
  },
  set_project_link: {
    input: z.object({
      bbProjectId: z.string().min(1),
      link: z.object({ workspace: z.string().min(1), slug: z.string().min(1).max(120) }).nullable(),
    }),
    output: projectLinkSchema,
  },
  board: {
    input: z.object({
      bbProjectId: z.string().min(1),
      release: z.string().max(200).nullable(),
      refresh: z.boolean().optional(),
    }),
    output: boardSchema,
  },
  start_thread: {
    input: z.object({ bbProjectId: z.string().min(1), storyId: z.string().min(1) }),
    output: z.object({ threadId: z.string() }),
  },
});

/** Realtime channel: a link or a story changed; payload { threadId?, storyId? }. */
const CHANGED = "slicemap-changed";

// ── Small helpers ───────────────────────────────────────────────────────────

type Json = Record<string, unknown>;

function asRecord(value: unknown): Json | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : null;
}
function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}
function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function cache<T>(ttlMs: number) {
  const entries = new Map<string, { at: number; value: Promise<T> }>();
  return {
    get(key: string, load: () => Promise<T>): Promise<T> {
      const hit = entries.get(key);
      if (hit && Date.now() - hit.at < ttlMs) return hit.value;
      const value = load();
      entries.set(key, { at: Date.now(), value });
      // A failed load is not kept: the next call tries again.
      value.catch(() => {
        if (entries.get(key)?.value === value) entries.delete(key);
      });
      return value;
    },
    drop(key?: string) {
      if (key === undefined) entries.clear();
      else entries.delete(key);
    },
    dropPrefix(prefix: string) {
      for (const key of entries.keys()) if (key.startsWith(prefix)) entries.delete(key);
    },
  };
}

/** One Slicemap workspace opened by the browser grant. */
interface Workspace {
  slug: string;
  name: string;
  multiple: boolean;
  projects: Array<{ slug: string; name: string }>;
}

// ── Plugin ──────────────────────────────────────────────────────────────────

export default async function plugin(bb: BbPluginApi) {
  // No declarative settings: SDK 0.6.157 renders all descriptors above the
  // custom section, including secrets. The custom settings surface uses RPC.
  bb.agents.contributeInstructions(() =>
    'For a Slicemap workflow only: when a Slicemap skill needs a real builder decision, show a single `slicemap-decision` fenced JSON block in the final reply and wait for the user. This bb plugin renders it in the thread. Shape: {"lang":"en","question":"Which story goes first?","options":[{"label":"Import"},{"label":"Export"}]}. Use the builder’s language (lang ru/en). When trade-offs have a basis, also give criteria (1–5 labels) and a scores array (0–5, one per criterion) for each option. Describe the evidence or assumptions in detail. A click replies in the thread. See the bundled slicemap skill for examples. A choice is a reply, not a map edit. Claim a Slicemap write only after a successful map tool call.'
  );
  let current = await loadConnectionPreferences(bb);

  // Older manual mappings and thread links were saved without a server.
  const legacyKey = "legacy-link-server";
  const savedLegacyServer = await bb.storage.kv.get<string>(legacyKey);
  const legacyServer = savedLegacyServer ?? current.appUrl;
  if (!savedLegacyServer) await bb.storage.kv.set(legacyKey, legacyServer);

  const workspacesCache = cache<{ workspaces: Workspace[]; errors: string[] }>(5 * 60_000);
  const storyCache = cache<Json>(20_000);
  const boardCache = cache<Json>(60_000);
  const nextCache = cache<Json>(60_000);
  const keyCache = cache<string | null>(10 * 60_000);
  const fileLinkCache = cache<{ slug: string | null; error: string | null }>(5 * 60_000);
  const caches = [workspacesCache, storyCache, boardCache, nextCache, keyCache, fileLinkCache];
  function dropAll() { for (const c of caches) c.drop(); }
  const auth = await createOAuthClient({
    store: privateStore(bb.storage.database().name),
    baseUrl: () => current.appUrl,
    // loopbackBaseUrl is bind-gated; read only after Connect is called.
    redirectUri: () => callbackUrl(bb.server.loopbackBaseUrl, bb.pluginId),
    changed: () => { dropAll(); bb.realtime.publish(CHANGED, {}); },
  });
  bb.onDispose(() => auth.dispose());

  bb.http.route("GET", CALLBACK_PATH, async (context) => {
    const result = await auth.callback(new URL(context.req.url).searchParams);
    // Only fixed, local text is rendered. Never put query parameters, OAuth
    // errors, codes or tokens into HTML or redirect them to another page.
    const body = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Slicemap sign-in</title><body><main><h1>${result.ok ? "Connected to Slicemap" : "Sign-in not completed"}</h1><p>${result.message}</p></main></body></html>`;
    return new Response(body, { status: result.ok ? 200 : 400, headers: {
      "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "pragma": "no-cache",
      "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    } });
  }, { auth: "none" }); // OAuth state is the callback's authentication.

  function appUrl(): string { return current.appUrl; }
  function configured(): boolean { return auth.status().connected; }
  function call(ws: Workspace, tool: string, params: Json = {}) {
    return auth.rpc(tool, ws.multiple ? { ...params, workspace: ws.slug } : params);
  }
  function workspaces() {
    return workspacesCache.get("all", async () => {
      const { workspaces: found, multiple } = parseWorkspaceOverview(await auth.rpc("slicemap_workspace_overview"));
      return { workspaces: found.map((ws) => ({ ...ws, multiple })), errors: [] };
    });
  }
  function availableProjects(spaces: Workspace[]): SlicemapProject[] {
    return spaces.flatMap((ws) => ws.projects.map((p) => ({
      workspace: ws.slug, workspaceName: ws.name, slug: p.slug, name: p.name,
    })));
  }

  async function workspaceBySlug(slug: string): Promise<Workspace> {
    const ws = (await workspaces()).workspaces.find((w) => w.slug === slug);
    if (!ws) throw new SlicemapError("workspace_unavailable", `Workspace ${slug} is not available. Use Change workspaces in the plugin settings.`);
    return ws;
  }

  /** A saved workspace must never silently fall back to a different one. */
  async function workspaceForProject(projectSlug: string, preferred?: string | null): Promise<Workspace | null> {
    const holding = (await workspaces()).workspaces.filter((w) => w.projects.some((p) => p.slug === projectSlug));
    if (preferred) return holding.find((w) => w.slug === preferred) ?? null;
    // A project slug may occur in multiple workspaces. Ask for the explicit
    // project mapping rather than showing or editing the wrong map.
    return holding.length === 1 ? holding[0] : null;
  }

  function rawStory(ws: Workspace, ref: string) {
    return storyCache.get(`${ws.slug}:${ref}`, async () => {
      const story = asRecord(asRecord(await call(ws, "slicemap_get_story", { storyId: ref }))?.story);
      if (story === null) throw new SlicemapError("not_found", `No story ${ref}.`);
      return story;
    });
  }

  function nextStory(ws: Workspace, projectSlug: string) {
    return nextCache.get(`${ws.slug}:${projectSlug}`, async () =>
      asRecord(await call(ws, "slicemap_next_story", { projectSlug })) ?? {},
    );
  }

  /** The project key of a Slicemap project, from any one of its stories. */
  function projectKey(ws: Workspace, slug: string) {
    return keyCache.get(`${ws.slug}:${slug}`, async () => {
      const result = asRecord(await call(ws, "slicemap_search_stories", { projectSlug: slug, limit: 1 }));
      const number = str(asRecord(list(result?.stories)[0])?.number);
      return number ? keyOfStoryNumber(number) : null;
    });
  }

  /** The workspace and project a story number belongs to, by its project key. */
  async function placeOfNumber(
    number: string,
    hint?: { workspace?: string | null; projectSlug?: string | null; strict?: boolean },
  ): Promise<{ ws: Workspace; projectSlug: string } | null> {
    const key = keyOfStoryNumber(number);
    const all = (await workspaces()).workspaces;
    const ordered = hint?.strict && hint.workspace ? all.filter((w) => w.slug === hint.workspace) : all;
    if (hint?.workspace && hint.projectSlug) {
      const ws = all.find((w) => w.slug === hint.workspace);
      if (ws && ws.projects.some((project) => project.slug === hint.projectSlug) && (await projectKey(ws, hint.projectSlug).catch(() => null)) === key) {
        return { ws, projectSlug: hint.projectSlug };
      }
    }
    const matches: Array<{ ws: Workspace; projectSlug: string }> = [];
    for (const ws of ordered) {
      for (const project of ws.projects) {
        if ((await projectKey(ws, project.slug).catch(() => null)) === key) matches.push({ ws, projectSlug: project.slug });
      }
    }
    if (matches.length > 1) throw new SlicemapError("ambiguous_story", "This story number exists in multiple workspaces. Choose its workspace first.");
    return matches[0] ?? null;
  }

  /** A story by number or id; an explicit workspace is a boundary. */
  async function findStory(
    ref: string,
    hint?: { workspace?: string | null; projectSlug?: string | null; strict?: boolean },
  ): Promise<{ ws: Workspace; story: Json; projectSlug: string | null }> {
    const number = normalizeStoryNumber(ref);
    if (number) {
      const place = await placeOfNumber(number, hint);
      if (!place) throw new SlicemapError("not_found", `No project with key ${keyOfStoryNumber(number)} in your workspaces.`);
      return { ws: place.ws, story: await rawStory(place.ws, number), projectSlug: place.projectSlug };
    }
    const all = (await workspaces()).workspaces;
    const ordered = hint?.strict && hint.workspace ? all.filter((w) => w.slug === hint.workspace) : [
      ...all.filter((w) => w.slug === hint?.workspace), ...all.filter((w) => w.slug !== hint?.workspace),
    ];
    let lastError: unknown = new SlicemapError("not_found", `No story ${ref}.`);
    for (const ws of ordered) {
      try {
        const story = await rawStory(ws, ref.trim());
        const storyNumber = str(story.number);
        const place = storyNumber ? await placeOfNumber(storyNumber, { workspace: ws.slug, projectSlug: hint?.projectSlug, strict: true }) : null;
        return { ws, story, projectSlug: place?.ws.slug === ws.slug ? place.projectSlug : null };
      } catch (cause) {
        lastError = cause;
      }
    }
    throw lastError;
  }

  function storyView(ws: Workspace, story: Json, projectSlug: string | null): StoryView {
    const base = appUrl();
    const storyMapId = str(story.storyMapId);
    const id = str(story.id) ?? "";
    const estimate = asRecord(story.estimate);
    const stageCurrent = asRecord(asRecord(story.stageChecklists)?.current);
    const toCriterion = (value: unknown) => {
      const record = asRecord(value);
      const cid = str(record?.id);
      if (record === null || cid === null) return [];
      return [{ id: cid, text: str(record.text) ?? "", done: record.done === true || record.checked === true }];
    };
    return {
      id,
      number: str(story.number) ?? "",
      title: str(story.title) ?? "",
      status: typeof story.status === "string" ? story.status : str(asRecord(story.status)?.name),
      done: story.done === true,
      release: str(story.release),
      epic: str(asRecord(story.epic)?.title),
      estimate:
        estimate && num(estimate.minutes) !== null
          ? { minutes: num(estimate.minutes)!, min: num(estimate.minMinutes), max: num(estimate.maxMinutes) }
          : null,
      actualMinutes: num(asRecord(story.actual)?.minutes),
      criteria: list(story.criteria).flatMap(toCriterion),
      stage: stageCurrent
        ? { name: str(stageCurrent.name) ?? "", items: list(stageCurrent.items).flatMap(toCriterion) }
        : null,
      notes: list(story.notes).flatMap((value) => {
        const record = asRecord(value);
        const nid = str(record?.id);
        if (nid === null) return [];
        return [
          {
            id: nid,
            title: str(record?.title) ?? "Note",
            url: base && projectSlug ? noteUrl(base, ws.slug, projectSlug, nid) : null,
          },
        ];
      }),
      storyMapId,
      url:
        base && projectSlug && storyMapId
          ? storyUrl({ appUrl: base, workspaceSlug: ws.slug, projectSlug, storyMapId, storyId: id })
          : null,
      workspace: ws.slug,
      projectSlug,
    };
  }

  function storyRow(value: unknown, epicTitle: string | null = null): StoryRow | null {
    const record = asRecord(value);
    const id = str(record?.id);
    const number = str(record?.number);
    if (record === null || id === null || number === null) return null;
    const estimate = record.estimate;
    return {
      id,
      number,
      title: str(record.title) ?? "",
      status: typeof record.status === "string" ? record.status : str(asRecord(record.status)?.name),
      done: record.done === true,
      release: str(record.release),
      epic: epicTitle ?? str(asRecord(record.epic)?.title),
      estimateMinutes: typeof estimate === "number" ? estimate : num(asRecord(estimate)?.minutes),
    };
  }

  // ── bb projects ↔ Slicemap projects ────────────────────────────────────

  interface BbProject {
    id: string;
    name: string;
    hostId: string | null;
    path: string | null;
  }

  async function bbProjects(): Promise<BbProject[]> {
    const projects = (await bb.sdk.projects.list()) as unknown[];
    return projects.flatMap((value) => {
      const record = asRecord(value);
      const id = str(record?.id);
      if (record === null || id === null) return [];
      const sources = list(record.sources).map(asRecord).filter((s): s is Json => s !== null);
      const source = sources.find((s) => s.isDefault === true) ?? sources[0] ?? null;
      return [{ id, name: str(record.name) ?? id, hostId: str(source?.hostId), path: str(source?.path) }];
    });
  }

  /** `.slicemap.json`, which the Slicemap setup skill writes in the repository root. */
  function fileLink(project: BbProject) {
    return fileLinkCache.get(project.id, async () => {
      if (project.path === null) return { slug: null, error: null };
      let content: string;
      try {
        const file = (await bb.sdk.files.read({
          path: `${project.path.replace(/\/+$/, "")}/.slicemap.json`,
          ...(project.hostId ? { hostId: project.hostId } : {}),
        })) as { content?: string; contentEncoding?: string };
        content =
          file.contentEncoding === "base64"
            ? Buffer.from(file.content ?? "", "base64").toString("utf8")
            : (file.content ?? "");
      } catch {
        return { slug: null, error: null };
      }
      try {
        const parsed = asRecord(JSON.parse(content));
        const slug = str(parsed?.projectSlug);
        if (slug === null) return { slug: null, error: ".slicemap.json has no projectSlug." };
        const fileUrl = str(parsed?.url);
        if (parsed && "url" in parsed) {
          const base = fileUrl && normalizeAppUrl(fileUrl);
          if (!base) return { slug: null, error: ".slicemap.json has an invalid server address." };
          if (base !== appUrl()) return {
            slug: null,
            error: `.slicemap.json points to ${base}. The plugin uses ${appUrl()}. Choose a project here to link it manually, or change the server in Settings.`,
          };
        }
        return { slug, error: null };
      } catch {
        return { slug: null, error: ".slicemap.json is not valid JSON." };
      }
    });
  }

  async function projectLink(project: BbProject): Promise<ProjectLink> {
    const saved = await bb.storage.kv.get<{ slug: string; workspace?: string; server?: string }>(`project-link:${project.id}`);
    const manual = (saved?.server ?? legacyServer) === appUrl() ? saved : null;
    const file = await fileLink(project);
    const slug = manual?.slug ?? file.slug;
    const ws = slug && configured() ? await workspaceForProject(slug, manual?.workspace).catch(() => null) : null;
    return {
      bbProjectId: project.id,
      bbProjectName: project.name,
      slug,
      workspace: ws?.slug ?? null,
      workspaceName: ws?.name ?? null,
      source: manual?.slug ? "manual" : file.slug ? "file" : null,
      fileError: file.error,
    };
  }

  async function projectLinkById(bbProjectId: string): Promise<ProjectLink | null> {
    // The catalog is cached, but opening or acting on a project must honor the file on disk now.
    fileLinkCache.drop(bbProjectId);
    const project = (await bbProjects()).find((p) => p.id === bbProjectId);
    return project ? projectLink(project) : null;
  }

  /** The workspace and slug of a bb project's Slicemap project, or null. */
  async function projectTarget(bbProjectId: string | null) {
    if (!bbProjectId) return null;
    const link = await projectLinkById(bbProjectId);
    if (!link?.slug || !link.workspace) return null;
    return { ws: await workspaceBySlug(link.workspace), projectSlug: link.slug };
  }

  // ── Threads ↔ stories ──────────────────────────────────────────────────

  interface LinkMeta {
    storyId: string | null;
    number: string | null;
    workspace: string | null;
    source: LinkSource | null;
    branch: string | null;
    server: string;
    unlinked: boolean;
  }

  async function readMeta(threadId: string): Promise<LinkMeta> {
    const meta = asRecord(await bb.sdk.threads.getPluginMetadata({ threadId })) ?? {};
    const source = linkSourceSchema.safeParse(meta.source);
    return {
      storyId: str(meta.storyId),
      number: str(meta.number),
      workspace: str(meta.workspace),
      source: source.success ? source.data : null,
      branch: str(meta.branch),
      server: str(meta.server) ?? legacyServer,
      unlinked: meta.unlinked === true,
    };
  }

  async function writeLink(
    threadId: string,
    link: { id: string; number: string; workspace: string },
    source: LinkSource,
    branch: string | null,
  ) {
    await bb.sdk.threads.updatePluginMetadata({
      threadId,
      set: { storyId: link.id, number: link.number, workspace: link.workspace, server: appUrl(), source, branch },
      remove: ["unlinked"],
    });
  }

  async function threadContext(threadId: string) {
    const got = asRecord(await bb.sdk.threads.get({ threadId }));
    const thread = asRecord(got?.thread) ?? got;
    const projectId = str(thread?.projectId);
    const title = str(thread?.title) ?? str(thread?.titleFallback);
    let branch: string | null = null;
    const environment = asRecord(got?.environment);
    const environmentId = str(thread?.environmentId);
    if (environment) {
      branch = str(environment.branchName);
    } else if (environmentId) {
      try {
        const env = asRecord(await bb.sdk.environments.get({ environmentId } as never));
        branch = str((asRecord(env?.environment) ?? env)?.branchName);
      } catch {
        branch = null;
      }
    }
    return { projectId, title, branch };
  }

  async function threadStory(threadId: string): Promise<ThreadStory> {
    if (!configured()) return { state: "off", reason: "not_configured" };
    const meta = await readMeta(threadId);
    const ctx = await threadContext(threadId);
    const target = await projectTarget(ctx.projectId).catch(() => null);
    const none = (reason: string): ThreadStory =>
      target ? { state: "none", workspace: target.ws.slug, projectSlug: target.projectSlug } : { state: "off", reason };

    const linked = async (ref: string, source: LinkSource): Promise<ThreadStory> => {
      let spaces: Workspace[] = [];
      const unavailable = (message: string): ThreadStory => ({
        state: "error", number: meta.number, message, recoveryProjects: availableProjects(spaces),
      });
      try {
        spaces = (await workspaces()).workspaces;
        if (meta.server !== appUrl()) return unavailable("This story is linked to another Slicemap server.");
        if (meta.workspace && !spaces.some((ws) => ws.slug === meta.workspace)) {
          return unavailable("Story workspace unavailable. Use Change workspaces to restore access.");
        }
        if (!target && (source === "branch" || source === "title")) {
          return unavailable("The linked project is unavailable. Check it on the Slicemap page.");
        }
        const found = await findStory(ref, {
          workspace: meta.workspace ?? target?.ws.slug,
          projectSlug: target?.projectSlug,
          strict: meta.workspace !== null,
        });
        return { state: "linked", story: storyView(found.ws, found.story, found.projectSlug), source, branch: ctx.branch };
      } catch (cause) {
        if (cause instanceof SlicemapError && cause.code === "not_found") return unavailable("The linked story is no longer available.");
        if (cause instanceof SlicemapError && ["forbidden", "not_allowed", "http_403"].includes(cause.code)) {
          workspacesCache.drop();
          spaces = await workspaces().then((result) => result.workspaces, () => []);
        }
        return unavailable(message(cause));
      }
    };

    if (meta.unlinked) return none("unlinked");
    if (meta.storyId && (meta.source === "manual" || meta.source === "spawn" || meta.source === null)) {
      return linked(meta.storyId, meta.source ?? "manual");
    }
    if (meta.storyId && meta.source === "branch" && meta.branch === ctx.branch) {
      return linked(meta.storyId, "branch");
    }
    if (meta.storyId && meta.source === "title" && storyNumberFromTitle(ctx.title) === meta.number) {
      return linked(meta.storyId, "title");
    }

    if (target) {
      const key = await projectKey(target.ws, target.projectSlug).catch(() => null);
      const keys = key ? [key] : undefined;
      const fromBranch = storyNumberFromBranch(ctx.branch, keys);
      const number = fromBranch ?? storyNumberFromTitle(ctx.title, keys);
      if (number) {
        try {
          const story = await rawStory(target.ws, number);
          const id = str(story.id);
          if (id) {
            const source: LinkSource = fromBranch ? "branch" : "title";
            await writeLink(threadId, { id, number, workspace: target.ws.slug }, source, ctx.branch);
            return { state: "linked", story: storyView(target.ws, story, target.projectSlug), source, branch: ctx.branch };
          }
        } catch {
          // A number that is not a story on the map is ignored.
        }
      }
    }
    if (meta.storyId) {
      // A branch or title link whose branch or title has moved on.
      await bb.sdk.threads.updatePluginMetadata({
        threadId,
        remove: ["storyId", "number", "workspace", "server", "source", "branch"],
      });
    }
    return none("project_not_linked");
  }

  async function linkStory(threadId: string, ref: string, workspace: string | null): Promise<ThreadStory> {
    const ctx = await threadContext(threadId);
    const target = await projectTarget(ctx.projectId).catch(() => null);
    const found = await findStory(ref, {
      workspace: workspace ?? target?.ws.slug,
      projectSlug: target?.projectSlug,
      strict: workspace !== null,
    });
    const id = str(found.story.id);
    const number = str(found.story.number);
    if (!id || !number) throw new SlicemapError("not_found", `No story ${ref}.`);
    await writeLink(threadId, { id, number, workspace: found.ws.slug }, "manual", ctx.branch);
    bb.realtime.publish(CHANGED, { threadId, storyId: id });
    return threadStory(threadId);
  }

  // The URL identifies the card the user clicked, including its server. The
  // linked story and the navigator independently confirm the four selectors.
  async function sendStoryNext(threadId: string, storyUrl: string) {
    const linked = await threadStory(threadId);
    if (linked.state !== "linked" || linked.story.url !== storyUrl || !linked.story.projectSlug || !linked.story.storyMapId) {
      throw new Error("The linked story has changed. Reopen the story card.");
    }
    const server = appUrl();
    const { workspace, projectSlug, storyMapId, id: storyId } = linked.story;
    const target = { workspace, projectSlug, storyMapId, storyId };
    let flow: Json | null;
    try {
      flow = asRecord(await auth.rpc("slicemap_flow_state", target));
    } catch (cause) {
      if (cause instanceof SlicemapError && cause.code === "unknown_tool") {
        throw new Error("The story navigator is unavailable on this Slicemap server.");
      }
      throw cause;
    }
    const scope = asRecord(flow?.scope);
    if (scope?.kind !== "story" || scope.workspace !== workspace || scope.projectSlug !== projectSlug ||
        scope.storyMapId !== storyMapId || asRecord(flow?.focusStory)?.id !== storyId || typeof scope.canWrite !== "boolean") {
      throw new Error("Slicemap could not confirm the linked story. Check the project and workspace.");
    }
    const latest = await threadStory(threadId);
    if (latest.state !== "linked" || latest.story.url !== storyUrl || appUrl() !== server) {
      throw new Error("The linked story has changed. Reopen the story card.");
    }
    const text = [
      "What's next for this story? Load sm-next using slicemap_skill and follow it. Reply in the language the user has been using in this thread.",
      `bb verified this story on ${server}. Call slicemap_flow_state with ${JSON.stringify(target)}.`,
      "If your connection uses another server or the linked story is unavailable, stop and tell the user.",
      ...(scope.canWrite ? [] : ["The bb connection is read-only. Explain the next step without changing the map."]),
    ].join("\n");
    await bb.sdk.threads.send({ threadId, mode: "queue-if-active", input: [{ type: "text", mentions: [], text }] });
    return { sent: true as const };
  }

  async function unlinkStory(threadId: string) {
    await bb.sdk.threads.updatePluginMetadata({
      threadId,
      set: { unlinked: true },
      remove: ["storyId", "number", "workspace", "server", "source", "branch"],
    });
    bb.realtime.publish(CHANGED, { threadId });
  }

  /** Threads of a bb project linked to stories, by story id. */
  async function linkedThreads(bbProjectId: string): Promise<Record<string, LinkedThread[]>> {
    const threads = (await bb.sdk.threads.list({ projectId: bbProjectId, limit: 500 })) as unknown[];
    const byId = new Map<string, Json>();
    for (const value of threads) {
      const record = asRecord(value);
      const id = str(record?.id);
      if (record && id) byId.set(id, record);
    }
    const ids = [...byId.keys()];
    const result: Record<string, LinkedThread[]> = {};
    for (let start = 0; start < ids.length; start += 200) {
      const rows = await bb.sdk.threads.experimental_listPluginMetadata({ threadIds: ids.slice(start, start + 200) });
      for (const row of rows.threads) {
        const storyId = str(row.metadata.storyId);
        if (!storyId || row.metadata.unlinked === true || (row.metadata.server ?? legacyServer) !== appUrl()) continue;
        const thread = byId.get(row.threadId);
        (result[storyId] ??= []).push({
          threadId: row.threadId,
          title: str(thread?.title) ?? str(thread?.titleFallback),
          status: str(thread?.status) ?? "idle",
        });
      }
    }
    return result;
  }

  async function board(bbProjectId: string, release: string | null, refresh: boolean): Promise<Board> {
    const link = await projectLinkById(bbProjectId);
    if (!link?.slug) {
      throw new SlicemapError("project_not_linked", link?.fileError ?? "Choose the Slicemap project for this bb project first.");
    }
    if (!link.workspace) {
      throw new SlicemapError(
        "workspace_unavailable",
        `Choose the workspace for project "${link.slug}" on the Slicemap page, or use Change workspaces in the plugin settings.`,
      );
    }
    const ws = await workspaceBySlug(link.workspace);
    const slug = link.slug;
    const cacheKey = `${ws.slug}:${slug}`;
    if (refresh) {
      boardCache.drop(cacheKey);
      nextCache.drop(cacheKey);
    }
    const [snapshot, next, threads] = await Promise.all([
      boardCache.get(cacheKey, async () => asRecord(await call(ws, "slicemap_board_snapshot", { projectSlug: slug })) ?? {}),
      nextStory(ws, slug),
      linkedThreads(bbProjectId).catch(() => ({})),
    ]);
    const activeRelease = str(next.activeRelease);
    const releaseNames = list(snapshot.releases).flatMap((r) => {
      const name = str(asRecord(r)?.name);
      return name ? [name] : [];
    });
    const chosen =
      release && (release === BACKLOG || releaseNames.includes(release))
        ? release
        : (activeRelease ?? releaseNames[releaseNames.length - 1] ?? BACKLOG);
    const stories: StoryRow[] = [];
    const boardRows = new Map<string, StoryRow>();
    for (const epic of list(snapshot.epics)) {
      const epicRecord = asRecord(epic);
      const epicTitle = str(epicRecord?.title);
      for (const s of list(epicRecord?.stories)) {
        const row = storyRow(s, epicTitle);
        if (row) boardRows.set(row.id, row);
        if (row && (chosen === BACKLOG ? row.release === null : row.release === chosen)) stories.push(row);
      }
    }
    const nextRecord = asRecord(next.story);
    const nextOwnRow = nextRecord ? storyRow(nextRecord) : null;
    // slicemap_next_story leaves the estimate out; the board snapshot has it.
    const nextRow = nextOwnRow
      ? { ...nextOwnRow, estimateMinutes: nextOwnRow.estimateMinutes ?? boardRows.get(nextOwnRow.id)?.estimateMinutes ?? null }
      : null;
    const criteria = list(nextRecord?.criteria).map(asRecord);
    const base = appUrl();
    return {
      workspace: ws.slug,
      projectSlug: slug,
      projectUrl: base ? `${base}/w/${encodeURIComponent(ws.slug)}/p/${encodeURIComponent(slug)}` : null,
      releases: [
        ...releaseNames.map((name) => ({ name, active: name === activeRelease })),
        { name: BACKLOG, active: false },
      ],
      release: chosen,
      statuses: list(snapshot.statuses).flatMap((s) => {
        const name = str(asRecord(s)?.name);
        return name ? [name] : [];
      }),
      next: nextRow
        ? {
            story: nextRow,
            criteriaDone: criteria.filter((c) => c?.done === true).length,
            criteriaTotal: criteria.length,
          }
        : null,
      stories,
      threads,
    };
  }

  async function startThread(bbProjectId: string, storyId: string) {
    const target = await projectTarget(bbProjectId);
    if (!target) throw new SlicemapError("project_not_linked", "This bb project has no Slicemap project.");
    const story = await rawStory(target.ws, storyId);
    const number = str(story.number);
    const id = str(story.id);
    const title = str(story.title) ?? "";
    if (!number || !id) throw new SlicemapError("not_found", "No such story.");
    const created = asRecord(
      await bb.sdk.threads.spawn({
        projectId: bbProjectId,
        environment: { type: "project-default" },
        prompt: fillPromptTemplate(String(current.startPrompt ?? ""), { number, title, workspace: target.ws.slug }),
        title: `${number} · ${title}`.slice(0, 200),
        pluginMetadata: { storyId: id, number, workspace: target.ws.slug, server: appUrl(), source: "spawn", branch: null },
      } as never),
    );
    const threadId = str(created?.id) ?? str(asRecord(created?.thread)?.id);
    if (!threadId) throw new SlicemapError("spawn_failed", "bb did not return the new thread.");
    bb.realtime.publish(CHANGED, { threadId, storyId: id });
    return { threadId };
  }

  const decisions = decisionStore(bb);
  bb.rpc.register(rpcContract, {
    decision_state: decisions.read,
    choose_decision: decisions.choose,
    story_next: ({ threadId, storyUrl }) => sendStoryNext(threadId, storyUrl),
    connect: () => auth.begin(),
    cancel_connect: async () => { await auth.cancel(); return { ok: true as const }; },
    disconnect: async () => { await auth.disconnect(); return { ok: true as const }; },
    save_preferences: async (preferences) => {
      const base = serverUrl(preferences.appUrl);
      const next = { ...preferences, appUrl: base };
      await auth.updatePreferences(base, async () => {
        await saveConnectionPreferences(bb, next);
        current = next;
      });
      return { ok: true as const };
    },
    connection: async () => {
      let found: Workspace[] = [];
      let errors: string[] = [];
      if (configured()) {
        try { found = (await workspaces()).workspaces; }
        catch (cause) { errors = [message(cause)]; }
      }
      return { configured: configured(), ...auth.status(), appUrl: appUrl(), startPrompt: current.startPrompt,
        workspaces: found.map(({ slug, name }) => ({ slug, name })), errors };
    },
    status: async () => {
      const base = appUrl() ?? String(current.appUrl ?? "");
      if (!configured()) return { configured: false, appUrl: base, workspaces: [], errors: [] };
      try {
        const { workspaces: found, errors } = await workspaces();
        return { configured: true, appUrl: base, workspaces: found.map((w) => ({ slug: w.slug, name: w.name })), errors };
      } catch (cause) {
        return { configured: true, appUrl: base, workspaces: [], errors: [message(cause)] };
      }
    },
    thread_story: ({ threadId, refresh }) => {
      if (refresh) { workspacesCache.drop(); storyCache.drop(); fileLinkCache.drop(); }
      return threadStory(threadId);
    },
    link_story: ({ threadId, story, workspace }) => linkStory(threadId, story, workspace),
    unlink_story: async ({ threadId }) => {
      await unlinkStory(threadId);
      return { ok: true as const };
    },
    toggle_criterion: async ({ workspace, storyId, criteriaId, done }) => {
      const ws = await workspaceBySlug(workspace);
      await call(ws, "slicemap_toggle_ac_done", { criteriaId, done });
      storyCache.dropPrefix(`${ws.slug}:`);
      nextCache.dropPrefix(`${ws.slug}:`);
      bb.realtime.publish(CHANGED, { storyId });
      return { ok: true as const };
    },
    search_stories: async ({ workspace, projectSlug, query }) => {
      const ws = await workspaceBySlug(workspace);
      const q = query.trim();
      const params: Json = { projectSlug, limit: 30 };
      let release: string | null = null;
      if (q === "") {
        release = str((await nextStory(ws, projectSlug)).activeRelease);
        if (release) params.release = release;
      } else {
        params.query = normalizeStoryNumber(q) ?? q;
      }
      const result = asRecord(await call(ws, "slicemap_search_stories", params));
      const stories = list(result?.stories).flatMap((s) => {
        const row = storyRow(s);
        return row ? [row] : [];
      });
      return { stories, release: shortReleaseName(release) };
    },
    projects: async () => {
      const links = await Promise.all((await bbProjects()).map(projectLink));
      const found = configured() ? ((await workspaces().catch(() => null))?.workspaces ?? []) : [];
      return {
        links,
        slicemapProjects: availableProjects(found),
      };
    },
    set_project_link: async ({ bbProjectId, link }) => {
      if (link !== null) {
        const ws = await workspaceBySlug(link.workspace);
        if (!ws.projects.some((project) => project.slug === link.slug)) {
          throw new SlicemapError("project_not_found", "That project is not available in the selected workspace.");
        }
      }
      if (link === null) await bb.storage.kv.delete(`project-link:${bbProjectId}`);
      else await bb.storage.kv.set(`project-link:${bbProjectId}`, { ...link, server: appUrl() });
      const result = await projectLinkById(bbProjectId);
      if (!result) throw new SlicemapError("not_found", "No such bb project.");
      bb.realtime.publish(CHANGED, {});
      return result;
    },
    board: ({ bbProjectId, release, refresh }) => board(bbProjectId, release, refresh === true),
    start_thread: ({ bbProjectId, storyId }) => startThread(bbProjectId, storyId),
  });

  // ── CLI for agents: bb slicemap story | link | unlink | next ────────────

  function describe(story: StoryView): string {
    const done = story.criteria.filter((c) => c.done).length;
    const lines = [
      `${story.number}  ${story.title}`,
      `Status: ${story.status ?? "—"} · Release: ${shortReleaseName(story.release) ?? "Backlog"} · Criteria: ${done}/${story.criteria.length}`,
      ...story.criteria.map((c) => `  [${c.done ? "x" : " "}] ${c.text}`),
    ];
    if (story.url) lines.push(story.url);
    return lines.join("\n");
  }

  function threadFrom(option: string | undefined, ctx: { threadId?: string }): string {
    const threadId = option ?? ctx.threadId;
    if (!threadId) {
      throw new PluginCliError("no thread", {
        code: "no_thread",
        hint: "Run it inside a bb thread or pass --thread <thread-id>.",
      });
    }
    return threadId;
  }

  function cliFailure(cause: unknown): never {
    if (cause instanceof PluginCliError) throw cause;
    if (cause instanceof SlicemapError) {
      throw new PluginCliError(cause.message, {
        code: cause.code,
        ...((cause.code === "not_configured" || cause.code === "not_connected") ? { hint: "Open Settings → Plugins → Slicemap and choose Connect Slicemap." } : {}),
      });
    }
    throw new PluginCliError(message(cause), { code: "failed" });
  }

  bb.cli.register(
    defineCli({
      name: "slicemap",
      summary: "The Slicemap story a bb thread works on",
      commands: {
        story: cliCommand({
          summary: "Show the thread's story, or any story by number",
          positionals: [{ name: "number", description: "Story number such as SM-142", required: false }],
          options: {
            thread: { type: "string", description: "Thread id (defaults to the current thread)" },
            workspace: { type: "string", description: "Slicemap workspace slug" },
            json: { type: "boolean", description: "Emit JSON" },
          },
          async run(input, ctx) {
            try {
              if (!configured()) {
                return { exitCode: 1, stderr: "Open Settings → Plugins → Slicemap and choose Connect Slicemap." };
              }
              const ref = input.positionals.number;
              let view: ThreadStory;
              if (ref) {
                const target = await projectTarget(ctx.projectId ?? null).catch(() => null);
                const found = await findStory(ref, { workspace: input.options.workspace ?? target?.ws.slug, projectSlug: target?.projectSlug, strict: Boolean(input.options.workspace) });
                view = {
                  state: "linked",
                  story: storyView(found.ws, found.story, found.projectSlug),
                  source: "manual",
                  branch: null,
                };
              } else {
                view = await threadStory(threadFrom(input.options.thread, ctx));
              }
              if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(view) };
              if (view.state === "linked") return { exitCode: 0, stdout: describe(view.story) };
              if (view.state === "error") return { exitCode: 1, stderr: view.message };
              return { exitCode: 0, stdout: "This thread has no Slicemap story." };
            } catch (cause) {
              cliFailure(cause);
            }
          },
        }),
        link: cliCommand({
          summary: "Link the thread to a story",
          positionals: [{ name: "number", description: "Story number such as SM-142", required: true }],
          options: {
            thread: { type: "string", description: "Thread id (defaults to the current thread)" },
            workspace: { type: "string", description: "Slicemap workspace slug" },
            json: { type: "boolean", description: "Emit JSON" },
          },
          async run(input, ctx) {
            try {
              const view = await linkStory(threadFrom(input.options.thread, ctx), input.positionals.number, input.options.workspace ?? null);
              if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(view) };
              return view.state === "linked"
                ? { exitCode: 0, stdout: `Linked to ${view.story.number} ${view.story.title}` }
                : { exitCode: 1, stderr: "Could not link the story." };
            } catch (cause) {
              cliFailure(cause);
            }
          },
        }),
        unlink: cliCommand({
          summary: "Unlink the thread from its story and stop auto-detection",
          options: {
            thread: { type: "string", description: "Thread id (defaults to the current thread)" },
          },
          async run(input, ctx) {
            try {
              await unlinkStory(threadFrom(input.options.thread, ctx));
              return { exitCode: 0, stdout: "Unlinked." };
            } catch (cause) {
              cliFailure(cause);
            }
          },
        }),
        next: cliCommand({
          summary: "The next story of the active release",
          options: {
            project: { type: "string", description: "Slicemap project slug (defaults to the thread's bb project)" },
            workspace: { type: "string", description: "Slicemap workspace slug (with --project)" },
            json: { type: "boolean", description: "Emit JSON" },
          },
          async run(input, ctx) {
            try {
              let target: { ws: Workspace; projectSlug: string } | null = null;
              if (input.options.project) {
                const ws = await workspaceForProject(input.options.project, input.options.workspace);
                if (!ws) {
                  throw new PluginCliError(`no project ${input.options.project}`, {
                    code: "not_found",
                    hint: "Choose the workspace and project on the Slicemap page.",
                  });
                }
                target = { ws, projectSlug: input.options.project };
              } else {
                if (input.options.workspace) throw new PluginCliError("Pass --project with --workspace.", { code: "invalid_input" });
                target = await projectTarget(ctx.projectId ?? null);
              }
              if (!target) {
                throw new PluginCliError("no Slicemap project", {
                  code: "project_not_linked",
                  hint: "Pass --project <slug> or link the bb project on the Slicemap page.",
                });
              }
              nextCache.drop(`${target.ws.slug}:${target.projectSlug}`);
              const next = await nextStory(target.ws, target.projectSlug);
              if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(next) };
              const story = asRecord(next.story);
              if (!story) return { exitCode: 0, stdout: "The active release has no open story." };
              return { exitCode: 0, stdout: describe(storyView(target.ws, story, target.projectSlug)) };
            } catch (cause) {
              cliFailure(cause);
            }
          },
        }),
      },
    }),
  );

  bb.onDispose(() => dropAll());
}
