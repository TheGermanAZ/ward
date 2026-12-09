"use client";

import { Cloud, Cpu, HardDrive, Lock, LockOpen, PanelRight, RefreshCw, ShieldCheck, Siren } from "lucide-react";
import type { ReactNode } from "react";
import type { ClusterState } from "@/lib/contracts";
import { cn, formatBytes, formatRelative } from "./util";

export function StatusBar({
  cluster,
  clusterError,
  lastFetchedAt,
  openIncidentCount,
  drawerOpen,
  onToggleDrawer,
  onRefresh,
  awaitingApproval,
  onJumpToApproval,
}: {
  readonly cluster: ClusterState | undefined;
  readonly clusterError: string | undefined;
  readonly lastFetchedAt: number | undefined;
  readonly openIncidentCount: number;
  readonly drawerOpen: boolean;
  readonly onToggleDrawer: () => void;
  readonly onRefresh: () => void;
  readonly awaitingApproval: boolean;
  readonly onJumpToApproval: () => void;
}) {
  const storage = cluster?.storageBackend;
  const gate = cluster?.remediationGate;
  const stats = cluster?.codeModeLastStats;
  const ratio = stats && stats.bytesReturnedToModel > 0 ? stats.bytesInVm / stats.bytesReturnedToModel : undefined;
  const live = clusterError === undefined && lastFetchedAt !== undefined;

  return (
    <header className="sticky top-0 z-30 border-b border-line bg-canvas/85 backdrop-blur-md">
      <div className="mx-auto flex max-w-[1680px] flex-wrap items-center gap-x-5 gap-y-2 px-4 py-2.5 sm:px-6">
        <div className="flex items-center gap-2.5">
          <span className="grid size-7 place-items-center rounded-md border border-line-strong bg-panel-2">
            <ShieldCheck className="size-4 text-ink" aria-hidden />
          </span>
          <div className="leading-tight">
            <p className="text-[13px] font-semibold tracking-tight">Ward</p>
            <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-ink-3">Incident war-room</p>
          </div>
        </div>

        <div className="hidden h-6 w-px bg-line sm:block" />

        <div className="flex flex-wrap items-center gap-2">
          <Chip
            title="Where incidents and postmortems are persisted"
            icon={storage === "vercel-blob" ? <Cloud className="size-3.5" /> : <HardDrive className="size-3.5" />}
            label="Storage"
            value={storage === undefined ? "—" : storage === "vercel-blob" ? "Vercel Blob" : "Local"}
            tone={storage === "vercel-blob" ? "info" : "neutral"}
          />
          <Chip
            title="The rollback tool is gated: it unlocks only while an incident is diagnosed"
            icon={gate === "unlocked" ? <LockOpen className="size-3.5" /> : <Lock className="size-3.5" />}
            label="Remediation gate"
            value={gate === undefined ? "—" : gate === "unlocked" ? "UNLOCKED" : "LOCKED"}
            tone={gate === "unlocked" ? "warn" : "neutral"}
            pulse={gate === "unlocked"}
          />
          <Chip
            title={
              stats
                ? `Code Mode correlated ${stats.servicesCorrelated} services inside the VM and returned only the summary to the model`
                : "No Code Mode run yet"
            }
            icon={<Cpu className="size-3.5" />}
            label="Code Mode"
            value={
              stats ? (
                <span className="tabular">
                  {formatBytes(stats.bytesInVm)} <span className="text-ink-3">in VM →</span>{" "}
                  {formatBytes(stats.bytesReturnedToModel)} <span className="text-ink-3">to model</span>
                  {ratio !== undefined ? <span className="ml-1.5 text-ok">{ratio.toFixed(ratio >= 10 ? 0 : 1)}×</span> : null}
                </span>
              ) : (
                "idle"
              )
            }
            tone={stats ? "violet" : "neutral"}
          />
          {cluster?.activeIncidentId ? (
            <Chip
              title="The incident currently open on the cluster"
              icon={<Siren className="size-3.5" />}
              label="Active"
              value={<span className="font-mono">{cluster.activeIncidentId}</span>}
              tone="crit"
              pulse
            />
          ) : null}
        </div>

        <div className="ml-auto flex items-center gap-2">
          {awaitingApproval ? (
            <button
              type="button"
              onClick={onJumpToApproval}
              className="inline-flex items-center gap-1.5 rounded-md border border-warn/40 bg-warn/10 px-2.5 py-1 text-[12px] font-medium text-warn transition hover:bg-warn/20"
            >
              <span className="size-1.5 animate-pulse-dot rounded-full bg-warn" />
              Approval needed
            </button>
          ) : null}
          <button
            type="button"
            onClick={onRefresh}
            title="Refresh telemetry now"
            className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] text-ink-3 transition hover:bg-panel-2 hover:text-ink-2"
          >
            <span className={cn("size-1.5 rounded-full", live ? "animate-pulse-dot bg-ok" : "bg-crit")} />
            <span className="font-mono tabular">
              {clusterError ? "telemetry offline" : lastFetchedAt ? `synced ${formatRelative(new Date(lastFetchedAt).toISOString())}` : "connecting…"}
            </span>
            <RefreshCw className="size-3" aria-hidden />
          </button>
          <button
            type="button"
            onClick={onToggleDrawer}
            aria-expanded={drawerOpen}
            className={cn(
              "relative inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[12px] font-medium transition",
              drawerOpen
                ? "border-line-strong bg-panel-2 text-ink"
                : "border-line text-ink-2 hover:border-line-strong hover:text-ink",
            )}
          >
            <PanelRight className="size-3.5" aria-hidden />
            Ops log
            {openIncidentCount > 0 ? (
              <span className="ml-0.5 rounded bg-crit/15 px-1 font-mono text-[10px] text-crit tabular">{openIncidentCount}</span>
            ) : null}
          </button>
        </div>
      </div>
    </header>
  );
}

const CHIP_TONES = {
  neutral: "border-line text-ink-2",
  info: "border-info/30 text-info",
  warn: "border-warn/40 text-warn bg-warn/5",
  crit: "border-crit/40 text-crit bg-crit/5",
  violet: "border-violet/30 text-violet",
} as const;

function Chip({
  icon,
  label,
  value,
  tone,
  title,
  pulse = false,
}: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly value: ReactNode;
  readonly tone: keyof typeof CHIP_TONES;
  readonly title: string;
  readonly pulse?: boolean;
}) {
  return (
    <div
      title={title}
      className={cn("inline-flex items-center gap-1.5 rounded-md border bg-panel px-2 py-1 text-[11.5px]", CHIP_TONES[tone])}
    >
      <span className={cn("shrink-0", pulse && "animate-pulse-dot")}>{icon}</span>
      <span className="text-ink-3">{label}</span>
      <span className="font-medium">{value}</span>
    </div>
  );
}
