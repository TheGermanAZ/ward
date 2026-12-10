const H = 32;
const PAD = 3;

/**
 * The fleet table's trend: the last checks as a line over a faint area, with the SLO as a dashed
 * rule. Colour comes from the row (ink when over the SLO, the one blue for a live incident).
 */
export function Sparkline({
  values,
  threshold,
  label,
}: {
  readonly values: readonly number[];
  readonly threshold: number;
  readonly label: string;
}) {
  const max = Math.max(threshold * 1.35, ...values);
  const y = (value: number) => H - PAD - (value / max) * (H - PAD * 2);
  const ty = y(threshold).toFixed(2);

  if (values.length < 2) {
    return (
      <span className="spark" role="img" aria-label={`${label}: not enough checks yet`}>
        <svg viewBox={`0 0 100 ${H}`} preserveAspectRatio="none" aria-hidden>
          <line className="slo" x1="0" x2="100" y1={ty} y2={ty} />
        </svg>
      </span>
    );
  }

  const points = values.map((value, index) => `${((index / (values.length - 1)) * 100).toFixed(2)},${y(value).toFixed(2)}`);
  const endPct = (y(values[values.length - 1]!) / H) * 100;

  return (
    <span className="spark" role="img" aria-label={label}>
      <svg viewBox={`0 0 100 ${H}`} preserveAspectRatio="none" aria-hidden>
        <path className="area" d={`M0,${H} L${points.join(" L")} L100,${H} Z`} />
        <line className="slo" x1="0" x2="100" y1={ty} y2={ty} />
        <path className="line" d={`M${points.join(" L")}`} />
      </svg>
      <i className="end" style={{ top: `${endPct.toFixed(1)}%` }} />
    </span>
  );
}
