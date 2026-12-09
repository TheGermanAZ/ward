"use client";

import { activeTurn, openInteractions } from "eve/events";
import { useEveAgent } from "eve/react";
import { useCallback, useState } from "react";
import type { ClusterState, IncidentRecord, ServiceHealth } from "@/lib/contracts";
import { ChaosStrip } from "./chaos-strip";
import { CommanderStream } from "./commander-stream";
import { OpsDrawer, type DrawerTab } from "./ops-drawer";
import { ServiceGrid } from "./service-grid";
import { StatusBar } from "./status-bar";
import { useUiAgentBridge } from "./ui-agent-bridge";
import { useTelemetry } from "./use-telemetry";
import { SERVICE_ORDER } from "./util";

/** Swap the address bar without Next's router, so the live stream is not remounted. */
function writeSessionToUrl(sessionId: string | undefined) {
  const url = sessionId ? `/?s=${encodeURIComponent(sessionId)}` : "/";
  if (`${window.location.pathname}${window.location.search}` === url) return;
  History.prototype.replaceState.call(window.history, window.history.state, "", url);
}

export function WarRoom({ initialSessionId }: { readonly initialSessionId: string | undefined }) {
  const telemetry = useTelemetry();
  useUiAgentBridge();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>("incidents");

  const agent = useEveAgent({
    initialSession: initialSessionId ? { sessionId: initialSessionId, streamIndex: 0 } : undefined,
    resume: initialSessionId !== undefined,
    onSessionChange: (session) => writeSessionToUrl(session?.sessionId),
  });

  const cluster = telemetry.cluster.data;
  const incidents = telemetry.incidents.data?.incidents ?? [];
  const openIncidents = incidents.filter((incident) => incident.status !== "resolved");
  const investigating = agent.status !== "idle" || activeTurn(agent.view) !== undefined;
  const pendingApprovals = openInteractions(agent.view).filter(
    (item) => item.request.kind !== "sign-in" && item.status === "open",
  );

  const dispatch = useCallback(
    (message: string, focus?: Record<string, unknown>) => {
      void agent
        .send(message, {
          clientContext: {
            surface: "ward-war-room",
            ...(cluster ? { cluster: summarizeCluster(cluster) } : {}),
            ...(focus ?? {}),
          },
        })
        .catch(() => {
          // The failure surfaces through agent.error / the failed optimistic message.
        });
    },
    [agent, cluster],
  );

  const investigateActive = useCallback(() => {
    const incident =
      openIncidents.find((item) => item.incidentId === cluster?.activeIncidentId) ?? openIncidents[0];
    dispatch(buildInvestigationPrompt(cluster, incident), incident ? { incidentId: incident.incidentId } : undefined);
  }, [cluster, dispatch, openIncidents]);

  const investigateService = useCallback(
    (service: ServiceHealth) => {
      dispatch(
        `Triage ${service.id} (${service.name}). It is ${service.status}: error rate ${service.errorRatePct.toFixed(2)}%, p99 ${Math.round(service.p99LatencyMs)} ms, canary ${service.activeVersion} at ${service.canaryWeightPct}% over ${service.previousVersion}. ` +
          `Use Code Mode to correlate its logs and recent deploy diff with the other services, and tell me whether this canary should be rolled back. Ask me before any rollback.`,
        { serviceId: service.id },
      );
    },
    [dispatch],
  );

  const investigateIncident = useCallback(
    (incident: IncidentRecord) => {
      setDrawerOpen(false);
      dispatch(buildInvestigationPrompt(cluster, incident), { incidentId: incident.incidentId });
    },
    [cluster, dispatch],
  );

  const newInvestigation = useCallback(() => {
    agent.newSession();
    writeSessionToUrl(undefined);
  }, [agent]);

  const jumpToApproval = useCallback(() => {
    const first = pendingApprovals[0];
    if (!first) return;
    document.getElementById(`approval-${first.interactionId}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [pendingApprovals]);

  return (
    <div className="war-grid min-h-dvh">
      <StatusBar
        cluster={cluster}
        clusterError={telemetry.cluster.error}
        lastFetchedAt={telemetry.cluster.lastFetchedAt}
        openIncidentCount={openIncidents.length}
        drawerOpen={drawerOpen}
        onToggleDrawer={() => setDrawerOpen((value) => !value)}
        onRefresh={() => void telemetry.refreshAll()}
        awaitingApproval={pendingApprovals.length > 0}
        onJumpToApproval={jumpToApproval}
      />

      <main className="mx-auto max-w-[1680px] space-y-4 px-4 py-4 sm:px-6">
        <ChaosStrip
          pending={telemetry.pendingChaos}
          result={telemetry.chaosResult}
          onChaos={(action) => void telemetry.runChaos(action)}
          onInvestigate={investigateActive}
          investigating={investigating}
          activeIncidentId={cluster?.activeIncidentId}
        />

        <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_440px] 2xl:grid-cols-[minmax(0,1fr)_500px]">
          <ServiceGrid
            cluster={cluster}
            error={telemetry.cluster.error}
            loading={telemetry.cluster.loading}
            incidents={incidents}
            onRetry={() => void telemetry.cluster.refresh()}
            onInvestigateService={investigateService}
            investigating={investigating}
          />
          <div className="h-[70dvh] xl:sticky xl:top-[68px] xl:h-[calc(100dvh-84px)]">
            <CommanderStream agent={agent} onNewInvestigation={newInvestigation} />
          </div>
        </div>
      </main>

      <OpsDrawer
        open={drawerOpen}
        tab={drawerTab}
        onTab={setDrawerTab}
        onClose={() => setDrawerOpen(false)}
        cluster={cluster}
        subscriptions={cluster?.subscriptions ?? []}
        incidents={telemetry.incidents}
        postmortems={telemetry.postmortems}
        onRefresh={() => void telemetry.refreshAll()}
        onInvestigateIncident={investigateIncident}
        investigating={investigating}
        currentSessionId={agent.session?.sessionId}
      />
    </div>
  );
}

function buildInvestigationPrompt(cluster: ClusterState | undefined, incident: IncidentRecord | undefined): string {
  const services = SERVICE_ORDER.join(", ");
  const head = incident
    ? `Investigate incident ${incident.incidentId} (${incident.severity}, ${incident.status}): "${incident.title}" on ${incident.serviceId}${incident.suspectedVersion ? `, suspected version ${incident.suspectedVersion}` : ""}.`
    : cluster?.activeIncidentId
      ? `Investigate the active incident ${cluster.activeIncidentId}.`
      : "Investigate the cluster for an active incident.";
  return [
    head,
    `Triage all 4 services (${services}) in Code Mode: pull cluster telemetry, deploy diffs, and structured logs into the VM, correlate error-rate and p99 shifts with canary rollouts there, and return only the condensed findings.`,
    "Name the root-cause service and version and the blast radius. If a canary rollback is warranted, ask me for approval before you roll back, then write the postmortem.",
  ].join("\n\n");
}

/** A small, model-friendly cluster digest sent as per-turn client context. */
function summarizeCluster(cluster: ClusterState) {
  return {
    updatedAt: cluster.updatedAt,
    remediationGate: cluster.remediationGate,
    activeIncidentId: cluster.activeIncidentId ?? null,
    services: cluster.services.map((service) => ({
      id: service.id,
      status: service.status,
      activeVersion: service.activeVersion,
      previousVersion: service.previousVersion,
      canaryWeightPct: service.canaryWeightPct,
      errorRatePct: service.errorRatePct,
      p99LatencyMs: service.p99LatencyMs,
    })),
  };
}
