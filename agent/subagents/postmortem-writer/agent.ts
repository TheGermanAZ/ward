import { defineAgent } from "eve";

export default defineAgent({
  description:
    "Postmortem writer. Send it the incident record, root cause, rollback details and post-rollback health as JSON; it returns a blameless narrative (impact, detection, timeline, root cause, resolution, lessons). The canary_rollback workflow calls it automatically.",
  model: "anthropic/claude-sonnet-5.5",
  reasoning: "low",
});
