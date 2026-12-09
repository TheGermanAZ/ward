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
 */
import { defineDynamic, defineTool } from "eve/tools";
import { always } from "eve/tools/approval";
import { z } from "zod";

import type { ServiceId } from "../../lib/contracts";
import { executeServiceRollback, getService, SERVICE_IDS, shiftCanaryWeight } from "../lib/chaos-cluster";
import { warRoomState } from "../lib/war-room-state";

const serviceId = z.enum(SERVICE_IDS as [ServiceId, ...ServiceId[]]);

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
  inputSchema: z.object({
    serviceId,
    weightPct: z.number().int().min(0).max(100),
    reason: z.string().min(5).max(500),
  }),
  approval: async ({ toolInput }) => {
    if (!toolInput) return "user-approval";
    const input = toolInput as { serviceId: ServiceId; weightPct: number };
    const current = await getService(input.serviceId);
    return input.weightPct > current.canaryWeightPct ? "user-approval" : "not-applicable";
  },
  outputSchema: z.object({
    serviceId: z.string(),
    incidentId: z.string(),
    activeVersion: z.string(),
    previousVersion: z.string(),
    canaryWeightPct: z.number(),
    status: z.string(),
    errorRatePct: z.number(),
    p99LatencyMs: z.number(),
  }),
  async execute({ serviceId, weightPct }) {
    const incident = assertDiagnosed(serviceId);
    const state = await shiftCanaryWeight(serviceId, weightPct);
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
  inputSchema: z.object({
    serviceId,
    targetVersion: z.string().max(64).optional(),
    reason: z.string().min(5).max(500),
  }),
  approval: always(),
  outputSchema: z.object({
    serviceId: z.string(),
    incidentId: z.string(),
    rolledBackFrom: z.string(),
    rolledBackTo: z.string(),
    status: z.string(),
    errorRatePct: z.number(),
    p99LatencyMs: z.number(),
  }),
  async execute({ serviceId, targetVersion }) {
    const incident = assertDiagnosed(serviceId);
    const { state, rolledBackFrom, rolledBackTo } = await executeServiceRollback(serviceId, targetVersion);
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
