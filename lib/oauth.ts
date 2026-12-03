import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { PrivateStore } from "./private-store.ts";
import { unwrapToolResult } from "./refs.ts";

export const DEFAULT_APP_URL = "https://app.slicemap.dev";
export const CALLBACK_PATH = "/oauth/callback";
const ATTEMPT_MS = 10 * 60_000;
const tokenPair = z.object({
  access_token: z.string().regex(/^sm_oat_[A-Za-z0-9_-]+$/),
  refresh_token: z.string().regex(/^sm_ort_[A-Za-z0-9_-]+$/),
  token_type: z.string().refine((value) => value.toLowerCase() === "bearer"),
  expires_in: z.number().int().positive().max(86400),
  scope: z.string().refine((value) => value.split(/\s+/).includes("mcp")),
});
const clientSchema = z.object({
  base: z.string(), redirectUri: z.string(), clientId: z.string().min(1),
});
const registrationSchema = clientSchema.extend({
  accountNameRequested: z.boolean().default(false),
});
const sessionSchema = clientSchema.extend({
  id: z.string().min(1), accessToken: z.string().min(1), refreshToken: z.string().min(1), expiresAt: z.number(),
  accountName: z.string().nullable().optional(),
});
const savedSchema = z.object({
  version: z.literal(1),
  rotationPending: z.boolean().default(false),
  registration: registrationSchema.nullable(),
  session: sessionSchema.nullable(),
  // Keep failed revocations private so a later disconnect can retry them.
  revocations: z.array(sessionSchema).max(32),
});
type Saved = z.infer<typeof savedSchema>;
type Session = z.infer<typeof sessionSchema>;
type Attempt = z.infer<typeof registrationSchema> & { state: string; verifier: string; expiresAt: number };
export interface OAuthWorkspace { slug: string; name: string; projects: Array<{ slug: string; name: string }> }

export class SlicemapError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/** HTTPS for real servers; plain HTTP only for loopback fixtures/self hosting. */
export function serverUrl(value: string): string {
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new SlicemapError("invalid_server", "Enter a valid Slicemap server address."); }
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname))) ||
      url.username || url.password || url.search || url.hash) {
    throw new SlicemapError("invalid_server", "Use HTTPS, or HTTP on localhost for a local Slicemap server.");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export function callbackUrl(loopbackBaseUrl: string, pluginId: string): string {
  const base = new URL(loopbackBaseUrl);
  if (base.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(base.hostname) || base.username || base.password) {
    throw new SlicemapError("invalid_callback", "bb must provide a local HTTP callback address.");
  }
  return `${base.origin}/api/v1/plugins/${encodeURIComponent(pluginId)}/http${CALLBACK_PATH}`;
}

export function parseWorkspaceOverview(value: unknown): { workspaces: OAuthWorkspace[]; multiple: boolean } {
  const project = z.object({ slug: z.string().min(1), name: z.string().min(1) });
  const workspace = z.object({ slug: z.string().min(1), name: z.string().min(1), projects: z.array(project) });
  const many = z.object({ workspaces: z.array(workspace) }).safeParse(value);
  const one = z.object({ workspace: z.object({ slug: z.string().min(1), name: z.string().min(1) }), projects: z.array(project) }).safeParse(value);
  const all = many.success ? many.data.workspaces : one.success ? [{ ...one.data.workspace, projects: one.data.projects }] : null;
  if (all === null || new Set(all.map((w) => w.slug)).size !== all.length) {
    throw new SlicemapError("bad_response", "Slicemap did not return workspace names and projects.");
  }
  // The aggregate envelope identifies the grant's original scope. Membership
  // loss can shrink its list to one workspace without making the grant single.
  return { workspaces: all, multiple: many.success };
}

export function parseWorkspaces(value: unknown): OAuthWorkspace[] {
  return parseWorkspaceOverview(value).workspaces;
}

export async function createOAuthClient(options: {
  store: PrivateStore;
  baseUrl: () => string;
  redirectUri: () => string;
  changed: () => void;
  fetch?: typeof fetch;
  now?: () => number;
}) {
  const request = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const controller = new AbortController();
  let saved: Saved = { version: 1, rotationPending: false, registration: null, session: null, revocations: [] };
  let pending: Attempt | null = null;
  let error: string | null = null;
  let invalidSessionId: string | null = null;
  const storeLock = <T>(job: () => Promise<T>) => options.store.exclusive ? options.store.exclusive(job) : job();
  async function writeSaved(value: Saved) {
    try { await options.store.write(value); }
    catch { throw new SlicemapError("credential_store_unavailable", "Slicemap credentials could not be saved safely. Check local storage before connecting again."); }
  }
  async function synchronize() {
    const raw = await options.store.read();
    const parsed = raw === undefined ? null : savedSchema.safeParse(raw);
    if (parsed !== null && !parsed.success) throw new SlicemapError("invalid_credentials", "The private Slicemap credential file is invalid. Restore it before reconnecting.");
    saved = parsed?.success ? parsed.data : { version: 1, rotationPending: false, registration: null, session: null, revocations: [] };
    if (saved.rotationPending || (invalidSessionId !== null && saved.session?.id === invalidSessionId)) {
      // Another plugin generation or the previous process may have spent this
      // token. Never replay it after a lost response, disk failure or restart.
      saved = { ...saved, rotationPending: false, session: null,
        revocations: [...saved.revocations, ...(saved.session ? [saved.session] : [])] };
      error = "Access renewal was interrupted. Connect Slicemap again.";
      await writeSaved(saved);
    }
  }
  await storeLock(synchronize);
  let tail: Promise<unknown> = Promise.resolve();
  // All token mutations share one queue. In particular, parallel calls can
  // never spend the same rotating refresh token twice.
  function exclusive<T>(job: () => Promise<T>): Promise<T> {
    const result = tail.then(() => storeLock(async () => {
      if (controller.signal.aborted) throw new SlicemapError("disposed", "Slicemap is reloading. Try again.");
      await synchronize();
      return job();
    }));
    tail = result.catch(() => {});
    return result;
  }
  async function persist(next: Saved) {
    await writeSaved(next);
    saved = next;
    options.changed();
  }
  async function http(url: string, init?: RequestInit): Promise<Response> {
    try {
      return await request(url, { ...init, redirect: "error", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]) });
    } catch {
      throw new SlicemapError("unreachable", "Slicemap did not answer. Check the server and try again.");
    }
  }
  async function json(response: Response): Promise<unknown> {
    try { return await response.json(); } catch { throw new SlicemapError("bad_response", "Slicemap sent an unreadable response."); }
  }
  async function form(base: string, endpoint: string, fields: Record<string, string>) {
    return http(`${base}/api/oauth/${endpoint}`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields),
    });
  }
  async function tokens(base: string, fields: Record<string, string>) {
    const response = await form(base, "token", fields);
    if (!response.ok) throw new SlicemapError("authorization_failed", "Slicemap rejected the sign-in. Connect Slicemap again.");
    const body = await json(response);
    const parsed = tokenPair.safeParse(body);
    if (!parsed.success) throw new SlicemapError("bad_token_response", "Slicemap sent an invalid token response. Connect again.");
    const pair = { accessToken: parsed.data.access_token, refreshToken: parsed.data.refresh_token, expiresAt: now() + parsed.data.expires_in * 1000 };
    if (fields.grant_type === "authorization_code") {
      const name = (body as { slicemap_account_name?: unknown }).slicemap_account_name;
      // Only a new authorization can establish the account identity. An absent
      // name clears it; refresh responses never replace the saved name.
      return { ...pair, accountName: typeof name === "string" ? name.trim() || null : null };
    }
    return pair;
  }
  async function revoke(session: Session) {
    const response = await form(session.base, "revoke", { token: session.refreshToken, token_type_hint: "refresh_token", client_id: session.clientId });
    if (!response.ok) throw new SlicemapError("revocation_failed", "Slicemap did not confirm disconnect. Retry Disconnect.");
  }
  async function clearSession(reason: string) {
    error = reason;
    invalidSessionId = saved.session?.id ?? invalidSessionId;
    // Fail closed in memory even if the disk is full or becomes unwritable.
    // In particular, never reuse a refresh token after an uncertain rotation.
    saved = { ...saved, rotationPending: false, session: null,
      revocations: [...saved.revocations, ...(saved.session ? [saved.session] : [])] };
    options.changed();
    await writeSaved(saved);
  }
  async function access(used?: Session): Promise<Session> {
    return exclusive(async () => {
      const session = saved.session;
      if (!session || session.base !== options.baseUrl()) throw new SlicemapError("not_connected", "Connect Slicemap in the plugin settings.");
      if (used && used.id !== session.id) throw new SlicemapError("connection_changed", "The Slicemap connection changed. Retry the command.");
      if (used !== undefined ? session.accessToken !== used.accessToken : session.expiresAt > now() + 60_000) return session;
      try {
        // Durably mark an in-flight rotation before contacting the issuer.
        // A restart after a lost response must not reuse the previous token.
        await writeSaved({ ...saved, rotationPending: true });
        const pair = await tokens(session.base, { grant_type: "refresh_token", refresh_token: session.refreshToken, client_id: session.clientId, resource: `${session.base}/api/mcp` });
        const next = { ...session, ...pair };
        await persist({ ...saved, session: next });
        return next;
      } catch {
        // A lost response may have already rotated the token. Never retry that
        // refresh token: its reuse would revoke the whole token family.
        await clearSession("Access could not be renewed safely. Connect Slicemap again.");
        throw new SlicemapError("reconnect_required", error!);
      }
    });
  }
  async function door(session: Session, tool: string, params: Record<string, unknown>) {
    return http(`${session.base}/api/agent/rpc`, { method: "POST", headers: { authorization: `Bearer ${session.accessToken}`, "content-type": "application/json" }, body: JSON.stringify({ tool, params }) });
  }
  async function rpc(tool: string, params: Record<string, unknown> = {}) {
    let session = await access();
    let response = await door(session, tool, params);
    if (response.status === 401) {
      session = await access(session);
      response = await door(session, tool, params);
      if (response.status === 401) {
        await exclusive(async () => {
          if (saved.session?.accessToken === session.accessToken) await clearSession("Slicemap access was revoked. Connect again.");
        });
        throw new SlicemapError("reconnect_required", "Slicemap access was revoked. Connect again.");
      }
    }
    const body = z.object({ result: z.unknown().optional(), error: z.object({ code: z.string(), message: z.string().optional() }).optional() }).safeParse(await json(response));
    if (!response.ok || !body.success || body.data.error) {
      const code = body.success ? body.data.error?.code : null;
      // Do not echo server error text: it can contain credentials or markup.
      const safe = code === "workspace_required" ? "Choose a workspace for this command." :
        response.status === 403 ? "Your account no longer has access to this workspace." : "Slicemap could not complete this command.";
      throw new SlicemapError(code ?? `http_${response.status}`, safe);
    }
    if (!("result" in body.data)) throw new SlicemapError("bad_response", "Slicemap sent an answer the plugin cannot read.");
    return unwrapToolResult(body.data.result);
  }
  function status() {
    if (pending && pending.expiresAt <= now()) { pending = null; error = "Sign-in expired. Connect Slicemap again."; }
    const connected = saved.session !== null && saved.session.base === options.baseUrl();
    return { connected, accountName: connected ? saved.session?.accountName ?? null : null,
      canDisconnect: saved.session !== null || saved.revocations.length > 0, pending: pending !== null, error };
  }
  return {
    status,
    rpc,
    async begin() {
      return exclusive(async () => {
        const base = serverUrl(options.baseUrl());
        if (saved.revocations.length >= 30) throw new SlicemapError("disconnect_required", "Use Disconnect to remove earlier grants before connecting again.");
        const redirectUri = options.redirectUri();
        pending = null;
        error = null;
        options.changed();
        const metadataResponse = await http(`${base}/.well-known/oauth-authorization-server`);
        const metadata = z.object({
          issuer: z.literal(base), authorization_endpoint: z.literal(`${base}/oauth/authorize`),
          token_endpoint: z.literal(`${base}/api/oauth/token`), registration_endpoint: z.literal(`${base}/api/oauth/register`),
          revocation_endpoint: z.literal(`${base}/api/oauth/revoke`),
          code_challenge_methods_supported: z.array(z.string()).refine((v) => v.includes("S256")),
          token_endpoint_auth_methods_supported: z.array(z.string()).refine((v) => v.includes("none")),
        }).safeParse(await json(metadataResponse));
        if (!metadataResponse.ok || !metadata.success) throw new SlicemapError("invalid_metadata", "This server does not support the agreed Slicemap browser sign-in contract.");
        let registration = saved.registration;
        if (!registration || registration.base !== base || registration.redirectUri !== redirectUri || !registration.accountNameRequested) {
          const response = await http(metadata.data.registration_endpoint, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ redirect_uris: [redirectUri], client_name: "bb · Slicemap plugin", token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], slicemap_account_name: true }),
          });
          if (!response.ok) throw new SlicemapError("registration_failed", "Slicemap refused to register bb's local callback.");
          const parsed = z.object({ client_id: z.string().min(1) }).safeParse(await json(response));
          if (!parsed.success) throw new SlicemapError("bad_response", "Slicemap did not return a client identifier.");
          registration = { base, redirectUri, clientId: parsed.data.client_id, accountNameRequested: true };
          await persist({ ...saved, registration });
        }
        const verifier = randomBytes(32).toString("base64url");
        pending = { ...registration, state: randomBytes(32).toString("base64url"), verifier, expiresAt: now() + ATTEMPT_MS };
        const authorize = new URL(metadata.data.authorization_endpoint);
        authorize.search = new URLSearchParams({ response_type: "code", client_id: registration.clientId, redirect_uri: redirectUri,
          code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", state: pending.state, resource: `${base}/api/mcp`, scope: "mcp" }).toString();
        options.changed();
        return { authorizeUrl: authorize.href };
      });
    },
    async callback(query: URLSearchParams): Promise<{ ok: boolean; message: string }> {
      return exclusive(async () => {
        const attempt = pending;
        const states = query.getAll("state");
        const state = states[0];
        if (!attempt || attempt.expiresAt <= now() || states.length !== 1 || !state ||
            Buffer.byteLength(state) !== Buffer.byteLength(attempt.state) || !timingSafeEqual(Buffer.from(state), Buffer.from(attempt.state))) {
          return { ok: false, message: "This sign-in request is invalid or expired. Return to bb and connect again." };
        }
        pending = null; // Consume before exchange; never retry an OAuth code.
        if (query.has("error")) {
          error = "Sign-in was cancelled or refused. Your previous connection was kept.";
          options.changed();
          return { ok: false, message: error };
        }
        const codes = query.getAll("code");
        if (codes.length !== 1 || !codes[0] || codes[0].length > 4096) {
          error = "Slicemap did not return a valid sign-in code.";
          options.changed();
          return { ok: false, message: error };
        }
        try {
          const pair = await tokens(attempt.base, { grant_type: "authorization_code", code: codes[0], code_verifier: attempt.verifier,
            redirect_uri: attempt.redirectUri, client_id: attempt.clientId, resource: `${attempt.base}/api/mcp` });
          const next = { id: randomBytes(16).toString("hex"), base: attempt.base, redirectUri: attempt.redirectUri, clientId: attempt.clientId, ...pair };
          const previous = saved.session;
          // Persist new rotating credentials before exposing the new connection.
          await persist({ ...saved, session: next, revocations: previous ? [...saved.revocations, previous] : saved.revocations });
          error = null;
          if (previous) {
            try {
              await revoke(previous);
              await persist({ ...saved, revocations: saved.revocations.filter((s) => s !== previous) });
            } catch { error = "Connected. The previous grant could not be removed; use Disconnect to retry, or remove it in Slicemap → Profile → Connected apps."; }
          }
          options.changed();
          return { ok: true, message: "Slicemap is connected. Return to bb; you can close this tab." };
        } catch {
          error = "Sign-in could not be completed. Return to bb and connect again.";
          options.changed();
          return { ok: false, message: error };
        }
      });
    },
    async cancel() {
      return exclusive(async () => { pending = null; error = null; options.changed(); });
    },
    async updatePreferences(base: string, save: () => Promise<void>) {
      return exclusive(async () => {
        if (base !== options.baseUrl()) {
          if (saved.session) throw new SlicemapError("connected", "Disconnect before changing the Slicemap server.");
          pending = null;
        }
        await save();
        options.changed();
      });
    },
    async disconnect() {
      return exclusive(async () => {
        pending = null;
        const sessions = [...saved.revocations, ...(saved.session ? [saved.session] : [])];
        for (const session of sessions) await revoke(session);
        error = null;
        await persist({ ...saved, session: null, revocations: [] });
      });
    },
    async dispose() { pending = null; controller.abort(); await tail; },
  };
}
