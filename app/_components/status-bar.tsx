"use client";

import { track } from "@vercel/analytics";
import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { ClusterState, ServiceHealth } from "@/lib/contracts";
import { applyFinish, type Finish, FINISH_STORAGE_KEY, isFinish } from "./finish";
import { cn, formatRelative } from "./util";

/** The dashboard's three gate readings: the cluster only knows locked/unlocked; "relocked" is
 *  a lock the war room watched close again after it was armed. */
export type GateReading = "locked" | "unlocked" | "relocked";

/** `slo_watch` runs on `*\/15 * * * *` (agent/schedules/slo_watch.ts). */
const SLO_WATCH_PERIOD_S = 15 * 60;
/** Availability target the burn rate is measured against: 99% leaves a 1% error budget. */
const ERROR_BUDGET_PCT = 1;

const GATE_COPY: Record<GateReading, { readonly title: string; readonly why: (svc: string | undefined) => string }> = {
  locked: { title: "Remediation locked", why: () => "Rollback opens only while a service breaches its SLO." },
  unlocked: {
    title: "Remediation unlocked",
    why: (svc) => `${svc ?? "A service"} is over its 5% error threshold. Rollback tools are armed.`,
  },
  relocked: { title: "Remediation relocked", why: () => "The incident resolved, so the gate closed again. Rollback tools are disarmed." },
};

export function StatusBar({
  cluster,
  clusterError,
  lastFetchedAt,
  gate,
  awaitingApproval,
  onJumpToApproval,
  onCheckNow,
}: {
  readonly cluster: ClusterState | undefined;
  readonly clusterError: string | undefined;
  readonly lastFetchedAt: number | undefined;
  readonly gate: GateReading | undefined;
  readonly awaitingApproval: boolean;
  readonly onJumpToApproval: () => void;
  readonly onCheckNow: () => void;
}) {
  const services = cluster?.services ?? [];
  const critical = services.some((service) => service.status === "critical");
  const worst = services.reduce<ServiceHealth | undefined>(
    (acc, service) => (acc === undefined || service.errorRatePct > acc.errorRatePct ? service : acc),
    undefined,
  );
  const criticalService = services.find((service) => service.status === "critical")?.id;
  const live = clusterError === undefined && lastFetchedAt !== undefined;

  return (
    <header className="mb-3 grid gap-2.5">
      <div className="flex flex-wrap items-center gap-2.5">
        <div className="flex items-center gap-2.5">
          <WardMark />
          <span className="text-[19px] leading-none font-bold tracking-[-0.03em]">Ward</span>
        </div>
        <span
          className="inline-flex items-center gap-1.5 rounded-full border border-line-strong bg-panel-2 px-2.5 py-1 font-mono text-[12px] font-medium text-ink-2"
          title={clusterError ? `Telemetry offline: ${clusterError}` : "Cluster this war room watches"}
        >
          <span className={cn("size-[7px] rounded-full", !live ? "bg-ink-3" : critical ? "bg-crit" : "bg-ok")} aria-hidden />
          prod-us-east
          <span className="sr-only">{!live ? ", telemetry offline" : critical ? ", critical" : ", healthy"}</span>
        </span>
        <span className="font-mono text-[11.5px] text-ink-3 max-sm:hidden" aria-live="polite">
          {clusterError ? "Telemetry offline" : lastFetchedAt ? `Synced ${formatRelative(new Date(lastFetchedAt).toISOString())}` : "Connecting"}
        </span>
        <span className="flex-1" />
        {awaitingApproval ? (
          <button
            type="button"
            onClick={onJumpToApproval}
            className="inline-flex items-center gap-1.5 rounded-lg border border-warn bg-panel-2 px-2.5 py-1 text-[12px] font-semibold text-warn-t"
          >
            <span className="size-[7px] animate-pulse-dot rounded-full bg-warn" aria-hidden />
            Approval needed
          </button>
        ) : null}
        <FinishToggle />
      </div>

      <div className="wd-instruments">
        <SloWatchDial onCheckNow={onCheckNow} />

        <div className="wd-inst" aria-label="Error budget burn">
          <div className="flex min-w-0 flex-1 flex-col gap-px">
            <span className="text-[12px] text-ink-3">Error budget burn, 99% SLO</span>
            <BurnReadout worst={worst} />
          </div>
        </div>

        <div className="wd-inst" data-gate={gate ?? "locked"} role="status" aria-live="polite">
          <div className="wd-gate-face">
            <GateIcon gate={gate ?? "locked"} />
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-px">
            <span className="flex items-center gap-1.5">
              <span className="text-[13.5px] font-semibold">{gate ? GATE_COPY[gate].title : "Remediation gate"}</span>
              <span className="wd-pips" aria-hidden>
                <i />
                <i />
                <i />
              </span>
            </span>
            <span className="text-[12px] leading-snug text-ink-3">
              {gate ? GATE_COPY[gate].why(criticalService) : "Waiting for the first telemetry snapshot."}
            </span>
          </div>
        </div>
      </div>
    </header>
  );
}

function BurnReadout({ worst }: { readonly worst: ServiceHealth | undefined }) {
  if (!worst) {
    return <span className="font-mono text-[14px] font-semibold text-ink-3">No data</span>;
  }
  const burn = worst.errorRatePct / ERROR_BUDGET_PCT;
  const tone = burn >= 5 ? "crit" : burn > 1 ? "warn" : "ok";
  const fill = Math.min(100, (burn / 20) * 100);
  return (
    <>
      <span className="font-mono text-[14px] font-semibold">
        <span className={tone === "crit" ? "text-crit-t" : tone === "warn" ? "text-warn-t" : "text-ok-t"}>{burn.toFixed(1)}x</span>{" "}
        <span className="font-sans text-[12px] font-normal text-ink-3">
          worst {worst.id} at {worst.errorRatePct.toFixed(worst.errorRatePct < 1 ? 2 : 1)}% 5xx
        </span>
      </span>
      <div
        className="wd-meter mt-1.5"
        role="meter"
        aria-label="Error budget burn rate, out of 20x"
        aria-valuemin={0}
        aria-valuemax={20}
        aria-valuenow={Math.min(20, Number(burn.toFixed(1)))}
      >
        <i
          style={{ width: `${Math.max(2, fill)}%` }}
          className={tone === "crit" ? "bg-crit" : tone === "warn" ? "bg-warn" : "bg-ok"}
        />
      </div>
    </>
  );
}

/** Countdown to the next `slo_watch` run (aligned to the cron's 15-minute boundaries). */
function SloWatchDial({ onCheckNow }: { readonly onCheckNow: () => void }) {
  const [now, setNow] = useState<number | undefined>(undefined);
  useEffect(() => {
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const left = now === undefined ? undefined : SLO_WATCH_PERIOD_S - (Math.floor(now / 1000) % SLO_WATCH_PERIOD_S);
  const circumference = 2 * Math.PI * 15;
  const fraction = left === undefined ? 1 : left / SLO_WATCH_PERIOD_S;
  const minutes = left === undefined ? undefined : Math.ceil(left / 60);
  const clock = left === undefined ? "--:--" : `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;

  return (
    <div className="wd-inst" aria-label="slo_watch schedule">
      <div className="relative size-[42px] flex-none" aria-hidden>
        <svg viewBox="0 0 42 42" className="block size-[42px]">
          <g stroke="var(--line2)" strokeWidth="1.2">
            {Array.from({ length: 12 }, (_, k) => {
              const a = (k / 12) * Math.PI * 2;
              return (
                <line
                  key={k}
                  x1={(21 + Math.sin(a) * 18.5).toFixed(2)}
                  y1={(21 - Math.cos(a) * 18.5).toFixed(2)}
                  x2={(21 + Math.sin(a) * 20.5).toFixed(2)}
                  y2={(21 - Math.cos(a) * 20.5).toFixed(2)}
                />
              );
            })}
          </g>
          <circle cx="21" cy="21" r="15" fill="none" stroke="var(--line)" strokeWidth="3" />
          <circle
            cx="21"
            cy="21"
            r="15"
            fill="none"
            stroke="var(--info)"
            strokeWidth="3"
            strokeLinecap="round"
            strokeDasharray={circumference.toFixed(2)}
            strokeDashoffset={(circumference * (1 - fraction)).toFixed(2)}
            style={{ transform: "rotate(-90deg)", transformOrigin: "21px 21px", transition: "stroke-dashoffset .9s linear" }}
          />
        </svg>
        <span className="absolute inset-0 grid place-items-center font-mono text-[11px] font-semibold">{minutes ?? "--"}m</span>
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-px">
        <span className="font-mono text-[13px] font-semibold" title="Scheduled every 15 minutes">
          slo_watch
        </span>
        <span className="text-[12px] text-ink-3">Next run in {clock}</span>
        <span>
          <button type="button" className="wd-btn-s mt-1" onClick={onCheckNow} title="Refresh live telemetry now">
            <RefreshCw className="size-3" aria-hidden />
            Check now <kbd className="wd-kbd">C</kbd>
          </button>
        </span>
      </div>
    </div>
  );
}

function FinishToggle() {
  const [finish, setFinishState] = useState<Finish>("obsidian");

  useEffect(() => {
    // The boot script already applied any saved finish; read it back into React state.
    const current = document.documentElement.dataset.finish;
    if (isFinish(current)) setFinishState(current);
  }, []);

  const choose = useCallback((next: Finish) => {
    applyFinish(next);
    setFinishState(next);
    try {
      localStorage.setItem(FINISH_STORAGE_KEY, next);
    } catch {
      // Storage is unavailable (private window, blocked site data); the finish still applies.
    }
    track("finish_changed", { finish: next });
  }, []);

  return (
    <div className="wd-seg" role="group" aria-label="Finish">
      {(["obsidian", "aluminum"] as const).map((value) => (
        <button key={value} type="button" aria-pressed={finish === value} onClick={() => choose(value)}>
          <span
            className="size-3 flex-none rounded-full border border-line-strong"
            style={{ backgroundColor: value === "obsidian" ? "#12141A" : "#ECEBE6" }}
            aria-hidden
          />
          {value === "obsidian" ? "Obsidian" : "Aluminum"}
        </button>
      ))}
    </div>
  );
}

function WardMark() {
  return (
    <svg viewBox="0 0 28 28" className="block size-7 flex-none" aria-hidden>
      <rect x="1" y="1" width="26" height="26" rx="7" fill="var(--ink)" />
      <circle cx="14" cy="14" r="6" fill="none" stroke="var(--stage)" strokeWidth="2" />
      <circle cx="14" cy="14" r="2" fill="var(--crit)" />
    </svg>
  );
}

function GateIcon({ gate }: { readonly gate: GateReading }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className="size-5"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="5" y="11" width="14" height="9" rx="2" />
      {gate === "unlocked" ? (
        <>
          <path d="M8 11V8a4 4 0 0 1 7.6-1.8" />
          <path d="M12 14.5v2" />
        </>
      ) : (
        <path d="M8 11V8a4 4 0 0 1 8 0v3" />
      )}
      {gate === "relocked" ? <path d="m9.5 15.5 1.8 1.8 3.2-3.3" /> : null}
    </svg>
  );
}
