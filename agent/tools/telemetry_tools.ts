/**
 * Read-only Chaos Cluster telemetry tools, plus `confirm_incident`, which records the diagnosis.
 *
 * eve allows one tool per static file, so this file returns a map from `defineDynamic`: map keys
 * are the bare tool names. The function does no I/O, so running it before each model call is free.
 * The tools are module-level constants so hooks can match their results with `toolResultFrom`.
 *
 * Schemas are Effect `Schema`s bridged to eve with `toEveSchema`; each `execute` runs an Effect
 * program from the Chaos Cluster in a `ward.tool.*` span.
 */
import { Effect, Schema } from "effect";
import { defineDynamic, defineTool } from "eve/tools";

import {
  LogLevelSchema,
  ServiceIdSchema,
  SeveritySchema,
  ServiceLogEntrySchema,
  type LogLevel,
} from "../../lib/contracts";
import {
  getClusterStateEffect,
  getServiceEffect,
  recordIncidentEffect,
  runCluster,
  setRemediationGateEffect,
  SLO,
} from "../lib/chaos-cluster";
import { NoInput, toEveSchema } from "../lib/effect-schema";

const ServiceIdInput = ServiceIdSchema;

const text = (min: number, max: number) => Schema.String.check(Schema.isMinLength(min), Schema.isMaxLength(max));

export const list_services = defineTool({
  description:
    "List every Chaos Cluster service with its status, error rate, p99 latency, RPS, active/previous version and canary weight. Start every investigation here.",
  inputSchema: toEveSchema(NoInput),
  outputSchema: toEveSchema(
    Schema.Struct({
      updatedAt: Schema.String,
      slo: Schema.Struct({ errorRatePct: Schema.Finite, p99LatencyMs: Schema.Finite }),
      services: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          status: Schema.String,
          errorRatePct: Schema.Finite,
          p99LatencyMs: Schema.Finite,
          rps: Schema.Finite,
          activeVersion: Schema.String,
          previousVersion: Schema.String,
          canaryWeightPct: Schema.Finite,
        }),
      ),
    }),
  ),
  async execute() {
    return runCluster(
      Effect.map(getClusterStateEffect, (state) => ({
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
      })).pipe(Effect.withSpan("ward.tool.list_services")),
    );
  },
});

export const get_service_metrics = defineTool({
  description:
    "Get one service's current metrics and its last 30 error-rate (%) and p99 (ms) samples, oldest first.",
  inputSchema: toEveSchema(Schema.Struct({ serviceId: ServiceIdInput })),
  outputSchema: toEveSchema(
    Schema.Struct({
      serviceId: Schema.String,
      status: Schema.String,
      errorRatePct: Schema.Finite,
      p99LatencyMs: Schema.Finite,
      rps: Schema.Finite,
      canaryWeightPct: Schema.Finite,
      activeVersion: Schema.String,
      errorSeries: Schema.Array(Schema.Finite),
      p99Series: Schema.Array(Schema.Finite),
    }),
  ),
  async execute({ serviceId }) {
    return runCluster(
      Effect.map(getServiceEffect(serviceId), (service) => ({
        serviceId: service.id,
        status: service.status,
        errorRatePct: service.errorRatePct,
        p99LatencyMs: service.p99LatencyMs,
        rps: service.rps,
        canaryWeightPct: service.canaryWeightPct,
        activeVersion: service.activeVersion,
        errorSeries: [...service.errorSeries],
        p99Series: [...service.p99Series],
      })).pipe(Effect.withSpan("ward.tool.get_service_metrics")),
    );
  },
});

const LOG_RANK: Record<LogLevel, number> = { info: 0, warn: 1, error: 2 };

export const get_service_logs = defineTool({
  description: "Get a service's recent structured logs, newest last. Filter by level to cut noise.",
  inputSchema: toEveSchema(
    Schema.Struct({
      serviceId: ServiceIdInput,
      level: Schema.optionalKey(LogLevelSchema.annotate({ description: "Only this level and above." })),
    }),
  ),
  outputSchema: toEveSchema(Schema.Struct({ serviceId: Schema.String, logs: Schema.Array(ServiceLogEntrySchema) })),
  async execute({ serviceId, level }) {
    const min = level ? LOG_RANK[level] : 0;
    return runCluster(
      Effect.map(getServiceEffect(serviceId), (service) => ({
        serviceId,
        logs: [...service.recentLogs]
          .filter((entry) => LOG_RANK[entry.level] >= min)
          .sort((a, b) => a.timestamp.localeCompare(b.timestamp)),
      })).pipe(Effect.withSpan("ward.tool.get_service_logs")),
    );
  },
});

export const get_recent_deploys = defineTool({
  description: "List a service's recent deploys (newest first): version, commit, author and summary.",
  inputSchema: toEveSchema(Schema.Struct({ serviceId: ServiceIdInput })),
  outputSchema: toEveSchema(
    Schema.Struct({
      serviceId: Schema.String,
      deploys: Schema.Array(
        Schema.Struct({
          version: Schema.String,
          commitSha: Schema.String,
          author: Schema.String,
          summary: Schema.String,
          deployedAt: Schema.String,
        }),
      ),
    }),
  ),
  async execute({ serviceId }) {
    return runCluster(
      Effect.map(getServiceEffect(serviceId), (service) => ({
        serviceId,
        deploys: service.recentDeploys.map(({ diffPreview: _diff, ...deploy }) => deploy),
      })).pipe(Effect.withSpan("ward.tool.get_recent_deploys")),
    );
  },
});

export const get_deploy_diff = defineTool({
  description: "Get the code diff a deploy shipped, to confirm a suspected root cause.",
  inputSchema: toEveSchema(
    Schema.Struct({
      serviceId: ServiceIdInput,
      version: Schema.String.annotate({ description: "A version from get_recent_deploys, e.g. v2.14.3" }),
    }),
  ),
  outputSchema: toEveSchema(
    Schema.Struct({
      serviceId: Schema.String,
      version: Schema.String,
      commitSha: Schema.String,
      summary: Schema.String,
      diff: Schema.String,
    }),
  ),
  async execute({ serviceId, version }) {
    return runCluster(
      Effect.gen(function* () {
        const service = yield* getServiceEffect(serviceId);
        const deploy = service.recentDeploys.find((candidate) => candidate.version === version);
        if (!deploy) {
          return yield* Effect.fail(
            new Error(
              `${serviceId} has no recent deploy ${version}. Recent: ${service.recentDeploys.map((d) => d.version).join(", ")}.`,
            ),
          );
        }
        return { serviceId, version, commitSha: deploy.commitSha, summary: deploy.summary, diff: deploy.diffPreview };
      }).pipe(Effect.withSpan("ward.tool.get_deploy_diff")),
    );
  },
});

export const confirm_incident = defineTool({
  description: [
    "Record your diagnosis of an active incident. Call it once you have evidence for the root cause",
    "(metrics + logs + deploy diff). Recording it opens the remediation gate: remediation tools",
    "appear only after this call. Use sev1 for customer-facing outages, sev2 for partial degradation.",
  ].join(" "),
  inputSchema: toEveSchema(
    Schema.Struct({
      serviceId: ServiceIdInput,
      severity: SeveritySchema,
      title: text(5, 200),
      suspectedVersion: Schema.optionalKey(
        Schema.String.check(Schema.isMaxLength(64)).annotate({
          description: "The deploy you believe caused it. Omit for non-deploy causes such as an upstream outage.",
        }),
      ),
      blastRadiusSummary: text(10, 2000).annotate({
        description: "Which services and users are affected, and how badly.",
      }),
    }),
  ),
  outputSchema: toEveSchema(
    Schema.Struct({
      incidentId: Schema.String,
      serviceId: ServiceIdSchema,
      severity: SeveritySchema,
      suspectedVersion: Schema.optionalKey(Schema.String),
      diagnosedAt: Schema.String,
      remediationGate: Schema.Literal("unlocked"),
    }),
  ),
  async execute(input, ctx) {
    return runCluster(
      Effect.gen(function* () {
        const diagnosedAt = new Date(yield* Effect.clockWith((clock) => clock.currentTimeMillis)).toISOString();
        const incidentId = `INC-${diagnosedAt.slice(0, 10).replaceAll("-", "")}-${ctx.callId.replace(/[^A-Za-z0-9]/g, "").slice(-6).toUpperCase()}`;
        const suspected = input.suspectedVersion === undefined ? {} : { suspectedVersion: input.suspectedVersion };
        yield* recordIncidentEffect({
          incidentId,
          serviceId: input.serviceId,
          severity: input.severity,
          status: "mitigating",
          title: input.title,
          ...suspected,
          blastRadiusSummary: input.blastRadiusSummary,
          diagnosedAt,
          sessionId: ctx.session.id,
        });
        yield* setRemediationGateEffect("unlocked", incidentId);
        yield* Effect.logInfo("[confirm_incident] gate unlocked", incidentId, input.serviceId, input.severity);
        return {
          incidentId,
          serviceId: input.serviceId,
          severity: input.severity,
          ...suspected,
          diagnosedAt,
          remediationGate: "unlocked" as const,
        };
      }).pipe(Effect.withSpan("ward.tool.confirm_incident")),
    );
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
