/**
 * Severity-gated remediation tools.
 *
 * Before `confirm_incident` records a diagnosis, this returns `null`: the model is not offered,
 * and cannot call, any tool that changes production. Once `hooks/warroom.ts` unlocks the gate:
 *
 * - sev2 → `shift_canary_traffic` only (drain or re-weight a canary).
 * - sev1 → `shift_canary_traffic` and `rollback_release` (an immediate, approval-gated rollback).
 *
 * The verified, postmortem-writing rollback is `canary_rollback` (see `canary_rollback.ts`), gated the
 * same way. Both tools also refuse any service other than the diagnosed one.
 *
 * Schemas are Effect `Schema`s bridged with `toEveSchema`; the approval check decodes the raw tool
 * input with `Schema.decodeUnknownEffect` and executions run Chaos Cluster Effect programs.
 */
import { Effect, Option, Schema } from "effect";
import { defineDynamic, defineTool } from "eve/tools";
import { always } from "eve/tools/approval";

import { ServiceIdSchema, type ServiceId } from "../../lib/contracts";
import {
  executeServiceRollbackEffect,
  getServiceEffect,
  runCluster,
  shiftCanaryWeightEffect,
} from "../lib/chaos-cluster";
import { toEveSchema } from "../lib/effect-schema";
import { warRoomState } from "../lib/war-room-state";

const Reason = Schema.String.check(Schema.isMinLength(5), Schema.isMaxLength(500));

const ShiftCanaryInput = Schema.Struct({
  serviceId: ServiceIdSchema,
  weightPct: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  reason: Reason,
});

const RollbackReleaseInput = Schema.Struct({
  serviceId: ServiceIdSchema,
  targetVersion: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  reason: Reason,
});

/**
 * Raising a canary's weight needs a person; draining or holding it does not. Input that does not
 * decode (or a cluster that cannot be read) falls back to asking.
 */
function canaryApproval(toolInput: unknown) {
  return Effect.gen(function* () {
    const input = yield* Schema.decodeUnknownEffect(ShiftCanaryInput)(toolInput);
    const current = yield* getServiceEffect(input.serviceId);
    return input.weightPct > current.canaryWeightPct ? ("user-approval" as const) : ("not-applicable" as const);
  }).pipe(
    Effect.option,
    Effect.map(Option.getOrElse(() => "user-approval" as const)),
    Effect.withSpan("ward.tool.shift_canary_traffic.approval"),
  );
}

function assertDiagnosed(target: ServiceId) {
  const { remediationGate, activeIncident } = warRoomState.get();
  if (remediationGate !== "unlocked" || !activeIncident) {
    throw new Error("No diagnosed incident. Record the diagnosis with confirm_incident first.");
  }
  if (activeIncident.serviceId !== target) {
    throw new Error(
      `The diagnosed incident ${activeIncident.incidentId} is on ${activeIncident.serviceId}, not ${target}. Diagnose ${target} separately.`,
    );
  }
  return activeIncident;
}

export const shift_canary_traffic = defineTool({
  description: [
    "Set the share of traffic (0-100%) a service's newest version receives; the rest goes to its previous version.",
    "Draining a bad canary to 0% stops customer impact in seconds without a rollback.",
    "Raising the weight above its current value needs a person's approval.",
  ].join(" "),
  inputSchema: toEveSchema(ShiftCanaryInput),
  approval: async ({ toolInput }) => {
    if (!toolInput) return "user-approval";
    return runCluster(canaryApproval(toolInput));
  },
  outputSchema: toEveSchema(
    Schema.Struct({
      serviceId: Schema.String,
      incidentId: Schema.String,
      activeVersion: Schema.String,
      previousVersion: Schema.String,
      canaryWeightPct: Schema.Finite,
      status: Schema.String,
      errorRatePct: Schema.Finite,
      p99LatencyMs: Schema.Finite,
    }),
  ),
  async execute({ serviceId, weightPct }) {
    const incident = assertDiagnosed(serviceId);
    const state = await runCluster(
      shiftCanaryWeightEffect(serviceId, weightPct).pipe(Effect.withSpan("ward.tool.shift_canary_traffic")),
    );
    const service = state.services.find((candidate) => candidate.id === serviceId)!;
    return {
      serviceId,
      incidentId: incident.incidentId,
      activeVersion: service.activeVersion,
      previousVersion: service.previousVersion,
      canaryWeightPct: service.canaryWeightPct,
      status: service.status,
      errorRatePct: service.errorRatePct,
      p99LatencyMs: service.p99LatencyMs,
    };
  },
});

export const rollback_release = defineTool({
  description: [
    "Immediately roll a service back to a known-good version (default: its previous version).",
    "Always asks a person to approve. Prefer canary_rollback, which also verifies health and writes the",
    "postmortem; use this only when the user wants an immediate rollback without verification.",
  ].join(" "),
  inputSchema: toEveSchema(RollbackReleaseInput),
  approval: always(),
  outputSchema: toEveSchema(
    Schema.Struct({
      serviceId: Schema.String,
      incidentId: Schema.String,
      rolledBackFrom: Schema.String,
      rolledBackTo: Schema.String,
      status: Schema.String,
      errorRatePct: Schema.Finite,
      p99LatencyMs: Schema.Finite,
    }),
  ),
  async execute({ serviceId, targetVersion }) {
    const incident = assertDiagnosed(serviceId);
    const { state, rolledBackFrom, rolledBackTo } = await runCluster(
      executeServiceRollbackEffect(serviceId, targetVersion).pipe(Effect.withSpan("ward.tool.rollback_release")),
    );
    const service = state.services.find((candidate) => candidate.id === serviceId)!;
    return {
      serviceId,
      incidentId: incident.incidentId,
      rolledBackFrom,
      rolledBackTo,
      status: service.status,
      errorRatePct: service.errorRatePct,
      p99LatencyMs: service.p99LatencyMs,
    };
  },
});

export default defineDynamic(() => {
  const { remediationGate, activeIncident } = warRoomState.get();
  if (remediationGate !== "unlocked" || activeIncident === null) return null;
  const tools: Record<string, typeof shift_canary_traffic | typeof rollback_release> = { shift_canary_traffic };
  if (activeIncident.severity === "sev1") tools.rollback_release = rollback_release;
  return tools;
});
