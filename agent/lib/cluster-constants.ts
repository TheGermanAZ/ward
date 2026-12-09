/**
 * Cluster constants with no Node.js imports, so the durable workflow bundle (which may not import
 * `node:*` builtins) can share them with the rest of the agent.
 */
import type { ServiceId } from "../../lib/contracts";

export const SERVICE_IDS: readonly ServiceId[] = [
  "checkout-api",
  "auth-edge",
  "billing-worker",
  "search-index",
];

/** The same list typed as a non-empty tuple, for `z.enum(...)`. */
export const SERVICE_ID_TUPLE = SERVICE_IDS as [ServiceId, ...ServiceId[]];

/** SLO thresholds the war room, the schedule and the rollback verifier all share. */
export const SLO = {
  /** Above this error rate a service is degraded. */
  errorRatePct: 1,
  /** Above this error rate a service is critical. */
  criticalErrorRatePct: 5,
  /** Above this p99 a service is degraded. */
  p99LatencyMs: 800,
} as const;
