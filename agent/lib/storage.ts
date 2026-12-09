/**
 * Durable JSON storage for ward.
 *
 * - With `BLOB_READ_WRITE_TOKEN` set, documents live in Vercel Blob (private access) under
 *   the `ward/` prefix, using `put` / `get` / `head` / `list` / `del`.
 * - Without it, documents live on the local filesystem under `WARD_DATA_DIR`
 *   (default `.data/ward/`), so `eve dev`, `eve start`, tests and evals need zero config.
 *
 * Every SDK import happens inside the function that uses it, so the agent bundle stays small.
 */
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

export type StorageBackend = "vercel-blob" | "local";

const BLOB_PREFIX = "ward/";

export interface StoredObject {
  readonly key: string;
  readonly size: number;
  readonly uploadedAt: string;
  /** Blob URL in Vercel Blob mode, `file://` path locally. */
  readonly url: string;
}

export function storageBackend(): StorageBackend {
  return process.env.BLOB_READ_WRITE_TOKEN ? "vercel-blob" : "local";
}

export function localDataDir(): string {
  return resolve(process.env.WARD_DATA_DIR ?? join(process.cwd(), ".data", "ward"));
}

function assertKey(key: string): string {
  if (!/^[a-z0-9][a-z0-9/_.-]*$/i.test(key) || key.includes("..")) {
    throw new Error(`Invalid storage key: ${key}`);
  }
  return key;
}

function localPath(key: string): string {
  return join(localDataDir(), assertKey(key));
}

/** Read a JSON document, or `null` when it does not exist. */
export async function getJSON<T>(key: string): Promise<T | null> {
  const text = await getText(key);
  return text === null ? null : (JSON.parse(text) as T);
}

export async function getText(key: string): Promise<string | null> {
  if (storageBackend() === "vercel-blob") {
    const { get } = await import("@vercel/blob");
    try {
      const result = await get(BLOB_PREFIX + assertKey(key), { access: "private", useCache: false });
      if (!result) return null;
      return await new Response(result.stream).text();
    } catch (error) {
      if (isBlobNotFound(error)) return null;
      throw error;
    }
  }
  try {
    return await readFile(localPath(key), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Write a JSON document atomically (rename on local disk, overwrite in Blob). */
export async function putJSON(key: string, value: unknown): Promise<StoredObject> {
  return putText(key, JSON.stringify(value, null, 2), "application/json");
}

export async function putText(
  key: string,
  body: string,
  contentType = "text/plain; charset=utf-8",
): Promise<StoredObject> {
  if (storageBackend() === "vercel-blob") {
    const { put } = await import("@vercel/blob");
    const blob = await put(BLOB_PREFIX + assertKey(key), body, {
      access: "private",
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType,
    });
    return {
      key,
      size: Buffer.byteLength(body),
      uploadedAt: new Date().toISOString(),
      url: blob.url,
    };
  }
  const path = localPath(key);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, body, "utf8");
  await rename(tmp, path);
  return {
    key,
    size: Buffer.byteLength(body),
    uploadedAt: new Date().toISOString(),
    url: `file://${path}`,
  };
}

/** Metadata for one document, or `null` when it does not exist. */
export async function headObject(key: string): Promise<StoredObject | null> {
  if (storageBackend() === "vercel-blob") {
    const { head } = await import("@vercel/blob");
    try {
      const meta = await head(BLOB_PREFIX + assertKey(key));
      return {
        key,
        size: meta.size,
        uploadedAt: new Date(meta.uploadedAt).toISOString(),
        url: meta.url,
      };
    } catch (error) {
      if (isBlobNotFound(error)) return null;
      throw error;
    }
  }
  try {
    const info = await stat(localPath(key));
    return {
      key,
      size: info.size,
      uploadedAt: info.mtime.toISOString(),
      url: `file://${localPath(key)}`,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** List documents whose key starts with `prefix`, newest first. */
export async function listObjects(prefix: string): Promise<StoredObject[]> {
  if (storageBackend() === "vercel-blob") {
    const { list } = await import("@vercel/blob");
    const out: StoredObject[] = [];
    let cursor: string | undefined;
    do {
      const page = await list({ prefix: BLOB_PREFIX + prefix, cursor, limit: 1000 });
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
    return out.sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
  }
  const root = localDataDir();
  const files = await walk(root);
  const matches: StoredObject[] = [];
  for (const file of files) {
    const key = relative(root, file).split("\\").join("/");
    if (!key.startsWith(prefix) || key.endsWith(".tmp")) continue;
    const info = await stat(file);
    matches.push({ key, size: info.size, uploadedAt: info.mtime.toISOString(), url: `file://${file}` });
  }
  return matches.sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
}

export async function deleteObject(key: string): Promise<void> {
  if (storageBackend() === "vercel-blob") {
    const { del } = await import("@vercel/blob");
    await del(BLOB_PREFIX + assertKey(key));
    return;
  }
  await rm(localPath(key), { force: true });
}

async function walk(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const nested = await Promise.all(
    entries.map((entry) => {
      const full = join(dir, entry.name);
      return entry.isDirectory() ? walk(full) : Promise.resolve([full]);
    }),
  );
  return nested.flat();
}

function isBlobNotFound(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name ?? "";
  const message = (error as { message?: string } | null)?.message ?? "";
  return name === "BlobNotFoundError" || /not.?found/i.test(message);
}
