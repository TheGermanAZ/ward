/**
 * The Effect programs behind the `canary_rollback` workflow steps.
 *
 * `rollback-steps.ts` imports this module dynamically inside each `"use step"` body, so the
 * workflow driver bundle never contains Node.js builtins or runs an Effect. Each program needs only
 * `WardStorageService` and the `Clock`, fails with typed errors, and runs in a `ward.rollback.*`
 * span. `runRollbackStep` turns failures a retry cannot fix (unknown incident, wrong service,
 * nothing to roll back) into the workflow's `FatalError`; storage failures stay retryable.
 */
import { Clock, Effect } from "effect";

import type { IncidentRecord, ServiceId } from "../../lib/contracts";
import {
  executeServiceRollbackEffect,
  getServiceEffect,
  recordIncidentEffect,
  renderPostmortemMarkdown,
  requireIncidentEffect,
  runCluster,
  savePostmortemEffect,
  setRemediationGateEffect,
  shiftCanaryWeightEffect,
  type ClusterEnv,
} from "./chaos-cluster";
import { SLO } from "./cluster-constants";
import { IncidentAlreadyResolvedError, IncidentServiceMismatchError, RollbackNoopError } from "./errors";
import type { HealthCheck, PostmortemInput, RollbackPlan, RollbackRequest, RollbackResult } from "./rollback-steps";

const nowIso = Effect.map(Clock.currentTimeMillis, (millis) => new Date(millis).toISOString());

/** Errors that mean the request itself is wrong, so retrying the step cannot help. */
const FATAL_TAGS: ReadonlySet<string> = new Set([
  "IncidentNotFoundError",
  "IncidentServiceMismatchError",
  "IncidentAlreadyResolvedError",
  "RollbackNoopError",
  "ServiceNotFoundError",
  "InvalidRecordIdError",
  "InvalidCanaryWeightError",
]);

export function isFatalRollbackError(error: unknown): boolean {
  return typeof error === "object" && error !== null && FATAL_TAGS.has((error as { _tag?: string })._tag ?? "");
}

/** Run one step's program; fatal typed errors become `toFatal(message)` (eve's `FatalError`). */
export function runRollbackStep<A, E>(
  program: Effect.Effect<A, E, ClusterEnv>,
  toFatal: (message: string) => Error,
): Promise<A> {
  return runCluster(
    program.pipe(Effect.catchIf(isFatalRollbackError, (error) => Effect.die(toFatal((error as Error).message)))),
  );
}

export function planRollbackProgram(request: RollbackRequest) {
  return Effect.gen(function* () {
    const incident = yield* requireIncidentEffect(request.incidentId);
    if (incident.serviceId !== request.serviceId) {
      return yield* new IncidentServiceMismatchError({
        incidentId: incident.incidentId,
        incidentServiceId: incident.serviceId,
        requestedServiceId: request.serviceId,
      });
    }
    if (incident.status === "resolved") {
      return yield* new IncidentAlreadyResolvedError({ incidentId: incident.incidentId });
    }
    const service = yield* getServiceEffect(request.serviceId);
    const to = request.targetVersion ?? service.previousVersion;
    if (to === service.activeVersion) {
      return yield* new RollbackNoopError({ serviceId: request.serviceId, version: to });
    }
    yield* Effect.logInfo("[rollback] planned", incident.incidentId, `${service.activeVersion} → ${to}`);
    return {
      incident,
      from: service.activeVersion,
      to,
      canaryWeightPct: service.canaryWeightPct,
      errorRatePct: service.errorRatePct,
      p99LatencyMs: service.p99LatencyMs,
    } satisfies RollbackPlan;
  }).pipe(Effect.withSpan("ward.rollback.plan", { attributes: { "ward.incident": request.incidentId } }));
}

export function checkHealthProgram(serviceId: ServiceId) {
  return Effect.gen(function* () {
    const service = yield* getServiceEffect(serviceId);
    return {
      healthy: service.errorRatePct < SLO.errorRatePct && service.p99LatencyMs < SLO.p99LatencyMs,
      status: service.status,
      errorRatePct: service.errorRatePct,
      p99LatencyMs: service.p99LatencyMs,
      checkedAt: yield* nowIso,
    } satisfies HealthCheck;
  }).pipe(Effect.withSpan("ward.rollback.verify", { attributes: { "ward.service": serviceId } }));
}

export function drainCanaryProgram(serviceId: ServiceId) {
  return shiftCanaryWeightEffect(serviceId, 0).pipe(
    Effect.andThen(checkHealthProgram(serviceId)),
    Effect.withSpan("ward.rollback.drain", { attributes: { "ward.service": serviceId } }),
  );
}

export function performRollbackProgram(serviceId: ServiceId, targetVersion: string | undefined) {
  return Effect.gen(function* () {
    const { rolledBackFrom, rolledBackTo } = yield* executeServiceRollbackEffect(serviceId, targetVersion);
    yield* Effect.logInfo("[rollback] executed", serviceId, `${rolledBackFrom} → ${rolledBackTo}`);
    return { rolledBackFrom, rolledBackTo, at: yield* nowIso } satisfies RollbackResult;
  }).pipe(Effect.withSpan("ward.rollback.perform", { attributes: { "ward.service": serviceId } }));
}

/** Save the postmortem, mark the incident resolved (or still mitigating), and relock the dashboard gate. */
export function writePostmortemProgram(input: PostmortemInput) {
  return Effect.gen(function* () {
    const now = yield* nowIso;
    const { plan, rollback, health } = input;
    const { resolvedAt: _previous, ...open } = plan.incident;
    const incident: IncidentRecord = health.healthy
      ? { ...open, status: "resolved", resolvedAt: now }
      : { ...open, status: "mitigating" };
    yield* recordIncidentEffect(incident);
    if (health.healthy) yield* setRemediationGateEffect("locked", undefined);

    const mitigationSteps = [
      ...input.mitigationSoFar,
      `Rolled back ${incident.serviceId} ${rollback.rolledBackFrom} → ${rollback.rolledBackTo} after operator approval.`,
      `Verified SLOs: error rate ${health.errorRatePct}%, p99 ${health.p99LatencyMs}ms (${health.status}).`,
    ];
    const title = `Postmortem: ${incident.title}`;
    const saved = yield* savePostmortemEffect({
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
      storageBackend: "local", // savePostmortemEffect stamps the backend that actually stored it
    });
    yield* Effect.logInfo("[rollback] postmortem saved", saved.postmortemId, incident.status);
    return { postmortemId: saved.postmortemId, incidentStatus: incident.status };
  }).pipe(Effect.withSpan("ward.rollback.postmortem", { attributes: { "ward.incident": input.plan.incident.incidentId } }));
}
