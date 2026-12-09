export const WARD_ROUTES = {
  cluster: "/eve/v1/telemetry/cluster",
  chaos: "/eve/v1/telemetry/chaos",
  ingest: "/eve/v1/telemetry/ingest",
  incidents: "/eve/v1/telemetry/incidents",
  postmortems: "/eve/v1/telemetry/postmortems",
} as const;

export type ServiceId =
  | "checkout-api"
  | "auth-edge"
  | "billing-worker"
  | "search-index";

export type ServiceStatus = "healthy" | "degraded" | "critical";

export interface DeployRecord {
  readonly version: string;
  readonly commitSha: string;
  readonly author: string;
  readonly summary: string;
  readonly diffPreview: string;
  readonly deployedAt: string;
}

export interface ServiceLogEntry {
  readonly timestamp: string;
  readonly level: "info" | "warn" | "error";
  readonly traceId: string;
  readonly message: string;
  readonly metadata?: Record<string, unknown>;
}

export interface ServiceHealth {
  readonly id: ServiceId;
  readonly name: string;
  readonly status: ServiceStatus;
  readonly activeVersion: string;
  readonly previousVersion: string;
  readonly canaryWeightPct: number;
  readonly errorRatePct: number;
  readonly p99LatencyMs: number;
  readonly rps: number;
  readonly errorSeries: readonly number[];
  readonly p99Series: readonly number[];
  readonly recentDeploys: readonly DeployRecord[];
  readonly recentLogs: readonly ServiceLogEntry[];
}

export type ChaosAction =
  | { readonly action: "deploy_bad_checkout" }
  | { readonly action: "inject_billing_5xx" }
  | { readonly action: "emit_canary_healthy"; readonly serviceId?: ServiceId }
  | { readonly action: "reset_cluster" };

export interface SubscriptionSummary {
  readonly eventName: "deploy.canary_update" | "alert.fired" | "slo.recovered";
  readonly serviceId: ServiceId;
  readonly subscribedAt: string;
  readonly lastTriggeredAt?: string;
  readonly active: boolean;
}

export interface IncidentRecord {
  readonly incidentId: string;
  readonly serviceId: ServiceId;
  readonly severity: "sev1" | "sev2";
  readonly status: "open" | "mitigating" | "resolved";
  readonly title: string;
  readonly suspectedVersion?: string;
  readonly blastRadiusSummary: string;
  readonly diagnosedAt: string;
  readonly resolvedAt?: string;
  readonly sessionId?: string;
  readonly isSample?: boolean;
}

export interface PostmortemRecord {
  readonly postmortemId: string;
  readonly incidentId: string;
  readonly serviceId: ServiceId;
  readonly title: string;
  readonly rootCause: string;
  readonly mitigationSteps: readonly string[];
  readonly rolledBackFrom: string;
  readonly rolledBackTo: string;
  readonly createdAt: string;
  readonly markdown: string;
  readonly storageBackend: "vercel-blob" | "local";
}

export interface ClusterState {
  readonly updatedAt: string;
  readonly storageBackend: "vercel-blob" | "local";
  readonly services: readonly ServiceHealth[];
  readonly remediationGate: "locked" | "unlocked";
  readonly activeIncidentId?: string;
  readonly subscriptions: readonly SubscriptionSummary[];
  readonly codeModeLastStats?: {
    readonly bytesInVm: number;
    readonly bytesReturnedToModel: number;
    readonly servicesCorrelated: number;
  };
}

export interface IncidentsResponse {
  readonly storageBackend: "vercel-blob" | "local";
  readonly incidents: readonly IncidentRecord[];
}

export interface PostmortemsResponse {
  readonly storageBackend: "vercel-blob" | "local";
  readonly postmortems: readonly PostmortemRecord[];
}
