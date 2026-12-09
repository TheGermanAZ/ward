/**
 * `canary_rollback`: the durable, verified rollback for a diagnosed sev1 incident.
 *
 * One Workflow run per call, surviving restarts and redeploys:
 *   1. plan (step)          read the service and incident, refuse a mismatch
 *   2. ctx.ask              pause, holding no compute, until a person approves, drains, or cancels
 *   3. rollback (step)      executeServiceRollback
 *   4. sleep + verify       durable 2s waits, up to 3 health checks, then a soak check
 *   5. postmortem-writer    optional narrative from the subagent (falls back to the template)
 *   6. postmortem (step)    savePostmortem + resolve the incident + relock the dashboard gate
 *
 * The steps live in `lib/rollback-steps.ts` so this module stays free of Node.js builtins.
 * Steps can't touch `defineState`, so `hooks/warroom.ts` relocks the session's remediation gate
 * from this call's `call.settled` event.
 *
 * Offered only while a sev1 incident is diagnosed: `defineDynamic` returns the top-level workflow
 * tool constant, as eve requires, or `null`.
 *
 * The `"use workflow"` body stays deterministic: it only calls the `"use step"` helpers, `ctx.ask`,
 * `ctx.agent` and `sleep`. The Effect programs run inside the steps; this module only builds its
 * Effect `Schema`s at load time and hands eve their Standard Schema form.
 */
import { Schema } from "effect";
import { defineDynamic, defineWorkflowTool } from "eve/tools";
import { sleep } from "eve/workflow";

import { ServiceIdSchema } from "../../lib/contracts";
import { toEveSchema } from "../lib/effect-schema";
import {
  drainCanary,
  performRollback,
  planRollback,
  verifyHealth,
  writePostmortem,
} from "../lib/rollback-steps";
import { warRoomState } from "../lib/war-room-state";

const CanaryRollbackInput = Schema.Struct({
  incidentId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
    description: "The incidentId confirm_incident returned.",
  }),
  serviceId: ServiceIdSchema,
  targetVersion: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(64)).annotate({ description: "Defaults to the service's previous version." }),
  ),
  rootCause: Schema.String.check(Schema.isMinLength(10), Schema.isMaxLength(2000)).annotate({
    description: "The root cause, citing the evidence (logs, diff lines).",
  }),
  mitigationSoFar: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(500)))
      .check(Schema.isMaxLength(10))
      .annotate({ description: "Mitigation already done, such as draining the canary to 0%." }),
  ),
});

/** The structured reply requested from the `postmortem-writer` subagent. */
const PostmortemNarrative = toEveSchema(
  Schema.Struct({ narrative: Schema.String.check(Schema.isMaxLength(4000)) }),
);

const canary_rollback = defineWorkflowTool({
  description: [
    "Roll back the diagnosed service after a person approves, verify its SLOs over several health checks,",
    "and write a structured postmortem. Preferred remediation for a sev1 caused by a bad deploy.",
    "The call waits for the person's answer; tell them an approval prompt is open.",
  ].join(" "),
  inputSchema: toEveSchema(CanaryRollbackInput),
  async execute(input, ctx) {
    "use workflow";
    const mitigationSoFar = input.mitigationSoFar ?? [];
    const plan = await planRollback({
      incidentId: input.incidentId,
      serviceId: input.serviceId,
      targetVersion: input.targetVersion,
    });

    const answer = await ctx.ask({
      title: `Roll back ${input.serviceId}?`,
      prompt: [
        `Incident ${plan.incident.incidentId} (${plan.incident.severity.toUpperCase()}): ${plan.incident.title}`,
        `Roll ${input.serviceId} back ${plan.from} → ${plan.to}.`,
        `Now: error rate ${plan.errorRatePct}%, p99 ${plan.p99LatencyMs}ms, ${plan.from} at ${plan.canaryWeightPct}% of traffic.`,
        `Root cause: ${input.rootCause}`,
      ].join("\n"),
      display: "confirmation",
      options: [
        { id: "approve", label: `Roll back to ${plan.to}`, style: "danger" },
        {
          id: "drain",
          label: "Drain canary to 0% only",
          description: "Stop customer impact now and keep the deploy for debugging.",
        },
        { id: "cancel", label: "Cancel" },
      ],
    });

    if (answer.status !== "answered" || answer.optionId === undefined || answer.optionId === "cancel") {
      return {
        outcome: "cancelled" as const,
        incidentId: input.incidentId,
        serviceId: input.serviceId,
        reason: answer.status === "answered" ? (answer.text ?? "Operator cancelled.") : answer.status,
      };
    }

    if (answer.optionId === "drain") {
      return {
        outcome: "drained" as const,
        incidentId: input.incidentId,
        serviceId: input.serviceId,
        health: await drainCanary(input.serviceId),
      };
    }

    const rollback = await performRollback(input.serviceId, input.targetVersion);

    // Durable waits: no compute is held, and a restart resumes here.
    let health = await verifyHealth(input.serviceId);
    for (let attempt = 1; attempt <= 3 && !health.healthy; attempt++) {
      await sleep("2s");
      health = await verifyHealth(input.serviceId);
    }
    if (health.healthy) {
      await sleep("2s"); // soak once more before declaring recovery
      health = await verifyHealth(input.serviceId);
    }

    let narrative: string | undefined;
    try {
      const response = await ctx.agent("postmortem-writer").send(
        JSON.stringify({
          incident: plan.incident,
          rootCause: input.rootCause,
          rollback,
          health,
          mitigationSoFar,
        }),
        { outputSchema: PostmortemNarrative, signal: ctx.abortSignal },
      );
      const result = await response.result();
      narrative = result.data?.narrative ?? result.reply;
    } catch {
      narrative = undefined; // the templated postmortem is complete on its own
    }

    const postmortem = await writePostmortem({
      plan,
      rootCause: input.rootCause,
      mitigationSoFar,
      rollback,
      health,
      narrative,
    });

    return {
      outcome: health.healthy ? ("rolled_back" as const) : ("rolled_back_unhealthy" as const),
      incidentId: input.incidentId,
      serviceId: input.serviceId,
      rolledBackFrom: rollback.rolledBackFrom,
      rolledBackTo: rollback.rolledBackTo,
      health,
      postmortemId: postmortem.postmortemId,
      incidentStatus: postmortem.incidentStatus,
    };
  },
});

export { canary_rollback };

export default defineDynamic(() => {
  const { remediationGate, activeIncident } = warRoomState.get();
  return remediationGate === "unlocked" && activeIncident?.severity === "sev1" ? canary_rollback : null;
});
