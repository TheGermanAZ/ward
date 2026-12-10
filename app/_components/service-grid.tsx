"use client";

import { RefreshCw } from "lucide-react";
import type { ClusterState, IncidentRecord, ServiceHealth } from "@/lib/contracts";
import { ServiceCard } from "./service-card";
import { SERVICE_ORDER } from "./util";

/** The fleet health precision matrix: one instrument row per service. */
export function ServiceGrid({
  cluster,
  error,
  loading,
  incidents,
  onRetry,
  onInvestigateService,
  investigating,
}: {
  readonly cluster: ClusterState | undefined;
  readonly error: string | undefined;
  readonly loading: boolean;
  readonly incidents: readonly IncidentRecord[];
  readonly onRetry: () => void;
  readonly onInvestigateService: (service: ServiceHealth) => void;
  readonly investigating: boolean;
}) {
  const ordered = cluster
    ? [
        ...SERVICE_ORDER.flatMap((id) => cluster.services.filter((service) => service.id === id)),
        ...cluster.services.filter((service) => !SERVICE_ORDER.includes(service.id)),
      ]
    : [];
  const incidentServices = new Set(
    incidents.filter((incident) => incident.status !== "resolved").map((incident) => incident.serviceId),
  );

  return (
    <section className="wd-panel mb-3" aria-labelledby="h-fleet">
      <div className="wd-hd">
        <h2 id="h-fleet" className="wd-h2">
          Fleet health
        </h2>
        <p className="wd-sub">
          {cluster ? summarize(ordered) : loading && !error ? "Waiting for telemetry" : "Telemetry unreachable"}
          {cluster && error ? <span className="ml-2 text-crit-t">Stale: {error.slice(0, 48)}</span> : null}
        </p>
      </div>

      {!cluster ? (
        loading && !error ? (
          <div className="grid gap-2" aria-busy="true">
            {SERVICE_ORDER.map((id) => (
              <div key={id} className="flex h-11 animate-pulse items-center rounded-lg bg-panel-2 px-3 font-mono text-[12.5px] text-ink-3">
                {id}
              </div>
            ))}
          </div>
        ) : (
          <div className="flex flex-col items-start gap-2 rounded-lg border border-crit bg-panel-2 p-4">
            <p className="m-0 text-[13px] font-semibold">Cluster telemetry is unreachable.</p>
            <p className="m-0 font-mono text-[12px] text-ink-3">{error ?? "No data yet."}</p>
            <p className="m-0 text-[12px] text-ink-3">
              The agent serves <span className="font-mono text-ink-2">/eve/v1/telemetry/cluster</span>. Start it with{" "}
              <span className="font-mono text-ink-2">pnpm dev</span>, then retry.
            </p>
            <button type="button" onClick={onRetry} className="wd-btn-s">
              <RefreshCw className="size-3" aria-hidden /> Retry
            </button>
          </div>
        )
      ) : (
        <>
          <div className="wd-mrow wd-mhead" aria-hidden>
            <span>Service</span>
            <span className="wd-c-spark">5xx, last checks</span>
            <span className="wd-c-split">Canary traffic</span>
            <span className="text-right">5xx</span>
            <span className="text-right">p99</span>
            <span />
            <span />
          </div>
          <div role="list" aria-label="Services">
            {ordered.map((service) => (
              <ServiceCard
                key={service.id}
                service={service}
                isIncidentService={incidentServices.has(service.id)}
                onInvestigate={onInvestigateService}
                investigating={investigating}
              />
            ))}
          </div>
        </>
      )}
    </section>
  );
}

function summarize(services: readonly ServiceHealth[]): string {
  const count = { critical: 0, degraded: 0, healthy: 0 };
  for (const service of services) count[service.status] += 1;
  if (count.healthy === services.length) return `All ${services.length} healthy`;
  return [
    count.critical ? `${count.critical} critical` : undefined,
    count.degraded ? `${count.degraded} degraded` : undefined,
    `${count.healthy} healthy`,
  ]
    .filter(Boolean)
    .join(", ");
}
