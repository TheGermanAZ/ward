import type { EveMessagePart, EveToolPart } from "eve/react";
import type { ServiceId } from "@/lib/contracts";

export const SERVICE_ORDER: readonly ServiceId[] = ["checkout-api", "auth-edge", "billing-worker", "search-index"];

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

/** The calls each program made inside its VM, keyed by the program's call id. */
export function nestedCalls(parts: readonly EveMessagePart[]): Map<string, EveToolPart[]> {
  const byParent = new Map<string, EveToolPart[]>();
  for (const part of parts) {
    if (part.type !== "tool" || part.parentCallId === undefined) continue;
    byParent.set(part.parentCallId, [...(byParent.get(part.parentCallId) ?? []), part]);
  }
  return byParent;
}

/** "list_services · get_service_metrics ×4 · …", in first-call order. */
export function summarizeNestedCalls(calls: readonly Pick<EveToolPart, "name">[]): string {
  const counts = new Map<string, number>();
  for (const call of calls) counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
  return [...counts].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name)).join(" · ");
}
