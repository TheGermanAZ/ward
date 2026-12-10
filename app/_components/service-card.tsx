"use client";

import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui-sdk/react/tooltip";
import { ChevronDown, GitCommitHorizontal, Search } from "lucide-react";
import type { ServiceHealth, ServiceLogEntry, ServiceStatus } from "@/lib/contracts";
import { DiffLines } from "./markdown";
import { Sparkline } from "./sparkline";
import { cn, formatClock, formatRelative, STATUS_TONE } from "./util";

/** Shape-coded lamp glyphs, so status never relies on colour alone. */
const LAMP: Record<ServiceStatus, React.ReactNode> = {
  healthy: <circle cx="6" cy="6" r="5" />,
  degraded: <path d="M6 .5 11.5 6 6 11.5.5 6z" />,
  critical: <path d="M6 1 11.5 11H.5z" />,
};

const LOG_TONE: Record<ServiceLogEntry["level"], string> = {
  info: "text-ink-3",
  warn: "text-warn-t",
  error: "text-crit-t",
};

function pct(value: number): string {
  return `${value < 1 ? value.toFixed(2) : value.toFixed(1)}%`;
}

/** One instrument row of the fleet matrix, with a ui-sdk Collapsible for its deploy and logs. */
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
  const canary = service.activeVersion !== service.previousVersion && service.canaryWeightPct > 0;
  const stableVersion = canary ? service.previousVersion : service.activeVersion;
  const latestDeploy = service.recentDeploys[0];

  return (
    <Collapsible
      role="listitem"
      aria-label={`${service.id}, ${tone.label}`}
      className={cn("border-t border-line", service.status === "critical" && "bg-[color-mix(in_srgb,var(--crit)_6%,transparent)]")}
    >
      <div className="wd-mrow">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="wd-lamp" data-st={service.status}>
            <svg viewBox="0 0 12 12" aria-hidden>
              {LAMP[service.status]}
            </svg>
          </span>
          <div className="flex min-w-0 flex-col">
            <b className="truncate font-mono text-[12.5px] font-medium">{service.id}</b>
            <span className="truncate text-[12px] text-ink-3">
              <em className={cn("font-semibold not-italic", tone.text)}>{tone.label}</em> {stableVersion}
              {canary ? " + canary" : ""}
              {isIncidentService ? <span className="ml-1 text-crit-t">, incident open</span> : null}
            </span>
          </div>
        </div>

        <div className="wd-c-spark min-w-0">
          <Sparkline values={service.errorSeries} status={service.status} label={`${service.id} 5xx`} />
        </div>

        <div
          className="wd-c-split flex min-w-0 flex-col gap-[3px]"
          role="meter"
          aria-label={`Canary traffic for ${service.id}`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={service.canaryWeightPct}
        >
          <div className="wd-split">
            <span className="bg-ink-2 opacity-55" style={{ flexBasis: `${100 - (canary ? service.canaryWeightPct : 0)}%` }} />
            {canary ? (
              <span className={service.status === "critical" ? "bg-crit" : "bg-info"} style={{ flexBasis: `${service.canaryWeightPct}%` }} />
            ) : null}
          </div>
          <small className="truncate font-mono text-[11.5px] text-ink-3">
            {canary ? `${service.activeVersion} at ${Math.round(service.canaryWeightPct)}%` : "No canary"}
          </small>
        </div>

        <span
          className={cn(
            "text-right font-mono text-[12.5px] font-medium",
            service.errorRatePct >= 5 ? "text-crit-t" : service.errorRatePct >= 1 ? "text-warn-t" : "",
          )}
        >
          <span className="sr-only">5xx </span>
          {pct(service.errorRatePct)}
        </span>
        <span
          className={cn(
            "text-right font-mono text-[12.5px] font-medium",
            service.p99LatencyMs >= 1000 ? "text-crit-t" : service.p99LatencyMs >= 400 ? "text-warn-t" : "",
          )}
        >
          <span className="sr-only">p99 </span>
          {Math.round(service.p99LatencyMs)} ms
        </span>

        <Tooltip delay={300}>
          <TooltipTrigger
            type="button"
            className="wd-icon-btn"
            aria-label={`Triage ${service.id}`}
            onClick={() => onInvestigate(service)}
            disabled={investigating}
          >
            <Search className="size-3.5" aria-hidden />
          </TooltipTrigger>
          <TooltipContent side="bottom" sideOffset={6} className="ward-tooltip">
            {investigating ? "The Commander is busy" : `Ask the Commander to triage ${service.id}`}
          </TooltipContent>
        </Tooltip>

        <CollapsibleTrigger className="wd-icon-btn group/row" aria-label={`Deploy and logs for ${service.id}`}>
          <ChevronDown className="size-3.5 transition group-data-open/row:rotate-180" aria-hidden />
        </CollapsibleTrigger>
      </div>

      <CollapsiblePanel className="ward-collapsible">
        <div className="grid gap-2 px-1 pb-3 md:grid-cols-2">
          <div className="min-w-0 rounded-lg bg-panel-2 p-2.5">
            {latestDeploy ? (
              <>
                <p className="m-0 flex items-center gap-1.5 text-[12px] text-ink-2">
                  <GitCommitHorizontal className="size-3.5 flex-none text-ink-3" aria-hidden />
                  <span className="font-mono">{latestDeploy.commitSha.slice(0, 7)}</span>
                  <span className="truncate">{latestDeploy.summary}</span>
                </p>
                <p className="mt-1 mb-1.5 text-[12px] text-ink-3">
                  <span className="font-mono text-ink-2">{latestDeploy.version}</span> by {latestDeploy.author},{" "}
                  {formatRelative(latestDeploy.deployedAt)}
                </p>
                <pre className="m-0 max-h-48 overflow-auto rounded-md border border-line bg-canvas py-1.5 font-mono text-[11.5px] leading-relaxed">
                  <DiffLines text={latestDeploy.diffPreview} />
                </pre>
              </>
            ) : (
              <p className="m-0 text-[12px] text-ink-3">No recent deploys.</p>
            )}
          </div>
          <ol className="m-0 max-h-60 min-w-0 list-none space-y-0.5 overflow-auto rounded-lg bg-panel-2 p-2.5 font-mono text-[11.5px]">
            {service.recentLogs.length === 0 ? <li className="text-ink-3">No recent log lines.</li> : null}
            {service.recentLogs.map((log, index) => (
              <li key={`${log.traceId}-${index}`} className="flex gap-2">
                <span className="flex-none text-ink-3">{formatClock(log.timestamp)}</span>
                <span className={cn("w-10 flex-none", LOG_TONE[log.level])}>{log.level}</span>
                <span className={cn("min-w-0 break-words", log.level === "error" ? "text-ink" : "text-ink-2")}>{log.message}</span>
              </li>
            ))}
          </ol>
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}
