"use client";

import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui-sdk/react/tooltip";
import { ChevronDown, GitCommitHorizontal, Radar, SquareTerminal } from "lucide-react";
import type { ServiceHealth, ServiceLogEntry } from "@/lib/contracts";
import { DiffLines } from "./markdown";
import { Sparkline } from "./sparkline";
import { cn, formatClock, formatPct, formatRelative, STATUS_TONE } from "./util";

const LOG_TONE: Record<ServiceLogEntry["level"], string> = {
  info: "text-ink-3",
  warn: "text-warn",
  error: "text-crit",
};

export function ServiceCard({
  service,
  isIncidentService,
  onInvestigate,
  investigating,
}: {
  readonly service: ServiceHealth;
  readonly isIncidentService: boolean;
  readonly onInvestigate: (service: ServiceHealth) => void;
  readonly investigating: boolean;
}) {
  const tone = STATUS_TONE[service.status];
  const latestDeploy = service.recentDeploys[0];
  const canary = service.activeVersion !== service.previousVersion && service.canaryWeightPct > 0;
  const errorCount = service.recentLogs.filter((log) => log.level === "error").length;

  return (
    <article
      aria-label={`${service.name} health`}
      className={cn(
        "group relative flex flex-col overflow-hidden rounded-xl border bg-panel transition-colors",
        service.status === "critical"
          ? "border-crit/40 shadow-[0_0_0_1px_rgb(255_77_79/0.15),0_20px_60px_-30px_rgb(255_77_79/0.5)]"
          : service.status === "degraded"
            ? "border-warn/30"
            : "border-line hover:border-line-strong",
      )}
    >
      {service.status !== "healthy" ? (
        <div
          className={cn(
            "pointer-events-none absolute inset-x-0 top-0 h-px",
            service.status === "critical" ? "bg-gradient-to-r from-transparent via-crit to-transparent" : "bg-gradient-to-r from-transparent via-warn to-transparent",
          )}
        />
      ) : null}

      <header className="flex items-start justify-between gap-3 px-4 pt-3.5">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className={cn("relative size-2 rounded-full", tone.dot)}>
              {service.status !== "healthy" ? (
                <span className={cn("absolute inset-0 animate-ping rounded-full opacity-60", tone.dot)} />
              ) : null}
            </span>
            <h3 className="truncate font-mono text-[13px] font-medium text-ink">{service.id}</h3>
            {isIncidentService ? (
              <span className="rounded border border-crit/40 bg-crit/10 px-1 font-mono text-[9.5px] uppercase tracking-wider text-crit">
                incident
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 truncate text-[11.5px] text-ink-3">{service.name}</p>
        </div>
        <div className="flex items-center gap-1.5">
          <span className={cn("rounded-md px-1.5 py-0.5 text-[11px] font-medium ring-1", tone.text, tone.ring)}>{tone.label}</span>
          <Tooltip delay={300}>
            <TooltipTrigger
              type="button"
              aria-label={`Triage ${service.id}`}
              onClick={() => onInvestigate(service)}
              disabled={investigating}
              className="grid size-6 place-items-center rounded-md text-ink-3 transition hover:bg-panel-2 hover:text-ink disabled:opacity-40"
            >
              <Radar className="size-3.5" aria-hidden />
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={6} className="ward-tooltip">
              {investigating ? "Commander is busy" : `Ask the Commander to triage ${service.id}`}
            </TooltipContent>
          </Tooltip>
        </div>
      </header>

      <div className="mt-3 flex items-center gap-2 px-4 font-mono text-[11.5px]">
        <span className="rounded border border-line bg-panel-2 px-1.5 py-0.5 text-ink">{service.activeVersion}</span>
        {canary ? (
          <>
            <span className="text-ink-3">over</span>
            <span className="rounded border border-line px-1.5 py-0.5 text-ink-3">{service.previousVersion}</span>
          </>
        ) : (
          <span className="text-ink-3">prev {service.previousVersion}</span>
        )}
      </div>

      <div className="mt-2.5 px-4">
        <div className="flex items-center justify-between text-[10.5px] text-ink-3">
          <span className="font-mono uppercase tracking-wider">Canary traffic</span>
          <span className="font-mono tabular text-ink-2">{service.canaryWeightPct.toFixed(0)}%</span>
        </div>
        <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-panel-2" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={service.canaryWeightPct} aria-label="Canary traffic">
          <div
            className={cn("h-full rounded-full transition-[width] duration-700", service.status === "healthy" ? "bg-info" : tone.dot)}
            style={{ width: `${Math.min(100, Math.max(0, service.canaryWeightPct))}%` }}
          />
        </div>
      </div>

      <dl className="mt-3 grid grid-cols-3 gap-px border-y border-line bg-line">
        <Metric label="Error rate" value={formatPct(service.errorRatePct)} tone={service.errorRatePct >= 5 ? "text-crit" : service.errorRatePct >= 1 ? "text-warn" : "text-ink"} />
        <Metric label="p99" value={`${Math.round(service.p99LatencyMs)} ms`} tone={service.p99LatencyMs >= 1000 ? "text-crit" : service.p99LatencyMs >= 400 ? "text-warn" : "text-ink"} />
        <Metric label="Throughput" value={`${Math.round(service.rps).toLocaleString()} rps`} tone="text-ink" />
      </dl>

      <div className="grid grid-cols-2 gap-3 px-4 py-3">
        <SeriesBlock label="Error %" values={service.errorSeries} stroke={service.status === "healthy" ? "var(--color-ink-3)" : tone.stroke} />
        <SeriesBlock label="p99 ms" values={service.p99Series} stroke={service.status === "healthy" ? "var(--color-info)" : tone.stroke} />
      </div>

      {latestDeploy ? (
        <Collapsible className="border-t border-line px-4 py-2.5">
          <CollapsibleTrigger className="group/diff flex w-full items-center gap-2 text-left text-[11.5px]">
            <GitCommitHorizontal className="size-3.5 shrink-0 text-ink-3" />
            <span className="font-mono text-ink-2">{latestDeploy.commitSha.slice(0, 7)}</span>
            <span className="truncate text-ink-2">{latestDeploy.summary}</span>
            <span className="ml-auto shrink-0 text-ink-3">{formatRelative(latestDeploy.deployedAt)}</span>
            <ChevronDown className="size-3.5 shrink-0 text-ink-3 transition group-data-open/diff:rotate-180" />
          </CollapsibleTrigger>
          <CollapsiblePanel className="ward-collapsible">
            <div className="pt-2">
              <p className="mb-1.5 text-[11px] text-ink-3">
                <span className="font-mono text-ink-2">{latestDeploy.version}</span> by {latestDeploy.author}
                {service.recentDeploys.length > 1 ? ` · ${service.recentDeploys.length - 1} earlier deploy${service.recentDeploys.length > 2 ? "s" : ""}` : ""}
              </p>
              <pre className="max-h-56 overflow-auto rounded-md border border-line bg-canvas py-2 font-mono text-[11px] leading-relaxed">
                <DiffLines text={latestDeploy.diffPreview} />
              </pre>
            </div>
          </CollapsiblePanel>
        </Collapsible>
      ) : null}

      <Collapsible defaultOpen={service.status !== "healthy"} className="mt-auto border-t border-line px-4 py-2.5">
        <CollapsibleTrigger className="group/logs flex w-full items-center gap-2 text-left text-[11.5px] text-ink-2">
          <SquareTerminal className="size-3.5 text-ink-3" />
          Structured logs
          <span className="font-mono text-ink-3">{service.recentLogs.length}</span>
          {errorCount > 0 ? <span className="rounded bg-crit/10 px-1 font-mono text-[10px] text-crit">{errorCount} err</span> : null}
          <ChevronDown className="ml-auto size-3.5 text-ink-3 transition group-data-open/logs:rotate-180" />
        </CollapsibleTrigger>
        <CollapsiblePanel className="ward-collapsible">
          <ol className="mt-2 max-h-52 space-y-0.5 overflow-auto font-mono text-[11px]">
            {service.recentLogs.length === 0 ? <li className="text-ink-3">No recent log lines.</li> : null}
            {service.recentLogs.map((log, index) => (
              <LogLine key={`${log.traceId}-${index}`} log={log} />
            ))}
          </ol>
        </CollapsiblePanel>
      </Collapsible>
    </article>
  );
}

function LogLine({ log }: { readonly log: ServiceLogEntry }) {
  const hasMeta = log.metadata !== undefined && Object.keys(log.metadata).length > 0;
  return (
    <li>
      <Collapsible>
        <CollapsibleTrigger className="group/line flex w-full gap-2 rounded px-1 py-0.5 text-left hover:bg-panel-2">
          <span className="shrink-0 text-ink-3 tabular">{formatClock(log.timestamp)}</span>
          <span className={cn("w-9 shrink-0 uppercase", LOG_TONE[log.level])}>{log.level}</span>
          <span
            className={cn(
              "min-w-0 flex-1 truncate group-data-open/line:whitespace-pre-wrap group-data-open/line:break-words",
              log.level === "error" ? "text-ink" : "text-ink-2",
            )}
          >
            {log.message}
          </span>
        </CollapsibleTrigger>
        <CollapsiblePanel className="ward-collapsible">
          <div className="mb-1 ml-1 mt-0.5 rounded border border-line bg-canvas px-2 py-1.5 text-[10.5px] text-ink-3">
            <p>
              trace <span className="text-ink-2">{log.traceId}</span>
            </p>
            {hasMeta ? <pre className="mt-1 whitespace-pre-wrap break-all text-ink-2">{JSON.stringify(log.metadata, null, 2)}</pre> : null}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </li>
  );
}

function Metric({ label, value, tone }: { readonly label: string; readonly value: string; readonly tone: string }) {
  return (
    <div className="bg-panel px-4 py-2">
      <dt className="font-mono text-[10px] uppercase tracking-wider text-ink-3">{label}</dt>
      <dd className={cn("mt-0.5 text-[15px] font-semibold tracking-tight tabular", tone)}>{value}</dd>
    </div>
  );
}

function SeriesBlock({ label, values, stroke }: { readonly label: string; readonly values: readonly number[]; readonly stroke: string }) {
  const last = values[values.length - 1];
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between">
        <span className="font-mono text-[10px] uppercase tracking-wider text-ink-3">{label}</span>
        <span className="font-mono text-[10.5px] text-ink-3 tabular">{last === undefined ? "—" : last.toFixed(label.startsWith("Error") ? 2 : 0)}</span>
      </div>
      <div className="mt-1">
        <Sparkline values={values} stroke={stroke} label={label} width={160} height={34} />
      </div>
    </div>
  );
}
