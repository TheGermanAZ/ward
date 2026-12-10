"use client";

import { useEffect, useRef } from "react";
import type { ClusterState, IncidentRecord, ServiceHealth, ServiceId, SubscriptionSummary } from "@/lib/contracts";
import {
  buildLead,
  clock,
  day,
  type FleetEvent,
  fmtInt,
  fmtMs,
  fmtPct,
  type LeadToken,
  type Metric,
  overErr,
  overP99,
  releaseWords,
  type RollbackReading,
  SLO,
  statusWords,
  toneOf,
} from "./fleet-model";
import { Sparkline } from "./sparkline";
import { SERVICE_ORDER } from "./util";

export function LeadLine({ tokens }: { readonly tokens: readonly LeadToken[] }) {
  return (
    <>
      {tokens.map((token, index) =>
        token.kind === "claim" ? (
          <b key={index} className={token.live ? "live" : undefined}>
            {token.text}
          </b>
        ) : token.kind === "id" ? (
          <span key={index} className="id">
            {token.text}
          </span>
        ) : (
          <span key={index}>{token.text}</span>
        ),
      )}
    </>
  );
}

export function FleetSurface({
  cluster,
  clusterError,
  loading,
  incidents,
  rollback,
  now,
  metric,
  onMetric,
  selected,
  onSelect,
  onRetry,
  events,
  awaitingApproval,
  onReview,
}: {
  readonly cluster: ClusterState | undefined;
  readonly clusterError: string | undefined;
  readonly loading: boolean;
  readonly incidents: readonly IncidentRecord[];
  readonly rollback: RollbackReading | undefined;
  readonly now: number;
  readonly metric: Metric;
  readonly onMetric: (metric: Metric) => void;
  readonly selected: ServiceId | undefined;
  readonly onSelect: (id: ServiceId) => void;
  readonly onRetry: () => void;
  readonly events: readonly FleetEvent[];
  readonly awaitingApproval: boolean;
  readonly onReview: () => void;
}) {
  const services = cluster?.services ?? [];
  const bad = services.filter((s) => toneOf(s, incidents) !== "healthy").length;

  return (
    <section className="surface" aria-labelledby="fleet-lead">
      <p className="kicker">
        {cluster ? `Fleet · ${bad ? `${bad} of ${services.length} need attention` : `all ${services.length} within SLO`}` : "Fleet"}
      </p>
      <p className="lead" id="fleet-lead" aria-live="polite">
        {cluster ? (
          <LeadLine tokens={buildLead(cluster, incidents, rollback, now)} />
        ) : clusterError ? (
          <>
            <b>Telemetry is offline.</b> The cluster feed answered {clusterError}. It retries on its own every few seconds.
          </>
        ) : (
          <>
            <b>Reading the Chaos Cluster.</b> The first snapshot of all 4 services is on its way.
          </>
        )}
      </p>
      {!cluster && clusterError ? (
        <div className="lead-acts">
          <button type="button" className="btn ctl light" onClick={onRetry}>
            Retry now
          </button>
        </div>
      ) : null}

      <div className="tablebar">
        <h2>
          Services <span>{services.length || SERVICE_ORDER.length}</span>
        </h2>
        <div className="seg" role="group" aria-label="Trend metric">
          <button type="button" aria-pressed={metric === "err"} onClick={() => onMetric("err")}>
            5xx
          </button>
          <button type="button" aria-pressed={metric === "p99"} onClick={() => onMetric("p99")}>
            p99
          </button>
        </div>
        <span className="meta">
          Last {services[0]?.errorSeries.length ?? 30} checks · dashed line is the SLO, {SLO.errorRatePct}% 5xx and {SLO.p99LatencyMs} ms p99
        </span>
      </div>

      <div className="sheet">
        <div className="thead grid-cols" aria-hidden>
          <span>Service</span>
          <span className="c-st">Status</span>
          <span className="c-rel">Release</span>
          <span>{metric === "err" ? "5xx trend" : "p99 trend"}</span>
          <span className="r c-rps">rps</span>
          <span className="r">5xx</span>
          <span className="r c-p99">p99</span>
        </div>
        <ul className="rows" role="listbox" aria-label="Services" aria-busy={loading && !cluster}>
          {cluster
            ? services.map((s) => (
                <ServiceRow
                  key={s.id}
                  service={s}
                  incidents={incidents}
                  now={now}
                  metric={metric}
                  selected={selected === s.id}
                  tabbable={selected === s.id || (selected === undefined && s.id === services[0]?.id)}
                  onSelect={onSelect}
                />
              ))
            : SERVICE_ORDER.map((id) => <PendingRow key={id} id={id} offline={clusterError !== undefined} />)}
        </ul>
      </div>

      <EventList
        events={events}
        subscriptions={cluster?.subscriptions ?? []}
        awaitingApproval={awaitingApproval}
        onReview={onReview}
      />
    </section>
  );
}

function ServiceRow({
  service: s,
  incidents,
  now,
  metric,
  selected,
  tabbable,
  onSelect,
}: {
  readonly service: ServiceHealth;
  readonly incidents: readonly IncidentRecord[];
  readonly now: number;
  readonly metric: Metric;
  readonly selected: boolean;
  readonly tabbable: boolean;
  readonly onSelect: (id: ServiceId) => void;
}) {
  const tone = toneOf(s, incidents);
  const words = statusWords(s, incidents, now);
  const release = releaseWords(s);
  const errOver = overErr(s.errorRatePct);
  const p99Over = overP99(s.p99LatencyMs);
  const series = metric === "err" ? s.errorSeries : s.p99Series;
  const label = `${s.id} ${metric === "err" ? "5xx rate" : "p99 latency"}, last ${series.length} checks, now ${metric === "err" ? fmtPct(s.errorRatePct) : fmtMs(s.p99LatencyMs)}`;

  return (
    <li
      className="row grid-cols"
      role="option"
      id={`row-fleet-${s.id}`}
      data-row={`fleet:${s.id}`}
      tabIndex={tabbable ? 0 : -1}
      aria-selected={selected}
      aria-label={`${s.id}, ${words.st}, ${fmtPct(s.errorRatePct)} 5xx, ${fmtMs(s.p99LatencyMs)} p99`}
      data-tone={tone}
      data-over-any={(metric === "err" ? errOver : p99Over) ? "1" : "0"}
      onClick={() => onSelect(s.id)}
    >
      <span className="cell-svc">
        <span className="svc-id">{s.id}</span>
        <span className="svc-name">{s.name}</span>
        <span className="st-m">
          {words.st} · {fmtMs(s.p99LatencyMs)} p99
        </span>
      </span>
      <span className="c-st">
        <span className="st">{words.st}</span>
        <span className="st-sub">{words.sub}</span>
      </span>
      <span className="rel c-rel">
        <b>{release.v}</b>
        <span>{release.sub}</span>
      </span>
      <Sparkline values={series} threshold={metric === "err" ? SLO.errorRatePct : SLO.p99LatencyMs} label={label} />
      <span className="v c-rps">{fmtInt(s.rps)}</span>
      <span className="v" data-over={errOver ? "1" : "0"}>
        {fmtPct(s.errorRatePct)}
      </span>
      <span className="v c-p99" data-over={p99Over ? "1" : "0"}>
        {fmtMs(s.p99LatencyMs)}
      </span>
    </li>
  );
}

/** A row before the first snapshot: the service is known, its numbers are not yet. */
function PendingRow({ id, offline }: { readonly id: ServiceId; readonly offline: boolean }) {
  return (
    <li className="row grid-cols" role="option" aria-selected={false} aria-disabled data-pending={!offline}>
      <span className="cell-svc">
        <span className="svc-id">{id}</span>
        <span className="st-m">{offline ? "No telemetry" : "Waiting for telemetry"}</span>
      </span>
      <span className="c-st">
        <span className="st">{offline ? "No telemetry" : "Waiting"}</span>
        <span className="st-sub">{offline ? "Feed offline" : "First snapshot"}</span>
      </span>
      <span className="rel c-rel">
        <b>—</b>
      </span>
      <span className="spark" aria-hidden />
      <span className="v c-rps">—</span>
      <span className="v">—</span>
      <span className="v c-p99">—</span>
    </li>
  );
}

const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();

const SUB_ORDER: readonly SubscriptionSummary["eventName"][] = ["alert.fired", "deploy.canary_update", "slo.recovered"];

function EventList({
  events,
  subscriptions,
  awaitingApproval,
  onReview,
}: {
  readonly events: readonly FleetEvent[];
  readonly subscriptions: readonly SubscriptionSummary[];
  readonly awaitingApproval: boolean;
  readonly onReview: () => void;
}) {
  // A row is "fresh" (one soft flash) the first time it shows after the list first painted.
  const seen = useRef<Set<string> | undefined>(undefined);
  const firstPaint = seen.current === undefined;
  const shown = events.slice(0, awaitingApproval ? 6 : 7);
  useEffect(() => {
    seen.current ??= new Set();
    for (const event of shown) seen.current.add(event.key);
  });

  const active = subscriptions.filter((sub) => sub.active);
  const names = SUB_ORDER.filter((name) => active.some((sub) => sub.eventName === name));
  const listening =
    names.length > 0
      ? `Listening for ${names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`} on ${new Set(active.map((sub) => sub.serviceId)).size} service${new Set(active.map((sub) => sub.serviceId)).size === 1 ? "" : "s"}, newest first`
      : "Deploys, incidents, postmortems and drills, newest first";

  return (
    <>
      <div className="events-head">
        <h2>Events</h2>
        <span title={listening}>{listening}</span>
      </div>
      <ol className="events">
        {awaitingApproval ? (
          <li className="ev">
            <span className="when now">waiting</span>
            <span className="ek">canary_rollback</span>
            <span className="x">
              Parked on <b>ctx.ask</b>, holding no compute until you decide
            </span>
            <button type="button" className="go" onClick={onReview}>
              Review
            </button>
          </li>
        ) : null}
        {shown.length === 0 && !awaitingApproval ? (
          <li className="ev">
            <span className="when">—</span>
            <span className="ek">none yet</span>
            <span className="x">Deploys, incidents and drills show here as they happen.</span>
            <span />
          </li>
        ) : null}
        {shown.map((event) => (
            <li key={event.key} className={!firstPaint && !seen.current?.has(event.key) ? "ev fresh" : "ev"}>
              <time dateTime={new Date(event.at).toISOString()} title={`${day(event.at)}, ${clock(event.at)}`}>
                {sameDay(event.at, Date.now()) ? clock(event.at) : day(event.at)}
              </time>
              <span className="ek">{event.kind}</span>
              <span className="x">
                {event.parts.map((part, index) => (part.b ? <b key={index}>{part.text}</b> : <span key={index}>{part.text}</span>))}
              </span>
              <span />
            </li>
        ))}
      </ol>
    </>
  );
}
