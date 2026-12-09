/**
 * Telemetry channel: the Chaos Cluster's webhook and read API, plus event subscriptions.
 *
 * Routes (all JSON, `cache-control: no-store`):
 * - `POST /eve/v1/telemetry/ingest`: a signed telemetry event (`alert.fired`,
 *   `deploy.canary_update`, `slo.recovered`). Updates the cluster and incidents, emits the event to
 *   subscribed sessions, and for alerts wakes the service's war-room session.
 * - `POST /eve/v1/telemetry/chaos`: runs a `ChaosAction` and emits the matching events.
 * - `GET  /eve/v1/telemetry/cluster | incidents | postmortems`: dashboard reads.
 *
 * Write routes accept either an `x-ward-signature: sha256=<hex>` HMAC over the raw body (when
 * `WARD_TELEMETRY_SECRET` is set) or an authenticated caller: the demo token, a Vercel OIDC token
 * from the dashboard deployment, or `localDev()` on `eve dev`. Read routes serve synthetic data and
 * stay open so the dashboard can poll them.
 */
import { defineChannel, GET, POST, type RouteHandlerArgs } from "eve/channels";
import { localDev, routeAuth, vercelOidc } from "eve/channels/auth";
import { z } from "zod";

import { WARD_ROUTES, type ChaosAction, type ServiceId, type SubscriptionSummary } from "../../lib/contracts";
import { demoTokenAuth, TELEMETRY_SERVICE_AUTH } from "../lib/auth";
import {
  applyChaosAction,
  getClusterState,
  listIncidents,
  listPostmortems,
  markSubscriptionTriggered,
  recordIncident,
  recordSubscription,
  SERVICE_IDS,
  setRemediationGate,
  shiftCanaryWeight,
  TELEMETRY_SIGNATURE_HEADER,
  verifyTelemetrySignature,
} from "../lib/chaos-cluster";
import { storageBackend } from "../lib/storage";

type EventName = SubscriptionSummary["eventName"];

const serviceIdSchema = z.enum(SERVICE_IDS as [ServiceId, ...ServiceId[]]);
const scopeSchema = z.strictObject({
  serviceId: serviceIdSchema.describe(
    "The service to watch, lowercase with dashes: checkout-api, auth-edge, billing-worker or search-index.",
  ),
});

const CATALOG = [
  {
    name: "deploy.canary_update" satisfies EventName,
    description:
      "A service's canary changed: its traffic weight moved, or it reported healthy/unhealthy after a deploy or rollback.",
    inputSchema: scopeSchema,
  },
  {
    name: "alert.fired" satisfies EventName,
    description: "An SLO alert fired for a service (error rate or p99 latency over threshold).",
    inputSchema: scopeSchema,
  },
  {
    name: "slo.recovered" satisfies EventName,
    description: "A service is back within its SLOs (error rate < 1%, p99 < 800ms).",
    inputSchema: scopeSchema,
  },
];

const chaosSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("deploy_bad_checkout") }),
  z.strictObject({ action: z.literal("inject_billing_5xx") }),
  z.strictObject({ action: z.literal("emit_canary_healthy"), serviceId: serviceIdSchema.optional() }),
  z.strictObject({ action: z.literal("reset_cluster") }),
]);

const eventId = z.string().min(1).max(200);

const ingestSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("alert.fired"),
    id: eventId,
    serviceId: serviceIdSchema,
    severity: z.enum(["sev1", "sev2"]).default("sev1"),
    summary: z.string().min(1).max(2000),
    /** Optional chaos to apply before the alert, so one dashboard click breaks and pages. */
    chaos: chaosSchema.optional(),
    /** Wake (or start) the service's war-room session. Defaults to true. */
    wake: z.boolean().default(true),
  }),
  z.strictObject({
    type: z.literal("deploy.canary_update"),
    id: eventId,
    serviceId: serviceIdSchema,
    version: z.string().max(64).optional(),
    canaryWeightPct: z.number().min(0).max(100).optional(),
    healthy: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal("slo.recovered"),
    id: eventId,
    serviceId: serviceIdSchema,
    summary: z.string().max(2000).optional(),
  }),
]);

type Emit = RouteHandlerArgs["experimental"]["subscriptions"]["emit"];

/** The address of a service's war room. One live session per service. */
export function warRoomAddress(serviceId: ServiceId): string {
  return `warroom:${serviceId}`;
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

/** HMAC when a signature is sent, otherwise route auth (demo token, Vercel OIDC, local dev). */
async function authorizeWrite(request: Request, rawBody: string): Promise<Response | null> {
  const signature = request.headers.get(TELEMETRY_SIGNATURE_HEADER);
  if (signature !== null) {
    const secret = process.env.WARD_TELEMETRY_SECRET;
    if (secret && verifyTelemetrySignature(rawBody, signature, secret)) return null;
    return json({ ok: false, code: "invalid_signature", error: "Telemetry signature did not verify." }, 401);
  }
  const result = await routeAuth(request, [demoTokenAuth(), vercelOidc(), localDev()]);
  return result instanceof Response ? result : null;
}

async function readWrite(request: Request): Promise<{ raw: string } | Response> {
  const authRequest = request.clone();
  const raw = await request.text();
  if (raw.length > 64 * 1024) return json({ ok: false, code: "too_large", error: "Body over 64 KiB." }, 413);
  const denied = await authorizeWrite(authRequest, raw);
  return denied ?? { raw };
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** Emit to subscribers; a local host without subscription support reports `unsupported`. */
async function emitEvent(
  emit: Emit,
  name: EventName,
  serviceId: ServiceId,
  id: string,
  data: Record<string, string | number | boolean | null>,
): Promise<"delivered" | "no_subscribers" | "unsupported"> {
  try {
    const matched = await emit(name, { serviceId }, { id, data });
    if (matched) await markSubscriptionTriggered(name, serviceId, new Date().toISOString());
    return matched ? "delivered" : "no_subscribers";
  } catch (error) {
    console.warn("[telemetry] subscription emit unavailable", { name, serviceId, error: String(error) });
    return "unsupported";
  }
}

async function eventsForChaos(emit: Emit, action: ChaosAction, stamp: string) {
  const id = `chaos:${action.action}:${stamp}`;
  switch (action.action) {
    case "deploy_bad_checkout":
      return {
        "deploy.canary_update": await emitEvent(emit, "deploy.canary_update", "checkout-api", id, {
          version: "v2.14.3",
          canaryWeightPct: 50,
          healthy: false,
        }),
        "alert.fired": await emitEvent(emit, "alert.fired", "checkout-api", id, {
          severity: "sev1",
          summary: "checkout-api error rate and p99 over SLO after v2.14.3 canary",
        }),
      };
    case "inject_billing_5xx":
      return {
        "alert.fired": await emitEvent(emit, "alert.fired", "billing-worker", id, {
          severity: "sev2",
          summary: "billing-worker 5xx rate over SLO",
        }),
      };
    case "emit_canary_healthy": {
      const serviceId = action.serviceId ?? "checkout-api";
      return {
        "deploy.canary_update": await emitEvent(emit, "deploy.canary_update", serviceId, id, { healthy: true }),
        "slo.recovered": await emitEvent(emit, "slo.recovered", serviceId, id, { summary: "Canary healthy, SLOs met" }),
      };
    }
    case "reset_cluster":
      return {};
  }
}

/** Mark open incidents for a recovered service resolved and lock the dashboard gate. */
async function resolveIncidentsFor(serviceId: ServiceId): Promise<string[]> {
  const now = new Date().toISOString();
  const open = (await listIncidents()).filter(
    (incident) => incident.serviceId === serviceId && incident.status !== "resolved" && !incident.isSample,
  );
  for (const incident of open) {
    await recordIncident({ ...incident, status: "resolved", resolvedAt: now });
  }
  const state = await getClusterState();
  if (state.activeIncidentId && open.some((incident) => incident.incidentId === state.activeIncidentId)) {
    await setRemediationGate("locked", undefined);
  }
  return open.map((incident) => incident.incidentId);
}

export default defineChannel<undefined, void, { address: string }>({
  experimental: {
    subscriptions: {
      catalog: CATALOG,
      async onSubscribe({ auth, subscription }) {
        if (auth === null) throw new Error("Sign in to subscribe to Chaos Cluster telemetry.");
        const serviceId = subscription.input.serviceId;
        if (typeof serviceId !== "string" || !(SERVICE_IDS as readonly string[]).includes(serviceId)) {
          throw new Error(`Unknown service ${String(serviceId)}. Use one of: ${SERVICE_IDS.join(", ")}.`);
        }
        // Mirror the subscription on the dashboard. Best effort: storage trouble must not block it.
        try {
          await recordSubscription({
            eventName: subscription.event as EventName,
            serviceId: serviceId as ServiceId,
            subscribedAt: new Date().toISOString(),
            active: true,
          });
        } catch (error) {
          console.warn("[telemetry] could not mirror subscription", String(error));
        }
      },
      onEvent({ auth, event, subscription }) {
        if (auth === null) return null;
        const serviceId = String(subscription.input.serviceId);
        return [
          `[telemetry ${event.name}] ${serviceId} (event ${event.id})`,
          `Data: ${JSON.stringify(event.data)}`,
          event.name === "slo.recovered"
            ? "Confirm recovery with get_service_metrics, then close out the incident."
            : "Re-check the service with get_service_metrics and update the war room.",
        ].join("\n");
      },
    },
  },

  /** Lets schedules and other channels open a session at a telemetry address, e.g. a follow-up. */
  async receive({ message, target, ...send }, { from }) {
    return await from(target.address).send(message, send);
  },

  routes: [
    GET(WARD_ROUTES.cluster, async () => json(await getClusterState())),

    GET(WARD_ROUTES.incidents, async () =>
      json({ storageBackend: storageBackend(), incidents: await listIncidents() }),
    ),

    GET(WARD_ROUTES.postmortems, async () =>
      json({ storageBackend: storageBackend(), postmortems: await listPostmortems() }),
    ),

    POST(WARD_ROUTES.chaos, async (request, { experimental }) => {
      const read = await readWrite(request);
      if (read instanceof Response) return read;
      const parsed = chaosSchema.safeParse(parseJson(read.raw));
      if (!parsed.success) {
        return json({ ok: false, code: "invalid_chaos_action", error: parsed.error.message }, 400);
      }
      const action = parsed.data as ChaosAction;
      const state = await applyChaosAction(action);
      await eventsForChaos(experimental.subscriptions.emit, action, state.updatedAt);
      if (action.action === "emit_canary_healthy") await resolveIncidentsFor(action.serviceId ?? "checkout-api");
      if (action.action === "reset_cluster") await setRemediationGate("locked", undefined);
      return json(await getClusterState());
    }),

    POST(WARD_ROUTES.ingest, async (request, { experimental, from }) => {
      const read = await readWrite(request);
      if (read instanceof Response) return read;
      const parsed = ingestSchema.safeParse(parseJson(read.raw));
      if (!parsed.success) {
        return json({ ok: false, code: "invalid_event", error: parsed.error.message }, 400);
      }
      const event = parsed.data;
      const emit = experimental.subscriptions.emit;

      switch (event.type) {
        case "alert.fired": {
          if (event.chaos) await applyChaosAction(event.chaos as ChaosAction);
          const emitted = await emitEvent(emit, "alert.fired", event.serviceId, event.id, {
            severity: event.severity,
            summary: event.summary,
          });
          let sessionId: string | undefined;
          if (event.wake) {
            const state = await getClusterState();
            const service = state.services.find((candidate) => candidate.id === event.serviceId);
            const delivery = await from(warRoomAddress(event.serviceId)).send(
              [
                `PAGE (${event.severity.toUpperCase()}): ${event.summary}`,
                `Service: ${event.serviceId} — status ${service?.status}, error rate ${service?.errorRatePct}%, p99 ${service?.p99LatencyMs}ms, active ${service?.activeVersion} at ${service?.canaryWeightPct}% (previous ${service?.previousVersion}).`,
                "Open the war room: correlate metrics, logs and deploys across the fleet, find the root cause and blast radius, and record it with confirm_incident before proposing remediation.",
              ].join("\n"),
              {
                auth: TELEMETRY_SERVICE_AUTH,
                idempotencyKey: `telemetry:${event.id}`,
                title: `War room: ${event.serviceId}`,
              },
            );
            sessionId = delivery.sessionId;
          }
          return json({ ok: true, type: event.type, emitted, sessionId, state: await getClusterState() }, 202);
        }

        case "deploy.canary_update": {
          if (event.canaryWeightPct !== undefined) await shiftCanaryWeight(event.serviceId, event.canaryWeightPct);
          if (event.healthy === true) await applyChaosAction({ action: "emit_canary_healthy", serviceId: event.serviceId });
          const emitted = await emitEvent(emit, "deploy.canary_update", event.serviceId, event.id, {
            version: event.version ?? null,
            canaryWeightPct: event.canaryWeightPct ?? null,
            healthy: event.healthy ?? null,
          });
          return json({ ok: true, type: event.type, emitted, state: await getClusterState() }, 202);
        }

        case "slo.recovered": {
          await applyChaosAction({ action: "emit_canary_healthy", serviceId: event.serviceId });
          const resolved = await resolveIncidentsFor(event.serviceId);
          const emitted = await emitEvent(emit, "slo.recovered", event.serviceId, event.id, {
            summary: event.summary ?? "SLOs met",
          });
          return json({ ok: true, type: event.type, emitted, resolved, state: await getClusterState() }, 202);
        }
      }
    }),
  ],
});
