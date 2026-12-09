/**
 * Runtime-scheduled follow-ups: the agent (or an operator through it) can schedule "re-check
 * checkout-api in 30 minutes" after a mitigation. eve generates `schedule__followups__create`,
 * `__list`, `__delete`, and so on; reads need no approval and changes ask the person.
 *
 * Each occurrence opens a session at the service's follow-up address on the telemetry channel and
 * asks for an SLO re-check. Under `eve dev` schedules live in process memory and fire only through
 * `invoke`; on Vercel they run on Vercel Schedules.
 */
import { byPrincipal, defineDynamicSchedules } from "eve/schedules";
import { z } from "zod";

import telemetry from "../channels/telemetry";
import { SERVICE_ID_TUPLE } from "../lib/cluster-constants";

export default defineDynamicSchedules({
  description:
    "Schedule a follow-up SLO re-check for a service after a mitigation, e.g. a delay of 30 minutes. Use one-time delays for incident follow-ups.",
  inputSchema: z
    .object({
      serviceId: z.enum(SERVICE_ID_TUPLE),
      incidentId: z.string().max(128).optional(),
      check: z.string().min(5).max(1000).describe("What to verify, e.g. 'error rate stays under 1% after the rollback'."),
    })
    .strict(),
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
