// Pure helpers shared by server.ts and app.tsx: how a thread names a story,
// and where a story lives in the Slicemap web app. No I/O here, so the rules
// are testable on their own (tests/refs.test.ts).

/** A story number such as SM-142: a project key of 2-6 latin letters/digits
 * starting with a letter, a dash, and a positive number. Slicemap's own rule
 * for project keys is the same (PROJECT_KEY_PATTERN in the app). */
export const STORY_NUMBER_PATTERN = /^[A-Za-z][A-Za-z0-9]{1,5}-[1-9][0-9]{0,6}$/;

export function normalizeStoryNumber(value: string): string | null {
  const trimmed = value.trim();
  if (!STORY_NUMBER_PATTERN.test(trimmed)) return null;
  return trimmed.toUpperCase();
}

/**
 * The story number a git branch names, such as `fix/sm-98-version-tz` or
 * `feature/SM-142`. Only a number that stands as its own segment counts
 * (bounded by start, end, `/`, `_` or `-` followed by a non-digit), so
 * `release-2-3` or `v2-10` do not match: the key must contain a letter.
 * With `keys`, only those project keys are accepted.
 */
export function storyNumberFromBranch(
  branch: string | null | undefined,
  keys?: readonly string[],
): string | null {
  if (!branch) return null;
  const pattern = /(?:^|[/_])([A-Za-z][A-Za-z0-9]{1,5})-([1-9][0-9]{0,6})(?=$|[/_]|-[^0-9])/g;
  return firstAccepted(branch, pattern, keys);
}

/** The story number written in a thread title, such as "SM-98: fix tz". */
export function storyNumberFromTitle(
  title: string | null | undefined,
  keys?: readonly string[],
): string | null {
  if (!title) return null;
  const pattern = /(?:^|[^A-Za-z0-9-])([A-Z][A-Z0-9]{1,5})-([1-9][0-9]{0,6})(?![0-9A-Za-z])/g;
  return firstAccepted(title, pattern, keys);
}

function firstAccepted(
  text: string,
  pattern: RegExp,
  keys: readonly string[] | undefined,
): string | null {
  const allowed = keys?.map((key) => key.toUpperCase());
  for (const match of text.matchAll(pattern)) {
    const key = match[1]!.toUpperCase();
    // A key needs at least one letter (guaranteed by the first char) and must
    // not be a pure version-like token such as V2.
    if (/^V[0-9]+$/.test(key)) continue;
    if (allowed && !allowed.includes(key)) continue;
    return `${key}-${match[2]}`;
  }
  return null;
}

/**
 * A tool result from Slicemap's agent door. Tools answer in MCP form,
 * `{ content: [{ type: "text", text: "<json>" }] }`; the JSON of the first
 * text block is the value. Anything else is returned as it is.
 */
export function unwrapToolResult(result: unknown): unknown {
  if (typeof result !== "object" || result === null) return result;
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return result;
  const block = content.find(
    (item): item is { type: "text"; text: string } =>
      typeof item === "object" && item !== null && (item as { type?: unknown }).type === "text" &&
      typeof (item as { text?: unknown }).text === "string",
  );
  if (!block) return result;
  try {
    return JSON.parse(block.text);
  } catch {
    return block.text;
  }
}

/** The project key of a story number: "SM-98" → "SM". */
export function keyOfStoryNumber(number: string): string {
  return number.slice(0, number.lastIndexOf("-")).toUpperCase();
}

/** Base URL without a trailing slash; only http(s). */
export function normalizeAppUrl(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

export interface StoryPlace {
  appUrl: string;
  workspaceSlug: string;
  projectSlug: string;
  storyMapId: string;
  storyId: string;
}

/** The board of the story's map with the story's panel open. */
export function storyUrl(place: StoryPlace): string {
  const { appUrl, workspaceSlug, projectSlug, storyMapId, storyId } = place;
  return `${appUrl}/w/${encodeURIComponent(workspaceSlug)}/p/${encodeURIComponent(projectSlug)}/m/${encodeURIComponent(storyMapId)}?story=${encodeURIComponent(storyId)}`;
}

export function noteUrl(
  appUrl: string,
  workspaceSlug: string,
  projectSlug: string,
  noteId: string,
): string {
  return `${appUrl}/w/${encodeURIComponent(workspaceSlug)}/p/${encodeURIComponent(projectSlug)}/notes/${encodeURIComponent(noteId)}`;
}

export const DEFAULT_START_PROMPT =
  'Call the Slicemap tool slicemap_skill with name "sm-walk". Follow that skill for story {number} in workspace {workspace}.';

export function fillPromptTemplate(
  template: string,
  story: { number: string; title: string; workspace: string },
): string {
  return (template.trim() || DEFAULT_START_PROMPT).replace(
    /\{(number|title|workspace)\}/g,
    (_, key: keyof typeof story) => story[key],
  );
}

/** "Нед. 48–49 · 23 ноября – 6 декабря" → "Нед. 48–49" for compact labels. */
export function shortReleaseName(name: string | null | undefined): string | null {
  if (!name) return null;
  const head = name.split(" · ")[0]?.trim();
  return head && head.length > 0 ? head : name;
}
