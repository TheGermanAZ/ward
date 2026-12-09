/**
 * Every 15 minutes (the Vercel Hobby minimum), check the Chaos Cluster against its SLOs. Healthy
 * runs exit without starting a session. A breach with no diagnosed incident pages the breaching
 * service's war room through the telemetry channel, so the agent investigates on its own.
 *
 * On Vercel this becomes the `eve.slo_watch` schedule. Under `eve dev`, fire it with
 * `curl -X POST http://localhost:2000/eve/v1/dev/schedules/slo_watch`.
 */
import { defineSchedule } from "eve/schedules";

import { breachingServices, getClusterState, listIncidents } from "../lib/chaos-cluster";
import telemetry, { warRoomAddress } from "../channels/telemetry";

export default defineSchedule({
  cron: "*/15 * * * *",
  timezone: "UTC",
  async run({ to, waitUntil, appAuth }) {
    const state = await getClusterState();
    const breaching = breachingServices(state);
    if (breaching.length === 0) return;

    const open = new Set(
      (await listIncidents())
        .filter((incident) => incident.status !== "resolved")
        .map((incident) => incident.serviceId),
    );

    for (const service of breaching) {
      if (open.has(service.id)) continue; // already being handled
      const bucket = state.updatedAt.slice(0, 16); // one page per service per cluster change
      waitUntil(
        to(telemetry, { address: warRoomAddress(service.id) }).send(
          [
            `SLO watch: ${service.id} is ${service.status} (error rate ${service.errorRatePct}%, p99 ${service.p99LatencyMs}ms, ${service.activeVersion} at ${service.canaryWeightPct}%).`,
            "No incident is open for it. Investigate across the fleet and record the diagnosis with confirm_incident.",
            "Nobody is watching this scheduled session, so do not attempt remediation that needs approval; summarize findings instead.",
          ].join("\n"),
          {
            auth: appAuth,
            idempotencyKey: `slo-watch:${service.id}:${bucket}`,
            title: `SLO watch: ${service.id}`,
          },
        ),
      );
    }
  },
});
