/**
 * Cluster constants with no Node.js imports, so the durable workflow bundle (which may not import
 * `node:*` builtins) can share them with the rest of the agent.
 */
import { SERVICE_ID_LIST, type ServiceId } from "../../lib/contracts";

export const SERVICE_IDS: readonly ServiceId[] = SERVICE_ID_LIST;

/** SLO thresholds the war room, the schedule and the rollback verifier all share. */
export const SLO = {
  /** Above this error rate a service is degraded. */
  errorRatePct: 1,
  /** Above this error rate a service is critical. */
  criticalErrorRatePct: 5,
  /** Above this p99 a service is degraded. */
  p99LatencyMs: 800,
} as const;
