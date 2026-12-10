"use client";

import { track } from "@vercel/analytics";
import { openInteractions } from "eve/events";
import { useEveAgent } from "eve/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChaosAction, ClusterState, IncidentRecord, ServiceHealth, ServiceId } from "@/lib/contracts";
import { isRollbackAsk } from "./approval-card";
import { type Command, CommandPalette } from "./command-palette";
import { describeActivity, isBusy, latestDecision, type SendFn } from "./commander-stream";
import { DetailPanel, type DetailContext, type DetailTab, type Shown } from "./detail-panel";
import {
  activeIncident,
  buildEvents,
  type ChaosLogEntry,
  type Metric,
  recoveryTarget,
  rel,
  type RollbackReading,
  summarizeRecords,
  TONE_RANK,
  toneOf,
} from "./fleet-model";
import { FleetSurface } from "./fleet-surface";
import { IncidentsSurface, PostmortemsSurface } from "./records-surface";
import { type Surface, SURFACES, TopBar, type WaitingReading } from "./top-bar";
import { useUiAgentBridge } from "./ui-agent-bridge";
import { useTelemetry } from "./use-telemetry";
import { SERVICE_ORDER } from "./util";

/** Swap the address bar without Next's router, so the live stream is not remounted. */
function writeSessionToUrl(sessionId: string | undefined) {
  const url = sessionId ? `/?s=${encodeURIComponent(sessionId)}` : "/";
  if (`${window.location.pathname}${window.location.search}` === url) return;
  History.prototype.replaceState.call(window.history, window.history.state, "", url);
}

/** `slo_watch` runs on `*\/15 * * * *` (agent/schedules/slo_watch.ts). */
const SLO_WATCH_PERIOD_S = 15 * 60;
const DESKTOP = "(min-width: 761px)";

type Selection = { fleet?: ServiceId; incidents?: string; postmortems?: string };

function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

export function WarRoom({ initialSessionId }: { readonly initialSessionId: string | undefined }) {
  const telemetry = useTelemetry();
  useUiAgentBridge();
  const now = useNow();

  const agent = useEveAgent({
    initialSession: initialSessionId ? { sessionId: initialSessionId, streamIndex: 0 } : undefined,
    resume: initialSessionId !== undefined,
    onSessionChange: (session) => writeSessionToUrl(session?.sessionId),
  });

  const [surface, setSurfaceState] = useState<Surface>("fleet");
  const [sel, setSel] = useState<Selection>({});
  const [panelOpen, setPanelOpen] = useState(false);
  const [noAnim, setNoAnim] = useState(true);
  const [metric, setMetric] = useState<Metric>("err");
  const [tabs, setTabs] = useState<Partial<Record<ServiceId, DetailTab>>>({});
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [chaosLog, setChaosLog] = useState<readonly ChaosLogEntry[]>([]);
  const [sawUnlocked, setSawUnlocked] = useState(false);
  const [reviewNonce, setReviewNonce] = useState(0);
  const focusRow = useRef<string | undefined>(undefined);

  const cluster = telemetry.cluster.data;
  const incidents = useMemo(() => telemetry.incidents.data?.incidents ?? [], [telemetry.incidents.data]);
  const postmortems = useMemo(() => telemetry.postmortems.data?.postmortems ?? [], [telemetry.postmortems.data]);
  const busy = isBusy(agent);
  const pending = openInteractions(agent.view).filter((item) => item.request.kind !== "sign-in" && item.status === "open");
  const decision = useMemo(() => latestDecision(agent.messages), [agent.messages]);

  // ---------- the gate's story: locked, unlocked, relocked ----------
  const clusterGate = cluster?.remediationGate;
  useEffect(() => {
    if (clusterGate === "unlocked") setSawUnlocked(true);
  }, [clusterGate]);
  const gate = clusterGate === undefined ? undefined : clusterGate === "unlocked" ? "unlocked" : sawUnlocked ? "relocked" : "locked";

  // ---------- chaos results join the events list ----------
  const { chaosResult } = telemetry;
  useEffect(() => {
    if (!chaosResult) return;
    setChaosLog((log) => [{ at: chaosResult.at, action: chaosResult.action, ok: chaosResult.ok, message: chaosResult.message }, ...log].slice(0, 20));
  }, [chaosResult]);

  // ---------- selection ----------
  const shownId = sel[surface];
  const shown: Shown | undefined =
    shownId === undefined
      ? undefined
      : surface === "fleet"
        ? { kind: "service", id: shownId as ServiceId }
        : surface === "incidents"
          ? { kind: "incident", id: shownId }
          : { kind: "postmortem", id: shownId };

  const openPanel = useCallback((animate: boolean) => {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    setNoAnim(!animate || reduced);
    setPanelOpen(true);
  }, []);

  const select = useCallback(
    (on: Surface, id: string, opts: { open?: boolean; focus?: boolean; animate?: boolean } = {}) => {
      setSel((current) => ({ ...current, [on]: id }));
      if (opts.focus !== false) focusRow.current = `${on}:${id}`;
      if (opts.open !== false) openPanel(opts.animate !== false);
    },
    [openPanel],
  );

  const closePanel = useCallback(() => {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    setNoAnim(reduced);
    setPanelOpen(false);
    const id = sel[surface];
    if (id) focusRow.current = `${surface}:${id}`;
  }, [sel, surface]);

  const setSurface = useCallback(
    (next: Surface) => {
      setSurfaceState(next);
      if (sel[next] === undefined) {
        setPanelOpen(false);
      } else {
        setNoAnim(true);
        setPanelOpen(true);
      }
    },
    [sel],
  );

  // Move focus to a row after the render that made it current.
  useEffect(() => {
    const key = focusRow.current;
    if (!key) return;
    focusRow.current = undefined;
    document.querySelector<HTMLElement>(`[data-row="${CSS.escape(key)}"]`)?.focus({ preventScroll: false });
  });

  // First snapshot on a desktop: open the most severe service, the way an on-call would.
  const autoOpened = useRef(false);
  useEffect(() => {
    if (autoOpened.current || !cluster) return;
    autoOpened.current = true;
    if (!window.matchMedia(DESKTOP).matches) return;
    const worst = [...cluster.services].sort(
      (a, b) => TONE_RANK[toneOf(a, incidents)] - TONE_RANK[toneOf(b, incidents)] || b.errorRatePct - a.errorRatePct,
    )[0];
    if (worst) select("fleet", worst.id, { focus: false, animate: false });
  }, [cluster, incidents, select]);

  // Let the first paint settle before the drawer may animate.
  useEffect(() => {
    if (!noAnim || !panelOpen) return;
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => setNoAnim(window.matchMedia("(prefers-reduced-motion: reduce)").matches));
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [noAnim, panelOpen]);

  // ---------- talking to the Commander ----------
  const send: SendFn = useCallback(
    async (message, focus) => {
      await agent.send(message, {
        clientContext: {
          surface: "ward-fleet",
          ...(cluster ? { cluster: summarizeCluster(cluster) } : {}),
          records: summarizeRecords(incidents, postmortems),
          ...(focus ?? {}),
        },
      });
    },
    [agent, cluster, incidents, postmortems],
  );
  const dispatch = useCallback(
    (message: string, focus?: Record<string, unknown>) => {
      send(message, focus).catch(() => {
        // The failure surfaces through agent.error and the failed optimistic message.
      });
    },
    [send],
  );

  const showCommanderFor = useCallback(
    (serviceId: ServiceId | undefined) => {
      const id = serviceId ?? sel.fleet ?? SERVICE_ORDER[0]!;
      setSurfaceState("fleet");
      setTabs((current) => ({ ...current, [id]: "overview" }));
      select("fleet", id, { focus: false, animate: !panelOpen });
    },
    [panelOpen, sel.fleet, select],
  );

  const triageService = useCallback(
    (service: ServiceHealth) => {
      showCommanderFor(service.id);
      dispatch(
        `Triage ${service.id} (${service.name}). It is ${service.status}: error rate ${service.errorRatePct.toFixed(2)}%, p99 ${Math.round(service.p99LatencyMs)} ms, canary ${service.activeVersion} at ${service.canaryWeightPct}% over ${service.previousVersion}. ` +
          `Use Code Mode to correlate its logs and recent deploy diff with the other services, and tell me whether this canary should be rolled back. If it should, start the rollback: its approval prompt is where I decide, so don't wait for a go-ahead in chat.`,
        { serviceId: service.id },
      );
    },
    [dispatch, showCommanderFor],
  );

  const investigateIncident = useCallback(
    (incident: IncidentRecord | undefined) => {
      dispatch(buildInvestigationPrompt(cluster, incident), incident ? { incidentId: incident.incidentId } : undefined);
    },
    [cluster, dispatch],
  );

  const newSession = useCallback(() => {
    agent.newSession();
    writeSessionToUrl(undefined);
  }, [agent]);

  /** Bring the waiting decision into view and put focus on its first answer. */
  const goToApproval = useCallback(() => {
    const target = decision?.serviceId ?? activeIncident(cluster, incidents)?.serviceId ?? sel.fleet;
    showCommanderFor(target);
    setReviewNonce((n) => n + 1);
  }, [cluster, decision?.serviceId, incidents, sel.fleet, showCommanderFor]);

  useEffect(() => {
    if (reviewNonce === 0) return;
    const frame = requestAnimationFrame(() => {
      const card = document.querySelector<HTMLElement>(".detail .ask");
      if (!card) return;
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      card.scrollIntoView({ block: "center", behavior: reduced ? "auto" : "smooth" });
      card.querySelector<HTMLButtonElement>(".acts button:not(:disabled)")?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [reviewNonce]);

  /** The composer's message: make sure the Commander's conversation is on screen, then send. */
  const composerSend: SendFn = useCallback(
    async (message, focus) => {
      if (shown?.kind === "service") {
        setTabs((current) => ({ ...current, [shown.id]: "overview" }));
      } else if (shown?.kind === "postmortem" || (shown?.kind === "incident" && incidents.find((i) => i.incidentId === shown.id)?.status === "resolved")) {
        showCommanderFor(typeof focus?.serviceId === "string" ? (SERVICE_ORDER.find((id) => id === focus.serviceId) ?? undefined) : undefined);
      }
      await send(message, focus);
    },
    [incidents, send, shown, showCommanderFor],
  );

  // ---------- chaos ----------
  const { runChaos, refreshAll } = telemetry;
  const onChaos = useCallback(
    (action: ChaosAction) => {
      if (action.action === "reset_cluster") setSawUnlocked(false);
      void runChaos(action);
    },
    [runChaos],
  );
  const checkNow = useCallback(() => {
    track("slo_check_now");
    void refreshAll();
  }, [refreshAll]);

  // ---------- keyboard ----------
  const keyState = useRef({ surface, sel, panelOpen, paletteOpen, setSurface, select, closePanel });
  keyState.current = { surface, sel, panelOpen, paletteOpen, setSurface, select, closePanel };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const k = keyState.current;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen((open) => !open);
        return;
      }
      if (k.paletteOpen) return; // the palette owns the keyboard while open
      const typing = isTyping(event.target);
      if (event.key === "Escape") {
        if (typing && event.target instanceof HTMLElement) {
          event.target.blur();
          return;
        }
        if (k.panelOpen) k.closePanel();
        return;
      }
      if (typing || event.metaKey || event.ctrlKey || event.altKey) return;
      const surfaceKey = SURFACES.find((item) => item.key === event.key);
      if (surfaceKey) {
        k.setSurface(surfaceKey.id);
        return;
      }
      if (event.key === "/") {
        event.preventDefault();
        setPaletteOpen(true);
        return;
      }
      const target = event.target instanceof HTMLElement ? event.target : undefined;
      const down = event.key === "j" || event.key === "ArrowDown";
      const up = event.key === "k" || event.key === "ArrowUp";
      if (down || up) {
        if (target?.closest(".detail") || target?.closest('[role="tablist"]')) return;
        const rows = [...document.querySelectorAll<HTMLElement>(`[data-row^="${k.surface}:"]`)];
        if (rows.length === 0) return;
        event.preventDefault();
        const ids = rows.map((row) => row.dataset.row!.slice(k.surface.length + 1));
        const at = ids.indexOf(k.sel[k.surface] ?? "");
        const next = ids[at < 0 ? 0 : Math.min(ids.length - 1, Math.max(0, at + (down ? 1 : -1)))]!;
        // With the panel open, moving swaps the detail at once; keyboard moves never animate.
        k.select(k.surface, next, { open: k.panelOpen, animate: false });
        return;
      }
      if (event.key === "Enter" && target?.dataset.row) {
        const id = target.dataset.row.slice(k.surface.length + 1);
        k.select(k.surface, id);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  // ---------- readings for the chrome ----------
  const rollback: RollbackReading | undefined =
    decision && isRollbackAsk(decision.interaction, decision.callName) && decision.interaction.status === "open"
      ? {
          state: decision.interaction.answer ? "running" : "awaiting",
          serviceId: decision.serviceId,
          targetVersion: targetOf(decision.callInput),
        }
      : undefined;

  const waiting: WaitingReading =
    pending.length > 0
      ? {
          text: `${pending.length} ${pending.some((item) => /roll\s?-?back|canary/i.test(`${item.request.title ?? ""} ${item.request.prompt}`)) ? "rollback" : "decision"}${pending.length === 1 ? "" : "s"} waiting for you`,
          active: true,
          title: "Review the decision the Commander is waiting on",
        }
      : busy
        ? { text: describeActivity(agent), active: true, title: "Open the Commander" }
        : { text: `standing by · gate ${gate ?? "locked"}`, active: false };

  const sync = telemetry.cluster.error
    ? "Telemetry offline"
    : telemetry.cluster.lastFetchedAt
      ? `Synced ${rel(telemetry.cluster.lastFetchedAt, now)}`
      : "Connecting";

  const events = useMemo(() => buildEvents(cluster, incidents, postmortems, chaosLog), [cluster, incidents, postmortems, chaosLog]);

  const commands = useMemo<Command[]>(() => {
    const confirm = "Injects a fault into, or resets, the live cluster";
    const checkout = cluster?.services.find((s) => s.id === "checkout-api");
    const billing = cluster?.services.find((s) => s.id === "billing-worker");
    const pendingChaos = telemetry.pendingChaos;
    const recovering = recoveryTarget(cluster, incidents);
    const secondsLeft = SLO_WATCH_PERIOD_S - (Math.floor(now / 1000) % SLO_WATCH_PERIOD_S);
    const chaos = (action: ChaosAction["action"], label: string, em: string, on?: boolean): Command => ({
      key: action,
      group: "Chaos drills",
      label,
      em: pendingChaos === action ? "running…" : em,
      tag: action,
      on,
      disabled: pendingChaos !== undefined,
      confirm,
      run: () => onChaos({ action } as ChaosAction),
    });
    const list: Command[] = [
      chaos("deploy_bad_checkout", "Deploy bad checkout", "ship a regressing checkout-api canary", checkout !== undefined && checkout.canaryWeightPct > 0 && checkout.status !== "healthy"),
      chaos("inject_billing_5xx", "Inject billing 5xx", "make billing-worker fail upstream calls", billing !== undefined && billing.status !== "healthy"),
      {
        ...chaos("emit_canary_healthy", "Emit healthy canary", `${recovering} sends slo.recovered`),
        run: () => onChaos({ action: "emit_canary_healthy", serviceId: recovering }),
      },
      chaos("reset_cluster", "Reset cluster", "every service back to baseline"),
      {
        key: "check_now",
        group: "Chaos drills",
        label: "Check now",
        em: `refresh all 4 services · slo_watch runs in ${Math.ceil(secondsLeft / 60)}m`,
        tag: "telemetry",
        run: checkNow,
      },
    ];
    if (pending.length > 0) {
      list.push({ key: "review", group: "Commander", label: "Review the waiting decision", em: decision?.incidentId ?? "", tag: "ctx.ask", run: goToApproval });
    }
    const incident = activeIncident(cluster, incidents);
    list.push({
      key: "investigate",
      group: "Commander",
      label: incident ? `Investigate ${incident.incidentId}` : "Investigate the cluster",
      em: "triage all 4 services in Code Mode",
      tag: "Code Mode",
      disabled: busy,
      run: () => {
        showCommanderFor(incident?.serviceId);
        investigateIncident(incident);
      },
    });
    for (const s of cluster?.services ?? []) {
      list.push({ key: `triage-${s.id}`, group: "Commander", label: `Triage ${s.id}`, tag: "Code Mode", disabled: busy, run: () => triageService(s) });
    }
    list.push({ key: "new-session", group: "Commander", label: "Start a new Commander session", tag: agent.session?.sessionId.slice(0, 10) ?? "", run: newSession });
    for (const s of cluster?.services ?? []) {
      const tone = toneOf(s, incidents);
      list.push({
        key: `go-${s.id}`,
        group: "Go to",
        label: s.id,
        em: s.name,
        tag: tone === "live" ? "live incident" : s.status,
        run: () => {
          setSurfaceState("fleet");
          select("fleet", s.id);
        },
      });
    }
    list.push(
      { key: "go-incidents", group: "Go to", label: "Incidents", tag: "2", run: () => setSurface("incidents") },
      { key: "go-postmortems", group: "Go to", label: "Postmortems", tag: "3", run: () => setSurface("postmortems") },
    );
    return list;
  }, [
    agent.session?.sessionId,
    busy,
    checkNow,
    cluster,
    decision?.incidentId,
    goToApproval,
    incidents,
    investigateIncident,
    newSession,
    now,
    onChaos,
    pending.length,
    select,
    setSurface,
    showCommanderFor,
    telemetry.pendingChaos,
    triageService,
  ]);

  const ctx: DetailContext = {
    agent,
    cluster,
    incidents,
    postmortems,
    decision,
    now,
    send,
    onClose: closePanel,
    onReview: goToApproval,
    onNewSession: newSession,
    onTriageService: triageService,
    onInvestigateIncident: (incident) => investigateIncident(incident),
    onOpenService: (id) => {
      setSurfaceState("fleet");
      select("fleet", id, { focus: false, animate: false });
    },
    onOpenPostmortem: (id) => {
      setSurfaceState("postmortems");
      select("postmortems", id, { focus: false, animate: false });
    },
    currentSessionId: agent.session?.sessionId,
  };

  const tab: DetailTab = shown?.kind === "service" ? (tabs[shown.id] ?? "overview") : "overview";

  return (
    <div className={`app${panelOpen && shown ? " panel-open" : ""}${noAnim ? " no-anim" : ""}`}>
      <TopBar
        surface={surface}
        onSurface={setSurface}
        sync={sync}
        waiting={waiting}
        onWaiting={pending.length > 0 ? goToApproval : () => showCommanderFor(decision?.serviceId ?? activeIncident(cluster, incidents)?.serviceId)}
        onPalette={() => setPaletteOpen(true)}
      />
      <main className="main" aria-label="Ward fleet">
        {surface === "fleet" ? (
          <FleetSurface
            cluster={cluster}
            clusterError={telemetry.cluster.error}
            loading={telemetry.cluster.loading}
            incidents={incidents}
            rollback={rollback}
            now={now}
            metric={metric}
            onMetric={setMetric}
            selected={panelOpen ? sel.fleet : undefined}
            onSelect={(id) => select("fleet", id)}
            onRetry={() => void telemetry.cluster.refresh()}
            events={events}
            awaitingApproval={pending.length > 0}
            onReview={goToApproval}
          />
        ) : surface === "incidents" ? (
          <IncidentsSurface feed={telemetry.incidents} now={now} selected={panelOpen ? sel.incidents : undefined} onSelect={(id) => select("incidents", id)} />
        ) : (
          <PostmortemsSurface feed={telemetry.postmortems} now={now} selected={panelOpen ? sel.postmortems : undefined} onSelect={(id) => select("postmortems", id)} />
        )}
      </main>
      <DetailPanel
        open={panelOpen && shown !== undefined}
        shown={shown}
        tab={tab}
        onTab={(next) => {
          if (shown?.kind === "service") setTabs((current) => ({ ...current, [shown.id]: next }));
        }}
        ctx={ctx}
        onComposerSend={composerSend}
      />
      {paletteOpen ? <CommandPalette commands={commands} onClose={() => setPaletteOpen(false)} /> : null}
    </div>
  );
}

function targetOf(input: unknown): string | undefined {
  const record = input && typeof input === "object" ? (input as Record<string, unknown>) : undefined;
  return typeof record?.targetVersion === "string" ? record.targetVersion : undefined;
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

