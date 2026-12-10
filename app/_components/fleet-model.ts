/**
 * The fleet table's reading of the cluster: tone and status words per service, the lead sentence
 * in severity order, and the events list. Pure functions over the telemetry feeds, so the screen
 * never shows a state the data does not hold.
 */
import { SLO } from "@/agent/lib/cluster-constants";
import type {
  ClusterState,
  IncidentRecord,
  PostmortemRecord,
  ServiceHealth,
  ServiceId,
  SubscriptionSummary,
} from "@/lib/contracts";

export { SLO };

export type Tone = "live" | "critical" | "degraded" | "healthy";
export type Metric = "err" | "p99";

export const TONE_RANK: Record<Tone, number> = { live: 0, critical: 1, degraded: 2, healthy: 3 };

// ---------------------------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------------------------

export const fmtPct = (value: number): string => `${value < 10 ? value.toFixed(2) : value.toFixed(1)}%`;
export const fmtMs = (value: number): string => (value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${Math.round(value)} ms`);
export const fmtInt = (value: number): string => Math.round(value).toLocaleString("en-US");
export const clock = (ms: number): string =>
  new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
export const day = (ms: number): string => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
export const stamp = (iso: string | undefined): string => {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(ms) ? "not yet" : `${day(ms)}, ${clock(ms)}`;
};
export const toMs = (iso: string | undefined): number | undefined => {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? undefined : ms;
};

export function rel(ms: number | undefined, now: number): string {
  if (ms === undefined) return "never";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h ago` : day(ms);
}

export const cap = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** "Postmortem: search latency … (sample)" → "Search latency …". */
export const postmortemHeadline = (title: string): string => {
  const headline = title.replace(/^Postmortem:\s*/i, "").replace(/\s*\(sample\)$/i, "");
  // "checkout-api v2.14.3 …" starts with an identifier; capitalizing it would misspell the service.
  return /^[a-z0-9]+[-_.][\w.-]*\b/.test(headline) ? headline : cap(headline);
};

// ---------------------------------------------------------------------------------------------
// Reading one service
// ---------------------------------------------------------------------------------------------

export const overErr = (value: number): boolean => value >= SLO.errorRatePct;
export const overP99 = (value: number): boolean => value >= SLO.p99LatencyMs;

/** A canary is live while a different version takes part, not all, of the traffic. */
export const isCanary = (s: ServiceHealth): boolean =>
  s.activeVersion !== s.previousVersion && s.canaryWeightPct > 0 && s.canaryWeightPct < 100;
export const isDrained = (s: ServiceHealth): boolean => s.activeVersion !== s.previousVersion && s.canaryWeightPct === 0;

const RECENT_DEPLOY_MS = 60 * 60_000;

/** Whether a deploy could be behind the current numbers: a live canary or a deploy in the last hour. */
export function hasRecentDeploy(s: ServiceHealth, now: number): boolean {
  if (isCanary(s)) return true;
  const at = toMs(s.recentDeploys[0]?.deployedAt);
  return at !== undefined && now - at < RECENT_DEPLOY_MS;
}

/** The unresolved incident on a service, if any. */
export const unresolvedIncidentOn = (id: ServiceId, incidents: readonly IncidentRecord[]): IncidentRecord | undefined =>
  incidents.find((incident) => incident.serviceId === id && incident.status !== "resolved");

/**
 * The live incident on a service: one that is open, or mitigating while the service is still
 * outside its SLO. A mitigating incident on a recovered service is no longer live.
 */
export function liveIncidentOn(s: ServiceHealth, incidents: readonly IncidentRecord[]): IncidentRecord | undefined {
  const incident = unresolvedIncidentOn(s.id, incidents);
  return incident && (incident.status === "open" || s.status !== "healthy") ? incident : undefined;
}

/** The incident the war room is working: the cluster's active one, else the newest unresolved. */
export function activeIncident(cluster: ClusterState | undefined, incidents: readonly IncidentRecord[]): IncidentRecord | undefined {
  const unresolved = incidents.filter((incident) => incident.status !== "resolved");
  return unresolved.find((incident) => incident.incidentId === cluster?.activeIncidentId) ?? unresolved[0];
}

export function toneOf(s: ServiceHealth, incidents: readonly IncidentRecord[]): Tone {
  return liveIncidentOn(s, incidents) ? "live" : s.status;
}

export interface StatusWords {
  readonly st: string;
  readonly sub: string;
}

export function statusWords(s: ServiceHealth, incidents: readonly IncidentRecord[], now: number): StatusWords {
  const live = liveIncidentOn(s, incidents);
  if (live) {
    const since = rel(toMs(live.diagnosedAt), now).replace(" ago", "");
    return { st: "Live incident", sub: `${live.severity.toUpperCase()} · ${live.status} ${since}` };
  }
  if (s.status === "critical") {
    return { st: "Critical", sub: hasRecentDeploy(s, now) ? `Over ${SLO.criticalErrorRatePct}% 5xx` : "No deploy behind it" };
  }
  if (s.status === "degraded") {
    const err = overErr(s.errorRatePct);
    const p99 = overP99(s.p99LatencyMs);
    return {
      st: "Degraded",
      sub: err && p99 ? "Over 5xx and p99 SLO" : err ? `Over ${SLO.errorRatePct}% 5xx SLO` : `Over ${SLO.p99LatencyMs} ms p99 SLO`,
    };
  }
  const mitigating = incidents.find((incident) => incident.serviceId === s.id && incident.status === "mitigating");
  if (mitigating || isDrained(s)) return { st: "Healthy", sub: "Canary drained" };
  return { st: "Healthy", sub: "Within SLO" };
}

export function releaseWords(s: ServiceHealth): { readonly v: string; readonly sub: string } {
  if (isCanary(s)) return { v: s.activeVersion, sub: `${Math.round(s.canaryWeightPct)}% canary over ${s.previousVersion}` };
  if (isDrained(s)) return { v: s.previousVersion, sub: `${s.activeVersion} drained to 0%` };
  return { v: s.activeVersion, sub: "No canary" };
}

/** Whether a service stayed inside both SLOs for every check in its window. */
export const cleanWindow = (s: ServiceHealth): boolean =>
  s.errorSeries.every((value) => !overErr(value)) && s.p99Series.every((value) => !overP99(value));

// ---------------------------------------------------------------------------------------------
// The lead sentence
// ---------------------------------------------------------------------------------------------

export type LeadToken =
  | { readonly kind: "claim"; readonly text: string; readonly live: boolean }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "id"; readonly text: string };

/** Where the Commander's canary_rollback stands, as far as the lead needs to know. */
export interface RollbackReading {
  readonly state: "awaiting" | "running";
  readonly serviceId: ServiceId | undefined;
  readonly targetVersion: string | undefined;
}

const text = (value: string): LeadToken => ({ kind: "text", text: value });
const id = (value: string): LeadToken => ({ kind: "id", text: value });

function clauseFor(s: ServiceHealth, tone: Tone, now: number): LeadToken[] {
  if (tone === "critical" && !hasRecentDeploy(s, now)) {
    return [id(s.id), text(` is critical at ${fmtPct(s.errorRatePct)} 5xx with no deploy behind it`)];
  }
  return [id(s.id), text(` is ${tone === "live" ? "in a live incident" : tone} at ${fmtPct(s.errorRatePct)} 5xx and ${fmtMs(s.p99LatencyMs)} p99`)];
}

/** "a, b and c." over every unhealthy service but `except`, worst first. */
function others(services: readonly ServiceHealth[], incidents: readonly IncidentRecord[], except: ServiceId | undefined, now: number): LeadToken[] {
  const list = services
    .filter((s) => s.id !== except && toneOf(s, incidents) !== "healthy")
    .sort((a, b) => TONE_RANK[toneOf(a, incidents)] - TONE_RANK[toneOf(b, incidents)] || b.errorRatePct - a.errorRatePct);
  if (list.length === 0) return [];
  const out: LeadToken[] = [text(" ")];
  list.forEach((s, index) => {
    if (index > 0) out.push(text(index === list.length - 1 ? " and " : ", "));
    out.push(...clauseFor(s, toneOf(s, incidents), now));
  });
  out.push(text("."));
  return out;
}

export function buildLead(
  cluster: ClusterState,
  incidents: readonly IncidentRecord[],
  rollback: RollbackReading | undefined,
  now: number,
): LeadToken[] {
  const services = cluster.services;
  const byId = (serviceId: ServiceId | undefined) => services.find((s) => s.id === serviceId);
  const incident = activeIncident(cluster, incidents);
  const incidentService = byId(incident?.serviceId);

  if (incident && incidentService && liveIncidentOn(incidentService, incidents)) {
    const s = incidentService;
    const canary = isCanary(s);
    const target = (rollback?.serviceId === s.id ? rollback.targetVersion : undefined) ?? s.previousVersion;
    if (rollback?.state === "running" && rollback.serviceId === s.id) {
      return [
        { kind: "claim", live: true, text: `${s.id} is rolling back to ${target}.` },
        text(` The durable run is moving traffic and will check the SLO before it closes ${incident.incidentId}.`),
        ...others(services, incidents, s.id, now),
      ];
    }
    const claim = canary ? `${s.id} is failing its ${s.activeVersion} canary.` : `${s.id} has a live ${incident.severity} incident.`;
    return [
      { kind: "claim", live: true, text: claim },
      text(` ${fmtPct(s.errorRatePct)} of requests return 5xx.`),
      ...others(services, incidents, s.id, now),
      text(
        rollback?.state === "awaiting" && (rollback.serviceId === undefined || rollback.serviceId === s.id)
          ? ` A rollback to ${target} is waiting for you.`
          : ` ${incident.incidentId} is ${incident.status} and no rollback has been requested yet.`,
      ),
    ];
  }

  const unhealthy = services
    .filter((s) => s.status !== "healthy")
    .sort((a, b) => TONE_RANK[a.status] - TONE_RANK[b.status] || b.errorRatePct - a.errorRatePct);
  const worst = unhealthy[0];

  if (worst && worst.status === "critical" && !hasRecentDeploy(worst, now)) {
    const shipped = toMs(worst.recentDeploys[0]?.deployedAt);
    return [
      { kind: "claim", live: false, text: `${worst.id} is critical with no deploy behind it.` },
      text(
        ` ${fmtPct(worst.errorRatePct)} 5xx, and its last deploy shipped ${shipped === undefined ? "before this window" : rel(shipped, now)}, so a rollback is unlikely to help.`,
      ),
      ...others(services, incidents, worst.id, now),
    ];
  }

  if (incident && incident.status === "mitigating" && incidentService) {
    const s = incidentService;
    const claim = isDrained(s) ? `The ${s.activeVersion} canary is drained to 0%.` : `${incident.incidentId} is mitigating.`;
    return [
      { kind: "claim", live: false, text: claim },
      text(
        s.status === "healthy"
          ? ` ${s.id} is back within SLO; ${isDrained(s) ? "the deploy stays up for debugging and " : ""}${incident.incidentId} is still mitigating.`
          : ` ${s.id} is still ${s.status} at ${fmtPct(s.errorRatePct)} 5xx.`,
      ),
      ...others(services, incidents, s.id, now),
    ];
  }

  if (worst) {
    return [
      { kind: "claim", live: false, text: `${worst.id} is outside its SLO.` },
      text(` ${fmtPct(worst.errorRatePct)} 5xx and ${fmtMs(worst.p99LatencyMs)} p99. No incident is open yet.`),
      ...others(services, incidents, worst.id, now),
    ];
  }

  return [
    { kind: "claim", live: false, text: `All ${services.length} services are within SLO.` },
    text(
      ` Nothing is breaching ${SLO.errorRatePct}% 5xx or ${SLO.p99LatencyMs} ms p99, and the remediation gate is ${cluster.remediationGate}.`,
    ),
  ];
}

// ---------------------------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------------------------

export type EventToken = { readonly b?: boolean; readonly text: string };

export interface FleetEvent {
  readonly key: string;
  readonly at: number;
  readonly kind: string;
  readonly parts: readonly EventToken[];
  readonly incidentId?: string;
  readonly postmortemId?: string;
  readonly serviceId?: ServiceId;
}

export interface ChaosLogEntry {
  readonly at: number;
  readonly action: string;
  readonly ok: boolean;
  readonly message: string;
}

const SUBSCRIPTION_COPY: Record<SubscriptionSummary["eventName"], string> = {
  "alert.fired": "fired and woke the war room",
  "deploy.canary_update": "reported a canary update",
  "slo.recovered": "reported its SLO recovered",
};

/** Every timestamped thing the feeds know about, newest first. */
export function buildEvents(
  cluster: ClusterState | undefined,
  incidents: readonly IncidentRecord[],
  postmortems: readonly PostmortemRecord[],
  chaos: readonly ChaosLogEntry[],
): FleetEvent[] {
  const out: FleetEvent[] = [];
  for (const s of cluster?.services ?? []) {
    s.recentDeploys.forEach((deploy, index) => {
      const at = toMs(deploy.deployedAt);
      if (at === undefined) return;
      const canary = index === 0 && isCanary(s) && deploy.version === s.activeVersion;
      out.push({
        key: `deploy-${s.id}-${deploy.version}-${deploy.commitSha}`,
        at,
        kind: canary ? "deploy.canary_update" : "deploy",
        serviceId: s.id,
        parts: canary
          ? [{ b: true, text: s.id }, { text: ` ${deploy.version} started canary at ${Math.round(s.canaryWeightPct)}%` }]
          : [{ b: true, text: s.id }, { text: ` ${deploy.version} · ${deploy.summary}` }],
      });
    });
  }
  for (const sub of cluster?.subscriptions ?? []) {
    const at = toMs(sub.lastTriggeredAt);
    if (at === undefined) continue;
    out.push({
      key: `sub-${sub.eventName}-${sub.serviceId}-${at}`,
      at,
      kind: sub.eventName,
      serviceId: sub.serviceId,
      parts: [{ b: true, text: sub.serviceId }, { text: ` ${SUBSCRIPTION_COPY[sub.eventName]}` }],
    });
  }
  for (const incident of incidents) {
    const diagnosed = toMs(incident.diagnosedAt);
    if (diagnosed !== undefined) {
      out.push({
        key: `inc-${incident.incidentId}`,
        at: diagnosed,
        kind: "confirm_incident",
        incidentId: incident.incidentId,
        parts: [{ b: true, text: incident.incidentId }, { text: ` ${incident.severity} · ${incident.title}` }],
      });
    }
    const resolved = toMs(incident.resolvedAt);
    if (resolved !== undefined) {
      out.push({
        key: `inc-res-${incident.incidentId}`,
        at: resolved,
        kind: "incident resolved",
        incidentId: incident.incidentId,
        parts: [{ b: true, text: incident.incidentId }, { text: ` resolved on ${incident.serviceId}` }],
      });
    }
  }
  for (const pm of postmortems) {
    const at = toMs(pm.createdAt);
    if (at === undefined) continue;
    out.push({
      key: `pm-${pm.postmortemId}`,
      at,
      kind: "postmortem saved",
      postmortemId: pm.postmortemId,
      parts: [{ b: true, text: pm.postmortemId }, { text: ` · ${pm.serviceId} ${pm.rolledBackFrom} → ${pm.rolledBackTo}` }],
    });
  }
  for (const entry of chaos) {
    out.push({
      key: `chaos-${entry.at}-${entry.action}`,
      at: entry.at,
      kind: entry.ok ? "chaos" : "chaos failed",
      parts: [{ b: true, text: entry.action }, { text: ` · ${entry.message}` }],
    });
  }
  return out.sort((a, b) => b.at - a.at);
}

/** The service "Emit healthy canary" recovers: the live incident's, else the worst unhealthy one, else checkout-api. */
export function recoveryTarget(cluster: ClusterState | undefined, incidents: readonly IncidentRecord[]): ServiceId {
  const live = activeIncident(cluster, incidents)?.serviceId;
  if (live) return live;
  const worst = [...(cluster?.services ?? [])].filter((s) => s.status !== "healthy").sort((a, b) => b.errorRatePct - a.errorRatePct)[0];
  return worst?.id ?? "checkout-api";
}

/**
 * Open incidents, the last resolved one and the newest postmortem, as per-turn client context. The
 * Commander has no tool that reads incident or postmortem records, so this is how it can answer
 * "draft the postmortem for the last resolved incident".
 */
export function summarizeRecords(incidents: readonly IncidentRecord[], postmortems: readonly PostmortemRecord[]) {
  const incident = (i: IncidentRecord) => ({
    incidentId: i.incidentId,
    serviceId: i.serviceId,
    severity: i.severity,
    status: i.status,
    title: i.title,
    ...(i.suspectedVersion ? { suspectedVersion: i.suspectedVersion } : {}),
    blastRadiusSummary: i.blastRadiusSummary,
    diagnosedAt: i.diagnosedAt,
    ...(i.resolvedAt ? { resolvedAt: i.resolvedAt } : {}),
  });
  const newest = <T,>(items: readonly T[], at: (item: T) => string) => [...items].sort((a, b) => at(b).localeCompare(at(a)))[0];
  const lastResolved = newest(
    incidents.filter((i) => i.status === "resolved"),
    (i) => i.resolvedAt ?? i.diagnosedAt,
  );
  const pm = newest(postmortems, (p) => p.createdAt);
  return {
    openIncidents: incidents.filter((i) => i.status !== "resolved").map(incident),
    lastResolvedIncident: lastResolved ? incident(lastResolved) : null,
    latestPostmortem: pm
      ? {
          postmortemId: pm.postmortemId,
          incidentId: pm.incidentId,
          serviceId: pm.serviceId,
          title: pm.title,
          rootCause: pm.rootCause,
          mitigationSteps: pm.mitigationSteps,
          rolledBackFrom: pm.rolledBackFrom,
          rolledBackTo: pm.rolledBackTo,
          createdAt: pm.createdAt,
        }
      : null,
  };
}
