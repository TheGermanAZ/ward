/**
 * Every 15 minutes (the Vercel Hobby minimum), check the Chaos Cluster against its SLOs. Healthy
 * runs exit without starting a session. A breach with no diagnosed incident pages the breaching
 * service's war room through the telemetry channel, so the agent investigates on its own.
 *
 * The check is one Effect program (`ward.sloWatch` span, structured `Effect.logInfo` lines) that
 * reads the cluster and incidents and returns the services to page; paging stays on eve's `to()`.
 *
 * On Vercel this becomes the `eve.slo_watch` schedule. Under `eve dev`, fire it with
 * `curl -X POST http://localhost:2000/eve/v1/dev/schedules/slo_watch`.
 */
import { Effect } from "effect";
import { defineSchedule } from "eve/schedules";

import {
  breachingServices,
  getClusterStateEffect,
  listIncidentsEffect,
  runCluster,
} from "../lib/chaos-cluster";
import telemetry, { warRoomAddress } from "../channels/telemetry";

/** Breaching services with no open incident, plus the cluster-change bucket for idempotency. */
const sloWatch = Effect.gen(function* () {
  const state = yield* getClusterStateEffect;
  const breaching = breachingServices(state);
  if (breaching.length === 0) {
    yield* Effect.logInfo("[slo_watch] all services within SLO");
    return { toPage: [], bucket: "" };
  }
  const open = new Set(
    (yield* listIncidentsEffect)
      .filter((incident) => incident.status !== "resolved")
      .map((incident) => incident.serviceId),
  );
  const toPage = breaching.filter((service) => !open.has(service.id)); // others are already being handled
  yield* Effect.logInfo(
    "[slo_watch] breaching",
    breaching.map((service) => `${service.id}:${service.status}`).join(", "),
    `paging ${toPage.length}`,
  );
  return { toPage, bucket: state.updatedAt.slice(0, 16) }; // one page per service per cluster change
}).pipe(Effect.withSpan("ward.sloWatch"));

export default defineSchedule({
  cron: "*/15 * * * *",
  timezone: "UTC",
  async run({ to, waitUntil, appAuth }) {
    const { toPage, bucket } = await runCluster(sloWatch);
    for (const service of toPage) {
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
