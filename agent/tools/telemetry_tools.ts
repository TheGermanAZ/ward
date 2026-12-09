/**
 * Read-only Chaos Cluster telemetry tools, plus `confirm_incident`, which records the diagnosis.
 *
 * eve allows one tool per static file, so this file returns a map from `defineDynamic`: map keys
 * are the bare tool names. The function does no I/O, so running it before each model call is free.
 * The tools are module-level constants so hooks can match their results with `toolResultFrom`.
 */
import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import type { ServiceId } from "../../lib/contracts";
import {
  getClusterState,
  getService,
  recordIncident,
  SERVICE_IDS,
  setRemediationGate,
  SLO,
} from "../lib/chaos-cluster";

const serviceId = z
  .enum(SERVICE_IDS as [ServiceId, ...ServiceId[]])
  .describe("checkout-api, auth-edge, billing-worker or search-index");

export const list_services = defineTool({
  description:
    "List every Chaos Cluster service with its status, error rate, p99 latency, RPS, active/previous version and canary weight. Start every investigation here.",
  inputSchema: z.object({}),
  outputSchema: z.object({
    updatedAt: z.string(),
    slo: z.object({ errorRatePct: z.number(), p99LatencyMs: z.number() }),
    services: z.array(
      z.object({
        id: z.string(),
        status: z.string(),
        errorRatePct: z.number(),
        p99LatencyMs: z.number(),
        rps: z.number(),
        activeVersion: z.string(),
        previousVersion: z.string(),
        canaryWeightPct: z.number(),
      }),
    ),
  }),
  async execute() {
    const state = await getClusterState();
    return {
      updatedAt: state.updatedAt,
      slo: { errorRatePct: SLO.errorRatePct, p99LatencyMs: SLO.p99LatencyMs },
      services: state.services.map((service) => ({
        id: service.id,
        status: service.status,
        errorRatePct: service.errorRatePct,
        p99LatencyMs: service.p99LatencyMs,
        rps: service.rps,
        activeVersion: service.activeVersion,
        previousVersion: service.previousVersion,
        canaryWeightPct: service.canaryWeightPct,
      })),
    };
  },
});

export const get_service_metrics = defineTool({
  description:
    "Get one service's current metrics and its last 30 error-rate (%) and p99 (ms) samples, oldest first.",
  inputSchema: z.object({ serviceId }),
  outputSchema: z.object({
    serviceId: z.string(),
    status: z.string(),
    errorRatePct: z.number(),
    p99LatencyMs: z.number(),
    rps: z.number(),
    canaryWeightPct: z.number(),
    activeVersion: z.string(),
    errorSeries: z.array(z.number()),
    p99Series: z.array(z.number()),
  }),
  async execute({ serviceId }) {
    const service = await getService(serviceId);
    return {
      serviceId: service.id,
      status: service.status,
      errorRatePct: service.errorRatePct,
      p99LatencyMs: service.p99LatencyMs,
      rps: service.rps,
      canaryWeightPct: service.canaryWeightPct,
      activeVersion: service.activeVersion,
      errorSeries: [...service.errorSeries],
      p99Series: [...service.p99Series],
    };
  },
});

const logEntry = z.object({
  timestamp: z.string(),
  level: z.enum(["info", "warn", "error"]),
  traceId: z.string(),
  message: z.string(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const get_service_logs = defineTool({
  description: "Get a service's recent structured logs, newest last. Filter by level to cut noise.",
  inputSchema: z.object({
    serviceId,
    level: z.enum(["info", "warn", "error"]).optional().describe("Only this level and above."),
  }),
  outputSchema: z.object({ serviceId: z.string(), logs: z.array(logEntry) }),
  async execute({ serviceId, level }) {
    const service = await getService(serviceId);
    const rank = { info: 0, warn: 1, error: 2 } as const;
    const min = level ? rank[level] : 0;
    return {
      serviceId,
      logs: [...service.recentLogs]
        .filter((entry) => rank[entry.level] >= min)
        .sort((a, b) => a.timestamp.localeCompare(b.timestamp)),
    };
  },
});

export const get_recent_deploys = defineTool({
  description: "List a service's recent deploys (newest first): version, commit, author and summary.",
  inputSchema: z.object({ serviceId }),
  outputSchema: z.object({
    serviceId: z.string(),
    deploys: z.array(
      z.object({
        version: z.string(),
        commitSha: z.string(),
        author: z.string(),
        summary: z.string(),
        deployedAt: z.string(),
      }),
    ),
  }),
  async execute({ serviceId }) {
    const service = await getService(serviceId);
    return {
      serviceId,
      deploys: service.recentDeploys.map(({ diffPreview: _diff, ...deploy }) => deploy),
    };
  },
});

export const get_deploy_diff = defineTool({
  description: "Get the code diff a deploy shipped, to confirm a suspected root cause.",
  inputSchema: z.object({ serviceId, version: z.string().describe("A version from get_recent_deploys, e.g. v2.14.3") }),
  outputSchema: z.object({
    serviceId: z.string(),
    version: z.string(),
    commitSha: z.string(),
    summary: z.string(),
    diff: z.string(),
  }),
  async execute({ serviceId, version }) {
    const service = await getService(serviceId);
    const deploy = service.recentDeploys.find((candidate) => candidate.version === version);
    if (!deploy) {
      throw new Error(
        `${serviceId} has no recent deploy ${version}. Recent: ${service.recentDeploys.map((d) => d.version).join(", ")}.`,
      );
    }
    return { serviceId, version, commitSha: deploy.commitSha, summary: deploy.summary, diff: deploy.diffPreview };
  },
});

export const confirm_incident = defineTool({
  description: [
    "Record your diagnosis of an active incident. Call it once you have evidence for the root cause",
    "(metrics + logs + deploy diff). Recording it opens the remediation gate: remediation tools",
    "appear only after this call. Use sev1 for customer-facing outages, sev2 for partial degradation.",
  ].join(" "),
  inputSchema: z.object({
    serviceId,
    severity: z.enum(["sev1", "sev2"]),
    title: z.string().min(5).max(200),
    suspectedVersion: z
      .string()
      .max(64)
      .optional()
      .describe("The deploy you believe caused it. Omit for non-deploy causes such as an upstream outage."),
    blastRadiusSummary: z.string().min(10).max(2000).describe("Which services and users are affected, and how badly."),
  }),
  outputSchema: z.object({
    incidentId: z.string(),
    serviceId: z.string(),
    severity: z.enum(["sev1", "sev2"]),
    suspectedVersion: z.string().optional(),
    diagnosedAt: z.string(),
    remediationGate: z.literal("unlocked"),
  }),
  async execute(input, ctx) {
    const diagnosedAt = new Date().toISOString();
    const incidentId = `INC-${diagnosedAt.slice(0, 10).replaceAll("-", "")}-${ctx.callId.replace(/[^A-Za-z0-9]/g, "").slice(-6).toUpperCase()}`;
    await recordIncident({
      incidentId,
      serviceId: input.serviceId,
      severity: input.severity,
      status: "mitigating",
      title: input.title,
      suspectedVersion: input.suspectedVersion,
      blastRadiusSummary: input.blastRadiusSummary,
      diagnosedAt,
      sessionId: ctx.session.id,
    });
    await setRemediationGate("unlocked", incidentId);
    return {
      incidentId,
      serviceId: input.serviceId,
      severity: input.severity,
      suspectedVersion: input.suspectedVersion,
      diagnosedAt,
      remediationGate: "unlocked" as const,
    };
  },
});

export default defineDynamic(() => ({
  list_services,
  get_service_metrics,
  get_service_logs,
  get_recent_deploys,
  get_deploy_diff,
  confirm_incident,
}));
