/**
 * ward's wire contracts: Effect `Schema`s plus the exact TypeScript types they infer.
 *
 * Browser-safe on purpose: this module imports only `Schema` from `effect` and plain TypeScript (no
 * `node:*`), so the Next.js client components, the telemetry channel, the Chaos Cluster engine and
 * the eve tools all validate against the same definitions.
 */
import { Effect, Schema } from "effect";

export const WARD_ROUTES = {
  cluster: "/eve/v1/telemetry/cluster",
  chaos: "/eve/v1/telemetry/chaos",
  ingest: "/eve/v1/telemetry/ingest",
  incidents: "/eve/v1/telemetry/incidents",
  postmortems: "/eve/v1/telemetry/postmortems",
} as const;

// ---------------------------------------------------------------------------------------------
// Fleet primitives
// ---------------------------------------------------------------------------------------------

export const SERVICE_ID_LIST = ["checkout-api", "auth-edge", "billing-worker", "search-index"] as const;

export const ServiceIdSchema = Schema.Literals(SERVICE_ID_LIST).annotate({
  description: "checkout-api, auth-edge, billing-worker or search-index",
});
export type ServiceId = typeof ServiceIdSchema.Type;

export const ServiceStatusSchema = Schema.Literals(["healthy", "degraded", "critical"]);
export type ServiceStatus = typeof ServiceStatusSchema.Type;

export const StorageBackendSchema = Schema.Literals(["vercel-blob", "local"]);
export type StorageBackend = typeof StorageBackendSchema.Type;

export const SeveritySchema = Schema.Literals(["sev1", "sev2"]);
export type Severity = typeof SeveritySchema.Type;

export const LogLevelSchema = Schema.Literals(["info", "warn", "error"]);
export type LogLevel = typeof LogLevelSchema.Type;

/** A 0–100 traffic share. */
export const PercentSchema = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 }));

// ---------------------------------------------------------------------------------------------
// Services, deploys and logs
// ---------------------------------------------------------------------------------------------

export const DeployRecordSchema = Schema.Struct({
  version: Schema.String,
  commitSha: Schema.String,
  author: Schema.String,
  summary: Schema.String,
  diffPreview: Schema.String,
  deployedAt: Schema.String,
});
export type DeployRecord = typeof DeployRecordSchema.Type;

export const ServiceLogEntrySchema = Schema.Struct({
  timestamp: Schema.String,
  level: LogLevelSchema,
  traceId: Schema.String,
  message: Schema.String,
  metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
export type ServiceLogEntry = typeof ServiceLogEntrySchema.Type;

export const ServiceHealthSchema = Schema.Struct({
  id: ServiceIdSchema,
  name: Schema.String,
  status: ServiceStatusSchema,
  activeVersion: Schema.String,
  previousVersion: Schema.String,
  canaryWeightPct: PercentSchema,
  errorRatePct: Schema.Finite,
  p99LatencyMs: Schema.Finite,
  rps: Schema.Finite,
  errorSeries: Schema.Array(Schema.Finite),
  p99Series: Schema.Array(Schema.Finite),
  recentDeploys: Schema.Array(DeployRecordSchema),
  recentLogs: Schema.Array(ServiceLogEntrySchema),
});
export type ServiceHealth = typeof ServiceHealthSchema.Type;

// ---------------------------------------------------------------------------------------------
// Chaos actions
// ---------------------------------------------------------------------------------------------

export const ChaosActionSchema = Schema.Union([
  Schema.Struct({ action: Schema.Literal("deploy_bad_checkout") }),
  Schema.Struct({ action: Schema.Literal("inject_billing_5xx") }),
  Schema.Struct({ action: Schema.Literal("emit_canary_healthy"), serviceId: Schema.optionalKey(ServiceIdSchema) }),
  Schema.Struct({ action: Schema.Literal("reset_cluster") }),
]);
export type ChaosAction = typeof ChaosActionSchema.Type;
export type ChaosName = ChaosAction["action"];

// ---------------------------------------------------------------------------------------------
// Subscriptions, incidents and postmortems
// ---------------------------------------------------------------------------------------------

export const SubscriptionEventNameSchema = Schema.Literals(["deploy.canary_update", "alert.fired", "slo.recovered"]);
export type SubscriptionEventName = typeof SubscriptionEventNameSchema.Type;

export const SubscriptionSummarySchema = Schema.Struct({
  eventName: SubscriptionEventNameSchema,
  serviceId: ServiceIdSchema,
  subscribedAt: Schema.String,
  lastTriggeredAt: Schema.optionalKey(Schema.String),
  active: Schema.Boolean,
});
export type SubscriptionSummary = typeof SubscriptionSummarySchema.Type;

export const IncidentStatusSchema = Schema.Literals(["open", "mitigating", "resolved"]);
export type IncidentStatus = typeof IncidentStatusSchema.Type;

export const IncidentRecordSchema = Schema.Struct({
  incidentId: Schema.String,
  serviceId: ServiceIdSchema,
  severity: SeveritySchema,
  status: IncidentStatusSchema,
  title: Schema.String,
  suspectedVersion: Schema.optionalKey(Schema.String),
  blastRadiusSummary: Schema.String,
  diagnosedAt: Schema.String,
  resolvedAt: Schema.optionalKey(Schema.String),
  sessionId: Schema.optionalKey(Schema.String),
  isSample: Schema.optionalKey(Schema.Boolean),
});
export type IncidentRecord = typeof IncidentRecordSchema.Type;

export const PostmortemRecordSchema = Schema.Struct({
  postmortemId: Schema.String,
  incidentId: Schema.String,
  serviceId: ServiceIdSchema,
  title: Schema.String,
  rootCause: Schema.String,
  mitigationSteps: Schema.Array(Schema.String),
  rolledBackFrom: Schema.String,
  rolledBackTo: Schema.String,
  createdAt: Schema.String,
  markdown: Schema.String,
  storageBackend: StorageBackendSchema,
});
export type PostmortemRecord = typeof PostmortemRecordSchema.Type;

// ---------------------------------------------------------------------------------------------
// Cluster snapshot and dashboard responses
// ---------------------------------------------------------------------------------------------

export const CodeModeStatsSchema = Schema.Struct({
  bytesInVm: Schema.Int,
  bytesReturnedToModel: Schema.Int,
  servicesCorrelated: Schema.Int,
});
export type CodeModeStats = typeof CodeModeStatsSchema.Type;

export const RemediationGateSchema = Schema.Literals(["locked", "unlocked"]);
export type RemediationGate = typeof RemediationGateSchema.Type;

export const ClusterStateSchema = Schema.Struct({
  updatedAt: Schema.String,
  storageBackend: StorageBackendSchema,
  services: Schema.Array(ServiceHealthSchema),
  remediationGate: RemediationGateSchema,
  activeIncidentId: Schema.optionalKey(Schema.String),
  subscriptions: Schema.Array(SubscriptionSummarySchema),
  codeModeLastStats: Schema.optionalKey(CodeModeStatsSchema),
});
export type ClusterState = typeof ClusterStateSchema.Type;

export const IncidentsResponseSchema = Schema.Struct({
  storageBackend: StorageBackendSchema,
  incidents: Schema.Array(IncidentRecordSchema),
});
export type IncidentsResponse = typeof IncidentsResponseSchema.Type;

export const PostmortemsResponseSchema = Schema.Struct({
  storageBackend: StorageBackendSchema,
  postmortems: Schema.Array(PostmortemRecordSchema),
});
export type PostmortemsResponse = typeof PostmortemsResponseSchema.Type;

// ---------------------------------------------------------------------------------------------
// Telemetry webhook DTOs (`POST /eve/v1/telemetry/ingest`)
// ---------------------------------------------------------------------------------------------

const EventIdSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));

export const AlertFiredEventSchema = Schema.Struct({
  type: Schema.Literal("alert.fired"),
  id: EventIdSchema,
  serviceId: ServiceIdSchema,
  severity: SeveritySchema.pipe(Schema.withDecodingDefaultKey(Effect.succeed("sev1" as const))),
  summary: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
  /** Optional chaos to apply before the alert, so one dashboard click breaks and pages. */
  chaos: Schema.optionalKey(ChaosActionSchema),
  /** Wake (or start) the service's war-room session. Defaults to true. */
  wake: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
});

export const CanaryUpdateEventSchema = Schema.Struct({
  type: Schema.Literal("deploy.canary_update"),
  id: EventIdSchema,
  serviceId: ServiceIdSchema,
  version: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  canaryWeightPct: Schema.optionalKey(PercentSchema),
  healthy: Schema.optionalKey(Schema.Boolean),
});

export const SloRecoveredEventSchema = Schema.Struct({
  type: Schema.Literal("slo.recovered"),
  id: EventIdSchema,
  serviceId: ServiceIdSchema,
  summary: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2000))),
});

export const TelemetryEventSchema = Schema.Union([AlertFiredEventSchema, CanaryUpdateEventSchema, SloRecoveredEventSchema]);
export type TelemetryEvent = typeof TelemetryEventSchema.Type;

/** Every write route answers a failure with this shape. */
export const TelemetryErrorResponseSchema = Schema.Struct({
  ok: Schema.Literal(false),
  code: Schema.String,
  error: Schema.String,
});
export type TelemetryErrorResponse = typeof TelemetryErrorResponseSchema.Type;
