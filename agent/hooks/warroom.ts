/**
 * War-room bookkeeping on `call.settled`:
 *
 * - `confirm_incident` completed → unlock the remediation gate for its incident (this is what makes
 *   `remediation.ts` and `canary_rollback.ts` offer their tools on the next model call).
 * - `canary_rollback` / `rollback_release` completed → record the rollback and relock the gate once
 *   the service is healthy again (workflow steps can't write `defineState`, so it happens here).
 * - Telemetry tool calls accumulate bytes; when a Code Mode `workflow` program settles, the bytes that
 *   stayed in the VM versus the bytes returned to the model go to the dashboard.
 */
import { call } from "eve/events";
import { defineHook } from "eve/hooks";
import { toolResultFrom } from "eve/tools";

import type { ServiceId } from "../../lib/contracts";
import { isServiceId, recordCodeModeStats } from "../lib/chaos-cluster";
import { warRoomState } from "../lib/war-room-state";
import { confirm_incident } from "../tools/telemetry_tools";

const TELEMETRY_TOOLS = new Set([
  "list_services",
  "get_service_metrics",
  "get_service_logs",
  "get_recent_deploys",
  "get_deploy_diff",
]);

function byteSize(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value ?? null), "utf8");
  } catch {
    return 0;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

export default defineHook({
  events: {
    async "call.settled"(event, ctx) {
      const settled = call(ctx.view, event.data.callId);
      if (!settled || settled.state !== "completed") return;

      const diagnosis = toolResultFrom(settled, confirm_incident);
      if (diagnosis) {
        const { output } = diagnosis;
        warRoomState.update((state) => ({
          ...state,
          remediationGate: "unlocked",
          activeIncident: {
            incidentId: output.incidentId,
            serviceId: output.serviceId as ServiceId,
            severity: output.severity,
            suspectedVersion: output.suspectedVersion,
            diagnosedAt: output.diagnosedAt,
          },
        }));
        return;
      }

      if (settled.name === "canary_rollback" || settled.name === "rollback_release") {
        const output = asRecord(settled.output);
        const outcome = typeof output.outcome === "string" ? output.outcome : "rolled_back";
        const health = asRecord(output.health);
        const recovered =
          settled.name === "rollback_release"
            ? output.status === "healthy"
            : outcome === "rolled_back" && health.healthy === true;
        if (typeof output.rolledBackFrom !== "string" || typeof output.rolledBackTo !== "string") return;
        if (!isServiceId(output.serviceId)) return;
        const serviceId = output.serviceId;
        warRoomState.update((state) => ({
          ...state,
          lastRollback: {
            incidentId: String(output.incidentId ?? state.activeIncident?.incidentId ?? "unknown"),
            serviceId,
            rolledBackFrom: output.rolledBackFrom as string,
            rolledBackTo: output.rolledBackTo as string,
            postmortemId: typeof output.postmortemId === "string" ? output.postmortemId : undefined,
            at: ctx.now.toISOString(),
          },
          ...(recovered ? { remediationGate: "locked" as const, activeIncident: null } : {}),
        }));
        return;
      }

      if (TELEMETRY_TOOLS.has(settled.name)) {
        const input = asRecord(settled.input);
        const bytes = byteSize(settled.output);
        warRoomState.update((state) => ({
          ...state,
          codeMode: {
            pendingBytes: state.codeMode.pendingBytes + bytes,
            services:
              isServiceId(input.serviceId) && !state.codeMode.services.includes(input.serviceId)
                ? [...state.codeMode.services, input.serviceId]
                : state.codeMode.services,
          },
        }));
        return;
      }

      if (settled.name === "workflow") {
        const { codeMode } = warRoomState.get();
        warRoomState.update((state) => ({ ...state, codeMode: { pendingBytes: 0, services: [] } }));
        if (codeMode.pendingBytes === 0) return;
        try {
          await recordCodeModeStats({
            bytesInVm: codeMode.pendingBytes,
            bytesReturnedToModel: byteSize(settled.output),
            servicesCorrelated: codeMode.services.length,
          });
        } catch (error) {
          console.warn("[warroom] could not record Code Mode stats", String(error));
        }
      }
    },
  },
});
