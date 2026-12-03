import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateStore } from "../lib/private-store.ts";

test("private credentials are written atomically with owner-only permissions and survive reopening", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "slicemap-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = privateStore(join(root, "data.db"));
  assert.equal(await store.read(), undefined);
  await store.write({ fixture: 1 });
  await store.write({ fixture: 2 });
  assert.equal((await stat(join(root, ".oauth"))).mode & 0o777, 0o700);
  assert.equal((await stat(join(root, ".oauth/session.json"))).mode & 0o777, 0o600);
  assert.deepEqual(await privateStore(join(root, "data.db")).read(), { fixture: 2 });
  assert.deepEqual(await readdir(join(root, ".oauth")), ["session.json"]);
});

test("credential symlinks are refused and unrelated files are preserved", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "slicemap-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, "unrelated.json");
  await writeFile(target, '{"untouched":true}');
  await mkdir(join(root, ".oauth"));
  await symlink(target, join(root, ".oauth/session.json"));
  await assert.rejects(privateStore(join(root, "data.db")).read(), /opened safely/);
  assert.equal(await readFile(target, "utf8"), '{"untouched":true}');
  const other = join(root, "other");
  await mkdir(other);
  await symlink(other, join(root, "linked/.oauth")).catch(async () => {
    await mkdir(join(root, "linked"));
    await symlink(other, join(root, "linked/.oauth"));
  });
  await assert.rejects(privateStore(join(root, "linked/data.db")).read(), /Unsafe/);
});
