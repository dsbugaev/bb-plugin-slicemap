import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

export interface PrivateStore {
  read(): Promise<unknown>;
  write(value: unknown): Promise<void>;
  exclusive?<T>(job: () => Promise<T>): Promise<T>;
}

// bb atomically overlaps old/new plugin generations during reload. Share only
// lock promises (never tokens) across their separately loaded module copies.
const lockSymbol = Symbol.for("bb-plugin-slicemap.credential-locks");
const shared = globalThis as typeof globalThis & { [lockSymbol]?: Map<string, Promise<void>> };
const locks = shared[lockSymbol] ??= new Map<string, Promise<void>>();

/** A plugin-owned file beside the SDK database, never settings, KV or RPC.
 * SDK 0.6.157 has no hidden secret descriptors. Use its database's actual path
 * rather than guessing the bb data directory (which differs for dev servers).
 */
export function privateStore(databasePath: string): PrivateStore {
  const directory = join(dirname(databasePath), ".oauth");
  const path = join(directory, "session.json");
  async function prepare() {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe Slicemap credential directory.");
    await chmod(directory, 0o700);
  }
  return {
    exclusive<T>(job: () => Promise<T>): Promise<T> {
      const result = (locks.get(path) ?? Promise.resolve()).then(job);
      const settled = result.then(() => {}, () => {});
      locks.set(path, settled);
      void settled.then(() => { if (locks.get(path) === settled) locks.delete(path); });
      return result;
    },
    async read() {
      await prepare();
      let file;
      try {
        file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw new Error("Slicemap credentials could not be opened safely.");
      }
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > 64 * 1024) throw new Error("Invalid Slicemap credential file.");
        await file.chmod(0o600);
        return JSON.parse(await file.readFile("utf8"));
      } catch {
        throw new Error("Slicemap credentials could not be read. Restore the private credential file before reconnecting.");
      } finally {
        await file.close();
      }
    },
    async write(value) {
      await prepare();
      const temporary = join(directory, `${randomBytes(16).toString("hex")}.tmp`);
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify(value), "utf8");
        await file.sync();
        await file.close();
        await rename(temporary, path);
      } finally {
        await file.close();
        await unlink(temporary).catch(() => {});
      }
    },
  };
}
