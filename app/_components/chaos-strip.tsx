"use client";

import { Tooltip, TooltipContent, TooltipTrigger } from "@ui-sdk/react/tooltip";
import { Activity, Check, LoaderCircle, Radar, RotateCcw, Rocket, X, Zap } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { ChaosAction, ClusterState } from "@/lib/contracts";
import type { ChaosName, ChaosResult } from "./use-telemetry";
import { formatClock } from "./util";

type KeyId = ChaosName | "check_now";

interface KeyCap {
  readonly id: KeyId;
  readonly key: string;
  readonly label: string;
  readonly hint: string;
  readonly icon: ReactNode;
  readonly tone: "crit" | "warn" | "ok" | "info";
}

const KEYS: readonly KeyCap[] = [
  { id: "deploy_bad_checkout", key: "1", label: "Deploy bad checkout", hint: "Ship a regressing checkout-api canary", icon: <Rocket className="size-3" />, tone: "crit" },
  { id: "inject_billing_5xx", key: "2", label: "Inject billing 5xx", hint: "Make billing-worker fail upstream calls", icon: <Zap className="size-3" />, tone: "warn" },
  { id: "emit_canary_healthy", key: "3", label: "Emit healthy canary", hint: "Send a clean canary signal (slo.recovered)", icon: <Activity className="size-3" />, tone: "ok" },
  { id: "reset_cluster", key: "4", label: "Reset cluster", hint: "Restore every service to a clean baseline", icon: <RotateCcw className="size-3" />, tone: "info" },
  { id: "check_now", key: "C", label: "Check now", hint: "Refresh live telemetry for all 4 services now", icon: <Radar className="size-3" />, tone: "info" },
];

/** Typing targets the shortcuts must never steal keys from. */
function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

export function ChaosStrip({
  cluster,
  pending,
  result,
  onChaos,
  onCheckNow,
}: {
  readonly cluster: ClusterState | undefined;
  readonly pending: ChaosName | undefined;
  readonly result: ChaosResult | undefined;
  readonly onChaos: (action: ChaosAction) => void;
  readonly onCheckNow: () => void;
}) {
  const [pressed, setPressed] = useState<KeyId | undefined>();
  const pressTimer = useRef<number | undefined>(undefined);

  const checkout = cluster?.services.find((service) => service.id === "checkout-api");
  const billing = cluster?.services.find((service) => service.id === "billing-worker");
  const badCanaryOn = checkout !== undefined && checkout.canaryWeightPct > 0 && checkout.status !== "healthy";
  const billingOn = billing !== undefined && billing.status !== "healthy";

  // Keep the latest handlers in a ref so the keydown listener is bound once.
  const fire = useRef<(id: KeyId) => void>(() => {});
  fire.current = (id: KeyId) => {
    setPressed(id);
    window.clearTimeout(pressTimer.current);
    pressTimer.current = window.setTimeout(() => setPressed(undefined), 160);
    if (id === "check_now") {
      onCheckNow();
      return;
    }
    if (pending !== undefined) return;
    onChaos({ action: id });
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
      if (isTypingTarget(event.target)) return;
      const cap = KEYS.find((key) => key.key.toLowerCase() === event.key.toLowerCase());
      if (!cap) return;
      event.preventDefault();
      fire.current(cap.id);
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      window.clearTimeout(pressTimer.current);
    };
  }, []);

  return (
    <section className="wd-panel relative mb-3 overflow-hidden" aria-labelledby="h-drills">
      <div className="wd-hd">
        <h2 id="h-drills" className="wd-h2">
          Chaos drills
        </h2>
        {result ? (
          <p
            role="status"
            className="m-0 inline-flex max-w-full min-w-0 items-center gap-1.5 truncate font-mono text-[12px] text-ink-3"
            title={result.message}
          >
            <span className="font-medium text-ink-2">{formatClock(new Date(result.at).toISOString())}</span>
            {result.ok ? <Check className="size-3 flex-none text-ok-t" aria-hidden /> : <X className="size-3 flex-none text-crit-t" aria-hidden />}
            <span className={result.ok ? "truncate" : "truncate text-crit-t"}>
              <span className="sr-only">{result.ok ? "Done: " : "Failed: "}</span>
              {result.message}
            </span>
          </p>
        ) : (
          <p className="wd-sub">Press 1 to 4 to drill, C to check now.</p>
        )}
      </div>

      <div className="wd-keys" data-agent-confirm="Injects a fault into, or resets, the live cluster">
        {KEYS.map((cap) => {
          const isChaos = cap.id !== "check_now";
          const busy = pending === cap.id;
          const on = cap.id === "deploy_bad_checkout" ? badCanaryOn : cap.id === "inject_billing_5xx" ? billingOn : false;
          const toggles = cap.id === "deploy_bad_checkout" || cap.id === "inject_billing_5xx";
          return (
            <Tooltip key={cap.id} delay={400}>
              <TooltipTrigger
                type="button"
                className="wd-key"
                data-tone={cap.tone}
                data-on={String(on)}
                data-pressed={String(pressed === cap.id)}
                aria-pressed={toggles ? on : undefined}
                aria-keyshortcuts={cap.key}
                disabled={isChaos && pending !== undefined}
                onClick={() => fire.current(cap.id)}
              >
                <kbd>{cap.key}</kbd>
                <span className="wd-key-ic" aria-hidden>
                  {busy ? <LoaderCircle className="size-3 animate-spin" /> : cap.icon}
                </span>
                <span className="wd-key-label">{cap.label}</span>
              </TooltipTrigger>
              <TooltipContent side="bottom" sideOffset={6} className="ward-tooltip">
                {cap.hint}
              </TooltipContent>
            </Tooltip>
          );
        })}
      </div>

      {pending ? (
        <div className="absolute inset-x-0 bottom-0 h-px overflow-hidden" aria-hidden>
          <div className="h-full w-1/3 animate-sweep bg-gradient-to-r from-transparent via-info to-transparent" />
        </div>
      ) : null}
    </section>
  );
}
