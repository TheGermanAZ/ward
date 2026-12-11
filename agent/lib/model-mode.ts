import { isWardEvalRun } from "../../evals/fixtures/ward-mock-model";

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Which model the Commander and its subagents run on. The first match wins:
 *
 * - `eval`: `eve eval` (`EVE_EVALUATION=1`) or `WARD_EVAL_MOCK_MODEL=1`, the eval fixture model.
 * - `demo`: `WARD_MOCK_MODEL=1` (`pnpm demo`), the scripted offline Commander in `demo-commander.ts`.
 * - `gateway`: `AI_GATEWAY_API_KEY` or `VERCEL_OIDC_TOKEN` is set, the AI Gateway `auto()` router.
 * - `anthropic`: only `ANTHROPIC_API_KEY` is set, Claude called directly (`eve/models/anthropic`).
 * - `gateway` again when no key is set at all, so production and existing setups keep the router.
 */
export type WardModelMode = "eval" | "demo" | "gateway" | "anthropic";

export function wardModelMode(env: Env = process.env): WardModelMode {
  if (isWardEvalRun(env)) return "eval";
  if (env.WARD_MOCK_MODEL === "1") return "demo";
  if (isSet(env.AI_GATEWAY_API_KEY) || isSet(env.VERCEL_OIDC_TOKEN)) return "gateway";
  if (isSet(env.ANTHROPIC_API_KEY)) return "anthropic";
  return "gateway";
}

/**
 * Native Anthropic model IDs for the `anthropic` mode. The Commander does the hard incident work
 * (Opus); the subagents, which were Sonnet behind the gateway, stay on Sonnet.
 * `WARD_ANTHROPIC_COMMANDER_MODEL` and `WARD_ANTHROPIC_SUBAGENT_MODEL` override them.
 */
export function wardAnthropicModelId(role: "commander" | "subagent", env: Env = process.env): string {
  const override = role === "commander" ? env.WARD_ANTHROPIC_COMMANDER_MODEL : env.WARD_ANTHROPIC_SUBAGENT_MODEL;
  if (isSet(override)) return override.trim();
  return role === "commander" ? "claude-opus-5-5" : "claude-sonnet-5-5";
}

function isSet(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== "";
}
