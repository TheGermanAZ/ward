import { defineAgent } from "eve";
import { auto, defineDynamic } from "eve/models";
import { isWardEvalRun, wardMockModel } from "../evals/fixtures/ward-mock-model";

/**
 * `auto()` lets TypeSafe AI's Jev decision model (`typesafe-ai/jev`, the default decider, via the
 * AI Gateway) pick the model for each turn: the fast model for routine status checks, the strongest
 * model for root-cause analysis and remediation decisions. If the decider is unavailable, turns run
 * on the fallback. During `eve eval` (`EVE_EVALUATION=1`), `wardMockModel` runs deterministically offline.
 */
export default defineAgent({
  description:
    "ward: an incident war-room agent for the Chaos Cluster. Correlates metrics, logs and deploys, records diagnoses, and runs approval-gated, verified rollbacks with postmortems.",
  reasoning: "high",
  model: isWardEvalRun()
    ? defineDynamic(() => ({ model: wardMockModel, modelContextWindowTokens: 1_000_000 }))
    : auto({
        fallback: "anthropic/claude-sonnet-5.5",
        options: {
          "openai/gpt-6-luna":
            "Routine war-room work: status checks, listing services, summarizing a dashboard, answering quick questions.",
          "anthropic/claude-opus-5.5":
            "Hard incident work: correlating metrics, logs and deploy diffs across services, root-cause analysis, deciding on and running remediation, writing postmortems.",
        },
      }),
});
