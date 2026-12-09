/**
 * Durable steps for the `canary_rollback` workflow tool.
 *
 * The workflow driver bundle may not import Node.js builtins and must replay deterministically, so
 * it never runs an Effect. Each `"use step"` body below loads `./rollback-program` with a dynamic
 * `import()` (only the step bundle contains it) and runs that step's Effect program on the cached
 * storage runtime. Typed failures a retry cannot fix (`IncidentNotFoundError`,
 * `IncidentServiceMismatchError`, ...) surface as eve's `FatalError`.
 */
import { FatalError } from "eve/workflow";

import type { IncidentRecord, ServiceId } from "../../lib/contracts";

/** Loaded inside each step, so the workflow driver bundle never imports `node:*` modules or Effect runtimes. */
function program() {
  return import("./rollback-program");
}

const fatal = (message: string): Error => new FatalError(message);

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

export interface PostmortemInput {
  readonly plan: RollbackPlan;
  readonly rootCause: string;
  readonly mitigationSoFar: readonly string[];
  readonly rollback: RollbackResult;
  readonly health: HealthCheck;
  readonly narrative: string | undefined;
}

export async function planRollback(request: RollbackRequest): Promise<RollbackPlan> {
  "use step";
  const { planRollbackProgram, runRollbackStep } = await program();
  return runRollbackStep(planRollbackProgram(request), fatal);
}

export async function drainCanary(serviceId: ServiceId): Promise<HealthCheck> {
  "use step";
  const { drainCanaryProgram, runRollbackStep } = await program();
  return runRollbackStep(drainCanaryProgram(serviceId), fatal);
}

export async function performRollback(
  serviceId: ServiceId,
  targetVersion: string | undefined,
): Promise<RollbackResult> {
  "use step";
  const { performRollbackProgram, runRollbackStep } = await program();
  return runRollbackStep(performRollbackProgram(serviceId, targetVersion), fatal);
}

export async function verifyHealth(serviceId: ServiceId): Promise<HealthCheck> {
  "use step";
  const { checkHealthProgram, runRollbackStep } = await program();
  return runRollbackStep(checkHealthProgram(serviceId), fatal);
}

/** Save the postmortem, mark the incident resolved (or still mitigating), and relock the dashboard gate. */
export async function writePostmortem(input: PostmortemInput): Promise<{ postmortemId: string; incidentStatus: string }> {
  "use step";
  const { runRollbackStep, writePostmortemProgram } = await program();
  return runRollbackStep(writePostmortemProgram(input), fatal);
}
