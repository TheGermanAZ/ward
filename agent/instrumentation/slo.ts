/**
 * SLO instrumentation for the war room itself: how long tool calls take (including approval waits),
 * which remediation calls ran, and how turns end. Metadata only; it never records tool content.
 */
import { defineInstrumentation } from "eve/instrumentation";

const REMEDIATION = new Set(["canary_rollback", "rollback_release", "shift_canary_traffic", "confirm_incident"]);

interface CallTimer {
  readonly name: string;
  readonly startedAt: number;
}

export default defineInstrumentation({
  tracePolicy: () => ({ emit: true, recordInputs: false, recordOutputs: false }),
  events: {
    "call.requested": (event, ctx) => {
      ctx.state.set({ name: event.toolName, startedAt: Date.now() } satisfies CallTimer);
    },
    "call.settled": (event, ctx) => {
      const started = ctx.state.get() as CallTimer | undefined;
      if (started === undefined) return;
      const durationMs = Date.now() - started.startedAt;
      const record = {
        metric: "ward.call",
        tool: started.name,
        outcome: event.outcome,
        durationMs,
        remediation: REMEDIATION.has(started.name),
      };
      if (record.remediation || event.outcome !== "completed") console.info("[ward.slo]", record);
    },
    "turn.settled": (event) => {
      if (event.outcome === "failed") console.warn("[ward.slo]", { metric: "ward.turn", outcome: event.outcome });
    },
  },
});
