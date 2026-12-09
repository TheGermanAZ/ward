"use client";

import { Tooltip, TooltipContent, TooltipTrigger } from "@ui-sdk/react/tooltip";
import { Flame, HeartPulse, LoaderCircle, Radar, Rocket, RotateCcw, Zap } from "lucide-react";
import type { ReactNode } from "react";
import type { ChaosAction } from "@/lib/contracts";
import type { ChaosName } from "./use-telemetry";
import { cn, formatClock } from "./util";

const CHAOS_BUTTONS: ReadonlyArray<{
  readonly action: ChaosAction;
  readonly label: string;
  readonly hint: string;
  readonly icon: ReactNode;
  readonly tone: "crit" | "warn" | "ok" | "neutral";
}> = [
  {
    action: { action: "deploy_bad_checkout" },
    label: "Deploy bad checkout",
    hint: "Ship a regressing checkout-api canary",
    icon: <Rocket className="size-3.5" />,
    tone: "crit",
  },
  {
    action: { action: "inject_billing_5xx" },
    label: "Inject billing 5xx",
    hint: "Make billing-worker fail upstream calls",
    icon: <Zap className="size-3.5" />,
    tone: "warn",
  },
  {
    action: { action: "emit_canary_healthy" },
    label: "Emit healthy canary",
    hint: "Send a clean canary signal (slo.recovered)",
    icon: <HeartPulse className="size-3.5" />,
    tone: "ok",
  },
  {
    action: { action: "reset_cluster" },
    label: "Reset cluster",
    hint: "Restore every service to a clean baseline",
    icon: <RotateCcw className="size-3.5" />,
    tone: "neutral",
  },
];

const TONE: Record<(typeof CHAOS_BUTTONS)[number]["tone"], string> = {
  crit: "hover:border-crit/50 hover:bg-crit/10 hover:text-crit",
  warn: "hover:border-warn/50 hover:bg-warn/10 hover:text-warn",
  ok: "hover:border-ok/50 hover:bg-ok/10 hover:text-ok",
  neutral: "hover:border-line-strong hover:bg-panel-2 hover:text-ink",
};

export function ChaosStrip({
  pending,
  result,
  onChaos,
  onInvestigate,
  investigating,
  activeIncidentId,
}: {
  readonly pending: ChaosName | undefined;
  readonly result: { readonly action: ChaosName; readonly ok: boolean; readonly message: string; readonly at: number } | undefined;
  readonly onChaos: (action: ChaosAction) => void;
  readonly onInvestigate: () => void;
  readonly investigating: boolean;
  readonly activeIncidentId: string | undefined;
}) {
  return (
    <section
      aria-label="Chaos controls"
      className="relative overflow-hidden rounded-xl border border-line bg-panel"
    >
      <div className="flex flex-wrap items-center gap-3 px-4 py-3">
        <div className="flex items-center gap-2 pr-1">
          <Flame className="size-4 text-ink-3" aria-hidden />
          <p className="font-mono text-[10.5px] uppercase tracking-[0.18em] text-ink-3">Chaos drill</p>
        </div>

        <div className="flex flex-wrap gap-1.5" data-agent-confirm="Injects a fault into, or resets, the live cluster">
          {CHAOS_BUTTONS.map((button) => {
            const busy = pending === button.action.action;
            return (
              <Tooltip key={button.action.action} delay={400}>
                <TooltipTrigger
                  type="button"
                  disabled={pending !== undefined}
                  onClick={() => onChaos(button.action)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-md border border-line bg-panel-2 px-2.5 py-1.5 text-[12px] font-medium text-ink-2 transition",
                    "disabled:cursor-not-allowed disabled:opacity-50",
                    TONE[button.tone],
                  )}
                >
                  {busy ? <LoaderCircle className="size-3.5 animate-spin" /> : button.icon}
                  {button.label}
                </TooltipTrigger>
                <TooltipContent side="bottom" sideOffset={6} className="ward-tooltip">
                  {button.hint}
                </TooltipContent>
              </Tooltip>
            );
          })}
        </div>

        <div className="ml-auto flex items-center gap-3">
          {result ? (
            <p
              role="status"
              className={cn("max-w-[340px] truncate font-mono text-[11px]", result.ok ? "text-ink-3" : "text-crit")}
              title={result.message}
            >
              <span className="text-ink-3">{formatClock(new Date(result.at).toISOString())}</span>{" "}
              {result.ok ? "✓" : "✕"} {result.message}
            </p>
          ) : null}
          <Tooltip delay={400}>
            <TooltipTrigger
              type="button"
              onClick={onInvestigate}
              disabled={investigating}
              className={cn(
                "group relative inline-flex items-center gap-2 overflow-hidden rounded-md bg-ink px-3.5 py-1.5 text-[12.5px] font-semibold text-canvas shadow-[0_0_0_1px_rgb(255_255_255/0.1),0_8px_24px_-8px_rgb(82_168_255/0.6)] transition",
                "hover:bg-white disabled:cursor-not-allowed disabled:opacity-60",
              )}
            >
              {investigating ? <LoaderCircle className="size-4 animate-spin" /> : <Radar className="size-4" />}
              {investigating ? "Commander investigating…" : "Investigate active incident"}
              {activeIncidentId && !investigating ? (
                <span className="rounded bg-canvas/10 px-1 font-mono text-[10px]">{activeIncidentId}</span>
              ) : null}
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={6} className="ward-tooltip">
              Triage all four services in Code Mode; rollbacks wait for your approval
            </TooltipContent>
          </Tooltip>
        </div>
      </div>
      {pending ? (
        <div className="absolute inset-x-0 bottom-0 h-px overflow-hidden">
          <div className="h-full w-1/3 animate-sweep bg-gradient-to-r from-transparent via-info to-transparent" />
        </div>
      ) : null}
    </section>
  );
}
