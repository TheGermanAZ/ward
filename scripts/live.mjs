#!/usr/bin/env node
/**
 * `pnpm live`: the war room on a real model, from a clean cluster.
 *
 * - The mock flags (WARD_MOCK_MODEL, WARD_EVAL_MOCK_MODEL, EVE_EVALUATION) are cleared, so the
 *   Commander always calls a real model. Which one follows `agent/lib/model-mode.ts`: the AI Gateway
 *   router when AI_GATEWAY_API_KEY or VERCEL_OIDC_TOKEN is set, otherwise Claude directly with
 *   ANTHROPIC_API_KEY (Opus for the Commander, Sonnet for the subagents).
 * - Keys come from the shell or from .env.local / .env, which `next dev` loads. This script only
 *   checks which key names are set; it never prints a value.
 * - WARD_DATA_DIR=.data/live is wiped first, so every run starts from the seeded cluster, like
 *   `pnpm demo`. `.data/ward` and `.data/demo` are untouched. BLOB_READ_WRITE_TOKEN is cleared.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const port = process.env.PORT ?? "3103";
const dataDir = resolve(".data", "live");

/** Key names with a non-empty value in the shell or the env files `next dev` reads. */
function setKeys() {
  const keys = new Set(Object.entries(process.env).filter(([, v]) => v?.trim()).map(([k]) => k));
  for (const file of [".env.local", ".env"]) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
      if (match && match[2].replace(/^["']|["']$/g, "").trim()) keys.add(match[1]);
    }
  }
  return keys;
}

// Same precedence as wardModelMode() in agent/lib/model-mode.ts, minus the mock modes this clears.
const keys = setKeys();
const route =
  keys.has("AI_GATEWAY_API_KEY") || keys.has("VERCEL_OIDC_TOKEN")
    ? "AI Gateway auto() router (AI_GATEWAY_API_KEY / VERCEL_OIDC_TOKEN)"
    : keys.has("ANTHROPIC_API_KEY")
      ? `Claude via ANTHROPIC_API_KEY · Commander ${process.env.WARD_ANTHROPIC_COMMANDER_MODEL?.trim() || "claude-opus-5-5"}, subagents ${process.env.WARD_ANTHROPIC_SUBAGENT_MODEL?.trim() || "claude-sonnet-5-5"}`
      : undefined;

if (!route) {
  console.error(
    "\nward live: no model key. Put ANTHROPIC_API_KEY (or AI_GATEWAY_API_KEY) in .env.local, or run `pnpm demo` for the offline Commander.\n",
  );
  process.exit(1);
}

rmSync(dataDir, { recursive: true, force: true });
console.log(`\nward live · http://localhost:${port}\n  model: ${route}\n  data: ${dataDir} (fresh)\n`);

const child = spawn("next", ["dev", "-p", port], {
  stdio: "inherit",
  env: {
    ...process.env,
    WARD_MOCK_MODEL: "",
    WARD_EVAL_MOCK_MODEL: "",
    EVE_EVALUATION: "",
    WARD_DATA_DIR: dataDir,
    BLOB_READ_WRITE_TOKEN: "",
  },
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
