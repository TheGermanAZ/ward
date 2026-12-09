import { useId } from "react";

/**
 * Inline SVG sparkline: an area fill under a line, scaled to its own min/max so small
 * shifts stay visible. The last point is marked so the current value reads at a glance.
 */
export function Sparkline({
  values,
  stroke,
  label,
  width = 132,
  height = 32,
}: {
  readonly values: readonly number[];
  readonly stroke: string;
  readonly label: string;
  readonly width?: number;
  readonly height?: number;
}) {
  const gradientId = useId();

  if (values.length < 2) {
    return (
      <svg width={width} height={height} role="img" aria-label={`${label}: not enough data`}>
        <line x1="0" x2={width} y1={height / 2} y2={height / 2} stroke="var(--color-line-strong)" strokeDasharray="2 3" />
      </svg>
    );
  }

  const pad = 2;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const step = (width - pad * 2) / (values.length - 1);
  const points = values.map((value, index) => {
    const x = pad + index * step;
    const y = pad + (height - pad * 2) * (1 - (value - min) / span);
    return [x, y] as const;
  });
  const line = points.map(([x, y], index) => `${index === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const area = `${line} L${points[points.length - 1]![0].toFixed(1)},${height} L${points[0]![0].toFixed(1)},${height} Z`;
  const [lastX, lastY] = points[points.length - 1]!;

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={`${label}: ${values.length} samples, latest ${values[values.length - 1]}`}
      className="overflow-visible"
    >
      <defs>
        <linearGradient id={gradientId} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor={stroke} stopOpacity="0.28" />
          <stop offset="100%" stopColor={stroke} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#${gradientId})`} />
      <path d={line} fill="none" stroke={stroke} strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={lastX} cy={lastY} r="2.5" fill={stroke} />
      <circle cx={lastX} cy={lastY} r="5" fill={stroke} opacity="0.2" />
    </svg>
  );
}
