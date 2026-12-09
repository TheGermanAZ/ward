import { defineAgent } from "eve";

export default defineAgent({
  description:
    "Log forensics specialist. Send it raw structured log lines (JSON) from one or more services plus the question; it returns the error signatures, first-seen times, affected versions and trace IDs, and the most likely failure mechanism. It cannot read the cluster itself, so paste the logs into the message.",
  model: "anthropic/claude-sonnet-5.5",
  reasoning: "medium",
});
