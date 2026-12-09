/**
 * Durable document storage for ward, as an Effect service.
 *
 * `WardStorageService` is a `Context.Service` with two layers:
 *
 * - `VercelBlobWardStorageLive`: Vercel Blob (private access) under the `ward/` prefix, using
 *   `put` / `get` / `head` / `list` / `del`. The token comes from `Config.Redacted` so it never
 *   reaches a log, every call retries transient failures with exponential backoff, and every call
 *   runs in a `ward.blob.*` span.
 * - `LocalFsWardStorageLive`: plain files under `WARD_DATA_DIR` (default `.data/ward/`), so
 *   `eve dev`, `eve start`, tests and evals need zero config. Writes go to a temp file and are
 *   renamed into place, serialized per key by a `Semaphore`.
 *
 * `WardStorageLive` picks one from the environment (`BLOB_READ_WRITE_TOKEN` set → Blob). Promise
 * callers go through a cached `ManagedRuntime` per backend and data directory, via the facades at
 * the bottom (`getJSON`, `putJSON`, `getText`, `putText`, `listObjects`, ...).
 *
 * The Blob SDK is imported inside the calls that use it, so the agent bundle stays small.
 */
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

import { Clock, Config, Context, Effect, Layer, ManagedRuntime, Redacted, Schedule, Schema, Semaphore } from "effect";

import type { StorageBackend } from "../../lib/contracts";
import {
  BlobStorageError,
  ClusterDecodeError,
  InvalidStorageKeyError,
  LocalStorageError,
  type StorageError,
} from "./errors";

export type { StorageBackend };

const BLOB_PREFIX = "ward/";

export interface StoredObject {
  readonly key: string;
  readonly size: number;
  readonly uploadedAt: string;
  /** Blob URL in Vercel Blob mode, `file://` path locally. */
  readonly url: string;
}

// ---------------------------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------------------------

export interface WardStorageApi {
  readonly backend: StorageBackend;
  /** The document body, or `null` when it does not exist. */
  readonly getText: (key: string) => Effect.Effect<string | null, StorageError>;
  readonly putText: (key: string, body: string, contentType?: string) => Effect.Effect<StoredObject, StorageError>;
  /** Metadata for one document, or `null` when it does not exist. */
  readonly head: (key: string) => Effect.Effect<StoredObject | null, StorageError>;
  /** Documents whose key starts with `prefix`, newest first. */
  readonly list: (prefix: string) => Effect.Effect<ReadonlyArray<StoredObject>, StorageError>;
  readonly remove: (key: string) => Effect.Effect<void, StorageError>;
  /**
   * Run `effect` holding this process's lock for `key`, so read-modify-write cycles on one
   * document (such as the cluster state) never interleave.
   */
  readonly withLock: <A, E, R>(key: string, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

export class WardStorageService extends Context.Service<WardStorageService, WardStorageApi>()(
  "ward/WardStorageService",
) {}

// ---------------------------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------------------------

export function storageBackend(): StorageBackend {
  return process.env.BLOB_READ_WRITE_TOKEN ? "vercel-blob" : "local";
}

export function localDataDir(): string {
  return resolve(process.env.WARD_DATA_DIR ?? join(process.cwd(), ".data", "ward"));
}

export function validateKey(key: string): Effect.Effect<string, InvalidStorageKeyError> {
  return /^[a-z0-9][a-z0-9/_.-]*$/i.test(key) && !key.includes("..")
    ? Effect.succeed(key)
    : Effect.fail(new InvalidStorageKeyError({ key }));
}

/** One `Semaphore` per name, created on first use. */
function keyedLocks() {
  const locks = new Map<string, Semaphore.Semaphore>();
  return (name: string): Semaphore.Semaphore => {
    let lock = locks.get(name);
    if (!lock) {
      lock = Semaphore.makeUnsafe(1);
      locks.set(name, lock);
    }
    return lock;
  };
}

const nowIso = Effect.map(Clock.currentTimeMillis, (millis) => new Date(millis).toISOString());

function byNewest(a: StoredObject, b: StoredObject): number {
  return b.uploadedAt.localeCompare(a.uploadedAt);
}

function isErrno(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === code;
}

// ---------------------------------------------------------------------------------------------
// Vercel Blob
// ---------------------------------------------------------------------------------------------

/** Two retries, 100ms then 200ms, for transient Blob failures. Not-found never retries. */
export const blobRetrySchedule = Schedule.exponential("100 millis").pipe(Schedule.upTo({ times: 2 }));

function isBlobNotFound(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name ?? "";
  const message = (error as { message?: string } | null)?.message ?? "";
  return name === "BlobNotFoundError" || /not.?found/i.test(message);
}

function blobCall<A>(
  operation: BlobStorageError["operation"],
  key: string,
  run: () => Promise<A>,
): Effect.Effect<A, BlobStorageError> {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => new BlobStorageError({ operation, key, cause }),
  }).pipe(
    Effect.retry(blobRetrySchedule),
    Effect.withSpan(`ward.blob.${operation}`, { attributes: { "ward.storage.key": key } }),
  );
}

export function makeVercelBlobStorage(token: Redacted.Redacted<string>): WardStorageApi {
  const auth = () => ({ token: Redacted.value(token) });
  const lockFor = keyedLocks();
  return {
    backend: "vercel-blob",
    getText: (key) =>
      Effect.flatMap(validateKey(key), (valid) =>
        blobCall("get", valid, async () => {
          const { get } = await import("@vercel/blob");
          try {
            const result = await get(BLOB_PREFIX + valid, { access: "private", useCache: false, ...auth() });
            return result ? await new Response(result.stream).text() : null;
          } catch (error) {
            if (isBlobNotFound(error)) return null;
            throw error;
          }
        }),
      ),
    putText: (key, body, contentType = "text/plain; charset=utf-8") =>
      Effect.gen(function* () {
        const valid = yield* validateKey(key);
        const blob = yield* blobCall("put", valid, async () => {
          const { put } = await import("@vercel/blob");
          return put(BLOB_PREFIX + valid, body, {
            access: "private",
            addRandomSuffix: false,
            allowOverwrite: true,
            contentType,
            ...auth(),
          });
        });
        return { key, size: Buffer.byteLength(body), uploadedAt: yield* nowIso, url: blob.url };
      }),
    head: (key) =>
      Effect.flatMap(validateKey(key), (valid) =>
        blobCall("head", valid, async () => {
          const { head } = await import("@vercel/blob");
          try {
            const meta = await head(BLOB_PREFIX + valid, auth());
            return {
              key,
              size: meta.size,
              uploadedAt: new Date(meta.uploadedAt).toISOString(),
              url: meta.url,
            } satisfies StoredObject;
          } catch (error) {
            if (isBlobNotFound(error)) return null;
            throw error;
          }
        }),
      ),
    list: (prefix) =>
      blobCall("list", prefix, async () => {
        const { list } = await import("@vercel/blob");
        const out: StoredObject[] = [];
        let cursor: string | undefined;
        do {
          const page = await list({ prefix: BLOB_PREFIX + prefix, cursor, limit: 1000, ...auth() });
          for (const blob of page.blobs) {
            out.push({
              key: blob.pathname.slice(BLOB_PREFIX.length),
              size: blob.size,
              uploadedAt: new Date(blob.uploadedAt).toISOString(),
              url: blob.url,
            });
          }
          cursor = page.hasMore ? page.cursor : undefined;
        } while (cursor);
        return out.sort(byNewest);
      }),
    remove: (key) =>
      Effect.flatMap(validateKey(key), (valid) =>
        blobCall("del", valid, async () => {
          const { del } = await import("@vercel/blob");
          await del(BLOB_PREFIX + valid, auth());
        }),
      ),
    withLock: (key, effect) => lockFor(key).withPermits(1)(effect),
  };
}

export const VercelBlobWardStorageLive = Layer.effect(
  WardStorageService,
  Effect.map(Config.Redacted("BLOB_READ_WRITE_TOKEN"), makeVercelBlobStorage),
);

// ---------------------------------------------------------------------------------------------
// Local filesystem
// ---------------------------------------------------------------------------------------------

let tempCounter = 0;

export function makeLocalFsStorage(rootDir: string): WardStorageApi {
  const root = resolve(rootDir);
  const writeLockFor = keyedLocks();
  const cycleLockFor = keyedLocks();
  const pathOf = (key: string) => join(root, key);

  const fsCall = <A>(
    operation: LocalStorageError["operation"],
    key: string,
    run: () => Promise<A>,
  ): Effect.Effect<A, LocalStorageError> =>
    Effect.tryPromise({ try: run, catch: (cause) => new LocalStorageError({ operation, key, cause }) }).pipe(
      Effect.withSpan(`ward.local.${operation}`, { attributes: { "ward.storage.key": key } }),
    );

  const walk = async (dir: string): Promise<string[]> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isErrno(error, "ENOENT")) return [];
      throw error;
    }
    const nested = await Promise.all(
      entries.map((entry) => {
        const full = join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : Promise.resolve([full]);
      }),
    );
    return nested.flat();
  };

  return {
    backend: "local",
    getText: (key) =>
      Effect.flatMap(validateKey(key), (valid) =>
        fsCall("read", valid, async () => {
          try {
            return await readFile(pathOf(valid), "utf8");
          } catch (error) {
            if (isErrno(error, "ENOENT")) return null;
            throw error;
          }
        }),
      ),
    putText: (key, body) =>
      Effect.gen(function* () {
        const valid = yield* validateKey(key);
        const path = pathOf(valid);
        // Atomic replace: write a unique temp file, then rename over the target. The per-key
        // semaphore keeps two writers in this process from racing on the same document.
        yield* writeLockFor(valid).withPermits(1)(
          fsCall("write", valid, async () => {
            await mkdir(dirname(path), { recursive: true });
            const tmp = `${path}.${process.pid}.${Date.now()}.${++tempCounter}.tmp`;
            await writeFile(tmp, body, "utf8");
            await rename(tmp, path);
          }),
        );
        return { key, size: Buffer.byteLength(body), uploadedAt: yield* nowIso, url: `file://${path}` };
      }),
    head: (key) =>
      Effect.flatMap(validateKey(key), (valid) =>
        fsCall("stat", valid, async () => {
          try {
            const info = await stat(pathOf(valid));
            return { key, size: info.size, uploadedAt: info.mtime.toISOString(), url: `file://${pathOf(valid)}` };
          } catch (error) {
            if (isErrno(error, "ENOENT")) return null;
            throw error;
          }
        }),
      ),
    list: (prefix) =>
      fsCall("list", prefix, async () => {
        const matches: StoredObject[] = [];
        for (const file of await walk(root)) {
          const key = relative(root, file).split("\\").join("/");
          if (!key.startsWith(prefix) || key.endsWith(".tmp")) continue;
          try {
            const info = await stat(file);
            matches.push({ key, size: info.size, uploadedAt: info.mtime.toISOString(), url: `file://${file}` });
          } catch (error) {
            if (!isErrno(error, "ENOENT")) throw error; // renamed away mid-listing
          }
        }
        return matches.sort(byNewest);
      }),
    remove: (key) =>
      Effect.flatMap(validateKey(key), (valid) =>
        writeLockFor(valid).withPermits(1)(fsCall("delete", valid, () => rm(pathOf(valid), { force: true }))),
      ),
    withLock: (key, effect) => cycleLockFor(key).withPermits(1)(effect),
  };
}

/** Local storage rooted at an explicit directory (tests, evals). */
export function localFsWardStorageLayer(rootDir: string) {
  return Layer.sync(WardStorageService, () => makeLocalFsStorage(rootDir));
}

/** Local storage rooted at `WARD_DATA_DIR` (default `.data/ward/`), read when the layer is built. */
export const LocalFsWardStorageLive = Layer.suspend(() => localFsWardStorageLayer(localDataDir()));

/** Blob when `BLOB_READ_WRITE_TOKEN` is set, local disk otherwise. */
export const WardStorageLive = Layer.suspend(() =>
  storageBackend() === "vercel-blob" ? VercelBlobWardStorageLive : LocalFsWardStorageLive,
);

// ---------------------------------------------------------------------------------------------
// Effect helpers for JSON documents
// ---------------------------------------------------------------------------------------------

/** Run `f` against the `WardStorageService` in context. */
export function withStorage<A, E>(
  f: (storage: WardStorageApi) => Effect.Effect<A, E>,
): Effect.Effect<A, E, WardStorageService> {
  return Effect.gen(function* () {
    return yield* f(yield* WardStorageService);
  });
}

/** Parsed JSON, or `null` when the document does not exist. */
export function getJSONEffect(key: string): Effect.Effect<unknown, StorageError, WardStorageService> {
  return Effect.gen(function* () {
    const storage = yield* WardStorageService;
    const text = yield* storage.getText(key);
    if (text === null) return null;
    return yield* Effect.try({
      try: () => JSON.parse(text) as unknown,
      catch: (cause) => new LocalStorageError({ operation: "parse", key, cause }),
    });
  });
}

/** A document decoded with `schema`, or `null` when it does not exist. */
export function getDecodedEffect<S extends Schema.Codec<any, any, never, never>>(
  key: string,
  schema: S,
): Effect.Effect<S["Type"] | null, StorageError | ClusterDecodeError, WardStorageService> {
  return Effect.gen(function* () {
    const raw = yield* getJSONEffect(key);
    if (raw === null) return null;
    return yield* Schema.decodeUnknownEffect(schema)(raw).pipe(
      Effect.mapError((error) => new ClusterDecodeError({ key, issue: error.message })),
    );
  });
}

export function putJSONEffect(key: string, value: unknown): Effect.Effect<StoredObject, StorageError, WardStorageService> {
  return withStorage((storage) =>
    storage.putText(key, JSON.stringify(value, null, 2), "application/json"),
  );
}

// ---------------------------------------------------------------------------------------------
// Cached runtimes and Promise facades
// ---------------------------------------------------------------------------------------------

type WardRuntime = ManagedRuntime.ManagedRuntime<WardStorageService, unknown>;

const MAX_RUNTIMES = 32;
const runtimes = new Map<string, WardRuntime>();

/**
 * The runtime for `dataDir` (an explicit local directory) or, without it, for the current
 * environment. Cached per backend + directory, so locks are shared by every caller writing the same
 * documents, while tests that switch `WARD_DATA_DIR` each get an isolated runtime.
 */
export function wardRuntime(dataDir?: string): WardRuntime {
  const key =
    dataDir !== undefined
      ? `local:${resolve(dataDir)}`
      : storageBackend() === "vercel-blob"
        ? "vercel-blob"
        : `local:${localDataDir()}`;
  const cached = runtimes.get(key);
  if (cached) return cached;
  const layer = dataDir !== undefined ? localFsWardStorageLayer(dataDir) : WardStorageLive;
  const runtime: WardRuntime = ManagedRuntime.make(layer);
  runtimes.set(key, runtime);
  if (runtimes.size > MAX_RUNTIMES) {
    const [oldestKey, oldest] = runtimes.entries().next().value!;
    runtimes.delete(oldestKey);
    void oldest.dispose();
  }
  return runtime;
}

/** Run a storage program on the cached runtime; rejects with the program's typed error. */
export function runWardStorage<A, E>(
  effect: Effect.Effect<A, E, WardStorageService>,
  dataDir?: string,
): Promise<A> {
  return wardRuntime(dataDir).runPromise(effect);
}

/** Read a JSON document, or `null` when it does not exist. */
export async function getJSON<T>(key: string): Promise<T | null> {
  return (await runWardStorage(getJSONEffect(key))) as T | null;
}

export function getText(key: string): Promise<string | null> {
  return runWardStorage(withStorage((storage) => storage.getText(key)));
}

/** Write a JSON document atomically (rename on local disk, overwrite in Blob). */
export function putJSON(key: string, value: unknown): Promise<StoredObject> {
  return runWardStorage(putJSONEffect(key, value));
}

export function putText(key: string, body: string, contentType = "text/plain; charset=utf-8"): Promise<StoredObject> {
  return runWardStorage(withStorage((storage) => storage.putText(key, body, contentType)));
}

/** Metadata for one document, or `null` when it does not exist. */
export function headObject(key: string): Promise<StoredObject | null> {
  return runWardStorage(withStorage((storage) => storage.head(key)));
}

/** List documents whose key starts with `prefix`, newest first. */
export async function listObjects(prefix: string): Promise<StoredObject[]> {
  return [...(await runWardStorage(withStorage((storage) => storage.list(prefix))))];
}

export function deleteObject(key: string): Promise<void> {
  return runWardStorage(withStorage((storage) => storage.remove(key)));
}
