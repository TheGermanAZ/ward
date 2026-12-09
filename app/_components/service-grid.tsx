"use client";

import { RefreshCw } from "lucide-react";
import type { ClusterState, IncidentRecord, ServiceHealth } from "@/lib/contracts";
import { ServiceCard } from "./service-card";
import { SERVICE_ORDER } from "./util";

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
  if (!cluster) {
    return (
      <section aria-label="Service health" className="grid gap-3 md:grid-cols-2">
        {loading && !error
          ? SERVICE_ORDER.map((id) => (
              <div key={id} className="h-[380px] animate-pulse rounded-xl border border-line bg-panel">
                <p className="px-4 pt-4 font-mono text-[13px] text-ink-3">{id}</p>
              </div>
            ))
          : (
              <div className="col-span-full flex flex-col items-start gap-3 rounded-xl border border-crit/30 bg-panel p-5">
                <p className="text-sm font-medium text-ink">Cluster telemetry is unreachable.</p>
                <p className="font-mono text-[12px] text-ink-3">{error ?? "No data yet."}</p>
                <p className="text-[12px] text-ink-3">
                  The agent serves <span className="font-mono text-ink-2">/eve/v1/telemetry/cluster</span>. Start it with{" "}
                  <span className="font-mono text-ink-2">pnpm dev</span> and retry.
                </p>
                <button
                  type="button"
                  onClick={onRetry}
                  className="inline-flex items-center gap-1.5 rounded-md border border-line bg-panel-2 px-2.5 py-1.5 text-[12px] text-ink-2 hover:text-ink"
                >
                  <RefreshCw className="size-3.5" /> Retry
                </button>
              </div>
            )}
      </section>
    );
  }

  const byId = new Map(cluster.services.map((service) => [service.id, service]));
  const ordered = [
    ...SERVICE_ORDER.flatMap((id) => {
      const service = byId.get(id);
      return service ? [service] : [];
    }),
    ...cluster.services.filter((service) => !SERVICE_ORDER.includes(service.id)),
  ];
  const incidentServices = new Set(
    incidents.filter((incident) => incident.status !== "resolved").map((incident) => incident.serviceId),
  );
  const healthy = ordered.filter((service) => service.status === "healthy").length;

  return (
    <section aria-label="Service health" className="space-y-3">
      <div className="flex items-baseline justify-between px-0.5">
        <h2 className="font-mono text-[10.5px] uppercase tracking-[0.18em] text-ink-3">Fleet health</h2>
        <p className="font-mono text-[11px] text-ink-3 tabular">
          <span className={healthy === ordered.length ? "text-ok" : "text-warn"}>{healthy}</span>/{ordered.length} healthy
          {error ? <span className="ml-2 text-crit">· stale ({error.slice(0, 40)})</span> : null}
        </p>
      </div>
      <div className="grid gap-3 md:grid-cols-2">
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
    </section>
  );
}
