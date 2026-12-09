"use client";

import { ArrowRight, Bell, Cloud, ExternalLink, FileText, HardDrive, Radar, Radio, RefreshCw, Siren, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type {
  IncidentRecord,
  IncidentsResponse,
  PostmortemRecord,
  PostmortemsResponse,
  SubscriptionSummary,
} from "@/lib/contracts";
import type { Feed } from "./use-telemetry";
import { Markdown } from "./markdown";
import { cn, formatRelative } from "./util";

export type DrawerTab = "subscriptions" | "incidents" | "postmortems";

const EVENT_COPY: Record<SubscriptionSummary["eventName"], { readonly label: string; readonly tone: string }> = {
  "deploy.canary_update": { label: "Canary update", tone: "text-info" },
  "alert.fired": { label: "Alert fired", tone: "text-crit" },
  "slo.recovered": { label: "SLO recovered", tone: "text-ok" },
};

export function OpsDrawer({
  open,
  tab,
  onTab,
  onClose,
  subscriptions,
  incidents,
  postmortems,
  onRefresh,
  onInvestigateIncident,
  investigating,
  currentSessionId,
}: {
  readonly open: boolean;
  readonly tab: DrawerTab;
  readonly onTab: (tab: DrawerTab) => void;
  readonly onClose: () => void;
  readonly subscriptions: readonly SubscriptionSummary[];
  readonly incidents: Feed<IncidentsResponse>;
  readonly postmortems: Feed<PostmortemsResponse>;
  readonly onRefresh: () => void;
  readonly onInvestigateIncident: (incident: IncidentRecord) => void;
  readonly investigating: boolean;
  readonly currentSessionId: string | undefined;
}) {
  const [selected, setSelected] = useState<PostmortemRecord | undefined>();
  const panelRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (selected) setSelected(undefined);
        else onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    panelRef.current?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [open, selected, onClose]);

  if (!open) return null;

  const incidentList = incidents.data?.incidents ?? [];
  const postmortemList = postmortems.data?.postmortems ?? [];
  const openIncidents = incidentList.filter((incident) => incident.status !== "resolved").length;
  const activeSubs = subscriptions.filter((sub) => sub.active).length;

  return (
    <div className="fixed inset-0 z-40 flex justify-end">
      <button type="button" aria-label="Close ops log" onClick={onClose} className="absolute inset-0 bg-black/50 backdrop-blur-[2px]" />
      <aside
        ref={panelRef}
        tabIndex={-1}
        aria-label="Ops log"
        className="relative flex h-full w-full max-w-[560px] animate-drawer-in flex-col border-l border-line bg-panel outline-none"
      >
        <header className="flex items-center gap-2 border-b border-line px-4 py-3">
          <p className="font-mono text-[10.5px] uppercase tracking-[0.18em] text-ink-3">Ops log</p>
          <button
            type="button"
            onClick={onRefresh}
            title="Refresh incidents, postmortems, and subscriptions"
            className="ml-auto grid size-7 place-items-center rounded-md text-ink-3 hover:bg-panel-2 hover:text-ink"
          >
            <RefreshCw className="size-3.5" />
          </button>
          <button type="button" onClick={onClose} title="Close (Esc)" className="grid size-7 place-items-center rounded-md text-ink-3 hover:bg-panel-2 hover:text-ink">
            <X className="size-4" />
          </button>
        </header>

        <nav className="flex gap-1 border-b border-line px-3 pt-2" role="tablist">
          <Tab active={tab === "subscriptions"} onClick={() => onTab("subscriptions")} icon={<Radio className="size-3.5" />} label="Subscriptions" count={activeSubs} />
          <Tab active={tab === "incidents"} onClick={() => onTab("incidents")} icon={<Siren className="size-3.5" />} label="Incidents" count={openIncidents} alert={openIncidents > 0} />
          <Tab
            active={tab === "postmortems"}
            onClick={() => {
              onTab("postmortems");
              setSelected(undefined);
            }}
            icon={<FileText className="size-3.5" />}
            label="Postmortems"
            count={postmortemList.length}
          />
        </nav>

        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {tab === "subscriptions" ? <SubscriptionsPanel subscriptions={subscriptions} /> : null}
          {tab === "incidents" ? (
            <IncidentsPanel
              feed={incidents}
              onInvestigate={onInvestigateIncident}
              investigating={investigating}
              currentSessionId={currentSessionId}
              onShowPostmortem={(incidentId) => {
                const match = postmortemList.find((pm) => pm.incidentId === incidentId);
                if (match) {
                  setSelected(match);
                  onTab("postmortems");
                }
              }}
              postmortemIncidentIds={new Set(postmortemList.map((pm) => pm.incidentId))}
            />
          ) : null}
          {tab === "postmortems" ? (
            selected ? (
              <PostmortemView postmortem={selected} onBack={() => setSelected(undefined)} />
            ) : (
              <PostmortemList feed={postmortems} onSelect={setSelected} />
            )
          ) : null}
        </div>
      </aside>
    </div>
  );
}

function Tab({
  active,
  onClick,
  icon,
  label,
  count,
  alert = false,
}: {
  readonly active: boolean;
  readonly onClick: () => void;
  readonly icon: ReactNode;
  readonly label: string;
  readonly count: number;
  readonly alert?: boolean;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn(
        "-mb-px inline-flex items-center gap-1.5 border-b-2 px-2.5 pb-2 pt-1 text-[12.5px] transition",
        active ? "border-ink text-ink" : "border-transparent text-ink-3 hover:text-ink-2",
      )}
    >
      {icon}
      {label}
      <span className={cn("rounded px-1 font-mono text-[10px] tabular", alert ? "bg-crit/15 text-crit" : "bg-panel-2 text-ink-3")}>{count}</span>
    </button>
  );
}

function SubscriptionsPanel({ subscriptions }: { readonly subscriptions: readonly SubscriptionSummary[] }) {
  if (subscriptions.length === 0) {
    return (
      <Empty
        icon={<Bell className="size-4" />}
        title="No listeners yet"
        body="When the Commander subscribes to deploy.canary_update, alert.fired, or slo.recovered, its listeners show up here."
      />
    );
  }
  return (
    <ul className="space-y-2">
      {subscriptions.map((sub) => {
        const copy = EVENT_COPY[sub.eventName];
        return (
          <li key={`${sub.eventName}-${sub.serviceId}`} className="rounded-lg border border-line bg-panel-2/40 px-3 py-2.5">
            <div className="flex items-center gap-2">
              <span className={cn("size-1.5 rounded-full", sub.active ? "animate-pulse-dot bg-ok" : "bg-ink-3")} />
              <span className="font-mono text-[12px] text-ink">{sub.eventName}</span>
              <span className={cn("text-[11px]", copy.tone)}>{copy.label}</span>
              <span className="ml-auto rounded border border-line px-1.5 font-mono text-[10.5px] text-ink-2">{sub.serviceId}</span>
            </div>
            <p className="mt-1 pl-3.5 text-[11px] text-ink-3">
              {sub.active ? "Listening" : "Paused"} since {formatRelative(sub.subscribedAt)}
              {sub.lastTriggeredAt ? ` · last fired ${formatRelative(sub.lastTriggeredAt)}` : " · not fired yet"}
            </p>
          </li>
        );
      })}
    </ul>
  );
}

const SEVERITY_TONE: Record<IncidentRecord["severity"], string> = {
  sev1: "border-crit/40 bg-crit/10 text-crit",
  sev2: "border-warn/40 bg-warn/10 text-warn",
};
const INCIDENT_STATUS_TONE: Record<IncidentRecord["status"], string> = {
  open: "text-crit",
  mitigating: "text-warn",
  resolved: "text-ok",
};

function IncidentsPanel({
  feed,
  onInvestigate,
  investigating,
  currentSessionId,
  onShowPostmortem,
  postmortemIncidentIds,
}: {
  readonly feed: Feed<IncidentsResponse>;
  readonly onInvestigate: (incident: IncidentRecord) => void;
  readonly investigating: boolean;
  readonly currentSessionId: string | undefined;
  readonly onShowPostmortem: (incidentId: string) => void;
  readonly postmortemIncidentIds: ReadonlySet<string>;
}) {
  const list = feed.data?.incidents ?? [];
  if (feed.error && !feed.data) return <FeedError error={feed.error} />;
  if (feed.loading && !feed.data) return <Loading />;
  if (list.length === 0) {
    return <Empty icon={<Siren className="size-4" />} title="No incidents" body="Run a chaos drill to open one. Diagnosed incidents land here." />;
  }
  return (
    <div className="space-y-2">
      <BackendNote backend={feed.data?.storageBackend} />
      <ul className="space-y-2">
        {list.map((incident) => (
          <li key={incident.incidentId} className="rounded-lg border border-line bg-panel-2/40 px-3 py-2.5">
            <div className="flex items-center gap-2">
              <span className={cn("rounded border px-1 font-mono text-[10px] uppercase", SEVERITY_TONE[incident.severity])}>{incident.severity}</span>
              <span className="font-mono text-[11px] text-ink-3">{incident.incidentId}</span>
              {incident.isSample ? <span className="rounded bg-panel-2 px-1 text-[10px] text-ink-3">sample</span> : null}
              <span className={cn("ml-auto text-[11px] font-medium capitalize", INCIDENT_STATUS_TONE[incident.status])}>{incident.status}</span>
            </div>
            <p className="mt-1.5 text-[13px] font-medium text-ink">{incident.title}</p>
            <p className="mt-1 text-[12px] leading-relaxed text-ink-2">{incident.blastRadiusSummary}</p>
            <p className="mt-1.5 font-mono text-[10.5px] text-ink-3">
              {incident.serviceId}
              {incident.suspectedVersion ? ` · suspect ${incident.suspectedVersion}` : ""} · diagnosed {formatRelative(incident.diagnosedAt)}
              {incident.resolvedAt ? ` · resolved ${formatRelative(incident.resolvedAt)}` : ""}
            </p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {incident.status !== "resolved" ? (
                <SmallButton onClick={() => onInvestigate(incident)} disabled={investigating} icon={<Radar className="size-3" />}>
                  Investigate
                </SmallButton>
              ) : null}
              {incident.sessionId && incident.sessionId !== currentSessionId ? (
                <SmallButton
                  icon={<ExternalLink className="size-3" />}
                  onClick={() => {
                    window.location.assign(`/?s=${encodeURIComponent(incident.sessionId!)}`);
                  }}
                >
                  Open Commander session
                </SmallButton>
              ) : null}
              {postmortemIncidentIds.has(incident.incidentId) ? (
                <SmallButton icon={<FileText className="size-3" />} onClick={() => onShowPostmortem(incident.incidentId)}>
                  Postmortem
                </SmallButton>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function PostmortemList({ feed, onSelect }: { readonly feed: Feed<PostmortemsResponse>; readonly onSelect: (pm: PostmortemRecord) => void }) {
  const list = feed.data?.postmortems ?? [];
  if (feed.error && !feed.data) return <FeedError error={feed.error} />;
  if (feed.loading && !feed.data) return <Loading />;
  if (list.length === 0) {
    return (
      <Empty
        icon={<FileText className="size-4" />}
        title="No postmortems yet"
        body="After an approved rollback, the Commander writes a postmortem and stores it here."
      />
    );
  }
  return (
    <div className="space-y-2">
      <BackendNote backend={feed.data?.storageBackend} />
      <ul className="space-y-2">
        {list.map((pm) => (
          <li key={pm.postmortemId}>
            <button
              type="button"
              onClick={() => onSelect(pm)}
              className="group w-full rounded-lg border border-line bg-panel-2/40 px-3 py-2.5 text-left transition hover:border-line-strong hover:bg-panel-2"
            >
              <div className="flex items-center gap-2">
                <span className="font-mono text-[11px] text-ink-3">{pm.incidentId}</span>
                <span className="rounded border border-line px-1 font-mono text-[10px] text-ink-2">{pm.serviceId}</span>
                <span className="ml-auto text-[11px] text-ink-3">{formatRelative(pm.createdAt)}</span>
              </div>
              <p className="mt-1.5 flex items-center gap-1 text-[13px] font-medium text-ink">
                {pm.title}
                <ArrowRight className="size-3.5 text-ink-3 transition group-hover:translate-x-0.5 group-hover:text-ink" />
              </p>
              <p className="mt-1 line-clamp-2 text-[12px] text-ink-2">{pm.rootCause}</p>
              <p className="mt-1.5 font-mono text-[10.5px] text-ink-3">
                rolled back <span className="text-crit">{pm.rolledBackFrom}</span> → <span className="text-ok">{pm.rolledBackTo}</span>
              </p>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function PostmortemView({ postmortem, onBack }: { readonly postmortem: PostmortemRecord; readonly onBack: () => void }) {
  return (
    <article className="space-y-3">
      <button type="button" onClick={onBack} className="text-[12px] text-ink-3 hover:text-ink">
        ← All postmortems
      </button>
      <div className="flex flex-wrap items-center gap-2 font-mono text-[10.5px] text-ink-3">
        <span>{postmortem.postmortemId}</span>
        <span>·</span>
        <span>{postmortem.incidentId}</span>
        <span>·</span>
        <span className="inline-flex items-center gap-1">
          {postmortem.storageBackend === "vercel-blob" ? <Cloud className="size-3" /> : <HardDrive className="size-3" />}
          {postmortem.storageBackend === "vercel-blob" ? "Vercel Blob" : "Local"}
        </span>
      </div>
      <div className="rounded-lg border border-line bg-canvas p-4 text-[13px]">
        <Markdown source={postmortem.markdown} />
      </div>
    </article>
  );
}

function BackendNote({ backend }: { readonly backend: "vercel-blob" | "local" | undefined }) {
  if (!backend) return null;
  return (
    <p className="flex items-center gap-1.5 font-mono text-[10.5px] text-ink-3">
      {backend === "vercel-blob" ? <Cloud className="size-3" /> : <HardDrive className="size-3" />}
      stored in {backend === "vercel-blob" ? "Vercel Blob" : "local storage"}
    </p>
  );
}

function SmallButton({
  children,
  onClick,
  icon,
  disabled = false,
}: {
  readonly children: ReactNode;
  readonly onClick: () => void;
  readonly icon: ReactNode;
  readonly disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="inline-flex items-center gap-1 rounded-md border border-line bg-panel px-2 py-1 text-[11px] text-ink-2 transition hover:border-line-strong hover:text-ink disabled:opacity-50"
    >
      {icon}
      {children}
    </button>
  );
}

function Empty({ icon, title, body }: { readonly icon: ReactNode; readonly title: string; readonly body: string }) {
  return (
    <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-line px-6 py-10 text-center">
      <span className="grid size-8 place-items-center rounded-full bg-panel-2 text-ink-3">{icon}</span>
      <p className="text-[13px] font-medium text-ink">{title}</p>
      <p className="max-w-xs text-[12px] text-ink-3">{body}</p>
    </div>
  );
}

function FeedError({ error }: { readonly error: string }) {
  return <p className="rounded-lg border border-crit/30 bg-crit/5 p-3 font-mono text-[11.5px] text-crit">{error}</p>;
}

function Loading() {
  return (
    <div className="space-y-2">
      {[0, 1, 2].map((index) => (
        <div key={index} className="h-20 animate-pulse rounded-lg border border-line bg-panel-2/40" />
      ))}
    </div>
  );
}
