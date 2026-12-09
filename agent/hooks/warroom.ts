/**
 * War-room bookkeeping on `call.settled`:
 *
 * - `confirm_incident` completed → unlock the remediation gate for its incident (this is what makes
 *   `remediation.ts` and `canary_rollback.ts` offer their tools on the next model call).
 * - `canary_rollback` / `rollback_release` completed → record the rollback and relock the gate once
 *   the service is healthy again (workflow steps can't write `defineState`, so it happens here).
 * - Telemetry tool calls accumulate bytes; when a Code Mode `workflow` program settles, the bytes that
 *   stayed in the VM versus the bytes returned to the model go to the dashboard.
 *
 * Settled tool inputs and outputs are `unknown` here, so they are decoded with Effect `Schema`s
 * (`Schema.decodeUnknownEffect`) instead of ad-hoc casts; an output that does not decode is ignored.
 */
import { Effect, Option, Schema } from "effect";
import { call } from "eve/events";
import { defineHook } from "eve/hooks";
import { toolResultFrom } from "eve/tools";

import { ServiceIdSchema, type ServiceId } from "../../lib/contracts";
import { recordCodeModeStats } from "../lib/chaos-cluster";
import { warRoomState } from "../lib/war-room-state";
import { confirm_incident } from "../tools/telemetry_tools";

/** What `canary_rollback` and `rollback_release` return, as far as the war room cares. */
const RollbackOutputSchema = Schema.Struct({
  outcome: Schema.optionalKey(Schema.String),
  incidentId: Schema.optionalKey(Schema.String),
  serviceId: ServiceIdSchema,
  rolledBackFrom: Schema.String,
  rolledBackTo: Schema.String,
  postmortemId: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.String),
  health: Schema.optionalKey(Schema.Struct({ healthy: Schema.Boolean })),
});

/** The service a telemetry tool call was scoped to, if any. */
const ServiceScopedInputSchema = Schema.Struct({ serviceId: ServiceIdSchema });

function decodeOption<S extends Schema.Codec<any, any, never, never>>(schema: S, value: unknown): Option.Option<S["Type"]> {
  return Effect.runSync(Schema.decodeUnknownEffect(schema)(value).pipe(Effect.option));
}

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
            serviceId: output.serviceId,
            severity: output.severity,
            suspectedVersion: output.suspectedVersion,
            diagnosedAt: output.diagnosedAt,
          },
        }));
        return;
      }

      if (settled.name === "canary_rollback" || settled.name === "rollback_release") {
        // Cancelled and drain-only runs carry no rolledBackFrom/To, so they do not decode.
        const decoded = decodeOption(RollbackOutputSchema, settled.output);
        if (Option.isNone(decoded)) return;
        const output = decoded.value;
        const outcome = output.outcome ?? "rolled_back";
        const recovered =
          settled.name === "rollback_release"
            ? output.status === "healthy"
            : outcome === "rolled_back" && output.health?.healthy === true;
        warRoomState.update((state) => ({
          ...state,
          lastRollback: {
            incidentId: output.incidentId ?? state.activeIncident?.incidentId ?? "unknown",
            serviceId: output.serviceId,
            rolledBackFrom: output.rolledBackFrom,
            rolledBackTo: output.rolledBackTo,
            postmortemId: output.postmortemId,
            at: ctx.now.toISOString(),
          },
          ...(recovered ? { remediationGate: "locked" as const, activeIncident: null } : {}),
        }));
        return;
      }

      if (TELEMETRY_TOOLS.has(settled.name)) {
        const scoped: ServiceId | undefined = Option.getOrUndefined(
          Option.map(decodeOption(ServiceScopedInputSchema, settled.input), (input) => input.serviceId),
        );
        const bytes = byteSize(settled.output);
        warRoomState.update((state) => ({
          ...state,
          codeMode: {
            pendingBytes: state.codeMode.pendingBytes + bytes,
            services:
              scoped !== undefined && !state.codeMode.services.includes(scoped)
                ? [...state.codeMode.services, scoped]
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
