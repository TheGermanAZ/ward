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
 * Storage: with an explicit `dataDir` (unit tests) documents are plain JSON files under that
 * directory. Otherwise `./storage` decides: Vercel Blob when `BLOB_READ_WRITE_TOKEN` is set, or
 * `WARD_DATA_DIR` / `.data/ward/` on local disk.
 *
 * This module never reads `defineState` and never imports `eve`, so workflow steps, channel
 * routes, schedules and Vitest can all call it.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import type {
  ChaosAction,
  ClusterState,
  DeployRecord,
  IncidentRecord,
  PostmortemRecord,
  ServiceHealth,
  ServiceId,
  ServiceLogEntry,
  ServiceStatus,
  SubscriptionSummary,
} from "../../lib/contracts";
import { SERVICE_IDS, SLO } from "./cluster-constants";
import { getJSON, listObjects, putJSON, storageBackend } from "./storage";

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
type Fault = "checkout_pool_leak" | "billing_upstream_5xx" | "auth_retry_spillover";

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

interface StoredCluster {
  readonly version: 1;
  readonly state: ClusterState;
  readonly faults: Partial<Record<ServiceId, Fault>>;
}

const CLUSTER_KEY = "cluster/state.json";
const INCIDENT_PREFIX = "incidents/";
const POSTMORTEM_PREFIX = "postmortems/";

// ---------------------------------------------------------------------------------------------
// Storage adapter: explicit dataDir (tests) or ./storage (Blob or local default)
// ---------------------------------------------------------------------------------------------

interface DocStore {
  readonly backend: "vercel-blob" | "local";
  get<T>(key: string): Promise<T | null>;
  put(key: string, value: unknown): Promise<void>;
  /** Keys under `prefix`. */
  list(prefix: string): Promise<string[]>;
}

function storeFor(dataDir?: string): DocStore {
  if (dataDir === undefined) {
    return {
      backend: storageBackend(),
      get: (key) => getJSON(key),
      async put(key, value) {
        await putJSON(key, value);
      },
      async list(prefix) {
        return (await listObjects(prefix)).map((object) => object.key);
      },
    };
  }
  const root = resolve(dataDir);
  return {
    backend: "local",
    async get<T>(key: string) {
      try {
        return JSON.parse(await readFile(join(root, key), "utf8")) as T;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    async put(key, value) {
      const path = join(root, key);
      await mkdir(dirname(path), { recursive: true });
      const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
      await rename(tmp, path);
    },
    async list(prefix) {
      const dir = join(root, prefix);
      try {
        const names = await readdir(dir);
        return names.filter((name) => name.endsWith(".json")).map((name) => `${prefix}${name}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    },
  };
}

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
      metadata: { route: "/healthz", status: 200, durationMs: BASELINES[id].p99LatencyMs / 3 },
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

function freshCluster(now: Date, backend: "vercel-blob" | "local", subscriptions: readonly SubscriptionSummary[] = []): StoredCluster {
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

async function loadCluster(store: DocStore): Promise<StoredCluster> {
  const stored = await store.get<StoredCluster>(CLUSTER_KEY);
  if (stored?.version === 1) return stored;
  const fresh = freshCluster(new Date(), store.backend);
  await store.put(CLUSTER_KEY, fresh);
  await store.put(`${INCIDENT_PREFIX}${SAMPLE_INCIDENT.incidentId}.json`, SAMPLE_INCIDENT);
  await store.put(`${POSTMORTEM_PREFIX}PM-SAMPLE-0001.json`, samplePostmortem(store.backend));
  return fresh;
}

async function saveCluster(store: DocStore, cluster: StoredCluster): Promise<ClusterState> {
  const next: StoredCluster = {
    ...cluster,
    state: { ...cluster.state, updatedAt: new Date().toISOString(), storageBackend: store.backend },
  };
  await store.put(CLUSTER_KEY, next);
  return next.state;
}

/** Load, transform and save the cluster in one place. */
async function mutateCluster(
  dataDir: string | undefined,
  fn: (cluster: StoredCluster, now: Date) => StoredCluster,
): Promise<ClusterState> {
  const store = storeFor(dataDir);
  const cluster = await loadCluster(store);
  return saveCluster(store, fn(cluster, new Date()));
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

export function isServiceId(value: unknown): value is ServiceId {
  return typeof value === "string" && (SERVICE_IDS as readonly string[]).includes(value);
}

function requireService(state: ClusterState, id: ServiceId): ServiceHealth {
  const service = state.services.find((candidate) => candidate.id === id);
  if (!service) throw new Error(`Unknown service: ${id}`);
  return service;
}

// ---------------------------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------------------------

/** The current cluster, creating and seeding it on first read. */
export async function getClusterState(dataDir?: string): Promise<ClusterState> {
  const store = storeFor(dataDir);
  return (await loadCluster(store)).state;
}

/** One service's health, or a thrown error for an unknown ID. */
export async function getService(serviceId: ServiceId, dataDir?: string): Promise<ServiceHealth> {
  return requireService(await getClusterState(dataDir), serviceId);
}

/** Apply a chaos action from the dashboard or the telemetry channel. */
export async function applyChaosAction(action: ChaosAction, dataDir?: string): Promise<ClusterState> {
  switch (action.action) {
    case "deploy_bad_checkout":
      return mutateCluster(dataDir, (cluster, now) => {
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
        next = mapService(next, "auth-edge", (service) => recompute(service, "auth_retry_spillover", now));
        return next;
      });
    case "inject_billing_5xx":
      return mutateCluster(dataDir, (cluster, now) =>
        mapService(withFault(cluster, "billing-worker", "billing_upstream_5xx"), "billing-worker", (service) =>
          recompute(service, "billing_upstream_5xx", now),
        ),
      );
    case "emit_canary_healthy": {
      const serviceId = action.serviceId ?? "checkout-api";
      return mutateCluster(dataDir, (cluster, now) => {
        let next = withFault(cluster, serviceId, undefined);
        next = mapService(next, serviceId, (service) => recompute(service, undefined, now));
        // Healing checkout also ends the retry spillover on auth-edge.
        if (serviceId === "checkout-api" && next.faults["auth-edge"] === "auth_retry_spillover") {
          next = withFault(next, "auth-edge", undefined);
          next = mapService(next, "auth-edge", (service) => recompute(service, undefined, now));
        }
        return next;
      });
    }
    case "reset_cluster":
      return mutateCluster(dataDir, (cluster, now) =>
        freshCluster(now, cluster.state.storageBackend, cluster.state.subscriptions),
      );
    default: {
      const unknown: never = action;
      throw new Error(`Unknown chaos action: ${JSON.stringify(unknown)}`);
    }
  }
}

/**
 * Roll `serviceId` back to `targetVersion` (default: its previous version), clearing the fault the
 * bad version carried and returning all traffic to the restored version.
 */
export async function executeServiceRollback(
  serviceId: ServiceId,
  targetVersion?: string,
  dataDir?: string,
): Promise<{ state: ClusterState; rolledBackFrom: string; rolledBackTo: string }> {
  let rolledBackFrom = "";
  let rolledBackTo = "";
  const state = await mutateCluster(dataDir, (cluster, now) => {
    const service = requireService(cluster.state, serviceId);
    rolledBackFrom = service.activeVersion;
    rolledBackTo = targetVersion ?? service.previousVersion;
    if (rolledBackTo === rolledBackFrom) {
      throw new Error(`${serviceId} already runs ${rolledBackFrom}; nothing to roll back.`);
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
    if (serviceId === "checkout-api" && next.faults["auth-edge"] === "auth_retry_spillover") {
      next = withFault(next, "auth-edge", undefined);
      next = mapService(next, "auth-edge", (current) => recompute(current, undefined, now));
    }
    return next;
  });
  return { state, rolledBackFrom, rolledBackTo };
}

/**
 * Set the share of traffic (0–100) the newest version (`activeVersion`) receives; the rest goes to
 * `previousVersion`. Draining a bad canary to 0% stops the bleeding without a rollback.
 */
export async function shiftCanaryWeight(
  serviceId: ServiceId,
  weightPct: number,
  dataDir?: string,
): Promise<ClusterState> {
  if (!Number.isFinite(weightPct) || weightPct < 0 || weightPct > 100) {
    throw new Error(`Canary weight must be between 0 and 100, got ${weightPct}.`);
  }
  return mutateCluster(dataDir, (cluster, now) => {
    let next = mapService(cluster, serviceId, (service) =>
      recompute(service, cluster.faults[serviceId], now, { canaryWeightPct: Math.round(weightPct) }),
    );
    // With the leaking canary drained, its retry storm on auth-edge stops too.
    if (
      serviceId === "checkout-api" &&
      weightPct === 0 &&
      next.faults["auth-edge"] === "auth_retry_spillover"
    ) {
      next = withFault(next, "auth-edge", undefined);
      next = mapService(next, "auth-edge", (service) => recompute(service, undefined, now));
    }
    return next;
  });
}

/** Open or clear the remediation gate the dashboard shows (the agent's own gate lives in session state). */
export async function setRemediationGate(
  gate: ClusterState["remediationGate"],
  activeIncidentId: string | undefined,
  dataDir?: string,
): Promise<ClusterState> {
  return mutateCluster(dataDir, (cluster) => ({
    ...cluster,
    state: { ...cluster.state, remediationGate: gate, activeIncidentId },
  }));
}

/** Record or refresh one subscription for the dashboard's subscription list. */
export async function recordSubscription(
  summary: SubscriptionSummary,
  dataDir?: string,
): Promise<ClusterState> {
  return mutateCluster(dataDir, (cluster) => {
    const others = cluster.state.subscriptions.filter(
      (existing) => !(existing.eventName === summary.eventName && existing.serviceId === summary.serviceId),
    );
    return { ...cluster, state: { ...cluster.state, subscriptions: [...others, summary] } };
  });
}

/** Stamp `lastTriggeredAt` on the subscriptions matching an emitted event. */
export async function markSubscriptionTriggered(
  eventName: SubscriptionSummary["eventName"],
  serviceId: ServiceId,
  at: string,
  dataDir?: string,
): Promise<ClusterState> {
  return mutateCluster(dataDir, (cluster) => ({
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

/** Save the latest Code Mode correlation stats for the dashboard. */
export async function recordCodeModeStats(
  stats: NonNullable<ClusterState["codeModeLastStats"]>,
  dataDir?: string,
): Promise<ClusterState> {
  return mutateCluster(dataDir, (cluster) => ({
    ...cluster,
    state: { ...cluster.state, codeModeLastStats: stats },
  }));
}

export async function listIncidents(dataDir?: string): Promise<IncidentRecord[]> {
  const store = storeFor(dataDir);
  await loadCluster(store);
  const keys = await store.list(INCIDENT_PREFIX);
  const records = await Promise.all(keys.map((key) => store.get<IncidentRecord>(key)));
  return records
    .filter((record): record is IncidentRecord => record !== null)
    .sort((a, b) => b.diagnosedAt.localeCompare(a.diagnosedAt));
}

export async function getIncident(incidentId: string, dataDir?: string): Promise<IncidentRecord | null> {
  assertRecordId(incidentId);
  const store = storeFor(dataDir);
  await loadCluster(store);
  return store.get<IncidentRecord>(`${INCIDENT_PREFIX}${incidentId}.json`);
}

/** Create or overwrite an incident by `incidentId`. */
export async function recordIncident(incident: IncidentRecord, dataDir?: string): Promise<IncidentRecord> {
  assertRecordId(incident.incidentId);
  const store = storeFor(dataDir);
  await loadCluster(store);
  await store.put(`${INCIDENT_PREFIX}${incident.incidentId}.json`, incident);
  return incident;
}

export async function listPostmortems(dataDir?: string): Promise<PostmortemRecord[]> {
  const store = storeFor(dataDir);
  await loadCluster(store);
  const keys = await store.list(POSTMORTEM_PREFIX);
  const records = await Promise.all(keys.map((key) => store.get<PostmortemRecord>(key)));
  return records
    .filter((record): record is PostmortemRecord => record !== null)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Create or overwrite a postmortem by `postmortemId`, stamping the backend that stored it. */
export async function savePostmortem(pm: PostmortemRecord, dataDir?: string): Promise<PostmortemRecord> {
  assertRecordId(pm.postmortemId);
  const store = storeFor(dataDir);
  await loadCluster(store);
  const saved: PostmortemRecord = { ...pm, storageBackend: store.backend };
  await store.put(`${POSTMORTEM_PREFIX}${pm.postmortemId}.json`, saved);
  return saved;
}

function assertRecordId(id: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) {
    throw new Error(`Invalid record id: ${id}`);
  }
}

/** Services currently breaching an SLO. */
export function breachingServices(state: ClusterState): ServiceHealth[] {
  return state.services.filter((service) => service.status !== "healthy");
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

/** Sign a raw request body: `sha256=<hex HMAC-SHA256(secret, body)>`. */
export function signTelemetryPayload(rawBody: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")}`;
}

/** Constant-time check of a `sha256=<hex>` signature over the exact raw body. */
export function verifyTelemetrySignature(
  rawBody: string,
  signatureHeader: string | null,
  secret: string,
): boolean {
  if (!secret || !signatureHeader) return false;
  const match = /^sha256=([0-9a-f]{64})$/i.exec(signatureHeader.trim());
  if (!match) return false;
  const expected = Buffer.from(signTelemetryPayload(rawBody, secret).slice("sha256=".length), "hex");
  const received = Buffer.from(match[1]!.toLowerCase(), "hex");
  return expected.length === received.length && timingSafeEqual(expected, received);
}
