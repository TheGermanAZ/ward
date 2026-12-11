#!/usr/bin/env node
/**
 * `pnpm demo`: the whole war room offline, on the scripted Commander, from a clean cluster.
 *
 * - WARD_MOCK_MODEL=1 runs the Commander on `agent/lib/demo-commander.ts` (no AI Gateway key).
 * - WARD_DATA_DIR=.data/demo is wiped first, so every walkthrough starts from the same seeded
 *   cluster (4 healthy services, one sample incident and postmortem). `.data/ward` is untouched.
 * - BLOB_READ_WRITE_TOKEN is cleared so state stays on local disk even if a token is configured.
 */
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { resolve } from "node:path";

const port = process.env.PORT ?? "3103";
const dataDir = resolve(".data", "demo");
rmSync(dataDir, { recursive: true, force: true });

console.log(`\nward offline demo · http://localhost:${port}\n  model: scripted Commander (WARD_MOCK_MODEL=1) · data: ${dataDir} (fresh)\n`);

const child = spawn("next", ["dev", "-p", port], {
  stdio: "inherit",
  env: { ...process.env, WARD_MOCK_MODEL: "1", WARD_DATA_DIR: dataDir, BLOB_READ_WRITE_TOKEN: "" },
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
