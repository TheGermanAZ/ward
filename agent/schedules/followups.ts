/**
 * Runtime-scheduled follow-ups: the agent (or an operator through it) can schedule "re-check
 * checkout-api in 30 minutes" after a mitigation. eve generates `schedule__followups__create`,
 * `__list`, `__delete`, and so on; reads need no approval and changes ask the person.
 *
 * Each occurrence opens a session at the service's follow-up address on the telemetry channel and
 * asks for an SLO re-check. Under `eve dev` schedules live in process memory and fire only through
 * `invoke`; on Vercel they run on Vercel Schedules.
 */
import { Schema } from "effect";
import { byPrincipal, defineDynamicSchedules } from "eve/schedules";

import { ServiceIdSchema } from "../../lib/contracts";
import telemetry from "../channels/telemetry";
import { toEveSchema } from "../lib/effect-schema";

/** One follow-up's payload. Unknown keys are rejected, like the Zod `.strict()` it replaces. */
const FollowupPayloadSchema = Schema.Struct({
  serviceId: ServiceIdSchema,
  incidentId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
  check: Schema.String.check(Schema.isMinLength(5), Schema.isMaxLength(1000)).annotate({
    description: "What to verify, e.g. 'error rate stays under 1% after the rollback'.",
  }),
});

export default defineDynamicSchedules({
  description:
    "Schedule a follow-up SLO re-check for a service after a mitigation, e.g. a delay of 30 minutes. Use one-time delays for incident follow-ups.",
  inputSchema: toEveSchema(FollowupPayloadSchema, { strict: true }),
  scope: byPrincipal,
  async auth() {
    // Follow-ups only read synthetic telemetry; every creator keeps access.
    return { attributes: { role: "follow-up" } };
  },
  async run({ payload, occurrence, to }) {
    await to(telemetry, { address: `followup:${payload.serviceId}` }).send(
      [
        `Scheduled follow-up (${occurrence.displayName}, due ${occurrence.scheduledAt}) for ${payload.serviceId}${payload.incidentId ? `, incident ${payload.incidentId}` : ""}.`,
        `Check: ${payload.check}`,
        "Re-check the service with get_service_metrics and get_service_logs and report whether it is within SLO. Nobody is present in this session, so do not start remediation that needs approval.",
      ].join("\n"),
      { idempotencyKey: `followup:${occurrence.name}:${occurrence.scheduledAt}` },
    );
  },
});
