/**
 * Chaos Cluster: the simulated production fleet that ward's war-room agent watches and repairs.
 *
 * Four services (`checkout-api`, `auth-edge`, `billing-worker`, `search-index`) carry synthetic
 * but realistic telemetry: error rate, p99 latency, RPS, 30-point series, deploy history with diffs,
 * and structured logs. Chaos actions break or heal the fleet so the agent has something to diagnose:
 *
 * - `deploy_bad_checkout`: ships `checkout-api v2.14.3` to a 50% canary. The diff leaks DB pool
 *   connections on the retry path and raises retries 3 → 10 without backoff: a retry storm that also
 *   spills onto `auth-edge` token checks.
 * - `inject_billing_5xx`: the upstream payment processor starts returning 503s to `billing-worker`.
 *   No deploy is involved, so a rollback is the wrong fix (a deliberate red herring).
 * - `emit_canary_healthy`: the named service's canary reports healthy and its SLOs recover.
 * - `reset_cluster`: everything back to baseline.
 *
 * Every operation is an Effect program (`*Effect` exports) that needs only `WardStorageService` and
 * the `Clock`: it decodes stored documents with `Schema.decodeUnknownEffect`, fails with the typed
 * errors in `./errors`, and runs in a `ward.cluster.*` span. The Promise facades with the original
 * names (`getClusterState`, `applyChaosAction`, `executeServiceRollback`, ...) run those programs on
 * the cached storage runtime, so `"use step"` helpers, channels, schedules and tests keep calling
 * plain async functions. An explicit `dataDir` (unit tests) selects local storage in that directory;
 * otherwise `./storage` decides (Vercel Blob with `BLOB_READ_WRITE_TOKEN`, else `WARD_DATA_DIR`).
 *
 * This module never reads `defineState` and never imports `eve`.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

import { Clock, Config, Effect, Exit, Match, Redacted, Schema } from "effect";

import {
  ClusterStateSchema,
  IncidentRecordSchema,
  PostmortemRecordSchema,
  ServiceIdSchema,
  type ChaosAction,
  type ClusterState,
  type DeployRecord,
  type IncidentRecord,
  type PostmortemRecord,
  type ServiceHealth,
  type ServiceId,
  type ServiceLogEntry,
  type ServiceStatus,
  type StorageBackend,
  type SubscriptionSummary,
} from "../../lib/contracts";
import { SERVICE_IDS, SLO } from "./cluster-constants";
import {
  ClusterDecodeError,
  IncidentNotFoundError,
  InvalidCanaryWeightError,
  InvalidRecordIdError,
  RollbackNoopError,
  ServiceNotFoundError,
  WebhookSignatureError,
  type StorageError,
} from "./errors";
import {
  getDecodedEffect,
  putJSONEffect,
  runWardStorage,
  WardStorageService,
  withStorage,
} from "./storage";

export type { ChaosAction, ClusterState, IncidentRecord, PostmortemRecord, ServiceId };

// ---------------------------------------------------------------------------------------------
// Fleet definition
// ---------------------------------------------------------------------------------------------

export { SERVICE_IDS, SLO } from "./cluster-constants";

const SERIES_LENGTH = 30;

interface Baseline {
  readonly name: string;
  readonly errorRatePct: number;
  readonly p99LatencyMs: number;
  readonly rps: number;
  readonly activeVersion: string;
  readonly previousVersion: string;
}

const BASELINES: Record<ServiceId, Baseline> = {
  "checkout-api": {
    name: "Checkout API",
    errorRatePct: 0.21,
    p99LatencyMs: 182,
    rps: 1240,
    activeVersion: "v2.14.2",
    previousVersion: "v2.14.1",
  },
  "auth-edge": {
    name: "Auth Edge",
    errorRatePct: 0.08,
    p99LatencyMs: 46,
    rps: 5310,
    activeVersion: "v5.3.0",
    previousVersion: "v5.2.9",
  },
  "billing-worker": {
    name: "Billing Worker",
    errorRatePct: 0.12,
    p99LatencyMs: 410,
    rps: 210,
    activeVersion: "v1.9.4",
    previousVersion: "v1.9.3",
  },
  "search-index": {
    name: "Search Index",
    errorRatePct: 0.05,
    p99LatencyMs: 96,
    rps: 2890,
    activeVersion: "v3.1.7",
    previousVersion: "v3.1.6",
  },
};

/** Faults the chaos actions inject. Stored beside the state and stripped from API responses. */
const FaultSchema = Schema.Literals(["checkout_pool_leak", "billing_upstream_5xx", "auth_retry_spillover"]);
type Fault = typeof FaultSchema.Type;

const BAD_CHECKOUT_VERSION = "v2.14.3";

const BASELINE_DEPLOYS: Record<ServiceId, readonly DeployRecord[]> = {
  "checkout-api": [
    {
      version: "v2.14.2",
      commitSha: "8c41f0e",
      author: "maya.chen",
      summary: "Cache tax tables per region",
      diffPreview: [
        "--- a/src/tax/rates.ts",
        "+++ b/src/tax/rates.ts",
        "@@ -12,6 +12,9 @@ export async function ratesFor(region: Region) {",
        "+  const cached = rateCache.get(region);",
        "+  if (cached && cached.expiresAt > now()) return cached.rates;",
        "   const rates = await db.query(RATES_SQL, [region]);",
      ].join("\n"),
      deployedAt: "2026-12-07T16:05:00.000Z",
    },
    {
      version: "v2.14.1",
      commitSha: "f2a9d13",
      author: "jo.okafor",
      summary: "Bump stripe-node to 19.2",
      diffPreview: [
        "--- a/package.json",
        "+++ b/package.json",
        '-    "stripe": "19.1.0",',
        '+    "stripe": "19.2.0",',
      ].join("\n"),
      deployedAt: "2026-12-05T10:42:00.000Z",
    },
  ],
  "auth-edge": [
    {
      version: "v5.3.0",
      commitSha: "1be77c2",
      author: "sam.rivera",
      summary: "Rotate JWKS cache every 10m",
      diffPreview: [
        "--- a/edge/jwks.ts",
        "+++ b/edge/jwks.ts",
        "-const JWKS_TTL_MS = 30 * 60_000;",
        "+const JWKS_TTL_MS = 10 * 60_000;",
      ].join("\n"),
      deployedAt: "2026-12-06T09:15:00.000Z",
    },
  ],
  "billing-worker": [
    {
      version: "v1.9.4",
      commitSha: "c09e5aa",
      author: "lee.park",
      summary: "Emit invoice.finalized metrics",
      diffPreview: [
        "--- a/worker/invoices.ts",
        "+++ b/worker/invoices.ts",
        '+  metrics.increment("invoice.finalized", { plan: invoice.plan });',
      ].join("\n"),
      deployedAt: "2026-12-02T14:30:00.000Z",
    },
  ],
  "search-index": [
    {
      version: "v3.1.7",
      commitSha: "77d2b19",
      author: "ana.silva",
      summary: "Reindex synonyms nightly",
      diffPreview: [
        "--- a/jobs/synonyms.ts",
        "+++ b/jobs/synonyms.ts",
        '-  schedule: "0 */6 * * *",',
        '+  schedule: "0 3 * * *",',
      ].join("\n"),
      deployedAt: "2026-12-04T03:00:00.000Z",
    },
  ],
};

const BAD_CHECKOUT_DEPLOY: Omit<DeployRecord, "deployedAt"> = {
  version: BAD_CHECKOUT_VERSION,
  commitSha: "d3adb33",
  author: "release-bot",
  summary: "Retry transient payment-intent failures more aggressively",
  diffPreview: [
    "--- a/src/payments/charge.ts",
    "+++ b/src/payments/charge.ts",
    "@@ -40,18 +40,17 @@ export async function createPaymentIntent(order: Order) {",
    "-  const MAX_ATTEMPTS = 3;",
    "+  const MAX_ATTEMPTS = 10;",
    "   for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {",
    "     const conn = await pool.acquire();",
    "-    try {",
    "-      return await stripe.paymentIntents.create(toIntent(order), { connection: conn });",
    "-    } catch (error) {",
    "-      if (!isTransient(error)) throw error;",
    "-      await backoff(attempt); // 100ms * 2^attempt with jitter",
    "-    } finally {",
    "-      pool.release(conn);",
    "-    }",
    "+    try {",
    "+      return await stripe.paymentIntents.create(toIntent(order), { connection: conn });",
    "+    } catch (error) {",
    "+      if (!isTransient(error)) throw error;",
    "+      // retry immediately: transient errors clear fast",
    "+    }",
    "   }",
  ].join("\n"),
};

// ---------------------------------------------------------------------------------------------
// Stored document shape
// ---------------------------------------------------------------------------------------------

const StoredClusterSchema = Schema.Struct({
  version: Schema.Literal(1),
  state: ClusterStateSchema,
  faults: Schema.Record(Schema.String, FaultSchema),
});

interface StoredCluster {
  readonly version: 1;
  readonly state: ClusterState;
  readonly faults: Partial<Record<ServiceId, Fault>>;
}

const CLUSTER_KEY = "cluster/state.json";
const INCIDENT_PREFIX = "incidents/";
const POSTMORTEM_PREFIX = "postmortems/";

/** The storage requirement of every cluster program. */
export type ClusterEnv = WardStorageService;

// ---------------------------------------------------------------------------------------------
// Telemetry synthesis (deterministic: no Math.random, so tests and evals are stable)
// ---------------------------------------------------------------------------------------------

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Small deterministic wobble so series look alive without randomness. */
function wobble(seed: number, index: number, amplitude: number): number {
  return Math.sin(seed * 12.9898 + index * 0.7) * amplitude;
}

function seedOf(id: ServiceId): number {
  return SERVICE_IDS.indexOf(id) + 1;
}

function baselineSeries(id: ServiceId, value: number, spread: number): number[] {
  const seed = seedOf(id);
  return Array.from({ length: SERIES_LENGTH }, (_, index) =>
    round(Math.max(0, value + wobble(seed, index, spread))),
  );
}

/** Shift `count` points toward `target` onto the end of `series`, keeping its length. */
function rampTo(series: readonly number[], target: number, count = 6): number[] {
  const start = series.at(-1) ?? target;
  const next = Array.from({ length: count }, (_, index) =>
    round(start + ((target - start) * (index + 1)) / count),
  );
  return [...series, ...next].slice(-SERIES_LENGTH);
}

interface Metrics {
  readonly errorRatePct: number;
  readonly p99LatencyMs: number;
  readonly rps: number;
}

function metricsFor(id: ServiceId, fault: Fault | undefined, canaryWeightPct: number): Metrics {
  const base = BASELINES[id];
  const weight = Math.min(100, Math.max(0, canaryWeightPct)) / 100;
  switch (fault) {
    case "checkout_pool_leak":
      // Only the canary's share of traffic hits the leaking code path.
      return {
        errorRatePct: round(base.errorRatePct + 37.4 * weight),
        p99LatencyMs: Math.round(base.p99LatencyMs + 4460 * weight),
        rps: Math.round(base.rps * (1 + 1.8 * weight)), // retries inflate request volume
      };
    case "auth_retry_spillover":
      return {
        errorRatePct: round(base.errorRatePct + 2.6),
        p99LatencyMs: Math.round(base.p99LatencyMs + 690),
        rps: Math.round(base.rps * 1.45),
      };
    case "billing_upstream_5xx":
      return {
        errorRatePct: round(base.errorRatePct + 8.9),
        p99LatencyMs: Math.round(base.p99LatencyMs + 1890),
        rps: base.rps,
      };
    default:
      return {
        errorRatePct: base.errorRatePct,
        p99LatencyMs: base.p99LatencyMs,
        rps: base.rps,
      };
  }
}

export function statusFor(errorRatePct: number, p99LatencyMs: number): ServiceStatus {
  if (errorRatePct >= SLO.criticalErrorRatePct) return "critical";
  if (errorRatePct >= SLO.errorRatePct || p99LatencyMs >= SLO.p99LatencyMs) return "degraded";
  return "healthy";
}

function minutesAgo(now: Date, minutes: number): string {
  return new Date(now.getTime() - minutes * 60_000).toISOString();
}

function traceId(id: ServiceId, n: number): string {
  return `${id.slice(0, 3)}-${(seedOf(id) * 7919 + n * 104729).toString(16).padStart(8, "0")}`;
}

function logsFor(id: ServiceId, fault: Fault | undefined, version: string, now: Date): ServiceLogEntry[] {
  const healthy: ServiceLogEntry[] = [
    {
      timestamp: minutesAgo(now, 4),
      level: "info",
      traceId: traceId(id, 1),
      message: "health check passed",
      metadata: { version },
    },
    {
      timestamp: minutesAgo(now, 2),
      level: "info",
      traceId: traceId(id, 2),
      message: "request served",
      metadata: { route: "/healthz", status: 200, durationMs: Math.round(BASELINES[id].p99LatencyMs / 3) },
    },
  ];
  switch (fault) {
    case "checkout_pool_leak":
      return [
        ...healthy,
        {
          timestamp: minutesAgo(now, 9),
          level: "info",
          traceId: traceId(id, 3),
          message: `deploy ${BAD_CHECKOUT_VERSION} started canary at 50%`,
          metadata: { version: BAD_CHECKOUT_VERSION, commitSha: BAD_CHECKOUT_DEPLOY.commitSha },
        },
        {
          timestamp: minutesAgo(now, 6),
          level: "warn",
          traceId: traceId(id, 4),
          message: "db pool usage high",
          metadata: { version: BAD_CHECKOUT_VERSION, inUse: 96, max: 100, waiting: 41 },
        },
        {
          timestamp: minutesAgo(now, 5),
          level: "warn",
          traceId: traceId(id, 5),
          message: "retrying createPaymentIntent without backoff",
          metadata: { version: BAD_CHECKOUT_VERSION, attempt: 7, maxAttempts: 10 },
        },
        {
          timestamp: minutesAgo(now, 3),
          level: "error",
          traceId: traceId(id, 6),
          message: "PoolTimeoutError: timed out acquiring connection after 5000ms",
          metadata: { version: BAD_CHECKOUT_VERSION, inUse: 100, max: 100, waiting: 388 },
        },
        {
          timestamp: minutesAgo(now, 2),
          level: "error",
          traceId: traceId(id, 7),
          message: "POST /v1/checkout failed: 503 upstream connection pool exhausted",
          metadata: { version: BAD_CHECKOUT_VERSION, status: 503, durationMs: 5012 },
        },
        {
          timestamp: minutesAgo(now, 1),
          level: "error",
          traceId: traceId(id, 8),
          message: "leaked connection detected: acquired without release on retry path",
          metadata: { version: BAD_CHECKOUT_VERSION, file: "src/payments/charge.ts", line: 47 },
        },
      ];
    case "auth_retry_spillover":
      return [
        ...healthy,
        {
          timestamp: minutesAgo(now, 4),
          level: "warn",
          traceId: traceId(id, 3),
          message: "token introspection QPS from checkout-api 3.1x normal",
          metadata: { caller: "checkout-api", ratio: 3.1 },
        },
        {
          timestamp: minutesAgo(now, 2),
          level: "error",
          traceId: traceId(id, 4),
          message: "429 rate limited introspection for checkout-api",
          metadata: { caller: "checkout-api", status: 429 },
        },
      ];
    case "billing_upstream_5xx":
      return [
        ...healthy,
        {
          timestamp: minutesAgo(now, 5),
          level: "error",
          traceId: traceId(id, 3),
          message: "payment processor returned 503 Service Unavailable",
          metadata: { upstream: "payments.processor.example", status: 503, version },
        },
        {
          timestamp: minutesAgo(now, 3),
          level: "warn",
          traceId: traceId(id, 4),
          message: "invoice finalize job requeued (attempt 3/5)",
          metadata: { queue: "invoices", backlog: 1840 },
        },
        {
          timestamp: minutesAgo(now, 1),
          level: "error",
          traceId: traceId(id, 5),
          message: "upstream status page: processor partial outage in us-east",
          metadata: { upstream: "payments.processor.example", lastDeploy: "6 days ago" },
        },
      ];
    default:
      return healthy;
  }
}

function baselineService(id: ServiceId, now: Date): ServiceHealth {
  const base = BASELINES[id];
  return {
    id,
    name: base.name,
    status: "healthy",
    activeVersion: base.activeVersion,
    previousVersion: base.previousVersion,
    canaryWeightPct: 100,
    errorRatePct: base.errorRatePct,
    p99LatencyMs: base.p99LatencyMs,
    rps: base.rps,
    errorSeries: baselineSeries(id, base.errorRatePct, base.errorRatePct * 0.25),
    p99Series: baselineSeries(id, base.p99LatencyMs, base.p99LatencyMs * 0.08),
    recentDeploys: BASELINE_DEPLOYS[id],
    recentLogs: logsFor(id, undefined, base.activeVersion, now),
  };
}

/** Recompute a service's metrics, status, series and logs after its fault or weight changed. */
function recompute(
  service: ServiceHealth,
  fault: Fault | undefined,
  now: Date,
  overrides: Partial<ServiceHealth> = {},
): ServiceHealth {
  const next = { ...service, ...overrides };
  const metrics = metricsFor(service.id, fault, next.canaryWeightPct);
  return {
    ...next,
    ...metrics,
    status: statusFor(metrics.errorRatePct, metrics.p99LatencyMs),
    errorSeries: rampTo(service.errorSeries, metrics.errorRatePct),
    p99Series: rampTo(service.p99Series, metrics.p99LatencyMs),
    recentLogs: logsFor(service.id, fault, next.activeVersion, now),
  };
}

// ---------------------------------------------------------------------------------------------
// Sample history (pre-seeded so the dashboard and the postmortem list are never empty)
// ---------------------------------------------------------------------------------------------

const SAMPLE_INCIDENT: IncidentRecord = {
  incidentId: "INC-SAMPLE-0001",
  serviceId: "search-index",
  severity: "sev2",
  status: "resolved",
  title: "Search latency regression after synonym reindex",
  suspectedVersion: "v3.1.6",
  blastRadiusSummary:
    "search-index p99 rose from 96ms to 1.4s for 22 minutes; storefront search timed out for ~6% of queries. Checkout unaffected.",
  diagnosedAt: "2026-11-28T03:14:00.000Z",
  resolvedAt: "2026-11-28T03:36:00.000Z",
  isSample: true,
};

function samplePostmortem(backend: "vercel-blob" | "local"): PostmortemRecord {
  const mitigationSteps = [
    "Shifted canary traffic for search-index v3.1.6 to 0%.",
    "Rolled back search-index v3.1.6 → v3.1.5.",
    "Verified p99 back under 100ms for 10 minutes.",
    "Moved the synonym reindex to 03:00 UTC (v3.1.7).",
  ];
  return {
    postmortemId: "PM-SAMPLE-0001",
    incidentId: SAMPLE_INCIDENT.incidentId,
    serviceId: "search-index",
    title: "Postmortem: search latency regression after synonym reindex (sample)",
    rootCause:
      "v3.1.6 ran the synonym reindex every 6 hours during peak traffic, saturating shard CPU and pushing p99 above 1s.",
    mitigationSteps,
    rolledBackFrom: "v3.1.6",
    rolledBackTo: "v3.1.5",
    createdAt: "2026-11-28T04:02:00.000Z",
    markdown: renderPostmortemMarkdown({
      title: "Postmortem: search latency regression after synonym reindex (sample)",
      incident: SAMPLE_INCIDENT,
      rootCause:
        "v3.1.6 ran the synonym reindex every 6 hours during peak traffic, saturating shard CPU and pushing p99 above 1s.",
      mitigationSteps,
      rolledBackFrom: "v3.1.6",
      rolledBackTo: "v3.1.5",
      verification: "p99 96ms, error rate 0.05% after 10 minutes.",
    }),
    storageBackend: backend,
  };
}

// ---------------------------------------------------------------------------------------------
// Load and save
// ---------------------------------------------------------------------------------------------

function freshCluster(
  now: Date,
  backend: StorageBackend,
  subscriptions: readonly SubscriptionSummary[] = [],
): StoredCluster {
  return {
    version: 1,
    faults: {},
    state: {
      updatedAt: now.toISOString(),
      storageBackend: backend,
      services: SERVICE_IDS.map((id) => baselineService(id, now)),
      remediationGate: "locked",
      subscriptions,
    },
  };
}

const currentDate = Effect.map(Clock.currentTimeMillis, (millis) => new Date(millis));

/** Write a fresh baseline plus the sample incident and postmortem. */
const seedCluster = Effect.gen(function* () {
  const storage = yield* WardStorageService;
  const fresh = freshCluster(yield* currentDate, storage.backend);
  yield* putJSONEffect(CLUSTER_KEY, fresh);
  yield* putJSONEffect(`${INCIDENT_PREFIX}${SAMPLE_INCIDENT.incidentId}.json`, SAMPLE_INCIDENT);
  yield* putJSONEffect(`${POSTMORTEM_PREFIX}PM-SAMPLE-0001.json`, samplePostmortem(storage.backend));
  return fresh;
}).pipe(Effect.withSpan("ward.cluster.seed"));

/** The stored cluster, seeding it on first read or when the stored document no longer decodes. */
const loadCluster: Effect.Effect<StoredCluster, StorageError, ClusterEnv> = Effect.gen(function* () {
  const stored = yield* getDecodedEffect(CLUSTER_KEY, StoredClusterSchema).pipe(
    Effect.catchTag("ClusterDecodeError", (error) =>
      Effect.logWarning("[chaos-cluster] stored cluster is unreadable; reseeding", error.issue).pipe(Effect.as(null)),
    ),
  );
  return stored ?? (yield* seedCluster);
}).pipe(Effect.withSpan("ward.cluster.load"));

/**
 * Load, transform and save the cluster under the cluster document's lock. `fn` returns the next
 * cluster plus any extra result the caller needs (such as the versions a rollback moved between).
 */
function updateCluster<A, E>(
  operation: string,
  fn: (cluster: StoredCluster, now: Date) => Effect.Effect<readonly [StoredCluster, A], E>,
): Effect.Effect<readonly [ClusterState, A], E | StorageError, ClusterEnv> {
  return withStorage((storage) =>
    storage.withLock(
      CLUSTER_KEY,
      Effect.gen(function* () {
        const cluster = yield* loadCluster;
        const now = yield* currentDate;
        const [next, extra] = yield* fn(cluster, now);
        const saved: StoredCluster = {
          ...next,
          state: { ...next.state, updatedAt: now.toISOString(), storageBackend: storage.backend },
        };
        yield* putJSONEffect(CLUSTER_KEY, saved);
        return [saved.state, extra] as const;
      }).pipe(Effect.provideService(WardStorageService, storage)),
    ),
  ).pipe(Effect.withSpan(`ward.cluster.${operation}`));
}

/** `updateCluster` for pure transitions that return only the next cluster. */
function mutateCluster(
  operation: string,
  fn: (cluster: StoredCluster, now: Date) => StoredCluster,
): Effect.Effect<ClusterState, StorageError, ClusterEnv> {
  return Effect.map(
    updateCluster(operation, (cluster, now) => Effect.succeed([fn(cluster, now), undefined] as const)),
    ([state]) => state,
  );
}

function mapService(
  cluster: StoredCluster,
  id: ServiceId,
  fn: (service: ServiceHealth) => ServiceHealth,
): StoredCluster {
  return {
    ...cluster,
    state: {
      ...cluster.state,
      services: cluster.state.services.map((service) => (service.id === id ? fn(service) : service)),
    },
  };
}

function withFault(cluster: StoredCluster, id: ServiceId, fault: Fault | undefined): StoredCluster {
  const faults = { ...cluster.faults };
  if (fault === undefined) delete faults[id];
  else faults[id] = fault;
  return { ...cluster, faults };
}

/** Healing checkout-api (rollback, drain or healthy canary) also ends its retry storm on auth-edge. */
function clearAuthSpillover(cluster: StoredCluster, now: Date): StoredCluster {
  if (cluster.faults["auth-edge"] !== "auth_retry_spillover") return cluster;
  return mapService(withFault(cluster, "auth-edge", undefined), "auth-edge", (service) =>
    recompute(service, undefined, now),
  );
}

export const isServiceId: (value: unknown) => value is ServiceId = Schema.is(ServiceIdSchema);

function requireService(state: ClusterState, id: ServiceId): Effect.Effect<ServiceHealth, ServiceNotFoundError> {
  const service = state.services.find((candidate) => candidate.id === id);
  return service ? Effect.succeed(service) : Effect.fail(new ServiceNotFoundError({ serviceId: id }));
}

function validateRecordId(id: string): Effect.Effect<string, InvalidRecordIdError> {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id) ? Effect.succeed(id) : Effect.fail(new InvalidRecordIdError({ id }));
}

/** Drop `undefined` values so optional keys validate and serialize the same way. */
function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}

// ---------------------------------------------------------------------------------------------
// Chaos transitions (pure) and their dispatch
// ---------------------------------------------------------------------------------------------

type Transition = (cluster: StoredCluster, now: Date) => StoredCluster;

const deployBadCheckout: Transition = (cluster, now) => {
  let next = withFault(cluster, "checkout-api", "checkout_pool_leak");
  next = withFault(next, "auth-edge", "auth_retry_spillover");
  next = mapService(next, "checkout-api", (service) =>
    recompute(service, "checkout_pool_leak", now, {
      previousVersion: service.activeVersion === BAD_CHECKOUT_VERSION ? service.previousVersion : service.activeVersion,
      activeVersion: BAD_CHECKOUT_VERSION,
      canaryWeightPct: 50,
      recentDeploys: [
        { ...BAD_CHECKOUT_DEPLOY, deployedAt: minutesAgo(now, 9) },
        ...service.recentDeploys.filter((deploy) => deploy.version !== BAD_CHECKOUT_VERSION),
      ].slice(0, 5),
    }),
  );
  return mapService(next, "auth-edge", (service) => recompute(service, "auth_retry_spillover", now));
};

const injectBilling5xx: Transition = (cluster, now) =>
  mapService(withFault(cluster, "billing-worker", "billing_upstream_5xx"), "billing-worker", (service) =>
    recompute(service, "billing_upstream_5xx", now),
  );

const healCanary =
  (serviceId: ServiceId): Transition =>
  (cluster, now) => {
    const next = mapService(withFault(cluster, serviceId, undefined), serviceId, (service) =>
      recompute(service, undefined, now),
    );
    return serviceId === "checkout-api" ? clearAuthSpillover(next, now) : next;
  };

const resetCluster: Transition = (cluster, now) =>
  freshCluster(now, cluster.state.storageBackend, cluster.state.subscriptions);

/** The transition for a chaos action, matched exhaustively on its `action` tag. */
export function chaosTransition(action: ChaosAction): Transition {
  return Match.value(action).pipe(
    Match.when({ action: "deploy_bad_checkout" }, () => deployBadCheckout),
    Match.when({ action: "inject_billing_5xx" }, () => injectBilling5xx),
    Match.when({ action: "emit_canary_healthy" }, ({ serviceId }) => healCanary(serviceId ?? "checkout-api")),
    Match.when({ action: "reset_cluster" }, () => resetCluster),
    Match.exhaustive,
  );
}

// ---------------------------------------------------------------------------------------------
// Effect API
// ---------------------------------------------------------------------------------------------

/** The current cluster, creating and seeding it on first read. */
export const getClusterStateEffect: Effect.Effect<ClusterState, StorageError, ClusterEnv> = Effect.map(
  loadCluster,
  (cluster) => cluster.state,
).pipe(Effect.withSpan("ward.cluster.state"));

export function getServiceEffect(
  serviceId: ServiceId,
): Effect.Effect<ServiceHealth, StorageError | ServiceNotFoundError, ClusterEnv> {
  return Effect.flatMap(getClusterStateEffect, (state) => requireService(state, serviceId)).pipe(
    Effect.withSpan("ward.cluster.service", { attributes: { "ward.service": serviceId } }),
  );
}

export function applyChaosActionEffect(action: ChaosAction): Effect.Effect<ClusterState, StorageError, ClusterEnv> {
  return mutateCluster(`chaos.${action.action}`, chaosTransition(action));
}

export interface RollbackOutcome {
  readonly state: ClusterState;
  readonly rolledBackFrom: string;
  readonly rolledBackTo: string;
}

export function executeServiceRollbackEffect(
  serviceId: ServiceId,
  targetVersion?: string,
): Effect.Effect<RollbackOutcome, StorageError | ServiceNotFoundError | RollbackNoopError, ClusterEnv> {
  return updateCluster("rollback", (cluster, now) =>
    Effect.gen(function* () {
      const service = yield* requireService(cluster.state, serviceId);
      const rolledBackFrom = service.activeVersion;
      const rolledBackTo = targetVersion ?? service.previousVersion;
      if (rolledBackTo === rolledBackFrom) {
        return yield* new RollbackNoopError({ serviceId, version: rolledBackFrom });
      }
      // A rollback only cures faults a deploy introduced. An upstream outage survives it.
      const fault = cluster.faults[serviceId];
      const curedFault = fault === "checkout_pool_leak" ? undefined : fault;
      let next = withFault(cluster, serviceId, curedFault);
      next = mapService(next, serviceId, (current) =>
        recompute(current, curedFault, now, {
          activeVersion: rolledBackTo,
          previousVersion: rolledBackFrom,
          canaryWeightPct: 100,
          recentLogs: [],
        }),
      );
      if (serviceId === "checkout-api") next = clearAuthSpillover(next, now);
      return [next, { rolledBackFrom, rolledBackTo }] as const;
    }),
  ).pipe(Effect.map(([state, versions]) => ({ state, ...versions })));
}

/**
 * Set the share of traffic (0–100) the newest version (`activeVersion`) receives; the rest goes to
 * `previousVersion`. Draining a bad canary to 0% stops the bleeding without a rollback.
 */
export function shiftCanaryWeightEffect(
  serviceId: ServiceId,
  weightPct: number,
): Effect.Effect<ClusterState, StorageError | InvalidCanaryWeightError, ClusterEnv> {
  if (!Number.isFinite(weightPct) || weightPct < 0 || weightPct > 100) {
    return Effect.fail(new InvalidCanaryWeightError({ weightPct }));
  }
  return mutateCluster("canary", (cluster, now) => {
    const next = mapService(cluster, serviceId, (service) =>
      recompute(service, cluster.faults[serviceId], now, { canaryWeightPct: Math.round(weightPct) }),
    );
    // With the leaking canary drained, its retry storm on auth-edge stops too.
    return serviceId === "checkout-api" && weightPct === 0 ? clearAuthSpillover(next, now) : next;
  });
}

export function setRemediationGateEffect(
  gate: ClusterState["remediationGate"],
  activeIncidentId: string | undefined,
): Effect.Effect<ClusterState, StorageError, ClusterEnv> {
  return mutateCluster("gate", (cluster) => {
    const { activeIncidentId: _previous, ...rest } = cluster.state;
    return {
      ...cluster,
      state: { ...rest, remediationGate: gate, ...(activeIncidentId === undefined ? {} : { activeIncidentId }) },
    };
  });
}

export function recordSubscriptionEffect(
  summary: SubscriptionSummary,
): Effect.Effect<ClusterState, StorageError, ClusterEnv> {
  return mutateCluster("subscription", (cluster) => {
    const others = cluster.state.subscriptions.filter(
      (existing) => !(existing.eventName === summary.eventName && existing.serviceId === summary.serviceId),
    );
    return { ...cluster, state: { ...cluster.state, subscriptions: [...others, compact(summary)] } };
  });
}

export function markSubscriptionTriggeredEffect(
  eventName: SubscriptionSummary["eventName"],
  serviceId: ServiceId,
  at: string,
): Effect.Effect<ClusterState, StorageError, ClusterEnv> {
  return mutateCluster("subscription.triggered", (cluster) => ({
    ...cluster,
    state: {
      ...cluster.state,
      subscriptions: cluster.state.subscriptions.map((subscription) =>
        subscription.eventName === eventName && subscription.serviceId === serviceId
          ? { ...subscription, lastTriggeredAt: at }
          : subscription,
      ),
    },
  }));
}

export function recordCodeModeStatsEffect(
  stats: NonNullable<ClusterState["codeModeLastStats"]>,
): Effect.Effect<ClusterState, StorageError, ClusterEnv> {
  return mutateCluster("codeMode", (cluster) => ({
    ...cluster,
    state: { ...cluster.state, codeModeLastStats: stats },
  }));
}

/** Decode every `.json` record directly under `prefix`, skipping (and logging) unreadable ones. */
function listRecords<S extends Schema.Codec<any, any, never, never>>(
  prefix: string,
  schema: S,
): Effect.Effect<Array<S["Type"]>, StorageError, ClusterEnv> {
  return Effect.gen(function* () {
    yield* loadCluster;
    const objects = yield* withStorage((storage) => storage.list(prefix));
    const keys = objects
      .map((object) => object.key)
      .filter((key) => key.endsWith(".json") && !key.slice(prefix.length).includes("/"));
    const records = yield* Effect.forEach(
      keys,
      (key) =>
        getDecodedEffect(key, schema).pipe(
          Effect.catchTag("ClusterDecodeError", (error) =>
            Effect.logWarning("[chaos-cluster] skipping unreadable record", error.key, error.issue).pipe(Effect.as(null)),
          ),
        ),
      { concurrency: 8 },
    );
    return records.filter((record): record is S["Type"] => record !== null);
  });
}

export const listIncidentsEffect: Effect.Effect<IncidentRecord[], StorageError, ClusterEnv> = Effect.map(
  listRecords(INCIDENT_PREFIX, IncidentRecordSchema),
  (records) => records.sort((a, b) => b.diagnosedAt.localeCompare(a.diagnosedAt)),
).pipe(Effect.withSpan("ward.cluster.incidents.list"));

export function getIncidentEffect(
  incidentId: string,
): Effect.Effect<IncidentRecord | null, StorageError | ClusterDecodeError | InvalidRecordIdError, ClusterEnv> {
  return Effect.gen(function* () {
    const id = yield* validateRecordId(incidentId);
    yield* loadCluster;
    return yield* getDecodedEffect(`${INCIDENT_PREFIX}${id}.json`, IncidentRecordSchema);
  }).pipe(Effect.withSpan("ward.cluster.incidents.get", { attributes: { "ward.incident": incidentId } }));
}

/** Like `getIncidentEffect`, but a missing incident is an `IncidentNotFoundError`. */
export function requireIncidentEffect(
  incidentId: string,
): Effect.Effect<
  IncidentRecord,
  StorageError | ClusterDecodeError | InvalidRecordIdError | IncidentNotFoundError,
  ClusterEnv
> {
  return Effect.flatMap(getIncidentEffect(incidentId), (incident) =>
    incident ? Effect.succeed(incident) : Effect.fail(new IncidentNotFoundError({ incidentId })),
  );
}

/** Create or overwrite an incident by `incidentId`, validating it against `IncidentRecordSchema`. */
export function recordIncidentEffect(
  incident: IncidentRecord,
): Effect.Effect<IncidentRecord, StorageError | ClusterDecodeError | InvalidRecordIdError, ClusterEnv> {
  return Effect.gen(function* () {
    const id = yield* validateRecordId(incident.incidentId);
    const key = `${INCIDENT_PREFIX}${id}.json`;
    const valid = yield* Schema.decodeUnknownEffect(IncidentRecordSchema)(compact(incident)).pipe(
      Effect.mapError((error) => new ClusterDecodeError({ key, issue: error.message })),
    );
    yield* loadCluster;
    yield* putJSONEffect(key, valid);
    return valid;
  }).pipe(Effect.withSpan("ward.cluster.incidents.record", { attributes: { "ward.incident": incident.incidentId } }));
}

export const listPostmortemsEffect: Effect.Effect<PostmortemRecord[], StorageError, ClusterEnv> = Effect.map(
  listRecords(POSTMORTEM_PREFIX, PostmortemRecordSchema),
  (records) => records.sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
).pipe(Effect.withSpan("ward.cluster.postmortems.list"));

/** Create or overwrite a postmortem by `postmortemId`, stamping the backend that stored it. */
export function savePostmortemEffect(
  pm: PostmortemRecord,
): Effect.Effect<PostmortemRecord, StorageError | ClusterDecodeError | InvalidRecordIdError, ClusterEnv> {
  return Effect.gen(function* () {
    const id = yield* validateRecordId(pm.postmortemId);
    const key = `${POSTMORTEM_PREFIX}${id}.json`;
    const storage = yield* WardStorageService;
    const saved = yield* Schema.decodeUnknownEffect(PostmortemRecordSchema)({
      ...compact(pm),
      storageBackend: storage.backend,
    }).pipe(Effect.mapError((error) => new ClusterDecodeError({ key, issue: error.message })));
    yield* loadCluster;
    yield* putJSONEffect(key, saved);
    return saved;
  }).pipe(Effect.withSpan("ward.cluster.postmortems.save", { attributes: { "ward.postmortem": pm.postmortemId } }));
}

/** Services currently breaching an SLO. */
export function breachingServices(state: ClusterState): ServiceHealth[] {
  return state.services.filter((service) => service.status !== "healthy");
}

// ---------------------------------------------------------------------------------------------
// Promise facades (same names and signatures as before the Effect refactor)
// ---------------------------------------------------------------------------------------------

/** Run a cluster program: on local storage in `dataDir` when given, else on the configured backend. */
export function runCluster<A, E>(program: Effect.Effect<A, E, ClusterEnv>, dataDir?: string): Promise<A> {
  return runWardStorage(program, dataDir);
}

/** The current cluster, creating and seeding it on first read. */
export function getClusterState(dataDir?: string): Promise<ClusterState> {
  return runCluster(getClusterStateEffect, dataDir);
}

/** One service's health; rejects with `ServiceNotFoundError` for an unknown ID. */
export function getService(serviceId: ServiceId, dataDir?: string): Promise<ServiceHealth> {
  return runCluster(getServiceEffect(serviceId), dataDir);
}

/** Apply a chaos action from the dashboard or the telemetry channel. */
export function applyChaosAction(action: ChaosAction, dataDir?: string): Promise<ClusterState> {
  return runCluster(applyChaosActionEffect(action), dataDir);
}

/**
 * Roll `serviceId` back to `targetVersion` (default: its previous version), clearing the fault the
 * bad version carried and returning all traffic to the restored version.
 */
export function executeServiceRollback(
  serviceId: ServiceId,
  targetVersion?: string,
  dataDir?: string,
): Promise<RollbackOutcome> {
  return runCluster(executeServiceRollbackEffect(serviceId, targetVersion), dataDir);
}

export function shiftCanaryWeight(serviceId: ServiceId, weightPct: number, dataDir?: string): Promise<ClusterState> {
  return runCluster(shiftCanaryWeightEffect(serviceId, weightPct), dataDir);
}

/** Open or clear the remediation gate the dashboard shows (the agent's own gate lives in session state). */
export function setRemediationGate(
  gate: ClusterState["remediationGate"],
  activeIncidentId: string | undefined,
  dataDir?: string,
): Promise<ClusterState> {
  return runCluster(setRemediationGateEffect(gate, activeIncidentId), dataDir);
}

/** Record or refresh one subscription for the dashboard's subscription list. */
export function recordSubscription(summary: SubscriptionSummary, dataDir?: string): Promise<ClusterState> {
  return runCluster(recordSubscriptionEffect(summary), dataDir);
}

/** Stamp `lastTriggeredAt` on the subscriptions matching an emitted event. */
export function markSubscriptionTriggered(
  eventName: SubscriptionSummary["eventName"],
  serviceId: ServiceId,
  at: string,
  dataDir?: string,
): Promise<ClusterState> {
  return runCluster(markSubscriptionTriggeredEffect(eventName, serviceId, at), dataDir);
}

/** Save the latest Code Mode correlation stats for the dashboard. */
export function recordCodeModeStats(
  stats: NonNullable<ClusterState["codeModeLastStats"]>,
  dataDir?: string,
): Promise<ClusterState> {
  return runCluster(recordCodeModeStatsEffect(stats), dataDir);
}

export function listIncidents(dataDir?: string): Promise<IncidentRecord[]> {
  return runCluster(listIncidentsEffect, dataDir);
}

export function getIncident(incidentId: string, dataDir?: string): Promise<IncidentRecord | null> {
  return runCluster(getIncidentEffect(incidentId), dataDir);
}

/** Create or overwrite an incident by `incidentId`. */
export function recordIncident(incident: IncidentRecord, dataDir?: string): Promise<IncidentRecord> {
  return runCluster(recordIncidentEffect(incident), dataDir);
}

export function listPostmortems(dataDir?: string): Promise<PostmortemRecord[]> {
  return runCluster(listPostmortemsEffect, dataDir);
}

/** Create or overwrite a postmortem by `postmortemId`, stamping the backend that stored it. */
export function savePostmortem(pm: PostmortemRecord, dataDir?: string): Promise<PostmortemRecord> {
  return runCluster(savePostmortemEffect(pm), dataDir);
}

// ---------------------------------------------------------------------------------------------
// Postmortem rendering
// ---------------------------------------------------------------------------------------------

export interface PostmortemDraft {
  readonly title: string;
  readonly incident: IncidentRecord;
  readonly rootCause: string;
  readonly mitigationSteps: readonly string[];
  readonly rolledBackFrom: string;
  readonly rolledBackTo: string;
  readonly verification: string;
  readonly narrative?: string;
}

export function renderPostmortemMarkdown(draft: PostmortemDraft): string {
  const { incident } = draft;
  const lines = [
    `# ${draft.title}`,
    "",
    `- **Incident:** ${incident.incidentId} (${incident.severity.toUpperCase()})`,
    `- **Service:** ${incident.serviceId}`,
    `- **Diagnosed:** ${incident.diagnosedAt}`,
    ...(incident.resolvedAt ? [`- **Resolved:** ${incident.resolvedAt}`] : []),
    `- **Rollback:** ${draft.rolledBackFrom} → ${draft.rolledBackTo}`,
    "",
    "## Impact",
    "",
    incident.blastRadiusSummary,
    "",
    "## Root cause",
    "",
    draft.rootCause,
    "",
    "## Mitigation",
    "",
    ...draft.mitigationSteps.map((step, index) => `${index + 1}. ${step}`),
    "",
    "## Verification",
    "",
    draft.verification,
  ];
  if (draft.narrative) lines.push("", "## Narrative", "", draft.narrative);
  lines.push("", "## Follow-ups", "", "- Add a regression test for the failure mode above.", "- Gate the canary on pool saturation and retry-rate SLOs.");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------
// Telemetry webhook signatures (HMAC-SHA256, `sha256=<hex>`)
// ---------------------------------------------------------------------------------------------

export const TELEMETRY_SIGNATURE_HEADER = "x-ward-signature";

/** `WARD_TELEMETRY_SECRET`, redacted so it never prints; `None` when unset. */
export const telemetrySecretConfig = Config.option(Config.Redacted("WARD_TELEMETRY_SECRET"));

export type TelemetrySecret = string | Redacted.Redacted<string>;

function reveal(secret: TelemetrySecret): string {
  return Redacted.isRedacted(secret) ? Redacted.value(secret) : secret;
}

/** Sign a raw request body: `sha256=<hex HMAC-SHA256(secret, body)>`. */
export function signTelemetryPayload(rawBody: string, secret: TelemetrySecret): string {
  return `sha256=${createHmac("sha256", reveal(secret)).update(rawBody, "utf8").digest("hex")}`;
}

/** Constant-time check of a `sha256=<hex>` signature over the exact raw body. */
export function verifyTelemetrySignatureEffect(
  rawBody: string,
  signatureHeader: string | null,
  secret: TelemetrySecret | undefined,
): Effect.Effect<void, WebhookSignatureError> {
  return Effect.gen(function* () {
    const key = secret === undefined ? "" : reveal(secret);
    if (!key) return yield* new WebhookSignatureError({ reason: "missing_secret" });
    if (!signatureHeader) return yield* new WebhookSignatureError({ reason: "missing_header" });
    const match = /^sha256=([0-9a-f]{64})$/i.exec(signatureHeader.trim());
    if (!match) return yield* new WebhookSignatureError({ reason: "malformed" });
    const expected = Buffer.from(signTelemetryPayload(rawBody, key).slice("sha256=".length), "hex");
    const received = Buffer.from(match[1]!.toLowerCase(), "hex");
    if (expected.length !== received.length || !timingSafeEqual(expected, received)) {
      return yield* new WebhookSignatureError({ reason: "mismatch" });
    }
  }).pipe(Effect.withSpan("ward.cluster.verifySignature"));
}

/** Boolean form of `verifyTelemetrySignatureEffect`. */
export function verifyTelemetrySignature(
  rawBody: string,
  signatureHeader: string | null,
  secret: TelemetrySecret,
): boolean {
  return Exit.isSuccess(Effect.runSyncExit(verifyTelemetrySignatureEffect(rawBody, signatureHeader, secret)));
}
