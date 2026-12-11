import { defineAgent } from "eve";
import { anthropic } from "eve/models/anthropic";

import { wardAnthropicModelId, wardModelMode } from "../../lib/model-mode";

export default defineAgent({
  description:
    "Log forensics specialist. Send it raw structured log lines (JSON) from one or more services plus the question; it returns the error signatures, first-seen times, affected versions and trace IDs, and the most likely failure mechanism. It cannot read the cluster itself, so paste the logs into the message.",
  // With only ANTHROPIC_API_KEY set, call Claude directly instead of through the AI Gateway.
  model: wardModelMode() === "anthropic" ? anthropic(wardAnthropicModelId("subagent")) : "anthropic/claude-sonnet-5.5",
  reasoning: "medium",
});
