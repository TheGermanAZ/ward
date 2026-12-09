import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, type Scope } from "effect";
import { localFsWardStorageLayer, type WardStorageService } from "../agent/lib/storage";
import type { ClusterState, ServiceHealth, ServiceId } from "../lib/contracts";

export const SERVICE_IDS: readonly ServiceId[] = ["checkout-api", "auth-edge", "billing-worker", "search-index"];

/**
 * A fresh, isolated data directory per test. It is passed explicitly as `dataDir` and also set
 * as `WARD_DATA_DIR`, so the engine stays isolated whichever one it reads. Blob is disabled so
 * nothing leaves the machine.
 */
export async function useTempDataDir(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "ward-test-"));
  const previous = process.env.WARD_DATA_DIR;
  const previousToken = process.env.BLOB_READ_WRITE_TOKEN;
  process.env.WARD_DATA_DIR = dir;
  delete process.env.BLOB_READ_WRITE_TOKEN;
  return {
    dir,
    async cleanup() {
      if (previous === undefined) delete process.env.WARD_DATA_DIR;
      else process.env.WARD_DATA_DIR = previous;
      if (previousToken !== undefined) process.env.BLOB_READ_WRITE_TOKEN = previousToken;
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export function service(state: ClusterState, id: ServiceId): ServiceHealth {
  const found = state.services.find((s) => s.id === id);
  if (!found) throw new Error(`service ${id} missing from cluster state`);
  return found;
}

/** Every file under `dir`, relative paths, so tests can prove state was persisted to disk. */
export async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(dir.length + 1));
}

/**
 * A fresh data directory as a scoped Effect resource: created on acquire, removed (and the env
 * restored) when the `it.effect` test's scope closes.
 */
export const tempDataDir: Effect.Effect<string, never, Scope.Scope> = Effect.acquireRelease(
  Effect.promise(() => useTempDataDir()),
  (temp) => Effect.promise(() => temp.cleanup()),
).pipe(Effect.map((temp) => temp.dir));

/** Provide `WardStorageService` backed by local files under `dir`. */
export function inDir(dir: string) {
  return <A, E>(program: Effect.Effect<A, E, WardStorageService>): Effect.Effect<A, E> =>
    Effect.provide(program, localFsWardStorageLayer(dir));
}
