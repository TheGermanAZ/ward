"use client";

import type { IncidentRecord, IncidentsResponse, PostmortemRecord, PostmortemsResponse, StorageBackend } from "@/lib/contracts";
import { cap, postmortemHeadline, rel, toMs } from "./fleet-model";
import type { Feed } from "./use-telemetry";

const storedIn = (backend: StorageBackend | undefined, folder: string): string =>
  backend === "vercel-blob" ? `stored in Vercel Blob` : backend === "local" ? `stored on local disk, ${folder}/` : "loading";

export function IncidentsSurface({
  feed,
  now,
  selected,
  onSelect,
}: {
  readonly feed: Feed<IncidentsResponse>;
  readonly now: number;
  readonly selected: string | undefined;
  readonly onSelect: (id: string) => void;
}) {
  const list = feed.data?.incidents ?? [];
  const open = list.filter((incident) => incident.status !== "resolved");
  const first = open[0];

  return (
    <section className="surface" aria-labelledby="inc-lead">
      <p className="kicker">Incidents</p>
      <p className="lead" id="inc-lead">
        {!feed.data ? (
          feed.error ? (
            <>
              <b>Incidents are unavailable.</b> The feed answered {feed.error}.
            </>
          ) : (
            <b>Reading incidents.</b>
          )
        ) : first ? (
          <>
            <b className={first.status === "open" ? "live" : undefined}>
              {first.incidentId} is {first.status}.
            </b>{" "}
            {first.title}.{open.length > 1 ? ` ${open.length - 1} more ${open.length === 2 ? "is" : "are"} unresolved.` : ""}
          </>
        ) : (
          <>
            <b>No open incidents.</b> Diagnosed incidents land here once the Commander confirms them.
          </>
        )}
      </p>
      <div className="tablebar">
        <h2>
          All incidents <span>{feed.data ? list.length : ""}</span>
        </h2>
        <span className="meta">Diagnosed by confirm_incident, {storedIn(feed.data?.storageBackend, "incidents")}</span>
      </div>
      <div className="sheet">
        <div className="thead inc-cols" aria-hidden>
          <span className="c-keep">Incident</span>
          <span>Service</span>
          <span>Sev</span>
          <span>Status</span>
          <span className="c-title">Title</span>
          <span className="c-keep" style={{ textAlign: "right" }}>
            Diagnosed
          </span>
        </div>
        <ul className="rows" role="listbox" aria-label="Incidents" aria-busy={feed.loading && !feed.data}>
          {feed.data && list.length === 0 ? <li className="empty-row">No incidents yet. Run a chaos drill from ⌘K to open one.</li> : null}
          {list.map((incident, index) => (
            <IncidentRow
              key={incident.incidentId}
              incident={incident}
              now={now}
              selected={selected === incident.incidentId}
              tabbable={selected === incident.incidentId || (selected === undefined && index === 0)}
              onSelect={onSelect}
            />
          ))}
        </ul>
      </div>
    </section>
  );
}

function IncidentRow({
  incident,
  now,
  selected,
  tabbable,
  onSelect,
}: {
  readonly incident: IncidentRecord;
  readonly now: number;
  readonly selected: boolean;
  readonly tabbable: boolean;
  readonly onSelect: (id: string) => void;
}) {
  return (
    <li
      className="row inc-cols"
      role="option"
      data-row={`incidents:${incident.incidentId}`}
      tabIndex={tabbable ? 0 : -1}
      aria-selected={selected}
      data-tone={incident.status === "open" ? "live" : incident.status}
      onClick={() => onSelect(incident.incidentId)}
    >
      <span className="m id c-keep">{incident.incidentId}</span>
      <span className="m">{incident.serviceId}</span>
      <span className="m">{incident.severity}</span>
      <span className="inc-status">{cap(incident.status)}</span>
      <span className="t c-title">{incident.title}</span>
      <span className="f r c-keep">{rel(toMs(incident.diagnosedAt), now)}</span>
    </li>
  );
}

export function PostmortemsSurface({
  feed,
  now,
  selected,
  onSelect,
}: {
  readonly feed: Feed<PostmortemsResponse>;
  readonly now: number;
  readonly selected: string | undefined;
  readonly onSelect: (id: string) => void;
}) {
  const list = feed.data?.postmortems ?? [];
  const last = list[0];

  return (
    <section className="surface" aria-labelledby="pm-lead">
      <p className="kicker">Postmortems</p>
      <p className="lead" id="pm-lead">
        {!feed.data ? (
          feed.error ? (
            <>
              <b>Postmortems are unavailable.</b> The feed answered {feed.error}.
            </>
          ) : (
            <b>Reading postmortems.</b>
          )
        ) : last ? (
          <>
            <b>
              {list.length} postmortem{list.length === 1 ? "" : "s"}.
            </b>{" "}
            The latest covers {last.serviceId}: {postmortemHeadline(last.title).replace(/^./, (c) => c.toLowerCase())}.
          </>
        ) : (
          <>
            <b>No postmortems yet.</b> After an approved rollback, the Commander writes one and stores it here.
          </>
        )}
      </p>
      <div className="tablebar">
        <h2>
          Written after a rollback <span>{feed.data ? list.length : ""}</span>
        </h2>
        <span className="meta">postmortem-writer subagent, {storedIn(feed.data?.storageBackend, "postmortems")}</span>
      </div>
      <div className="sheet">
        <div className="thead pm-cols" aria-hidden>
          <span className="c-keep">Postmortem</span>
          <span className="c-svc">Service</span>
          <span>Title</span>
          <span>Rolled back</span>
          <span className="c-keep" style={{ textAlign: "right" }}>
            Written
          </span>
        </div>
        <ul className="rows" role="listbox" aria-label="Postmortems" aria-busy={feed.loading && !feed.data}>
          {feed.data && list.length === 0 ? <li className="empty-row">Nothing has been rolled back yet.</li> : null}
          {list.map((pm, index) => (
            <PostmortemRow
              key={pm.postmortemId}
              postmortem={pm}
              now={now}
              selected={selected === pm.postmortemId}
              tabbable={selected === pm.postmortemId || (selected === undefined && index === 0)}
              onSelect={onSelect}
            />
          ))}
        </ul>
      </div>
    </section>
  );
}

function PostmortemRow({
  postmortem: pm,
  now,
  selected,
  tabbable,
  onSelect,
}: {
  readonly postmortem: PostmortemRecord;
  readonly now: number;
  readonly selected: boolean;
  readonly tabbable: boolean;
  readonly onSelect: (id: string) => void;
}) {
  return (
    <li
      className="row pm-cols"
      role="option"
      data-row={`postmortems:${pm.postmortemId}`}
      tabIndex={tabbable ? 0 : -1}
      aria-selected={selected}
      onClick={() => onSelect(pm.postmortemId)}
    >
      <span className="m id c-keep">{pm.postmortemId}</span>
      <span className="m c-svc">{pm.serviceId}</span>
      <span className="t">{postmortemHeadline(pm.title)}</span>
      <span className="m">
        {pm.rolledBackFrom} → {pm.rolledBackTo}
      </span>
      <span className="f r c-keep">{rel(toMs(pm.createdAt), now)}</span>
    </li>
  );
}
