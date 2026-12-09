import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineEvalConfig } from "eve/evals";

/**
 * `setup` runs in the `eve eval` process before eve starts the in-process agent server, so the
 * environment it sets here is what the agent sees:
 *
 * - `WARD_DATA_DIR` points the chaos cluster, incidents and postmortems at a throwaway directory.
 * - `BLOB_READ_WRITE_TOKEN` is removed so storage stays on local disk (no network, no Blob writes).
 * - `WARD_EVAL_MOCK_MODEL=1` (alongside eve's own `EVE_EVALUATION=1`) selects the deterministic
 *   `wardMockModel` from `evals/fixtures/ward-mock-model.ts`, so no model provider key is needed.
 *
 * Evals share one cluster, so they run one at a time.
 */
export default defineEvalConfig({
  maxConcurrency: 1,
  timeoutMs: 120_000,
  async setup() {
    const dataDir = await mkdtemp(join(tmpdir(), "ward-eval-"));
    const previousDataDir = process.env.WARD_DATA_DIR;
    process.env.WARD_DATA_DIR = dataDir;
    process.env.WARD_EVAL_MOCK_MODEL = "1";
    delete process.env.BLOB_READ_WRITE_TOKEN;
    return { dataDir, previousDataDir };
  },
  async teardown(context) {
    if (!context) return;
    if (context.previousDataDir === undefined) delete process.env.WARD_DATA_DIR;
    else process.env.WARD_DATA_DIR = context.previousDataDir;
    await rm(context.dataDir, { recursive: true, force: true });
  },
});
