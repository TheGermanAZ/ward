/**
 * Durable steps for the `canary_rollback` workflow tool.
 *
 * The Chaos Cluster uses `node:fs`, `node:path` and `node:crypto`, and the workflow driver bundle may
 * not import Node.js builtins (the body replays deterministically in a sandbox). So each step loads
 * the cluster with a dynamic `import()` inside its own body, which only the step bundle contains.
 */
import { FatalError } from "eve/workflow";

import type { IncidentRecord, ServiceId } from "../../lib/contracts";
import { SLO } from "./cluster-constants";

/** Loaded inside each step, so the workflow driver bundle never imports `node:*` modules. */
function cluster() {
  return import("./chaos-cluster");
}

export interface RollbackRequest {
  readonly incidentId: string;
  readonly serviceId: ServiceId;
  readonly targetVersion?: string;
}

export interface RollbackPlan {
  readonly incident: IncidentRecord;
  readonly from: string;
  readonly to: string;
  readonly canaryWeightPct: number;
  readonly errorRatePct: number;
  readonly p99LatencyMs: number;
}

export interface HealthCheck {
  readonly healthy: boolean;
  readonly status: string;
  readonly errorRatePct: number;
  readonly p99LatencyMs: number;
  readonly checkedAt: string;
}

export interface RollbackResult {
  readonly rolledBackFrom: string;
  readonly rolledBackTo: string;
  readonly at: string;
}

export async function planRollback(request: RollbackRequest): Promise<RollbackPlan> {
  "use step";
  const { getIncident, getService } = await cluster();
  const incident = await getIncident(request.incidentId);
  if (!incident) {
    throw new FatalError(`Unknown incident ${request.incidentId}. Use the incidentId confirm_incident returned.`);
  }
  if (incident.serviceId !== request.serviceId) {
    throw new FatalError(`Incident ${incident.incidentId} is on ${incident.serviceId}, not ${request.serviceId}.`);
  }
  if (incident.status === "resolved") throw new FatalError(`Incident ${incident.incidentId} is already resolved.`);
  const service = await getService(request.serviceId);
  const to = request.targetVersion ?? service.previousVersion;
  if (to === service.activeVersion) {
    throw new FatalError(`${request.serviceId} already runs ${to}; nothing to roll back.`);
  }
  return {
    incident,
    from: service.activeVersion,
    to,
    canaryWeightPct: service.canaryWeightPct,
    errorRatePct: service.errorRatePct,
    p99LatencyMs: service.p99LatencyMs,
  };
}

export async function drainCanary(serviceId: ServiceId): Promise<HealthCheck> {
  "use step";
  const { shiftCanaryWeight } = await cluster();
  await shiftCanaryWeight(serviceId, 0);
  return checkHealth(serviceId);
}

export async function performRollback(
  serviceId: ServiceId,
  targetVersion: string | undefined,
): Promise<RollbackResult> {
  "use step";
  const { executeServiceRollback } = await cluster();
  const { rolledBackFrom, rolledBackTo } = await executeServiceRollback(serviceId, targetVersion);
  return { rolledBackFrom, rolledBackTo, at: new Date().toISOString() };
}

export async function verifyHealth(serviceId: ServiceId): Promise<HealthCheck> {
  "use step";
  return checkHealth(serviceId);
}

async function checkHealth(serviceId: ServiceId): Promise<HealthCheck> {
  const { getService } = await cluster();
  const service = await getService(serviceId);
  return {
    healthy: service.errorRatePct < SLO.errorRatePct && service.p99LatencyMs < SLO.p99LatencyMs,
    status: service.status,
    errorRatePct: service.errorRatePct,
    p99LatencyMs: service.p99LatencyMs,
    checkedAt: new Date().toISOString(),
  };
}

export interface PostmortemInput {
  readonly plan: RollbackPlan;
  readonly rootCause: string;
  readonly mitigationSoFar: readonly string[];
  readonly rollback: RollbackResult;
  readonly health: HealthCheck;
  readonly narrative: string | undefined;
}

/** Save the postmortem, mark the incident resolved (or still mitigating), and relock the dashboard gate. */
export async function writePostmortem(input: PostmortemInput): Promise<{ postmortemId: string; incidentStatus: string }> {
  "use step";
  const { recordIncident, renderPostmortemMarkdown, savePostmortem, setRemediationGate } = await cluster();
  const now = new Date().toISOString();
  const { plan, rollback, health } = input;
  const incident: IncidentRecord = {
    ...plan.incident,
    status: health.healthy ? "resolved" : "mitigating",
    resolvedAt: health.healthy ? now : undefined,
  };
  await recordIncident(incident);
  if (health.healthy) await setRemediationGate("locked", undefined);

  const mitigationSteps = [
    ...input.mitigationSoFar,
    `Rolled back ${incident.serviceId} ${rollback.rolledBackFrom} → ${rollback.rolledBackTo} after operator approval.`,
    `Verified SLOs: error rate ${health.errorRatePct}%, p99 ${health.p99LatencyMs}ms (${health.status}).`,
  ];
  const title = `Postmortem: ${incident.title}`;
  const saved = await savePostmortem({
    postmortemId: `PM-${incident.incidentId}`,
    incidentId: incident.incidentId,
    serviceId: incident.serviceId,
    title,
    rootCause: input.rootCause,
    mitigationSteps,
    rolledBackFrom: rollback.rolledBackFrom,
    rolledBackTo: rollback.rolledBackTo,
    createdAt: now,
    markdown: renderPostmortemMarkdown({
      title,
      incident,
      rootCause: input.rootCause,
      mitigationSteps,
      rolledBackFrom: rollback.rolledBackFrom,
      rolledBackTo: rollback.rolledBackTo,
      verification: `${health.healthy ? "Healthy" : "Still breaching SLOs"} at ${health.checkedAt}: error rate ${health.errorRatePct}% (SLO < ${SLO.errorRatePct}%), p99 ${health.p99LatencyMs}ms (SLO < ${SLO.p99LatencyMs}ms).`,
      narrative: input.narrative,
    }),
    storageBackend: "local", // savePostmortem stamps the backend that actually stored it
  });
  return { postmortemId: saved.postmortemId, incidentStatus: incident.status };
}
