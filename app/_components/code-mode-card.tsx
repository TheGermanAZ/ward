"use client";

import type { CodeModeStats } from "@/lib/contracts";
import { formatBytes } from "./util";

/** Rough token estimate for log text (about 4 bytes per token). */
function tokens(bytes: number): string {
  const value = bytes / 4;
  return value >= 1000 ? `${(value / 1000).toFixed(value >= 100_000 ? 0 : 1)}k tokens` : `${Math.round(value)} tokens`;
}

/**
 * How much log data Code Mode kept inside the VM on the last triage run. Labels sit above the
 * bars so nothing clips at narrow widths.
 */
export function CodeModeCard({ stats }: { readonly stats: CodeModeStats | undefined }) {
  const reduction = stats && stats.bytesInVm > 0 ? Math.max(0, 1 - stats.bytesReturnedToModel / stats.bytesInVm) : undefined;
  const ratio = stats && stats.bytesReturnedToModel > 0 ? stats.bytesInVm / stats.bytesReturnedToModel : undefined;
  const outWidth = stats && stats.bytesInVm > 0 ? Math.max(1.5, (stats.bytesReturnedToModel / stats.bytesInVm) * 100) : 0;

  return (
    <section className="wd-panel" aria-labelledby="h-reduce">
      <div className="wd-hd">
        <h2 id="h-reduce" className="wd-h2">
          Code Mode log reduction
        </h2>
        <p className="wd-sub">Last triage run</p>
      </div>
      {!stats || reduction === undefined ? (
        <p className="m-0 text-[12.5px] text-ink-3">
          <b className="mb-0.5 block font-semibold text-ink">No Code Mode run yet</b>
          Press Investigate. The Commander pulls logs, diffs and telemetry into the VM and sends back only the findings.
        </p>
      ) : (
        <>
          <div className="mb-2 flex items-baseline gap-2 text-[12px] text-ink-3">
            <b className="font-mono text-[22px] leading-none font-semibold tracking-[-0.03em] text-ink">{Math.round(reduction * 100)}%</b>
            <span>less data sent to the Commander</span>
          </div>
          <div className="mb-2.5 grid gap-2.5">
            <ReduceTrack label="Read inside the VM" value={`${formatBytes(stats.bytesInVm)}, about ${tokens(stats.bytesInVm)}`} width={100} tone="bg-line-strong" />
            <ReduceTrack
              label="Returned to the model"
              value={`${formatBytes(stats.bytesReturnedToModel)}, about ${tokens(stats.bytesReturnedToModel)}`}
              width={outWidth}
              tone="bg-info"
            />
          </div>
          <p className="m-0 text-[12px] text-ink-3">
            <b className="font-mono font-medium text-ink-2">{formatBytes(stats.bytesInVm - stats.bytesReturnedToModel)}</b> stayed in the VM
            {ratio !== undefined ? (
              <>
                , <b className="font-mono font-medium text-ink-2">{ratio.toFixed(ratio >= 10 ? 0 : 1)} times</b> smaller
              </>
            ) : null}
            . {stats.servicesCorrelated} services correlated.
          </p>
        </>
      )}
    </section>
  );
}

function ReduceTrack({ label, value, width, tone }: { readonly label: string; readonly value: string; readonly width: number; readonly tone: string }) {
  return (
    <div>
      <div className="mb-1 flex flex-wrap justify-between gap-x-2 text-[12px] text-ink-2">
        <span>{label}</span>
        <span className="font-mono text-ink-3">{value}</span>
      </div>
      <div className="wd-meter h-2.5 rounded-[5px]">
        <i className={tone} style={{ width: `${width}%` }} />
      </div>
    </div>
  );
}
