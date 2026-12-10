import type { ServiceId, ServiceStatus } from "@/lib/contracts";

export const SERVICE_ORDER: readonly ServiceId[] = [
  "checkout-api",
  "auth-edge",
  "billing-worker",
  "search-index",
];

export function cn(...parts: ReadonlyArray<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

export const STATUS_TONE: Record<
  ServiceStatus,
  { readonly dot: string; readonly text: string; readonly ring: string; readonly stroke: string; readonly label: string }
> = {
  healthy: {
    dot: "bg-ok",
    text: "text-ok-t",
    ring: "ring-ok/25",
    stroke: "var(--color-ok)",
    label: "Healthy",
  },
  degraded: {
    dot: "bg-warn",
    text: "text-warn-t",
    ring: "ring-warn/30",
    stroke: "var(--color-warn)",
    label: "Degraded",
  },
  critical: {
    dot: "bg-crit",
    text: "text-crit-t",
    ring: "ring-crit/40",
    stroke: "var(--color-crit)",
    label: "Critical",
  },
};

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}

export function formatPct(value: number, digits = 2): string {
  return `${value.toFixed(digits)}%`;
}

export function formatRelative(iso: string | undefined, now = Date.now()): string {
  if (!iso) return "—";
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return iso;
  const seconds = Math.round((now - then) / 1000);
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return new Date(then).toLocaleDateString();
}

export function formatClock(iso: string | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString([], { hour12: false });
}

/** Compact, bounded JSON for inspecting tool input/output without flooding the stream. */
export function previewJson(value: unknown, limit = 1600): string {
  if (value === undefined) return "";
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  return text.length > limit ? `${text.slice(0, limit)}\n… (${text.length - limit} more chars)` : text;
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { cache: "no-store", signal, headers: { accept: "application/json" } });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new HttpError(response.status, `${response.status} ${response.statusText}${body ? ` · ${body.slice(0, 160)}` : ""}`);
  }
  return (await response.json()) as T;
}
