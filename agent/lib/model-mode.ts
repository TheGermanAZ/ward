import { isWardEvalRun } from "../../evals/fixtures/ward-mock-model";

/**
 * Which model the Commander runs on:
 *
 * - `eval`: `eve eval` (`EVE_EVALUATION=1`) or `WARD_EVAL_MOCK_MODEL=1`, the eval fixture model.
 * - `demo`: `WARD_MOCK_MODEL=1` (`pnpm demo`), the scripted offline Commander in `demo-commander.ts`.
 * - `live`: everything else, the AI Gateway router. Production never sets either flag.
 */
export type WardModelMode = "eval" | "demo" | "live";

export function wardModelMode(env: Readonly<Record<string, string | undefined>> = process.env): WardModelMode {
  if (isWardEvalRun(env)) return "eval";
  if (env.WARD_MOCK_MODEL === "1") return "demo";
  return "live";
}
