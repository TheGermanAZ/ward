import { defineAgent } from "eve";

import { wardDemoPostmortemWriter } from "../../lib/demo-commander";
import { wardModelMode } from "../../lib/model-mode";

export default defineAgent({
  description:
    "Postmortem writer. Send it the incident record, root cause, rollback details and post-rollback health as JSON; it returns a blameless narrative (impact, detection, timeline, root cause, resolution, lessons). The canary_rollback workflow calls it automatically.",
  // `pnpm demo` (WARD_MOCK_MODEL=1) has no model key, so it writes the narrative offline.
  model: wardModelMode() === "demo" ? wardDemoPostmortemWriter : "anthropic/claude-sonnet-5.5",
  reasoning: "low",
});
