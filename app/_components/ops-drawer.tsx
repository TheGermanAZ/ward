"use client";

import { Drawer, DrawerBackdrop, DrawerClose, DrawerContent, DrawerDescription, DrawerTitle } from "@ui-sdk/react/drawer";
import { Tabs, TabsIndicator, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import { ArrowRight, Bell, Cloud, ExternalLink, FileText, HardDrive, LayoutDashboard, Radar, Radio, RefreshCw, Siren, X } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import type {
  ClusterState,
  IncidentRecord,
  IncidentsResponse,
  PostmortemRecord,
  PostmortemsResponse,
  SubscriptionSummary,
} from "@/lib/contracts";
import { buildIncidentBriefingSpec } from "../_lib/gen-ui";
import { GenUiRenderer } from "./gen-ui-renderer";
import type { Feed } from "./use-telemetry";
import { Markdown } from "./markdown";
import { cn, formatRelative } from "./util";

export type DrawerTab = "subscriptions" | "incidents" | "postmortems" | "briefing";

const DRAWER_TABS: readonly DrawerTab[] = ["subscriptions", "incidents", "postmortems", "briefing"];

const EVENT_COPY: Record<SubscriptionSummary["eventName"], { readonly label: string; readonly tone: string }> = {
  "deploy.canary_update": { label: "Canary update", tone: "text-info" },
  "alert.fired": { label: "Alert fired", tone: "text-crit" },
  "slo.recovered": { label: "SLO recovered", tone: "text-ok" },
};

/**
 * The ops log: a right-side ui-sdk `Drawer` holding ui-sdk `Tabs` for listeners, incidents,
 * postmortems and the generative incident briefing. The drawer owns focus, Escape, outside
 * presses and swipe-to-close; Escape inside an open postmortem steps back to the list first.
 */
export function OpsDrawer({
  open,
  tab,
  onTab,
  onClose,
  cluster,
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
  readonly cluster: ClusterState | undefined;
  readonly subscriptions: readonly SubscriptionSummary[];
  readonly incidents: Feed<IncidentsResponse>;
  readonly postmortems: Feed<PostmortemsResponse>;
  readonly onRefresh: () => void;
  readonly onInvestigateIncident: (incident: IncidentRecord) => void;
  readonly investigating: boolean;
  readonly currentSessionId: string | undefined;
}) {
  const [selected, setSelected] = useState<PostmortemRecord | undefined>();

  const incidentList = incidents.data?.incidents ?? [];
  const postmortemList = postmortems.data?.postmortems ?? [];
  const openIncidents = incidentList.filter((incident) => incident.status !== "resolved").length;
  const activeSubs = subscriptions.filter((sub) => sub.active).length;
  const postmortemIncidentIds = useMemo(() => new Set(postmortemList.map((pm) => pm.incidentId)), [postmortemList]);

  return (
    <Drawer
      side="right"
      open={open}
      onOpenChange={(next, details) => {
        if (next) return;
        if (details.reason === "escape-key" && selected) {
          details.cancel();
          setSelected(undefined);
          return;
        }
        onClose();
      }}
    >
      <DrawerBackdrop className="bg-black/50 backdrop-blur-[2px]" />
      <DrawerContent
        initialFocus="content"
        className="flex h-full w-full max-w-[560px] flex-col border-l border-line bg-panel text-ink outline-none"
      >
        <header className="flex items-center gap-2 border-b border-line px-4 py-3">
          <DrawerTitle className="font-mono text-[10.5px] font-normal uppercase tracking-[0.18em] text-ink-3">Ops log</DrawerTitle>
          <DrawerDescription className="sr-only">Commander listeners, incidents, postmortems and the live incident briefing.</DrawerDescription>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            onClick={onRefresh}
            title="Refresh incidents, postmortems, and subscriptions"
            className="ml-auto text-ink-3 hover:bg-panel-2 hover:text-ink"
          >
            <RefreshCw className="size-3.5" />
            <span className="sr-only">Refresh</span>
          </Button>
          <DrawerClose
            title="Close (Esc)"
            aria-label="Close ops log"
            className="grid size-7 place-items-center rounded-md text-ink-3 hover:bg-panel-2 hover:text-ink"
          >
            <X className="size-4" />
          </DrawerClose>
        </header>

        <Tabs
          value={tab}
          onValueChange={(next) => {
            if (next === null || !isDrawerTab(next)) return;
            if (next === "postmortems") setSelected(undefined);
            onTab(next);
          }}
          className="flex min-h-0 flex-1 flex-col"
        >
          <TabsList aria-label="Ops log sections" className="relative flex gap-1 overflow-x-auto border-b border-line px-3 pt-2">
            <TabButton value="subscriptions" icon={<Radio className="size-3.5" />} label="Subscriptions" count={activeSubs} />
            <TabButton value="incidents" icon={<Siren className="size-3.5" />} label="Incidents" count={openIncidents} alert={openIncidents > 0} />
            <TabButton value="postmortems" icon={<FileText className="size-3.5" />} label="Postmortems" count={postmortemList.length} />
            <TabButton value="briefing" icon={<LayoutDashboard className="size-3.5" />} label="Generative Briefing" />
            <TabsIndicator className="absolute bottom-0 left-(--active-tab-left) h-0.5 w-(--active-tab-width) hidden bg-ink transition-[left,width] duration-200 data-visible:block" />
          </TabsList>

          <TabsPanel value="subscriptions" className="min-h-0 flex-1 overflow-y-auto p-4 outline-none">
            <SubscriptionsPanel subscriptions={subscriptions} />
          </TabsPanel>
          <TabsPanel value="incidents" className="min-h-0 flex-1 overflow-y-auto p-4 outline-none">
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
              postmortemIncidentIds={postmortemIncidentIds}
            />
          </TabsPanel>
          <TabsPanel value="postmortems" className="min-h-0 flex-1 overflow-y-auto p-4 outline-none">
            {selected ? (
              <PostmortemView postmortem={selected} onBack={() => setSelected(undefined)} />
            ) : (
              <PostmortemList feed={postmortems} onSelect={setSelected} />
            )}
          </TabsPanel>
          <TabsPanel value="briefing" className="min-h-0 flex-1 overflow-y-auto p-4 outline-none">
            <BriefingPanel cluster={cluster} incidents={incidentList} />
          </TabsPanel>
        </Tabs>
      </DrawerContent>
    </Drawer>
  );
}

function isDrawerTab(value: string): value is DrawerTab {
  return (DRAWER_TABS as readonly string[]).includes(value);
}

function TabButton({
  value,
  icon,
  label,
  count,
  alert = false,
}: {
  readonly value: DrawerTab;
  readonly icon: ReactNode;
  readonly label: string;
  readonly count?: number;
  readonly alert?: boolean;
}) {
  return (
    <TabsTab
      value={value}
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap px-2.5 pb-2 pt-1 text-[12.5px] text-ink-3 transition outline-none",
        "hover:text-ink-2 data-selected:text-ink focus-visible:text-ink",
      )}
    >
      {icon}
      {label}
      {count !== undefined ? (
        <span className={cn("rounded px-1 font-mono text-[10px] tabular", alert ? "bg-crit/15 text-crit" : "bg-panel-2 text-ink-3")}>{count}</span>
      ) : null}
    </TabsTab>
  );
}

/** The live json-render briefing, rebuilt from telemetry on every poll. */
export function BriefingPanel({
  cluster,
  incidents,
}: {
  readonly cluster: ClusterState | undefined;
  readonly incidents: readonly IncidentRecord[];
}) {
  const spec = useMemo(() => buildIncidentBriefingSpec(cluster, incidents), [cluster, incidents]);
  return (
    <div className="space-y-2">
      <p className="font-mono text-[10.5px] text-ink-3">
        Generated with json-render from live telemetry · every element Effect-Schema validated
      </p>
      <GenUiRenderer spec={spec} className="[&_[data-slot=card]]:border-line [&_[data-slot=card]]:bg-panel-2/40" />
    </div>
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
