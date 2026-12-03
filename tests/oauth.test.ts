import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { callbackUrl, createOAuthClient, parseWorkspaces, serverUrl } from "../lib/oauth.ts";
import { oauthFixture } from "./fixtures/oauth-server.ts";
import { privateStore } from "../lib/private-store.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function setup(t: TestContext) {
  const fixture = await oauthFixture();
  t.after(() => fixture.close());
  let saved: unknown;
  let clock = Date.now();
  const client = await createOAuthClient({
    baseUrl: () => fixture.base,
    redirectUri: () => "http://127.0.0.1:38886/api/v1/plugins/slicemap/http/oauth/callback",
    store: { read: async () => saved, write: async (value) => { saved = structuredClone(value); } },
    changed() {}, now: () => clock,
  });
  t.after(() => client.dispose());
  async function connect(options?: { deny?: boolean; workspaces?: string[] }) {
    const begun = await client.begin();
    const callback = await fixture.authorize(begun.authorizeUrl, options);
    return client.callback(callback.searchParams);
  }
  return { fixture, client, connect, saved: () => saved as Record<string, unknown>, advance: (ms: number) => { clock += ms; } };
}

test("server and callback addresses reject remote HTTP, userinfo, fragments and non-loopback callbacks", () => {
  assert.equal(serverUrl("https://app.slicemap.dev/"), "https://app.slicemap.dev");
  assert.equal(serverUrl("http://localhost:3000"), "http://localhost:3000");
  for (const value of ["http://remote.invalid", "https://name:password@app.slicemap.dev", "https://app.slicemap.dev/#secret", "javascript:alert(1)"]) assert.throws(() => serverUrl(value));
  assert.equal(callbackUrl("http://127.0.0.1:38886", "slicemap"), "http://127.0.0.1:38886/api/v1/plugins/slicemap/http/oauth/callback");
  assert.throws(() => callbackUrl("https://remote.invalid", "slicemap"));
});

test("DCR, random state, PKCE S256 and automatic code exchange connect several workspaces", async (t) => {
  const { fixture, client } = await setup(t);
  const begun = await client.begin();
  const url = new URL(begun.authorizeUrl);
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("resource"), `${fixture.base}/api/mcp`);
  assert.equal(url.searchParams.get("scope"), "mcp");
  assert.match(url.searchParams.get("state")!, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(url.searchParams.has("code_verifier"), false);
  assert.equal(fixture.registrations[0].slicemap_account_name, true);
  const back = await fixture.authorize(begun.authorizeUrl);
  assert.equal((await client.callback(back.searchParams)).ok, true);
  const workspaces = parseWorkspaces(await client.rpc("slicemap_workspace_overview"));
  assert.deepEqual(workspaces.map((w) => w.name), ["My workspace", "Юайти"]);
  assert.equal(client.status().connected, true);
  assert.equal(client.status().accountName, null, "email and workspace names are not account-name fallbacks");
  assert.deepEqual(fixture.counts, { registrations: 1, exchanges: 1, refreshes: 0, revocations: 0 });
  assert.doesNotMatch(JSON.stringify({ begun, status: client.status(), workspaces }), /sm_oat_|sm_ort_/);
});

test("the opt-in account name is private session data and survives refresh with an absent or unrelated name", async (t) => {
  const { fixture, client, connect, advance, saved } = await setup(t);
  fixture.controls.accountName = "  Fixture Person  ";
  await connect();
  assert.equal(fixture.registrations[0].slicemap_account_name, true);
  assert.equal(client.status().accountName, "Fixture Person");
  assert.equal((saved().session as any).accountName, "Fixture Person");
  advance(3600_000);
  await client.rpc("slicemap_workspace_overview");
  assert.equal(client.status().accountName, "Fixture Person", "refresh does not return the optional name");
  fixture.controls.refreshAccountName = "Unrelated refresh identity";
  advance(3600_000);
  await client.rpc("slicemap_workspace_overview");
  assert.equal(client.status().accountName, "Fixture Person", "refresh cannot change the authorization identity");
  assert.equal((saved().session as any).accountName, "Fixture Person");
  assert.doesNotMatch(JSON.stringify(client.status()), /sm_oat_|sm_ort_/);
  await client.disconnect();
  assert.equal(client.status().accountName, null);
});

test("new consent replaces the account name and never inherits it when the new response omits it", async (t) => {
  const { fixture, client, connect, saved } = await setup(t);
  fixture.controls.accountName = "First Person";
  await connect();
  fixture.controls.accountName = "Second Person";
  await connect({ workspaces: ["beta"] });
  assert.equal(client.status().accountName, "Second Person");
  for (const value of [undefined, "", "   ", 42, null]) {
    fixture.controls.accountName = value;
    assert.equal((await connect()).ok, true);
    assert.equal(client.status().accountName, null);
    assert.equal((saved().session as any).accountName, null);
  }
});

test("older sessions without a name keep working and their next consent upgrades the DCR opt-in", async (t) => {
  const { fixture, client, connect, saved } = await setup(t);
  await connect();
  const legacy: any = structuredClone(saved());
  delete legacy.registration.accountNameRequested;
  delete legacy.session.accountName;
  legacy.session.expiresAt = 0;
  await client.dispose();
  let state = legacy;
  const replacement = await createOAuthClient({
    baseUrl: () => fixture.base,
    redirectUri: () => "http://127.0.0.1:38886/api/v1/plugins/slicemap/http/oauth/callback",
    store: { read: async () => state, write: async (value) => { state = structuredClone(value); } }, changed() {},
  });
  t.after(() => replacement.dispose());
  assert.equal(replacement.status().connected, true);
  assert.equal(replacement.status().accountName, null);
  await replacement.rpc("slicemap_workspace_overview");
  assert.equal(fixture.counts.refreshes, 1);
  assert.equal(replacement.status().accountName, null);
  fixture.controls.accountName = "Person After Upgrade";
  const begun = await replacement.begin();
  assert.equal(fixture.counts.registrations, 2);
  assert.equal(fixture.registrations.at(-1)?.slicemap_account_name, true);
  const callback = await fixture.authorize(begun.authorizeUrl);
  assert.equal((await replacement.callback(callback.searchParams)).ok, true);
  assert.equal(replacement.status().accountName, "Person After Upgrade");
});

test("a one-workspace token accepts the legacy overview shape and scoped door calls", async (t) => {
  const { client, connect, fixture } = await setup(t);
  await connect({ workspaces: ["beta"] });
  assert.deepEqual(parseWorkspaces(await client.rpc("slicemap_workspace_overview")).map((w) => w.slug), ["beta"]);
  await client.rpc("slicemap_get_story", { storyId: "BB-1", workspace: "beta" });
  assert.equal(fixture.calls.at(-1)?.params.workspace, "beta");
});

test("a multi-workspace token refuses an unscoped story command", async (t) => {
  const { client, connect } = await setup(t);
  await connect();
  await assert.rejects(client.rpc("slicemap_get_story", { storyId: "AA-1" }), { code: "workspace_required" });
});

test("wrong or duplicated state never spends the code or consumes the valid attempt; callback replay is refused", async (t) => {
  const { client, fixture } = await setup(t);
  const begun = await client.begin();
  const back = await fixture.authorize(begun.authorizeUrl);
  const bad = new URLSearchParams(back.searchParams);
  bad.set("state", "wrong");
  assert.equal((await client.callback(bad)).ok, false);
  const duplicate = new URLSearchParams(back.searchParams);
  duplicate.append("state", duplicate.get("state")!);
  assert.equal((await client.callback(duplicate)).ok, false);
  assert.equal(fixture.counts.exchanges, 0);
  assert.equal((await client.callback(back.searchParams)).ok, true);
  assert.equal((await client.callback(back.searchParams)).ok, false);
  assert.equal(fixture.counts.exchanges, 1);
});

test("expired, cancelled and superseded attempts cannot connect", async (t) => {
  const { client, fixture, advance } = await setup(t);
  const first = await client.begin();
  const back = await fixture.authorize(first.authorizeUrl);
  advance(10 * 60_000 + 1);
  assert.equal((await client.callback(back.searchParams)).ok, false);
  const second = await client.begin();
  const back2 = await fixture.authorize(second.authorizeUrl);
  await client.cancel();
  assert.equal((await client.callback(back2.searchParams)).ok, false);
  const third = await client.begin();
  const back3 = await fixture.authorize(third.authorizeUrl);
  const fourth = await client.begin();
  assert.notEqual(new URL(third.authorizeUrl).searchParams.get("state"), new URL(fourth.authorizeUrl).searchParams.get("state"));
  assert.equal((await client.callback(back3.searchParams)).ok, false);
  assert.equal(fixture.counts.exchanges, 0);
});

test("denied consent and rejected code preserve an existing connection", async (t) => {
  const { client, connect, fixture } = await setup(t);
  await connect();
  assert.equal((await connect({ deny: true })).ok, false);
  assert.equal(client.status().connected, true);
  fixture.controls.rejectCode = true;
  assert.equal((await connect()).ok, false);
  assert.equal(client.status().connected, true);
  assert.equal(fixture.counts.revocations, 0);
});

test("duplicate codes, unexpected metadata, rejected DCR and invalid token responses fail closed", async (t) => {
  const { client, fixture } = await setup(t);
  fixture.controls.badMetadata = true;
  await assert.rejects(client.begin(), { code: "invalid_metadata" });
  assert.equal(fixture.counts.registrations, 0);
  fixture.controls.badMetadata = false;
  fixture.controls.failRegistration = true;
  await assert.rejects(client.begin(), { code: "registration_failed" });
  fixture.controls.failRegistration = false;
  let begun = await client.begin();
  let back = await fixture.authorize(begun.authorizeUrl);
  back.searchParams.append("code", "other");
  assert.equal((await client.callback(back.searchParams)).ok, false);
  assert.equal(fixture.counts.exchanges, 0);
  fixture.controls.badTokens = true;
  begun = await client.begin();
  back = await fixture.authorize(begun.authorizeUrl);
  assert.equal((await client.callback(back.searchParams)).ok, false);
  assert.equal(client.status().connected, false);
});

test("parallel expiry refreshes rotate only once, persist the next pair and serve all callers", async (t) => {
  const { client, fixture, connect, advance, saved } = await setup(t);
  await connect();
  const before = saved().session;
  advance(3600_000);
  fixture.controls.tokenDelay = 20;
  await Promise.all(Array.from({ length: 12 }, () => client.rpc("slicemap_workspace_overview")));
  assert.equal(fixture.counts.refreshes, 1);
  assert.notDeepEqual(saved().session, before);
  assert.equal(client.status().connected, true);
});

test("parallel 401 responses share one rotation and retry with the newest access token", async (t) => {
  const { client, fixture, connect } = await setup(t);
  await connect();
  fixture.expireAllAccess();
  fixture.controls.tokenDelay = 20;
  await Promise.all(Array.from({ length: 12 }, () => client.rpc("slicemap_workspace_overview")));
  assert.equal(fixture.counts.refreshes, 1);
  assert.equal(client.status().connected, true);
});

test("rejected or lost rotation is never retried with the spent refresh token", async (t) => {
  const { client, fixture, connect, advance } = await setup(t);
  await connect();
  advance(3600_000);
  fixture.controls.loseRefreshResponse = true;
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => client.rpc("slicemap_workspace_overview")));
  assert.equal(results.every((r) => r.status === "rejected"), true);
  assert.equal(fixture.counts.refreshes, 1);
  assert.equal(client.status().connected, false);
  fixture.controls.loseRefreshResponse = false;
  await connect();
  advance(3600_000);
  fixture.controls.rejectRefresh = true;
  await assert.rejects(client.rpc("slicemap_workspace_overview"), { code: "reconnect_required" });
  await assert.rejects(client.rpc("slicemap_workspace_overview"), { code: "not_connected" });
  assert.equal(fixture.counts.refreshes, 2);
});

test("revoked or forbidden grants fail without a silent workspace fallback", async (t) => {
  const { client, fixture, connect } = await setup(t);
  await connect();
  fixture.controls.forbid = true;
  await assert.rejects(client.rpc("slicemap_get_story", { workspace: "beta" }), { code: "forbidden" });
  assert.equal(fixture.counts.refreshes, 0);
  fixture.controls.forbid = false;
  fixture.controls.revokeAll = true;
  await assert.rejects(client.rpc("slicemap_workspace_overview"), { code: "reconnect_required" });
  assert.equal(fixture.counts.refreshes, 1);
  assert.equal(client.status().connected, false);
});

test("Change workspaces keeps the old grant until success, revokes it, and uses the new selection", async (t) => {
  const { client, fixture, connect } = await setup(t);
  await connect();
  await connect({ workspaces: ["beta"] });
  assert.equal(fixture.counts.registrations, 1);
  assert.equal(fixture.counts.revocations, 1);
  assert.deepEqual(parseWorkspaces(await client.rpc("slicemap_workspace_overview")).map((w) => w.slug), ["beta"]);
});

test("disconnect revokes grants; failed revocation is visible and retryable", async (t) => {
  const { client, fixture, connect, saved } = await setup(t);
  await connect();
  fixture.controls.failRevoke = true;
  await assert.rejects(client.disconnect(), { code: "revocation_failed" });
  assert.equal(client.status().connected, true);
  await connect({ workspaces: ["beta"] });
  assert.match(client.status().error!, /previous grant/);
  fixture.controls.failRevoke = false;
  await client.disconnect();
  assert.equal(client.status().connected, false);
  assert.equal(saved().session, null);
  assert.deepEqual(saved().revocations, []);
  await assert.rejects(client.rpc("slicemap_workspace_overview"), { code: "not_connected" });
});

test("malformed/duplicate workspace responses are refused instead of choosing a workspace", () => {
  assert.throws(() => parseWorkspaces({ workspaces: [{ slug: "a", name: "A" }] }));
  const ws = { slug: "a", name: "A", projects: [] };
  assert.throws(() => parseWorkspaces({ workspaces: [ws, ws] }));
});

test("interrupted refresh after a process restart requires reconnect without spending the old token", async (t) => {
  const { client, connect, saved, fixture } = await setup(t);
  await connect();
  const state = { ...saved(), rotationPending: true };
  await client.dispose();
  const replacement = await createOAuthClient({
    baseUrl: () => fixture.base, redirectUri: () => "http://127.0.0.1:38886/callback", changed() {},
    store: { read: async () => state, write: async () => {} },
  });
  t.after(() => replacement.dispose());
  assert.equal(replacement.status().connected, false);
  assert.equal(replacement.status().canDisconnect, true);
  await assert.rejects(replacement.rpc("slicemap_workspace_overview"), { code: "not_connected" });
  assert.equal(fixture.counts.refreshes, 0);
  await replacement.disconnect();
  assert.equal(fixture.counts.revocations, 1);
});

test("unwritable credentials fail closed in memory and never replay a rotation", async (t) => {
  const { client, connect, saved, fixture } = await setup(t);
  await connect();
  const state = saved();
  (state.session as any).expiresAt = 0;
  const replacement = await createOAuthClient({
    baseUrl: () => fixture.base, redirectUri: () => "http://127.0.0.1:38886/callback", changed() {},
    store: { read: async () => state, write: async () => { throw new Error("fixture disk full"); } },
  });
  t.after(() => replacement.dispose());
  await assert.rejects(replacement.rpc("slicemap_workspace_overview"));
  assert.equal(replacement.status().connected, false);
  await assert.rejects(replacement.rpc("slicemap_workspace_overview"), { code: "credential_store_unavailable" });
  assert.equal(fixture.counts.refreshes, 0);
  await client.dispose();
});

test("overlapping plugin generations share rotation and reread the saved credentials before use", async (t) => {
  const fixture = await oauthFixture();
  const root = await mkdtemp(join(tmpdir(), "slicemap-generations-"));
  let clock = Date.now();
  const options = { baseUrl: () => fixture.base, redirectUri: () => "http://127.0.0.1:38886/callback", changed() {}, now: () => clock };
  const first = await createOAuthClient({ ...options, store: privateStore(join(root, "data.db")) });
  const begun = await first.begin();
  await first.callback((await fixture.authorize(begun.authorizeUrl)).searchParams);
  const second = await createOAuthClient({ ...options, store: privateStore(join(root, "data.db")) });
  t.after(async () => { await first.dispose(); await second.dispose(); await fixture.close(); await rm(root, { recursive: true, force: true }); });
  clock += 3600_000;
  fixture.controls.tokenDelay = 20;
  await Promise.all(Array.from({ length: 10 }, (_, index) => (index % 2 ? first : second).rpc("slicemap_workspace_overview")));
  assert.equal(fixture.counts.refreshes, 1);
  await first.disconnect();
  await assert.rejects(second.rpc("slicemap_workspace_overview"), { code: "not_connected" });
  assert.equal(fixture.counts.refreshes, 1);
});
