import { defineAgent } from "eve";
import { anthropic } from "eve/models/anthropic";

import { wardDemoPostmortemWriter } from "../../lib/demo-commander";
import { wardAnthropicModelId, wardModelMode } from "../../lib/model-mode";

const mode = wardModelMode();

export default defineAgent({
  description:
    "Postmortem writer. Send it the incident record, root cause, rollback details and post-rollback health as JSON; it returns a blameless narrative (impact, detection, timeline, root cause, resolution, lessons). The canary_rollback workflow calls it automatically.",
  // `pnpm demo` (WARD_MOCK_MODEL=1) has no model key, so it writes the narrative offline. With only
  // ANTHROPIC_API_KEY set, it calls Claude directly instead of through the AI Gateway.
  model:
    mode === "demo"
      ? wardDemoPostmortemWriter
      : mode === "anthropic"
        ? anthropic(wardAnthropicModelId("subagent"))
        : "anthropic/claude-sonnet-5.5",
  reasoning: "low",
});
