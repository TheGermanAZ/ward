import type { ServiceStatus } from "@/lib/contracts";

/** The page threshold the remediation gate opens at. */
export const ERROR_THRESHOLD_PCT = 5;

const STROKE: Record<ServiceStatus, string> = {
  healthy: "var(--info)",
  degraded: "var(--warn)",
  critical: "var(--crit)",
};

/**
 * Inline SVG 5xx sparkline on a fixed floor (at least 6%), with a dashed line at the 5% page
 * threshold so a breach reads as "crossed the line" rather than "went up a bit".
 */
export function Sparkline({
  values,
  status,
  label,
  threshold = ERROR_THRESHOLD_PCT,
}: {
  readonly values: readonly number[];
  readonly status: ServiceStatus;
  readonly label: string;
  readonly threshold?: number;
}) {
  const w = 100;
  const h = 26;
  const max = Math.max(threshold + 1, ...values);
  const y = (value: number) => h - 2 - (value / max) * (h - 4);
  const thresholdY = y(threshold).toFixed(1);

  if (values.length < 2) {
    return (
      <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className="block h-[26px] w-full overflow-visible" role="img" aria-label={`${label}: not enough data`}>
        <line x1="0" x2={w} y1={thresholdY} y2={thresholdY} stroke="var(--line2)" strokeDasharray="2 3" vectorEffect="non-scaling-stroke" />
      </svg>
    );
  }

  const points = values.map((value, index) => [(index / (values.length - 1)) * w, y(value)] as const);
  const line = points.map(([px, py], index) => `${index ? "L" : "M"}${px.toFixed(1)} ${py.toFixed(1)}`).join(" ");
  const stroke = STROKE[status];
  const latest = values[values.length - 1]!;

  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      preserveAspectRatio="none"
      className="block h-[26px] w-full overflow-visible"
      role="img"
      aria-label={`${label}: ${values.length} checks, latest ${latest.toFixed(2)}%, threshold ${threshold}%`}
    >
      <line x1="0" x2={w} y1={thresholdY} y2={thresholdY} stroke="var(--line2)" strokeDasharray="2 3" vectorEffect="non-scaling-stroke" />
      <path d={`${line} L${w} ${h} L0 ${h}Z`} fill={stroke} opacity={0.14} />
      <path d={line} fill="none" stroke={stroke} strokeWidth="1.6" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
