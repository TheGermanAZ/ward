"use client";

import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import { Drawer, DrawerBackdrop, DrawerClose, DrawerContent, DrawerDescription, DrawerTitle } from "@ui-sdk/react/drawer";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import { Bell, ChevronRight, Cloud, ExternalLink, FileText, HardDrive, Radar, RefreshCw, Siren, X } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import type {
  ClusterState,
  IncidentRecord,
  IncidentsResponse,
  PostmortemRecord,
  PostmortemsResponse,
  StorageBackend,
  SubscriptionSummary,
} from "@/lib/contracts";
import { buildIncidentBriefingSpec } from "../_lib/gen-ui";
import { GenUiRenderer } from "./gen-ui-renderer";
import { Markdown } from "./markdown";
import type { Feed } from "./use-telemetry";
import { cn, formatRelative } from "./util";

export type InspectorTab = "briefing" | "incidents" | "postmortems" | "subscriptions";
/** Kept for callers that still name it after the old side drawer. */
export type DrawerTab = InspectorTab;

const TABS: readonly InspectorTab[] = ["briefing", "incidents", "postmortems", "subscriptions"];

const EVENT_COPY: Record<SubscriptionSummary["eventName"], { readonly label: string; readonly tone: string }> = {
  "deploy.canary_update": { label: "Canary update", tone: "text-info-t" },
  "alert.fired": { label: "Alert fired", tone: "text-crit-t" },
  "slo.recovered": { label: "SLO recovered", tone: "text-ok-t" },
};

function isInspectorTab(value: unknown): value is InspectorTab {
  return typeof value === "string" && (TABS as readonly string[]).includes(value);
}

/**
 * The ops inspector: ui-sdk `Tabs` for the json-render briefing, incidents, postmortems and the
 * Commander's listeners. A postmortem opens in full in a ui-sdk `Drawer`, which owns focus,
 * Escape and outside presses.
 */
export function OpsInspector({
  tab,
  onTab,
  cluster,
  subscriptions,
  incidents,
  postmortems,
  onRefresh,
  onInvestigateIncident,
  investigating,
  currentSessionId,
}: {
  readonly tab: InspectorTab;
  readonly onTab: (tab: InspectorTab) => void;
  readonly cluster: ClusterState | undefined;
  readonly subscriptions: readonly SubscriptionSummary[];
  readonly incidents: Feed<IncidentsResponse>;
  readonly postmortems: Feed<PostmortemsResponse>;
  readonly onRefresh: () => void;
  readonly onInvestigateIncident: (incident: IncidentRecord) => void;
  readonly investigating: boolean;
  readonly currentSessionId: string | undefined;
}) {
  const [reading, setReading] = useState<PostmortemRecord | undefined>();

  const incidentList = incidents.data?.incidents ?? [];
  const postmortemList = postmortems.data?.postmortems ?? [];
  const openIncidents = incidentList.filter((incident) => incident.status !== "resolved").length;
  const activeSubs = subscriptions.filter((sub) => sub.active).length;
  const postmortemByIncident = useMemo(() => new Map(postmortemList.map((pm) => [pm.incidentId, pm])), [postmortemList]);

  return (
    <section className="wd-panel min-w-0 @container" aria-label="Ops inspector">
      <Tabs
        value={tab}
        onValueChange={(next) => {
          if (isInspectorTab(next)) onTab(next);
        }}
      >
        <div className="flex items-start gap-2">
          <TabsList aria-label="Ops inspector" className="wd-tabs min-w-0 flex-1">
            <TabsTab value="briefing" className="wd-tab">
              Briefing
            </TabsTab>
            <TabsTab value="incidents" className="wd-tab">
              Incidents
              <span className="wd-count" data-alert={openIncidents > 0}>
                {openIncidents}
                <span className="sr-only"> open</span>
              </span>
            </TabsTab>
            <TabsTab value="postmortems" className="wd-tab">
              Postmortems <span className="wd-count">{postmortemList.length}</span>
            </TabsTab>
            <TabsTab value="subscriptions" className="wd-tab">
              Subscriptions <span className="wd-count">{activeSubs}</span>
            </TabsTab>
          </TabsList>
          <button type="button" className="wd-icon-btn mt-[3px] flex-none" onClick={onRefresh} aria-label="Refresh incidents, postmortems and subscriptions">
            <RefreshCw className="size-3.5" aria-hidden />
          </button>
        </div>

        <TabsPanel value="briefing" className="min-h-[170px] min-w-0 outline-none">
          <BriefingPanel cluster={cluster} incidents={incidentList} />
        </TabsPanel>
        <TabsPanel value="incidents" className="min-h-[170px] outline-none">
          <IncidentsPanel
            feed={incidents}
            onInvestigate={onInvestigateIncident}
            investigating={investigating}
            currentSessionId={currentSessionId}
            postmortemByIncident={postmortemByIncident}
            onReadPostmortem={setReading}
          />
        </TabsPanel>
        <TabsPanel value="postmortems" className="min-h-[170px] outline-none">
          <PostmortemList feed={postmortems} onRead={setReading} />
        </TabsPanel>
        <TabsPanel value="subscriptions" className="min-h-[170px] outline-none">
          <SubscriptionsPanel subscriptions={subscriptions} />
        </TabsPanel>
      </Tabs>

      <PostmortemDrawer postmortem={reading} onClose={() => setReading(undefined)} />
    </section>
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
    <div className="min-w-0 space-y-2">
      <p className="m-0 text-[12px] text-ink-3">Built with json-render from live telemetry. Every element is checked against the catalog.</p>
      <GenUiRenderer spec={spec} className="[&_[data-slot=card]]:border-line [&_[data-slot=card]]:bg-panel-2" />
    </div>
  );
}

function SubscriptionsPanel({ subscriptions }: { readonly subscriptions: readonly SubscriptionSummary[] }) {
  if (subscriptions.length === 0) {
    return (
      <Empty
        icon={<Bell className="size-4" />}
        title="No listeners yet"
        body="When the Commander subscribes to deploy.canary_update, alert.fired or slo.recovered, its listeners show up here."
      />
    );
  }
  return (
    <ul className="m-0 list-none p-0">
      {subscriptions.map((sub) => {
        const copy = EVENT_COPY[sub.eventName];
        return (
          <li key={`${sub.eventName}-${sub.serviceId}`} className="flex items-center gap-2.5 border-t border-line py-2.5 first:border-t-0 first:pt-0.5">
            <div className="min-w-0 flex-1">
              <p className="m-0 font-mono text-[12px] font-medium">
                {sub.eventName}
                <span className={cn("ml-1.5 font-sans", copy.tone)}>{copy.label}</span>
              </p>
              <p className="mt-0.5 mb-0 font-mono text-[11.5px] text-ink-3">
                {sub.serviceId}, {sub.active ? "listening" : "paused"} since {formatRelative(sub.subscribedAt)},{" "}
                {sub.lastTriggeredAt ? `last fired ${formatRelative(sub.lastTriggeredAt)}` : "not fired yet"}
              </p>
            </div>
            {/* Read-only indicator: the Commander owns its listeners. */}
            <span className="wd-switch" data-on={sub.active} role="img" aria-label={sub.active ? "Listening" : "Paused"} />
          </li>
        );
      })}
    </ul>
  );
}

const STATUS_TONE: Record<IncidentRecord["status"], string> = {
  open: "text-crit-t",
  mitigating: "text-warn-t",
  resolved: "text-ok-t",
};

function IncidentsPanel({
  feed,
  onInvestigate,
  investigating,
  currentSessionId,
  postmortemByIncident,
  onReadPostmortem,
}: {
  readonly feed: Feed<IncidentsResponse>;
  readonly onInvestigate: (incident: IncidentRecord) => void;
  readonly investigating: boolean;
  readonly currentSessionId: string | undefined;
  readonly postmortemByIncident: ReadonlyMap<string, PostmortemRecord>;
  readonly onReadPostmortem: (postmortem: PostmortemRecord) => void;
}) {
  const list = feed.data?.incidents ?? [];
  if (feed.error && !feed.data) return <FeedError error={feed.error} />;
  if (feed.loading && !feed.data) return <Loading />;
  if (list.length === 0) {
    return <Empty icon={<Siren className="size-4" />} title="No incidents" body="Run a chaos drill to open one. Diagnosed incidents land here." />;
  }
  return (
    <div>
      <BackendNote backend={feed.data?.storageBackend} />
      <ul className="m-0 list-none p-0">
        {list.map((incident) => {
          const postmortem = postmortemByIncident.get(incident.incidentId);
          return (
            <li key={incident.incidentId} className="border-t border-line py-2.5 first:border-t-0 first:pt-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className={cn("wd-chip", incident.severity === "sev1" ? "text-crit-t" : "text-warn-t")}>{incident.severity}</span>
                <span className="font-mono text-[12px] font-medium text-ink-3">{incident.incidentId}</span>
                {incident.isSample ? <span className="wd-chip text-ink-3">sample</span> : null}
                <span className={cn("ml-auto text-[12px] font-semibold capitalize", STATUS_TONE[incident.status])}>{incident.status}</span>
              </div>
              <p className="mt-1.5 mb-0.5 text-[13px] font-semibold">{incident.title}</p>
              <p className="m-0 text-[12px] leading-relaxed text-ink-2">{incident.blastRadiusSummary}</p>
              <p className="mt-1 mb-0 font-mono text-[11.5px] text-ink-3">
                {incident.serviceId}
                {incident.suspectedVersion ? `, suspect ${incident.suspectedVersion}` : ""}, diagnosed {formatRelative(incident.diagnosedAt)}
                {incident.resolvedAt ? `, resolved ${formatRelative(incident.resolvedAt)}` : ""}
              </p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {incident.status !== "resolved" ? (
                  <button type="button" className="wd-btn-s" onClick={() => onInvestigate(incident)} disabled={investigating}>
                    <Radar className="size-3" aria-hidden /> Investigate
                  </button>
                ) : null}
                {incident.sessionId && incident.sessionId !== currentSessionId ? (
                  <a className="wd-btn-s" href={`/?s=${encodeURIComponent(incident.sessionId)}`}>
                    <ExternalLink className="size-3" aria-hidden /> Open Commander session
                  </a>
                ) : null}
                {postmortem ? (
                  <button type="button" className="wd-btn-s" onClick={() => onReadPostmortem(postmortem)}>
                    <FileText className="size-3" aria-hidden /> Read postmortem
                  </button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function PostmortemList({ feed, onRead }: { readonly feed: Feed<PostmortemsResponse>; readonly onRead: (pm: PostmortemRecord) => void }) {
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
    <div>
      <BackendNote backend={feed.data?.storageBackend} />
      <ul className="m-0 list-none p-0">
        {list.map((pm) => (
          <li key={pm.postmortemId} className="border-t border-line py-2.5 first:border-t-0 first:pt-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-[12px] font-medium text-ink-3">{pm.incidentId}</span>
              <span className="wd-chip text-ink-3">{pm.serviceId}</span>
              <span className="ml-auto text-[12px] text-ink-3">{formatRelative(pm.createdAt)}</span>
            </div>
            <p className="mt-1.5 mb-0.5 text-[13px] font-semibold">{pm.title}</p>
            <p className="m-0 font-mono text-[11.5px] text-ink-3">
              Rolled back <span className="text-crit-t">{pm.rolledBackFrom}</span> to <span className="text-ok-t">{pm.rolledBackTo}</span>
            </p>
            <Collapsible className="mt-1.5">
              <CollapsibleTrigger className="group/pm inline-flex items-center gap-1 text-[12px] text-info-t">
                <ChevronRight className="size-3 transition group-data-open/pm:rotate-90" aria-hidden />
                Root cause and mitigation
              </CollapsibleTrigger>
              <CollapsiblePanel className="ward-collapsible">
                <div className="mt-1.5 rounded-lg bg-panel-2 px-2.5 py-2 text-[12px] leading-relaxed text-ink-2">
                  <p className="m-0">{pm.rootCause}</p>
                  {pm.mitigationSteps.length > 0 ? (
                    <ol className="mt-1 mb-0 list-decimal pl-5">
                      {pm.mitigationSteps.map((step, index) => (
                        <li key={index}>{step}</li>
                      ))}
                    </ol>
                  ) : null}
                </div>
              </CollapsiblePanel>
            </Collapsible>
            <button type="button" className="wd-btn-s mt-2" onClick={() => onRead(pm)}>
              <FileText className="size-3" aria-hidden /> Read postmortem
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The full postmortem, rendered with Streamdown in a ui-sdk Drawer. */
function PostmortemDrawer({ postmortem, onClose }: { readonly postmortem: PostmortemRecord | undefined; readonly onClose: () => void }) {
  return (
    <Drawer
      side="right"
      open={postmortem !== undefined}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DrawerBackdrop className="bg-black/50 backdrop-blur-[2px]" />
      <DrawerContent initialFocus="content" className="flex h-full w-full max-w-[600px] flex-col border-l border-line bg-panel text-ink outline-none">
        {postmortem ? (
          <>
            <header className="flex items-start gap-2 border-b border-line px-4 py-3">
              <div className="min-w-0 flex-1">
                <DrawerTitle className="m-0 text-[15px] font-semibold">{postmortem.title}</DrawerTitle>
                <DrawerDescription className="mt-0.5 mb-0 flex flex-wrap items-center gap-1.5 font-mono text-[11.5px] text-ink-3">
                  {postmortem.postmortemId}, {postmortem.incidentId},
                  {postmortem.storageBackend === "vercel-blob" ? <Cloud className="size-3" aria-hidden /> : <HardDrive className="size-3" aria-hidden />}
                  {postmortem.storageBackend === "vercel-blob" ? "Vercel Blob" : "Local storage"}
                </DrawerDescription>
              </div>
              <DrawerClose aria-label="Close postmortem" className="wd-icon-btn flex-none">
                <X className="size-4" aria-hidden />
              </DrawerClose>
            </header>
            <div className="min-h-0 flex-1 overflow-y-auto p-4 text-[13px]">
              <Markdown source={postmortem.markdown} />
            </div>
          </>
        ) : null}
      </DrawerContent>
    </Drawer>
  );
}

function BackendNote({ backend }: { readonly backend: StorageBackend | undefined }) {
  if (!backend) return null;
  return (
    <p className="mt-0 mb-2 flex items-center gap-1.5 text-[12px] text-ink-3">
      {backend === "vercel-blob" ? <Cloud className="size-3" aria-hidden /> : <HardDrive className="size-3" aria-hidden />}
      Stored in {backend === "vercel-blob" ? "Vercel Blob" : "local storage"}
    </p>
  );
}

function Empty({ icon, title, body }: { readonly icon: ReactNode; readonly title: string; readonly body: string }) {
  return (
    <div className="flex items-start gap-2.5 py-1.5">
      <span className="grid size-7 flex-none place-items-center rounded-full bg-panel-2 text-ink-3">{icon}</span>
      <p className="m-0 text-[12.5px] text-ink-3">
        <b className="mb-0.5 block font-semibold text-ink">{title}</b>
        {body}
      </p>
    </div>
  );
}

function FeedError({ error }: { readonly error: string }) {
  return <p className="m-0 rounded-lg border border-crit bg-panel-2 p-3 font-mono text-[12px] text-crit-t">{error}</p>;
}

function Loading() {
  return (
    <div className="space-y-2" aria-busy="true">
      {[0, 1, 2].map((index) => (
        <div key={index} className="h-16 animate-pulse rounded-lg bg-panel-2" />
      ))}
    </div>
  );
}
