// bb-plugin-slicemap — frontend entry.
//
// Two surfaces (see the approved mockup in README.md):
// 1. A row under every thread header: the story the thread works on, with a
//    card (criteria, stage checklist, notes) or a picker to link one.
// 2. A "Slicemap" page in the sidebar: per bb project, the release's stories
//    by status, the next story, and Start thread.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import {
  definePluginApp,
  useBbNavigate,
  useRealtime,
  useRpc,
  type ExperimentalThreadHeaderRowProps,
  type PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import type {
  Board,
  Connection,
  LinkSource,
  ProjectLink,
  SlicemapProject,
  StoryRow,
  StoryView,
  ThreadStory,
  rpcContract,
} from "./server";
import { SlicemapDecision } from "./components/decision-card";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { shortReleaseName } from "@/lib/refs";

const CHANGED = "slicemap-changed";
const BACKLOG = "__backlog__";
const PANEL_PATH = "map";
const MARK = "slicemap/mark";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

/** Host settings section; no declarative fields above it, including secrets. */
export function ConnectionSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [connection, setConnection] = useState<Connection | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [loadFailure, setLoadFailure] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [authorizeUrl, setAuthorizeUrl] = useState<string | null>(null);
  const [appUrl, setAppUrl] = useState("");
  const [startPrompt, setStartPrompt] = useState("");
  const initialized = useRef(false);
  const loadSequence = useRef(0);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const load = useCallback(async (resetInputs = false) => {
    if (!alive.current) return;
    const sequence = ++loadSequence.current;
    setLoading(true);
    try {
      const next = await rpc.call("connection", null);
      if (!alive.current || sequence !== loadSequence.current) return;
      setLoadFailure(null);
      setConnection(next);
      if (!next.pending) setAuthorizeUrl(null);
      if (resetInputs || !initialized.current) {
        setAppUrl(next.appUrl);
        setStartPrompt(next.startPrompt);
        initialized.current = true;
      }
    } catch (cause) {
      if (alive.current && sequence === loadSequence.current) setLoadFailure(errorText(cause));
    } finally {
      if (alive.current && sequence === loadSequence.current) setLoading(false);
    }
  }, [rpc]);
  useEffect(() => { void load(); }, [load]);
  useRealtime(CHANGED, () => { void load(); });
  // A bounded poll while the browser is away covers a missed realtime event.
  useEffect(() => {
    if (!connection?.pending) return;
    const timer = setInterval(() => { void load(); }, 2000);
    return () => clearInterval(timer);
  }, [connection?.pending, load]);
  async function act(job: () => Promise<void>, resetInputs = false) {
    setBusy(true);
    setFailure(null);
    try { await job(); await load(resetInputs); }
    catch (cause) { if (alive.current) setFailure(errorText(cause)); }
    finally { if (alive.current) setBusy(false); }
  }
  const dirty = connection !== null && (appUrl !== connection.appUrl || startPrompt !== connection.startPrompt);
  const connect = () => act(async () => {
    if (dirty) await rpc.call("save_preferences", { appUrl, startPrompt });
    const result = await rpc.call("connect", null);
    setAuthorizeUrl(result.authorizeUrl);
    navigate.openUrl(result.authorizeUrl);
  }, dirty);
  if (!connection) return (
    <div className="grid gap-3 text-sm">
      <p role={loadFailure ? "alert" : "status"}>{loadFailure ?? "Loading Slicemap…"}</p>
      {loadFailure ? <div><Button type="button" variant="outline" disabled={loading} onClick={() => { void load(); }}>Retry</Button></div> : null}
    </div>
  );
  return (
    <div className="grid max-w-xl gap-4 text-sm">
      <p className="text-muted-foreground">See which story each thread works on and start threads from the map.</p>
      <div className="grid gap-3 rounded-lg border border-border p-4">
        {connection.connected ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 break-words font-medium">{connection.accountName ?? "Slicemap"}</span>
              <span className="text-emerald-600 dark:text-emerald-400">● Connected</span>
            </div>
            <div className="grid gap-2">
              <span className="text-xs text-muted-foreground">Workspaces</span>
              <div className="flex flex-wrap gap-2">
                {connection.workspaces.map((workspace) => (
                  <span key={workspace.slug} className="max-w-full break-words rounded-md border border-border px-2 py-1">{workspace.name}</span>
                ))}
                {connection.workspaces.length === 0 ? <span className="text-muted-foreground">No workspaces available.</span> : null}
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" disabled={busy || connection.pending} onClick={connect}>Change workspaces</Button>
              <Button type="button" variant="outline" disabled={busy} onClick={() => act(async () => { await rpc.call("disconnect", null); })}>Disconnect</Button>
            </div>
            <p className="text-xs text-muted-foreground">Access renews by itself. Disconnecting here also removes bb from Slicemap → Profile → Connected apps.</p>
          </>
        ) : (
          <>
            <p>Not connected.</p>
            <div><Button type="button" disabled={busy || connection.pending} onClick={connect}>Connect Slicemap</Button></div>
            {connection.canDisconnect ? <div><Button type="button" variant="outline" disabled={busy} onClick={() => act(async () => { await rpc.call("disconnect", null); })}>Disconnect</Button></div> : null}
            <p className="text-xs text-muted-foreground">Opens Slicemap in your browser. Choose the workspaces there — one sign-in covers them all.</p>
          </>
        )}
        {connection.pending ? (
          <div className="grid gap-2" role="status">
            <p>Waiting for sign-in in your browser…</p>
            <div className="flex flex-wrap gap-2">
              {authorizeUrl ? <Button type="button" variant="outline" onClick={() => navigate.openUrl(authorizeUrl)}>Open browser again</Button> : null}
              <Button type="button" variant="ghost" disabled={busy} onClick={() => act(async () => { await rpc.call("cancel_connect", null); })}>Cancel sign-in</Button>
            </div>
          </div>
        ) : null}
      </div>
      {failure || loadFailure || connection.error || connection.errors.length ? (
        <div className="grid gap-2">
          <p role="alert" className="break-words text-destructive">{failure ?? loadFailure ?? connection.error ?? connection.errors.join(" ")}</p>
          {loadFailure || connection.errors.length > 0 ? <div><Button type="button" variant="outline" disabled={loading} onClick={() => { void load(); }}>Retry</Button></div> : null}
        </div>
      ) : null}
      <form className="grid gap-4 rounded-lg border border-border p-4" onSubmit={(event) => {
        event.preventDefault();
        void act(async () => { await rpc.call("save_preferences", { appUrl, startPrompt }); }, true);
      }}>
        <label className="grid gap-2">Start thread prompt
          <Input value={startPrompt} maxLength={4000} disabled={busy} onChange={(event) => setStartPrompt(event.target.value)} />
        </label>
        <details>
          <summary className="cursor-pointer text-muted-foreground">Advanced</summary>
          <label className="mt-3 grid gap-2">Slicemap server
            <Input type="url" value={appUrl} maxLength={2048} disabled={busy || connection.connected || connection.pending} onChange={(event) => setAppUrl(event.target.value)} />
          </label>
          <p className="mt-2 text-xs text-muted-foreground">Change only for a self-hosted or Russian instance. Disconnect before changing the server.</p>
        </details>
        <div><Button type="submit" variant="outline" disabled={busy || !dirty}>Save</Button></div>
      </form>
    </div>
  );
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function minutes(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  if (value < 60) return `${value} min`;
  const h = Math.floor(value / 60);
  const m = value % 60;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

function StatusDot({ status, done }: { status: string | null; done?: boolean }) {
  const tone = done
    ? "bg-emerald-500"
    : status === null
      ? "bg-muted-foreground/60"
      : /dev|progress|review|qa/i.test(status)
        ? "bg-amber-500"
        : /analy|design|idea|ready/i.test(status)
          ? "bg-sky-500"
          : "bg-muted-foreground";
  return <span aria-hidden className={cn("inline-block size-1.5 shrink-0 rounded-full", tone)} />;
}

function Num({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cn("font-mono text-xs tabular-nums", className)}>{children}</span>;
}

// ── Thread header row ──────────────────────────────────────────────────────

function useThreadStory(threadId: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [data, setData] = useState<ThreadStory | null>(null);
  const storyId = data?.state === "linked" ? data.story.id : null;
  const seq = useRef(0);
  const scope = useRef(0);
  const refetch = useCallback((clear = false, refresh = false) => {
    const mine = ++seq.current;
    if (clear) { ++scope.current; setData(null); }
    rpc.call("thread_story", { threadId, refresh }).then(
      (next) => {
        if (mine === seq.current) setData(next);
      },
      (cause) => {
        if (mine === seq.current) setData({ state: "error", message: errorText(cause), number: null });
      },
    );
  }, [rpc, threadId]);
  useEffect(() => {
    setData(null);
    refetch();
    return () => { ++seq.current; ++scope.current; };
  }, [refetch]);
  useRealtime(CHANGED, (payload) => {
    const p = (payload ?? {}) as { threadId?: string; storyId?: string };
    if (p.threadId === undefined && p.storyId === undefined) refetch(true);
    else if (p.threadId === threadId || (storyId !== null && p.storyId === storyId)) refetch();
  });
  const mine = seq.current;
  const currentScope = scope.current;
  // Child callbacks can outlive an open card (for example a failed optimistic
  // criterion update). They must not restore a story from an earlier scope.
  const setCurrentData = (next: ThreadStory) => {
    if (currentScope !== scope.current) return false;
    ++seq.current;
    setData(next);
    return true;
  };
  const updateCriteria = (story: StoryView) => {
    if (mine !== seq.current || currentScope !== scope.current) return;
    setData((current) => current?.state === "linked" && current.story.id === story.id && current.story.workspace === story.workspace
      ? { ...current, story } : current);
  };
  return { rpc, data, setData: setCurrentData, updateCriteria, refetch };
}

const SOURCE_LABEL: Record<LinkSource, string> = {
  manual: "Linked by hand",
  spawn: "Started from Slicemap",
  branch: "Linked by branch",
  title: "Linked by thread title",
};

function ThreadStoryRow({ threadId }: ExperimentalThreadHeaderRowProps) {
  const { rpc, data, setData, updateCriteria, refetch } = useThreadStory(threadId);
  const [open, setOpen] = useState<"card" | "picker" | null>(null);

  if (data === null || data.state === "off") return null;

  const chip = (content: ReactNode, label: string, target: "card" | "picker") => (
    <button
      type="button"
      aria-expanded={open === target}
      aria-label={label}
      onClick={() => setOpen(open === target ? null : target)}
      className="inline-flex min-w-0 max-w-full items-center gap-2 rounded-md border border-border bg-card px-2 py-0.5 text-left text-xs text-foreground hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      <Icon name={MARK} className="size-3.5 shrink-0" />
      {content}
    </button>
  );

  const unlink = () => {
    setOpen(null);
    rpc.call("unlink_story", { threadId }).then(() => refetch(), (cause) => {
      const detail = errorText(cause);
      if (data.state === "error") setData({ ...data, message: detail });
      else setData({ state: "error", number: data.state === "linked" ? data.story.number : null, message: detail });
    });
  };
  const pick = async (id: string, workspace: string) => {
    const next = await rpc.call("link_story", { threadId, story: id, workspace });
    if (setData(next)) setOpen(next.state === "linked" ? "card" : null);
  };
  let row: ReactNode;
  if (data.state === "linked") {
    const story = data.story;
    const done = story.criteria.filter((c) => c.done).length;
    row = (
      <>
        {chip(
          <>
            <Num>{story.number}</Num>
            <span className="min-w-0 truncate">{story.title}</span>
          </>,
          `Slicemap story ${story.number}: ${story.title}`,
          "card",
        )}
        <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
          <StatusDot status={story.status} done={story.done} />
          {story.status ?? "No status"}
        </span>
        {story.criteria.length > 0 ? (
          <Num className="shrink-0 text-muted-foreground">
            {done}/{story.criteria.length}
          </Num>
        ) : null}
      </>
    );
  } else if (data.state === "none") {
    row = chip(<span className="text-muted-foreground">No story · Link a story</span>, "Link a Slicemap story", "picker");
  } else {
    row = (
      <span className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Icon name={MARK} className="size-3.5 shrink-0" />
        <span className="truncate">
          {data.number ? `${data.number}: ` : ""}
          {data.message}
        </span>
        <Button variant="ghost" size="sm" className="h-6 px-2" onClick={() => refetch(false, true)}>
          Retry
        </Button>
        {data.recoveryProjects && (
          <>
            <Button variant="ghost" size="sm" className="h-6 px-2" onClick={() => setOpen(open === "picker" ? null : "picker")}>
              Change story
            </Button>
            <Button variant="ghost" size="sm" className="h-6 px-2" onClick={unlink}>Unlink</Button>
          </>
        )}
      </span>
    );
  }

  return (
    <div className="border-b border-border">
      <div className="flex min-h-8 items-center gap-2 px-3 py-1">{row}</div>
      {open === "card" && data.state === "linked" ? (
        <StoryCard
          key={JSON.stringify([threadId, data.story.workspace, data.story.id, data.story.url])}
          threadId={threadId}
          rpc={rpc}
          story={data.story}
          source={data.source}
          branch={data.branch}
          onChange={() => setOpen("picker")}
          onUnlink={unlink}
          onCriteria={updateCriteria}
          onClose={() => setOpen(null)}
        />
      ) : null}
      {open === "picker" && (data.state === "none" || data.state === "linked") ? (
        <StoryPicker
          rpc={rpc}
          workspace={data.state === "none" ? data.workspace : data.story.workspace}
          projectSlug={data.state === "none" ? data.projectSlug : (data.story.projectSlug ?? "")}
          onPick={pick}
          onClose={() => setOpen(null)}
        />
      ) : null}
      {open === "picker" && data.state === "error" && data.recoveryProjects && (
        <RecoveryStoryPicker rpc={rpc} projects={data.recoveryProjects} onPick={pick} onClose={() => setOpen(null)} />
      )}
    </div>
  );
}

function StoryCard({
  threadId,
  rpc,
  story,
  source,
  branch,
  onChange,
  onUnlink,
  onCriteria,
  onClose,
}: {
  threadId: string;
  rpc: Rpc;
  story: StoryView;
  source: LinkSource;
  branch: string | null;
  onChange: () => void;
  onUnlink: () => void;
  onCriteria: (story: StoryView) => void;
  onClose: () => void;
}) {
  const navigate = useBbNavigate();
  const [stageOpen, setStageOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const done = story.criteria.filter((c) => c.done).length;
  const stageDone = story.stage?.items.filter((c) => c.done).length ?? 0;

  const toggle = (id: string, value: boolean) => {
    const previous = story;
    onCriteria({ ...story, criteria: story.criteria.map((c) => (c.id === id ? { ...c, done: value } : c)) });
    setError(null);
    rpc.call("toggle_criterion", { workspace: story.workspace, storyId: story.id, criteriaId: id, done: value }).catch((cause) => {
      onCriteria(previous);
      setError(errorText(cause));
    });
  };

  return (
    <section
      aria-label={`Story ${story.number}`}
      onKeyDown={(event: KeyboardEvent) => {
        if (event.key === "Escape") onClose();
      }}
      className="mx-3 mb-3 grid gap-3 rounded-xl border border-border bg-card p-4 shadow-lg"
    >
      <header className="flex flex-wrap items-baseline gap-2">
        <Num className="text-muted-foreground">{story.number}</Num>
        <h3 className="text-sm font-semibold text-foreground">{story.title}</h3>
      </header>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <StatusDot status={story.status} done={story.done} />
          <b className="font-medium text-foreground">{story.status ?? "No status"}</b>
        </span>
        <span>
          Release <b className="font-medium text-foreground">{shortReleaseName(story.release) ?? "Backlog"}</b>
        </span>
        {story.epic ? (
          <span>
            Step <b className="font-medium text-foreground">{story.epic}</b>
          </span>
        ) : null}
        {story.estimate ? (
          <span>
            Estimate <Num className="font-medium text-foreground">{minutes(story.estimate.minutes)}</Num>
            {story.estimate.min !== null && story.estimate.max !== null ? (
              <Num>
                {" "}
                ({story.estimate.min}–{story.estimate.max})
              </Num>
            ) : null}
          </span>
        ) : null}
        {story.actualMinutes !== null ? (
          <span>
            Actual <Num className="font-medium text-foreground">{minutes(story.actualMinutes)}</Num>
          </span>
        ) : null}
      </div>

      {story.criteria.length > 0 ? (
        <div className="grid gap-2">
          <div className="flex justify-between text-xs font-semibold text-muted-foreground">
            <span>Acceptance criteria</span>
            <Num>
              {done}/{story.criteria.length}
            </Num>
          </div>
          <ul className="grid gap-1.5">
            {story.criteria.map((c) => (
              <li key={c.id}>
                <label className="flex cursor-pointer items-start gap-2 text-sm">
                  <Checkbox
                    className="mt-0.5"
                    checked={c.done}
                    onCheckedChange={(checked) => toggle(c.id, checked === true)}
                  />
                  <span className={cn(c.done && "text-muted-foreground line-through")}>{c.text}</span>
                </label>
              </li>
            ))}
          </ul>
          {error ? (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          ) : null}
        </div>
      ) : null}

      {story.stage && story.stage.items.length > 0 ? (
        <div className="grid gap-2">
          <button
            type="button"
            aria-expanded={stageOpen}
            onClick={() => setStageOpen(!stageOpen)}
            className="flex justify-between text-left text-xs font-semibold text-muted-foreground hover:text-foreground"
          >
            <span>
              {stageOpen ? "▾" : "▸"} Stage checklist · {story.stage.name}
            </span>
            <Num>
              {stageDone}/{story.stage.items.length}
            </Num>
          </button>
          {stageOpen ? (
            <ul className="grid gap-1.5 text-sm">
              {story.stage.items.map((c) => (
                <li key={c.id} className="flex items-start gap-2">
                  <span aria-hidden className="mt-0.5 text-muted-foreground">
                    {c.done ? "☑" : "☐"}
                  </span>
                  <span className={cn(c.done && "text-muted-foreground")}>{c.text}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {story.notes.length > 0 ? (
        <div className="grid gap-1">
          <span className="text-xs font-semibold text-muted-foreground">Notes</span>
          {story.notes.map((note) =>
            note.url ? (
              <button
                key={note.id}
                type="button"
                onClick={() => navigate.openUrl(note.url!)}
                className="truncate text-left text-sm text-foreground underline-offset-4 hover:underline"
              >
                {note.title}
              </button>
            ) : (
              <span key={note.id} className="truncate text-sm">
                {note.title}
              </span>
            ),
          )}
        </div>
      ) : null}

      <footer className="flex flex-wrap items-center gap-2">
        {story.url && <StoryNextButton rpc={rpc} threadId={threadId} storyUrl={story.url} />}
        {story.url ? (
          <Button size="sm" variant="outline" onClick={() => navigate.openUrl(story.url!)}>
            <Icon name="ExternalLink" />
            Open in Slicemap
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" onClick={onChange}>
          Change story
        </Button>
        <Button size="sm" variant="ghost" onClick={onUnlink}>
          Unlink
        </Button>
        <span className="ml-auto text-xs text-muted-foreground">
          {SOURCE_LABEL[source]}
          {source === "branch" && branch ? <Num> {branch}</Num> : null}
        </span>
      </footer>
    </section>
  );
}

function StoryNextButton({ rpc, threadId, storyUrl }: { rpc: Rpc; threadId: string; storyUrl: string }) {
  const [status, setStatus] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);
  const send = async () => {
    setStatus("sending");
    setError(null);
    try {
      await rpc.call("story_next", { threadId, storyUrl });
      setStatus("sent");
    } catch (cause) {
      setError(errorText(cause));
      setStatus("idle");
    }
  };
  return (
    <>
      <Button size="sm" onClick={send} disabled={status !== "idle"}>
        {status === "sending" ? "Отправляем…" : status === "sent" ? "Отправлено в тред" : "Что дальше?"}
      </Button>
      {error && <span role="alert" className="text-xs text-destructive">{error}</span>}
    </>
  );
}

interface PickerActions {
  rpc: Rpc;
  onPick: (storyId: string, workspace: string) => Promise<void>;
  onClose: () => void;
}

function RecoveryStoryPicker({ projects, ...actions }: PickerActions & { projects: SlicemapProject[] }) {
  const [choice, setChoice] = useState("");
  const keyOf = (p: SlicemapProject) => JSON.stringify([p.workspace, p.slug]);
  const selected = projects.length === 1 ? projects[0] : projects.find((p) => keyOf(p) === choice);
  return (
    <div className="grid gap-2">
      {projects.length > 1 && (
        <label className="mx-3 grid gap-1 text-xs">
          Project for the replacement story
          <select value={selected ? keyOf(selected) : ""} onChange={(event) => setChoice(event.target.value)} className="h-9 rounded-md border border-input bg-card px-2">
            <option value="">Choose a project…</option>
            {projects.map((p) => <option key={keyOf(p)} value={keyOf(p)}>{p.workspaceName} / {p.name} ({p.workspace}/{p.slug})</option>)}
          </select>
        </label>
      )}
      {projects.length === 0 && <p className="mx-3 mb-2 text-xs">No available projects. Check your connection in Slicemap settings and retry.</p>}
      {selected && <StoryPicker key={keyOf(selected)} {...actions} workspace={selected.workspace} projectSlug={selected.slug} />}
    </div>
  );
}

function StoryPicker({
  rpc,
  workspace,
  projectSlug,
  onPick,
  onClose,
}: PickerActions & { workspace: string; projectSlug: string }) {
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<{ stories: StoryRow[]; release: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (projectSlug === "") return;
    let alive = true;
    const timer = setTimeout(() => {
      rpc.call("search_stories", { workspace, projectSlug, query }).then(
        (next) => {
          if (!alive) return;
          setResult(next);
          setError(null);
        },
        (cause) => alive && setError(errorText(cause)),
      );
    }, query === "" ? 0 : 250);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [rpc, workspace, projectSlug, query]);

  return (
    <div
      className="mx-3 mb-3 grid gap-2 rounded-xl border border-border bg-card p-3 shadow-lg"
      onKeyDown={(event: KeyboardEvent) => {
        if (event.key === "Escape") onClose();
      }}
    >
      <Input
        autoFocus
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="Find by number or title, e.g. SM-240"
        aria-label="Find a story"
      />
      <p className="text-xs text-muted-foreground">
        {query.trim() === ""
          ? result?.release
            ? `Active release · ${result.release}`
            : "Stories of the project"
          : "Whole map, backlog included"}
      </p>
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : result === null ? (
        <p className="text-xs text-muted-foreground">Loading…</p>
      ) : result.stories.length === 0 ? (
        <p className="text-xs text-muted-foreground">Nothing found.</p>
      ) : (
        <ul className="grid max-h-72 gap-0.5 overflow-y-auto" aria-label="Stories">
          {result.stories.map((story) => (
            <li key={story.id}>
              <button
                type="button"
                onClick={() => onPick(story.id, workspace).catch((cause) => setError(errorText(cause)))}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-state-hover focus-visible:bg-state-hover focus-visible:outline-none"
              >
                <Num className="w-14 shrink-0 text-muted-foreground">{story.number}</Num>
                <span className="min-w-0 flex-1 truncate">{story.title}</span>
                <StatusDot status={story.status} done={story.done} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ── Slicemap page ──────────────────────────────────────────────────────────

function useProjects() {
  const rpc = useRpc<typeof rpcContract>();
  const [data, setData] = useState<{
    links: ProjectLink[];
    slicemapProjects: SlicemapProject[];
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const refetch = useCallback(() => {
    const mine = ++seq.current;
    // Hide the previous scope while its replacement is being resolved.
    setData(null);
    setError(null);
    rpc.call("projects", null).then(
      (next) => {
        if (mine !== seq.current) return;
        setData(next);
        setError(null);
      },
      (cause) => { if (mine === seq.current) setError(errorText(cause)); },
    );
  }, [rpc]);
  useEffect(() => { refetch(); return () => { ++seq.current; }; }, [refetch]);
  useRealtime(CHANGED, (payload) => {
    const p = (payload ?? {}) as { threadId?: string; storyId?: string };
    if (p.threadId === undefined && p.storyId === undefined) refetch();
  });
  return { rpc, data, error, refetch };
}

/** Projects available to this connection, unavailable mappings, and the rest. */
function splitLinks(links: ProjectLink[]) {
  const reachable = (l: ProjectLink) => l.workspace !== null;
  return {
    linked: links.filter((l) => l.slug !== null && reachable(l)),
    elsewhere: links.filter((l) => l.slug !== null && !reachable(l)),
    unlinked: links.filter((l) => l.slug === null),
  };
}

function decodeSubPath(subPath: string): string {
  const first = subPath.split("/")[0] ?? "";
  try {
    return decodeURIComponent(first);
  } catch {
    return "";
  }
}

function ProjectsSidebar({ subPath }: PluginNavPanelProps) {
  const { data, error, refetch } = useProjects();
  const navigate = useBbNavigate();
  const selected = decodeSubPath(subPath);
  if (error) return <div className="grid gap-2 p-3"><p role="alert" className="text-xs text-destructive">{error}</p><Button variant="outline" size="sm" onClick={refetch}>Retry</Button></div>;
  if (data === null) return <p className="p-3 text-xs text-muted-foreground">Loading…</p>;
  const { linked, elsewhere, unlinked } = splitLinks(data.links);
  const showWorkspaces = new Set(data.slicemapProjects.map((p) => p.workspace)).size > 1;
  const item = (link: ProjectLink) => (
    <li key={link.bbProjectId}>
      <button
        type="button"
        aria-current={link.bbProjectId === selected ? "page" : undefined}
        onClick={() => navigate.toPluginPanel(PANEL_PATH, { subPath: link.bbProjectId })}
        className={cn(
          "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-state-hover",
          link.bbProjectId === selected && "bg-state-active font-medium",
          link.slug === null && "text-muted-foreground",
        )}
      >
        <span className="min-w-0 flex-1 truncate">{link.bbProjectName}</span>
        {link.slug && link.slug !== link.bbProjectName ? (
          <span className="truncate text-xs text-muted-foreground">{link.slug}</span>
        ) : null}
        {link.workspaceName && showWorkspaces ? (
          <span className="max-w-24 truncate text-xs text-muted-foreground">{link.workspaceName}</span>
        ) : null}
      </button>
    </li>
  );
  return (
    <nav aria-label="bb projects" className="grid gap-3 p-2">
      <div className="grid gap-1">
        <p className="px-2 text-xs text-muted-foreground">Linked to Slicemap</p>
        {linked.length === 0 ? (
          <p className="px-2 text-xs text-muted-foreground">None yet.</p>
        ) : (
          <ul className="grid gap-0.5">{linked.map(item)}</ul>
        )}
      </div>
      {elsewhere.length > 0 ? (
        <div className="grid gap-1">
          <p className="px-2 text-xs text-muted-foreground" title="Choose an available workspace and project for these bb projects">
            Workspace unavailable
          </p>
          <ul className="grid gap-0.5">{elsewhere.map(item)}</ul>
        </div>
      ) : null}
      {unlinked.length > 0 ? (
        <div className="grid gap-1">
          <p className="px-2 text-xs text-muted-foreground">Not linked</p>
          <ul className="grid gap-0.5">{unlinked.map(item)}</ul>
        </div>
      ) : null}
    </nav>
  );
}

function Frame({ children }: { children: ReactNode }) {
  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto box-border grid w-full max-w-4xl gap-4 px-4 pb-6 pt-3 md:px-5 md:pt-4">{children}</div>
    </div>
  );
}

function Notice({ children, tone }: { children: ReactNode; tone?: "error" }) {
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      className={cn(
        "rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm",
        tone === "error" ? "text-destructive" : "text-muted-foreground",
      )}
    >
      {children}
    </div>
  );
}

function SlicemapPage({ subPath }: PluginNavPanelProps) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const { data: projects, error: projectsError, refetch: refetchProjects } = useProjects();
  const [status, setStatus] = useState<{
    configured: boolean;
    appUrl: string;
    workspaces: Array<{ slug: string; name: string }>;
    errors: string[];
  } | null>(null);
  const selected = decodeSubPath(subPath);
  const statusSequence = useRef(0);

  const loadStatus = useCallback(() => {
    const mine = ++statusSequence.current;
    setStatus(null);
    rpc.call("status", null).then((next) => { if (mine === statusSequence.current) setStatus(next); }, (cause) => {
      if (mine === statusSequence.current) setStatus({ configured: true, appUrl: "", workspaces: [], errors: [errorText(cause)] });
    },
    );
  }, [rpc]);
  useEffect(() => { loadStatus(); return () => { ++statusSequence.current; }; }, [loadStatus]);
  useRealtime(CHANGED, (payload) => {
    const p = (payload ?? {}) as { threadId?: string; storyId?: string };
    if (p.threadId === undefined && p.storyId === undefined) loadStatus();
  });
  const retry = () => { loadStatus(); refetchProjects(); };

  // No project in the address: open the first linked one.
  useEffect(() => {
    if (selected !== "" || projects === null) return;
    const { linked } = splitLinks(projects.links);
    const first = linked[0] ?? projects.links[0];
    if (first) navigate.toPluginPanel(PANEL_PATH, { subPath: first.bbProjectId, replace: true });
  }, [selected, projects, navigate]);

  if (status === null || projects === null) {
    return (
      <Frame>
        {projectsError ? <><Notice tone="error">{projectsError}</Notice><div><Button variant="outline" onClick={retry}>Retry</Button></div></> : <Notice>Loading…</Notice>}
      </Frame>
    );
  }
  if (!status.configured) {
    return (
      <Frame>
        <Notice>
          Open Settings → Plugins → Slicemap and choose Connect Slicemap. Select the workspaces in your browser.
        </Notice>
      </Frame>
    );
  }
  if (status.workspaces.length === 0) {
    return (
      <Frame>
        <Notice tone="error">{status.errors.join(" ") || "No workspace answered."}</Notice>
        <div><Button variant="outline" onClick={retry}>Retry</Button></div>
      </Frame>
    );
  }
  const link = projects.links.find((l) => l.bbProjectId === selected);
  const keyErrors =
    status.errors.length > 0 ? (
      <div className="grid gap-2"><p role="alert" className="text-xs text-destructive">{status.errors.join(" ")}</p><div><Button variant="outline" size="sm" onClick={retry}>Retry</Button></div></div>
    ) : null;
  if (!link) {
    return (
      <Frame>
        {keyErrors}
        {projects.links.length === 0 ? <Notice>No bb projects yet.</Notice> : null}
      </Frame>
    );
  }
  return (
    <ProjectBoard
      key={JSON.stringify([link.bbProjectId, link.workspace, link.slug])}
      link={link}
      slicemapProjects={projects.slicemapProjects}
      onLinkChanged={refetchProjects}
      banner={keyErrors}
    />
  );
}

function ProjectChooser({
  link,
  slicemapProjects,
  onDone,
}: {
  link: ProjectLink;
  slicemapProjects: SlicemapProject[];
  onDone: () => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const SEP = "\u0000";
  const [value, setValue] = useState(link.slug && link.workspace ? `${link.workspace}${SEP}${link.slug}` : "");
  const [error, setError] = useState<string | null>(null);
  const save = (choice: string | null) => {
    const [workspace, slug] = choice ? choice.split(SEP) : [];
    rpc
      .call("set_project_link", {
        bbProjectId: link.bbProjectId,
        link: workspace && slug ? { workspace, slug } : null,
      })
      .then(onDone, (cause) => setError(errorText(cause)));
  };
  const byWorkspace = new Map<string, SlicemapProject[]>();
  for (const p of slicemapProjects) byWorkspace.set(p.workspaceName, [...(byWorkspace.get(p.workspaceName) ?? []), p]);
  return (
    <div className="grid gap-2 rounded-xl border border-border bg-card p-4">
      <label htmlFor="slicemap-project" className="text-sm font-medium">
        Slicemap project for {link.bbProjectName}
      </label>
      {link.fileError && <p role="status" className="text-sm text-foreground">{link.fileError}</p>}
      <div className="flex flex-wrap gap-2">
        <select
          id="slicemap-project"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          className="h-9 min-w-56 rounded-md border border-input bg-transparent px-2 text-sm"
        >
          <option value="">Choose a project…</option>
          {[...byWorkspace.entries()].map(([workspaceName, projects]) => (
            <optgroup key={workspaceName} label={workspaceName}>
              {projects.map((p) => (
                <option key={`${p.workspace}/${p.slug}`} value={`${p.workspace}${SEP}${p.slug}`}>
                  {p.name} ({p.slug})
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        <Button size="sm" className="h-9" disabled={value === ""} onClick={() => save(value)}>
          Link
        </Button>
        {link.source === "manual" ? (
          <Button size="sm" variant="ghost" className="h-9" onClick={() => save(null)}>
            Use .slicemap.json
          </Button>
        ) : null}
      </div>
      {!link.fileError && (
        <p className="text-xs text-muted-foreground">
          A repository with a .slicemap.json file links automatically. Ask your Slicemap agent to set up the project if you need one.
        </p>
      )}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function ProjectBoard({
  link,
  slicemapProjects,
  onLinkChanged,
  banner,
}: {
  link: ProjectLink;
  slicemapProjects: SlicemapProject[];
  onLinkChanged: () => void;
  banner?: ReactNode;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [release, setRelease] = useState<string | null>(null);
  const [board, setBoard] = useState<Board | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [starting, setStarting] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const sequence = useRef(0);
  const lifetime = useRef(0);
  useEffect(() => () => { ++lifetime.current; }, []);

  const load = useCallback(
    (refresh = false) => {
      if (link.slug === null) return;
      const mine = ++sequence.current;
      setBoard(null);
      setError(null);
      setLoading(true);
      rpc.call("board", { bbProjectId: link.bbProjectId, release, refresh }).then(
        (next) => {
          if (mine !== sequence.current) return;
          if (next.workspace !== link.workspace || next.projectSlug !== link.slug) {
            setLoading(false);
            onLinkChanged();
            return;
          }
          setBoard(next);
          setError(null);
          setLoading(false);
        },
        (cause) => {
          if (mine !== sequence.current) return;
          setBoard(null);
          setError(errorText(cause));
          setLoading(false);
        },
      );
    },
    [rpc, link.bbProjectId, link.workspace, link.slug, release, onLinkChanged],
  );
  useEffect(() => { load(); return () => { ++sequence.current; }; }, [load]);
  useRealtime(CHANGED, (payload) => {
    const p = (payload ?? {}) as { threadId?: string; storyId?: string };
    if (p.threadId !== undefined || p.storyId !== undefined) load();
  });

  const groups = useMemo(() => {
    if (board === null) return [];
    const order = [...board.statuses];
    for (const s of board.stories) if (s.status && !order.includes(s.status)) order.push(s.status);
    const result = order
      .map((name) => ({ name, stories: board.stories.filter((s) => s.status === name) }))
      .filter((g) => g.stories.length > 0);
    const none = board.stories.filter((s) => s.status === null);
    if (none.length > 0) result.push({ name: "No status", stories: none });
    return result;
  }, [board]);

  const start = (story: StoryRow) => {
    const mine = lifetime.current;
    setStarting(story.id);
    rpc.call("start_thread", { bbProjectId: link.bbProjectId, storyId: story.id }).then(
      ({ threadId }) => {
        if (mine !== lifetime.current) return;
        setStarting(null);
        navigate.toThread(threadId);
      },
      (cause) => {
        if (mine !== lifetime.current) return;
        setStarting(null);
        setError(errorText(cause));
      },
    );
  };

  if (link.slug === null || link.workspace === null || choosing) {
    return (
      <Frame>
        <ProjectChooser
          link={link}
          slicemapProjects={slicemapProjects}
          onDone={() => {
            setChoosing(false);
            onLinkChanged();
          }}
        />
      </Frame>
    );
  }

  const releaseLabel = (name: string, active: boolean) =>
    name === BACKLOG ? "Backlog" : `${name}${active ? " (active)" : ""}`;

  return (
    <Frame>
      {banner}
      <div className="flex flex-wrap items-end gap-3">
        <label className="grid gap-1 text-xs text-muted-foreground" htmlFor="slicemap-release">
          Release
          <select
            id="slicemap-release"
            value={board?.release ?? ""}
            onChange={(event) => setRelease(event.target.value)}
            className="h-9 min-w-64 rounded-md border border-input bg-transparent px-2 text-sm text-foreground"
          >
            {(board?.releases ?? []).map((r) => (
              <option key={r.name} value={r.name}>
                {releaseLabel(r.name, r.active)}
              </option>
            ))}
          </select>
        </label>
        <div className="ml-auto flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>
            <Num>{link.slug}</Num>
            {link.workspaceName ? ` in ${link.workspaceName}` : ""} ·{" "}
            {link.source === "file" ? "from .slicemap.json" : "chosen by hand"}
          </span>
          <Button size="sm" variant="ghost" onClick={() => setChoosing(true)}>
            Change
          </Button>
          <Button size="sm" variant="ghost" disabled={loading} onClick={() => load(true)}>
            {loading ? "Refreshing…" : "Refresh"}
          </Button>
          {board?.projectUrl ? (
            <Button size="sm" variant="outline" onClick={() => navigate.openUrl(board.projectUrl!)}>
              <Icon name="ExternalLink" />
              Open in Slicemap
            </Button>
          ) : null}
        </div>
      </div>

      {error ? <Notice tone="error">{error}</Notice> : null}
      {board === null ? (
        error ? null : <Notice>Loading the map…</Notice>
      ) : (
        <>
          {board.next ? (
            <div className="grid gap-2 rounded-xl border border-border bg-card px-4 py-3">
              <div className="flex justify-between text-xs font-semibold text-muted-foreground">
                <span>Next up</span>
                <span className="font-normal">first open story of the active release</span>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <Num className="text-muted-foreground">{board.next.story.number}</Num>
                <b className="min-w-48 flex-1 text-sm font-medium">{board.next.story.title}</b>
                <Num className="text-muted-foreground">
                  {board.next.criteriaTotal > 0 ? `${board.next.criteriaDone}/${board.next.criteriaTotal} · ` : ""}
                  {minutes(board.next.story.estimateMinutes)}
                </Num>
                <StartButton
                  story={board.next.story}
                  starting={starting}
                  threads={board.threads[board.next.story.id] ?? []}
                  onStart={start}
                  onOpen={(id) => navigate.toThread(id)}
                />
              </div>
            </div>
          ) : null}

          {groups.length === 0 ? (
            <Notice>No stories in this release.</Notice>
          ) : (
            groups.map((group) => (
              <section key={group.name} className="grid gap-0.5" aria-label={group.name}>
                <h4 className="mb-1 mt-1 flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
                  <StatusDot status={group.name === "No status" ? null : group.name} done={group.stories.every((s) => s.done)} />
                  {group.name} · {group.stories.length}
                </h4>
                {group.stories.map((story) => (
                  <div
                    key={story.id}
                    className="grid grid-cols-[4rem_1fr_auto] items-center gap-3 rounded-md px-2 py-1.5 text-sm hover:bg-state-hover md:grid-cols-[4rem_1fr_auto_auto]"
                  >
                    <Num className="text-muted-foreground">{story.number}</Num>
                    <div className="min-w-0">
                      <div className={cn("truncate", story.done && "text-muted-foreground")}>{story.title}</div>
                      {story.epic ? <div className="truncate text-xs text-muted-foreground">{story.epic}</div> : null}
                    </div>
                    <Num className="hidden text-muted-foreground md:inline">{minutes(story.estimateMinutes)}</Num>
                    <StartButton
                      story={story}
                      starting={starting}
                      threads={board.threads[story.id] ?? []}
                      onStart={start}
                      onOpen={(id) => navigate.toThread(id)}
                    />
                  </div>
                ))}
              </section>
            ))
          )}
        </>
      )}
    </Frame>
  );
}

function StartButton({
  story,
  starting,
  threads,
  onStart,
  onOpen,
}: {
  story: StoryRow;
  starting: string | null;
  threads: Array<{ threadId: string; title: string | null; status: string }>;
  onStart: (story: StoryRow) => void;
  onOpen: (threadId: string) => void;
}) {
  const running = threads.filter((t) => t.status === "active" || t.status === "running").length;
  return (
    <div className="flex items-center justify-end gap-2">
      {threads.length > 0 ? (
        <button
          type="button"
          onClick={() => onOpen(threads[0]!.threadId)}
          title={threads.map((t) => t.title ?? t.threadId).join("\n")}
          className={cn(
            "hidden whitespace-nowrap text-xs underline-offset-4 hover:underline sm:inline",
            running > 0 ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground",
          )}
        >
          {threads.length} thread{threads.length > 1 ? "s" : ""}
          {running > 0 ? " · running" : ""}
        </button>
      ) : null}
      <Button
        size="sm"
        variant="outline"
        disabled={starting !== null}
        onClick={() => onStart(story)}
        aria-label={`Start a thread for ${story.number}`}
      >
        {starting === story.id ? "Starting…" : "Start thread"}
      </Button>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_codeFenceRenderer({
    id: "slicemap-decision", languages: ["slicemap-decision"], component: SlicemapDecision,
  });
  app.slots.settingsSection({ id: "connection", component: ConnectionSettings });
  app.slots.experimental_threadHeaderRow({
    id: "story",
    order: 10,
    component: ThreadStoryRow,
  });
  app.slots.navPanel({
    id: "map",
    title: "Slicemap",
    icon: MARK,
    path: PANEL_PATH,
    component: SlicemapPage,
    experimental_sidebar: ProjectsSidebar,
  });
});
