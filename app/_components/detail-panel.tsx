"use client";

import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import type { UseEveAgentReturn } from "eve/react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { ClusterState, IncidentRecord, PostmortemRecord, ServiceHealth, ServiceLogEntry } from "@/lib/contracts";
import { buildIncidentBriefingSpec } from "../_lib/gen-ui";
import { CommanderSection, Composer, type Decision, latestCodeModeCall, programOf, type SendFn } from "./commander-stream";
import {
  cap,
  cleanWindow,
  clock,
  fmtInt,
  fmtMs,
  fmtPct,
  hasRecentDeploy,
  isCanary,
  isDrained,
  liveIncidentOn,
  overErr,
  overP99,
  postmortemHeadline,
  rel,
  SLO,
  stamp,
  statusWords,
  toMs,
  toneOf,
} from "./fleet-model";
import { GenUiRenderer } from "./gen-ui-renderer";
import { Markdown } from "./markdown";
import { formatBytes } from "./util";

export type DetailTab = "overview" | "logs" | "deploy" | "code";
export type Shown =
  | { readonly kind: "service"; readonly id: ServiceHealth["id"] }
  | { readonly kind: "incident"; readonly id: string }
  | { readonly kind: "postmortem"; readonly id: string };

const TABS: ReadonlyArray<readonly [DetailTab, string]> = [
  ["overview", "Overview"],
  ["logs", "Logs"],
  ["deploy", "Deploy"],
  ["code", "Code Mode"],
];
const isDetailTab = (value: unknown): value is DetailTab => TABS.some(([key]) => key === value);

/** What every detail view needs from the war room. */
export interface DetailContext {
  readonly agent: UseEveAgentReturn;
  readonly cluster: ClusterState | undefined;
  readonly incidents: readonly IncidentRecord[];
  readonly postmortems: readonly PostmortemRecord[];
  readonly decision: Decision | undefined;
  readonly now: number;
  readonly send: SendFn;
  readonly onClose: () => void;
  readonly onReview: () => void;
  readonly onNewSession: () => void;
  readonly onTriageService: (service: ServiceHealth) => void;
  readonly onInvestigateIncident: (incident: IncidentRecord) => void;
  readonly onOpenService: (id: ServiceHealth["id"]) => void;
  readonly onOpenPostmortem: (id: string) => void;
  readonly currentSessionId: string | undefined;
}

/**
 * The right-hand detail: the selected service, incident or postmortem, with the Commander and its
 * composer inside it. Swapping the selection swaps the content in the same frame; only opening
 * and closing the panel moves.
 */
export function DetailPanel({
  open,
  shown,
  tab,
  onTab,
  ctx,
  onComposerSend,
}: {
  readonly open: boolean;
  readonly shown: Shown | undefined;
  readonly tab: DetailTab;
  readonly onTab: (tab: DetailTab) => void;
  readonly ctx: DetailContext;
  /** The composer's message, after the panel has made the Commander visible. */
  readonly onComposerSend: SendFn;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const shownKey = shown ? `${shown.kind}:${shown.id}` : "";
  const stick = useRef(false);

  // A new entity starts at the top.
  useEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [shownKey]);

  // Follow the conversation while the reader is already at its end, or just sent a message.
  const messageCount = ctx.agent.messages.length;
  const lastText = ctx.agent.messages.at(-1)?.parts.length ?? 0;
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (stick.current || el.scrollHeight - el.scrollTop - el.clientHeight < 120) {
      el.scrollTop = el.scrollHeight;
      stick.current = false;
    }
  }, [messageCount, lastText]);

  const service = shown?.kind === "service" ? ctx.cluster?.services.find((s) => s.id === shown.id) : undefined;
  const incident = shown?.kind === "incident" ? ctx.incidents.find((i) => i.incidentId === shown.id) : undefined;
  const postmortem = shown?.kind === "postmortem" ? ctx.postmortems.find((p) => p.postmortemId === shown.id) : undefined;
  const chip = service?.id ?? incident?.serviceId ?? postmortem?.serviceId ?? (shown?.kind === "service" ? shown.id : "fleet");

  return (
    <aside className="detail" aria-label="Detail" inert={!open}>
      <div className="d-scroll" ref={scroller}>
        {!shown ? null : shown.kind === "service" ? (
          service ? (
            <ServiceDetail service={service} tab={tab} onTab={onTab} ctx={ctx} />
          ) : (
            <Missing title={shown.id} what="service" onClose={ctx.onClose} />
          )
        ) : shown.kind === "incident" ? (
          incident ? (
            <IncidentDetail incident={incident} ctx={ctx} />
          ) : (
            <Missing title={shown.id} what="incident" onClose={ctx.onClose} />
          )
        ) : postmortem ? (
          <PostmortemDetail postmortem={postmortem} ctx={ctx} />
        ) : (
          <Missing title={shown.id} what="postmortem" onClose={ctx.onClose} />
        )}
      </div>
      <Composer
        agent={ctx.agent}
        chip={chip}
        onSend={(message) => {
          stick.current = true;
          return onComposerSend(message, { serviceId: chip });
        }}
      />
    </aside>
  );
}

function Head({ eyebrow, title, name, onClose }: { readonly eyebrow?: string; readonly title: string; readonly name?: string; readonly onClose: () => void }) {
  return (
    <div className="d-head">
      <div className="who">
        {eyebrow ? <p className="d-eyebrow">{eyebrow}</p> : null}
        <h2 className="d-title">
          <span className="mono">{title}</span>
          {name ? <span className="d-name">{name}</span> : null}
        </h2>
      </div>
      <div className="d-close">
        <kbd className="k">Esc</kbd>
        <button type="button" className="icon" aria-label="Close the detail panel" onClick={onClose}>
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden>
            <path d="m4 4 8 8M12 4l-8 8" />
          </svg>
        </button>
      </div>
    </div>
  );
}

function Missing({ title, what, onClose }: { readonly title: string; readonly what: string; readonly onClose: () => void }) {
  return (
    <>
      <Head title={title} onClose={onClose} />
      <div className="d-sec">
        <p className="claim">
          <b>Waiting for this {what}.</b> It is not in the latest snapshot yet.
        </p>
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------------------------

function ServiceDetail({
  service: s,
  tab,
  onTab,
  ctx,
}: {
  readonly service: ServiceHealth;
  readonly tab: DetailTab;
  readonly onTab: (tab: DetailTab) => void;
  readonly ctx: DetailContext;
}) {
  const tone = toneOf(s, ctx.incidents);
  const live = tone === "live";
  const words = statusWords(s, ctx.incidents, ctx.now);
  const incident = liveIncidentOn(s, ctx.incidents);

  return (
    <>
      <Head title={s.id} name={s.name} onClose={ctx.onClose} />
      <p className={live ? "d-status live" : "d-status"}>
        {live && incident ? (
          <>
            <b>Live incident</b> · {incident.incidentId} · {incident.severity} · diagnosed {rel(toMs(incident.diagnosedAt), ctx.now)}
          </>
        ) : (
          <>
            <b>{words.st}</b> · {words.sub}
          </>
        )}
      </p>
      <Tabs
        value={tab}
        onValueChange={(next) => {
          if (isDetailTab(next)) onTab(next);
        }}
      >
        <div className="d-tabs">
          <TabsList className="seg" aria-label={`${s.id} views`}>
            {TABS.map(([key, label]) => (
              <TabsTab key={key} value={key}>
                {label}
              </TabsTab>
            ))}
          </TabsList>
        </div>
        <TabsPanel value="overview" className="outline-none">
          <Overview service={s} live={live} incident={incident} ctx={ctx} />
        </TabsPanel>
        <TabsPanel value="logs" className="outline-none">
          <Logs logs={s.recentLogs} />
        </TabsPanel>
        <TabsPanel value="deploy" className="outline-none">
          <Deploy service={s} now={ctx.now} />
        </TabsPanel>
        <TabsPanel value="code" className="outline-none">
          <CodeMode ctx={ctx} />
        </TabsPanel>
      </Tabs>
    </>
  );
}

function Metric({ k, val, over, base, live }: { readonly k: string; readonly val: ReactNode; readonly over: boolean; readonly base: ReactNode; readonly live: boolean }) {
  return (
    <div className={live ? "metric live" : "metric"}>
      <div className="mk">{k}</div>
      <div className="val" data-over={over ? "1" : "0"}>
        {val}
      </div>
      <div className="base">{base}</div>
    </div>
  );
}

function msParts(value: number): ReactNode {
  const [num, unit] = fmtMs(value).split(" ");
  return (
    <>
      {num} <small>{unit}</small>
    </>
  );
}

function Overview({
  service: s,
  live,
  incident,
  ctx,
}: {
  readonly service: ServiceHealth;
  readonly live: boolean;
  readonly incident: IncidentRecord | undefined;
  readonly ctx: DetailContext;
}) {
  const checks = s.errorSeries.length;
  const canary = isCanary(s);
  const drained = isDrained(s);
  const stablePct = canary ? 100 - Math.round(s.canaryWeightPct) : 100;
  const decision = ctx.decision;
  const decisionHere = decision !== undefined && (decision.serviceId === undefined || decision.serviceId === s.id);

  let claim: ReactNode;
  let triage: { label: string; run: () => void } | undefined = { label: `Ask the Commander to triage ${s.id}`, run: () => ctx.onTriageService(s) };
  if (incident) {
    claim = (
      <p className="claim">
        <b>{incident.title}.</b> {incident.blastRadiusSummary}
      </p>
    );
    triage = { label: `Ask the Commander to investigate ${incident.incidentId}`, run: () => ctx.onInvestigateIncident(incident) };
  } else if (s.status === "healthy") {
    claim = (
      <p className="claim">
        {cleanWindow(s) ? (
          <>
            <b>No findings for {s.id}.</b> Its 5xx and p99 are inside the SLO for all of the last {checks} checks.
          </>
        ) : (
          <>
            <b>{s.id} is back within SLO.</b> It breached during the last {checks} checks.
          </>
        )}
      </p>
    );
  } else if (s.status === "critical" && !hasRecentDeploy(s, ctx.now)) {
    const last = s.recentDeploys[0];
    claim = (
      <p className="claim">
        <b>{s.id} is critical with no deploy behind it.</b>{" "}
        {last ? `Its last deploy, ${last.version}, shipped ${rel(toMs(last.deployedAt), ctx.now)}. ` : ""}A rollback is unlikely to help; ask for a
        triage to find the upstream cause.
      </p>
    );
  } else {
    claim = (
      <p className="claim">
        <b>
          {s.id} is {s.status}.
        </b>{" "}
        {statusWords(s, ctx.incidents, ctx.now).sub}. Ask for a triage to get a diagnosis.
      </p>
    );
  }

  return (
    <>
      <div className="d-sec d-first">
        <div className="metrics">
          <Metric
            k="5xx"
            val={fmtPct(s.errorRatePct)}
            over={overErr(s.errorRatePct)}
            base={
              <>
                SLO {SLO.errorRatePct}%
                <br />
                {checks} checks ago {s.errorSeries[0] !== undefined ? fmtPct(s.errorSeries[0]) : "—"}
              </>
            }
            live={live}
          />
          <Metric
            k="p99"
            val={msParts(s.p99LatencyMs)}
            over={overP99(s.p99LatencyMs)}
            base={
              <>
                SLO {SLO.p99LatencyMs} ms
                <br />
                {checks} checks ago {s.p99Series[0] !== undefined ? fmtMs(s.p99Series[0]) : "—"}
              </>
            }
            live={live}
          />
          <Metric
            k="rps"
            val={fmtInt(s.rps)}
            over={false}
            base={
              <>
                &nbsp;
                <br />
                requests per second
              </>
            }
            live={live}
          />
        </div>
        <h3 className="tr-h">
          Traffic <span>{canary ? "canary rollout" : drained ? "canary drained" : "single release"}</span>
        </h3>
        <div
          className={live ? "split live" : "split"}
          role="meter"
          aria-label={`Canary traffic for ${s.id}`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={canary ? Math.round(s.canaryWeightPct) : 0}
        >
          <i style={{ flexBasis: `${stablePct}%` }} />
          {canary ? <i className="c" style={{ flexBasis: `${Math.round(s.canaryWeightPct)}%` }} /> : null}
        </div>
        <div className="split-k">
          <span>
            {canary || drained ? s.previousVersion : s.activeVersion} · {stablePct}%
          </span>
          <span>{canary ? `${s.activeVersion} · ${Math.round(s.canaryWeightPct)}% canary` : drained ? `${s.activeVersion} · 0%` : "no canary"}</span>
        </div>
      </div>
      <CommanderSection
        agent={ctx.agent}
        decision={decision}
        decisionHere={decisionHere}
        decisionService={decisionHere ? s : ctx.cluster?.services.find((x) => x.id === decision?.serviceId)}
        claim={claim}
        triage={triage}
        onReview={ctx.onReview}
        onSend={(message) => ctx.send(message, { serviceId: s.id })}
        onNewSession={ctx.onNewSession}
      />
    </>
  );
}

function metadataLine(log: ServiceLogEntry): string {
  const meta = Object.entries(log.metadata ?? {})
    .map(([key, value]) => `${key} ${typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : JSON.stringify(value)}`)
    .join(" · ");
  return meta ? `${meta} · ${log.traceId}` : log.traceId;
}

function Logs({ logs }: { readonly logs: readonly ServiceLogEntry[] }) {
  const sorted = useMemo(() => [...logs].sort((a, b) => (toMs(b.timestamp) ?? 0) - (toMs(a.timestamp) ?? 0)), [logs]);
  return (
    <div className="d-sec">
      <h3>
        Recent logs <span>{sorted.length} lines, newest first</span>
      </h3>
      {sorted.length === 0 ? (
        <p className="claim">No log lines in this snapshot.</p>
      ) : (
        <ol className="logs">
          {sorted.map((log, index) => (
            <li key={`${log.traceId}-${index}`} data-l={log.level}>
              <time>{toMs(log.timestamp) !== undefined ? clock(toMs(log.timestamp)!) : log.timestamp}</time>
              <span className="lv">{log.level}</span>
              <span className="msg">
                {log.message}
                <span className="md">{metadataLine(log)}</span>
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function diffClass(line: string): string | undefined {
  if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@")) return "hd";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return undefined;
}

function Deploy({ service: s, now }: { readonly service: ServiceHealth; readonly now: number }) {
  const [latest, ...older] = s.recentDeploys;
  if (!latest) {
    return (
      <div className="d-sec">
        <h3>Latest deploy</h3>
        <p className="claim">No deploys recorded for {s.id}.</p>
      </div>
    );
  }
  return (
    <div className="d-sec">
      <h3>
        Latest deploy <span>{rel(toMs(latest.deployedAt), now)}</span>
      </h3>
      <p className="commit">
        <span className="mono">{latest.commitSha.slice(0, 7)}</span> · {latest.summary}
      </p>
      <p className="commit-by">
        <span className="mono">{latest.version}</span> by {latest.author}
      </p>
      <pre className="code" aria-label={`Diff for ${latest.version}`}>
        {latest.diffPreview.split("\n").map((line, index) => (
          <span key={index} className={diffClass(line)}>
            {line || " "}
          </span>
        ))}
      </pre>
      {older.length > 0 ? (
        <ul className="deploys">
          {older.map((deploy) => (
            <li key={`${deploy.version}-${deploy.commitSha}`}>
              <span className="mono">{deploy.version}</span>
              <span className="mono faint">{deploy.commitSha.slice(0, 7)}</span>
              <span>{deploy.summary}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

const tokens = (bytes: number): string => {
  const value = bytes / 4;
  return value >= 1000 ? `${(value / 1000).toFixed(value >= 100_000 ? 0 : 1)}k tokens` : `${Math.round(value)} tokens`;
};

function CodeMode({ ctx }: { readonly ctx: DetailContext }) {
  const stats = ctx.cluster?.codeModeLastStats;
  const call = useMemo(() => latestCodeModeCall(ctx.agent.messages), [ctx.agent.messages]);
  const program = call ? programOf(call.input) : undefined;
  const reduction = stats && stats.bytesInVm > 0 ? Math.max(0, 1 - stats.bytesReturnedToModel / stats.bytesInVm) : undefined;
  const outWidth = stats && stats.bytesInVm > 0 ? Math.max(1.5, (stats.bytesReturnedToModel / stats.bytesInVm) * 100) : 0;

  return (
    <>
      <div className="d-sec">
        <h3>
          Last triage run <span>{stats ? `${stats.servicesCorrelated} services correlated` : "none yet"}</span>
        </h3>
        {stats && reduction !== undefined ? (
          <>
            <div className="big">
              {Math.round(reduction * 100)}%<small>less data sent to the Commander</small>
            </div>
            <div className="reduce">
              <div>
                <div className="rk">
                  <span>Read inside the VM</span>
                  <span>
                    {formatBytes(stats.bytesInVm)}, about {tokens(stats.bytesInVm)}
                  </span>
                </div>
                <div className="bar">
                  <i style={{ width: "100%" }} />
                </div>
              </div>
              <div>
                <div className="rk">
                  <span>Returned to the model</span>
                  <span>
                    {formatBytes(stats.bytesReturnedToModel)}, about {tokens(stats.bytesReturnedToModel)}
                  </span>
                </div>
                <div className="bar">
                  <i style={{ width: `${outWidth.toFixed(1)}%` }} />
                </div>
              </div>
            </div>
          </>
        ) : (
          <p className="claim">
            <b>No Code Mode run yet.</b> Ask for a triage: the Commander pulls logs, diffs and telemetry into the VM and sends back only the findings.
          </p>
        )}
      </div>
      <div className="d-sec">
        <h3>
          Program <span>{call ? `${call.name} · ${call.state}` : "this session"}</span>
        </h3>
        {program ? (
          <pre className="code">
            {program.split("\n").map((line, index) => (
              <span key={index}>{line || " "}</span>
            ))}
          </pre>
        ) : (
          <p className="claim">The program the Commander runs in the VM shows here once it runs Code Mode in this session.</p>
        )}
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------------------------
// Incident
// ---------------------------------------------------------------------------------------------

function IncidentDetail({ incident, ctx }: { readonly incident: IncidentRecord; readonly ctx: DetailContext }) {
  const live = incident.status !== "resolved";
  const postmortem = ctx.postmortems.find((pm) => pm.incidentId === incident.incidentId);
  const decision = ctx.decision;
  const decisionHere = decision !== undefined && (decision.incidentId === incident.incidentId || (decision.incidentId === undefined && decision.serviceId === incident.serviceId));
  const awaiting = decisionHere && decision?.interaction.status === "open";
  const spec = useMemo(() => buildIncidentBriefingSpec(ctx.cluster, ctx.incidents), [ctx.cluster, ctx.incidents]);

  return (
    <>
      <Head eyebrow={`Incident · ${incident.severity}`} title={incident.incidentId} onClose={ctx.onClose} />
      <p className={live ? "d-status live" : "d-status"}>
        <b>{cap(incident.status)}</b> · {incident.title}
      </p>
      <div className="d-sec d-first-gap">
        <h3>Blast radius</h3>
        <p className="claim">{incident.blastRadiusSummary}</p>
      </div>
      <div className="d-sec">
        <dl className="facts">
          <dt>Service</dt>
          <dd className="mono">{incident.serviceId}</dd>
          <dt>Suspected</dt>
          <dd className="mono">{incident.suspectedVersion ?? "none"}</dd>
          <dt>Diagnosed</dt>
          <dd>{stamp(incident.diagnosedAt)}</dd>
          <dt>Resolved</dt>
          <dd>{stamp(incident.resolvedAt)}</dd>
          {incident.isSample ? (
            <>
              <dt>Source</dt>
              <dd>Seeded sample</dd>
            </>
          ) : null}
        </dl>
        <div className="acts" style={{ marginTop: 20 }}>
          {awaiting ? (
            <button type="button" className="btn pill dark" onClick={ctx.onReview}>
              Review the rollback
            </button>
          ) : null}
          <button type="button" className="btn pill light" onClick={() => ctx.onOpenService(incident.serviceId)}>
            Open {incident.serviceId}
          </button>
          {postmortem ? (
            <button type="button" className="btn pill light" onClick={() => ctx.onOpenPostmortem(postmortem.postmortemId)}>
              Read the postmortem
            </button>
          ) : null}
          {incident.sessionId && incident.sessionId !== ctx.currentSessionId ? (
            <a className="btn ctl text" href={`/?s=${encodeURIComponent(incident.sessionId)}`}>
              Open its Commander session
            </a>
          ) : null}
        </div>
      </div>
      {incident.status !== "resolved" ? (
        <CommanderSection
          agent={ctx.agent}
          decision={decision}
          decisionHere={decisionHere}
          decisionService={ctx.cluster?.services.find((s) => s.id === (decision?.serviceId ?? incident.serviceId))}
          claim={
            <p className="claim">
              <b>{incident.incidentId} is {incident.status}.</b> The Commander triages all 4 services in Code Mode and asks you before any rollback.
            </p>
          }
          triage={{ label: `Ask the Commander to investigate ${incident.incidentId}`, run: () => ctx.onInvestigateIncident(incident) }}
          onReview={ctx.onReview}
          onSend={(message) => ctx.send(message, { incidentId: incident.incidentId, serviceId: incident.serviceId })}
          onNewSession={ctx.onNewSession}
        />
      ) : null}
      <div className="d-sec">
        <h3>
          Briefing <span>json-render, from live telemetry</span>
        </h3>
        <GenUiRenderer spec={spec} />
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------------------------
// Postmortem
// ---------------------------------------------------------------------------------------------

function PostmortemDetail({ postmortem: pm, ctx }: { readonly postmortem: PostmortemRecord; readonly ctx: DetailContext }) {
  const [full, setFull] = useState(false);
  return (
    <>
      <Head eyebrow={`Postmortem · ${pm.serviceId}`} title={pm.postmortemId} onClose={ctx.onClose} />
      <p className="d-status">
        <b>{postmortemHeadline(pm.title)}</b>
      </p>
      <div className="d-sec d-first-gap">
        <h3>Root cause</h3>
        <p className="claim">{pm.rootCause}</p>
      </div>
      {pm.mitigationSteps.length > 0 ? (
        <div className="d-sec">
          <h3>Mitigation</h3>
          <ol className="steps">
            {pm.mitigationSteps.map((step, index) => (
              <li key={index}>{step}</li>
            ))}
          </ol>
        </div>
      ) : null}
      <div className="d-sec">
        <dl className="facts">
          <dt>Incident</dt>
          <dd className="mono">{pm.incidentId}</dd>
          <dt>Rolled back</dt>
          <dd className="mono">
            {pm.rolledBackFrom} → {pm.rolledBackTo}
          </dd>
          <dt>Written</dt>
          <dd>{stamp(pm.createdAt)}</dd>
          <dt>Stored in</dt>
          <dd>{pm.storageBackend === "vercel-blob" ? "Vercel Blob" : "Local disk (WARD_DATA_DIR)"}</dd>
        </dl>
        <div className="acts" style={{ marginTop: 20 }}>
          <button type="button" className="btn pill light" aria-expanded={full} onClick={() => setFull((value) => !value)}>
            {full ? "Hide the full postmortem" : "Read the full postmortem"}
          </button>
          <button type="button" className="btn ctl text" onClick={() => ctx.onOpenService(pm.serviceId)}>
            Open {pm.serviceId}
          </button>
        </div>
      </div>
      {full ? (
        <div className="d-sec">
          <Markdown source={pm.markdown} />
        </div>
      ) : null}
    </>
  );
}
