/**
 * Effect-specific behavior: the `WardStorageService` layers, typed errors recovered with
 * `catchTag`, `Match` dispatch, Schema validation at every boundary, the per-key write
 * `Semaphore`, `Clock`-driven timestamps, the Blob retry `Schedule`, and the rollback programs
 * behind the workflow steps.
 */
import { describe, expect, it, layer } from "@effect/vitest";
import { Effect, Layer, Redacted, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  applyChaosActionEffect,
  chaosTransition,
  executeServiceRollbackEffect,
  getClusterStateEffect,
  getServiceEffect,
  listIncidentsEffect,
  listPostmortemsEffect,
  recordIncidentEffect,
  requireIncidentEffect,
  shiftCanaryWeightEffect,
} from "../agent/lib/chaos-cluster";
import { NoInput, toEveSchema } from "../agent/lib/effect-schema";
import {
  checkHealthProgram,
  performRollbackProgram,
  planRollbackProgram,
  runRollbackStep,
  writePostmortemProgram,
} from "../agent/lib/rollback-program";
import {
  blobRetrySchedule,
  getDecodedEffect,
  makeVercelBlobStorage,
  WardStorageService,
  wardRuntime,
  withStorage,
  type StoredObject,
  type WardStorageApi,
} from "../agent/lib/storage";
import {
  ChaosActionSchema,
  ClusterStateSchema,
  ServiceIdSchema,
  TelemetryEventSchema,
  type IncidentRecord,
  type ServiceId,
} from "../lib/contracts";
import { filesUnder, inDir, service, tempDataDir } from "./helpers";

/** An in-memory `WardStorageService`, to prove the cluster depends only on the service interface. */
function memoryStorage(): { readonly api: WardStorageApi; readonly docs: Map<string, string> } {
  const docs = new Map<string, string>();
  const meta = (key: string): StoredObject => ({
    key,
    size: docs.get(key)?.length ?? 0,
    uploadedAt: new Date(0).toISOString(),
    url: `memory://${key}`,
  });
  return {
    docs,
    api: {
      backend: "local",
      getText: (key) => Effect.sync(() => docs.get(key) ?? null),
      putText: (key, body) =>
        Effect.sync(() => {
          docs.set(key, body);
          return meta(key);
        }),
      head: (key) => Effect.sync(() => (docs.has(key) ? meta(key) : null)),
      list: (prefix) => Effect.sync(() => [...docs.keys()].filter((key) => key.startsWith(prefix)).map(meta)),
      remove: (key) => Effect.sync(() => void docs.delete(key)),
      withLock: (_key, effect) => effect,
    },
  };
}

const memory = memoryStorage();

layer(Layer.succeed(WardStorageService, memory.api))("WardStorageService layer (in-memory)", (it) => {
  it.effect("runs the cluster engine against any implementation of the service", () =>
    Effect.gen(function* () {
      const state = yield* applyChaosActionEffect({ action: "deploy_bad_checkout" });
      expect(service(state, "checkout-api").activeVersion).toBe("v2.14.3");
      expect(memory.docs.has("cluster/state.json")).toBe(true);
      expect([...memory.docs.keys()].some((key) => key.startsWith("incidents/"))).toBe(true);
      const incidents = yield* listIncidentsEffect;
      expect(incidents.map((incident) => incident.incidentId)).toContain("INC-SAMPLE-0001");
    }),
  );

  it.effect("shares the layer's state across tests in the block", () =>
    Effect.gen(function* () {
      const state = yield* getClusterStateEffect;
      expect(service(state, "checkout-api").activeVersion).toBe("v2.14.3");
    }),
  );
});

describe("typed errors and catchTag", () => {
  it.effect("an unknown service fails with ServiceNotFoundError", () =>
    Effect.gen(function* () {
      const run = inDir(yield* tempDataDir);
      const error = yield* run(Effect.flip(getServiceEffect("payments-api" as ServiceId)));
      expect(error._tag).toBe("ServiceNotFoundError");
      expect(error.message).toContain("payments-api");
    }),
  );

  it.effect("rolling back to the running version fails with RollbackNoopError", () =>
    Effect.gen(function* () {
      const run = inDir(yield* tempDataDir);
      const recovered = yield* run(
        executeServiceRollbackEffect("checkout-api", "v2.14.2").pipe(
          Effect.as("rolled back"),
          Effect.catchTag("RollbackNoopError", (error) => Effect.succeed(`noop:${error.version}`)),
        ),
      );
      expect(recovered).toBe("noop:v2.14.2");
    }),
  );

  it.effect("an out-of-range canary weight fails before touching storage", () =>
    Effect.gen(function* () {
      const dir = yield* tempDataDir;
      const error = yield* inDir(dir)(Effect.flip(shiftCanaryWeightEffect("checkout-api", 101)));
      expect(error._tag).toBe("InvalidCanaryWeightError");
      expect(yield* Effect.promise(() => filesUnder(dir))).toEqual([]);
    }),
  );

  it.effect("a path-escaping key fails with InvalidStorageKeyError", () =>
    Effect.gen(function* () {
      const run = inDir(yield* tempDataDir);
      const error = yield* run(Effect.flip(withStorage((storage) => storage.getText("../../etc/passwd"))));
      expect(error._tag).toBe("InvalidStorageKeyError");
    }),
  );

  it.effect("an unreadable cluster document is a ClusterDecodeError, and the engine reseeds", () =>
    Effect.gen(function* () {
      const run = inDir(yield* tempDataDir);
      yield* run(withStorage((storage) => storage.putText("cluster/state.json", JSON.stringify({ version: 1, state: {} }))));

      const error = yield* run(Effect.flip(getDecodedEffect("cluster/state.json", ClusterStateSchema)));
      expect(error._tag).toBe("ClusterDecodeError");

      const state = yield* run(getClusterStateEffect);
      expect(state.services).toHaveLength(4);
      expect(state.services.every((s) => s.status === "healthy")).toBe(true);
    }),
  );
});

describe("Match dispatch of chaos actions", () => {
  it.effect("maps every action to its transition", () =>
    Effect.gen(function* () {
      const run = inDir(yield* tempDataDir);
      const baseline = yield* run(getClusterStateEffect);
      const now = new Date(0);
      const stored = { version: 1 as const, faults: {}, state: baseline };

      const broken = chaosTransition({ action: "inject_billing_5xx" })(stored, now);
      expect(service(broken.state, "billing-worker").status).not.toBe("healthy");
      expect(broken.faults).toEqual({ "billing-worker": "billing_upstream_5xx" });

      const healed = chaosTransition({ action: "emit_canary_healthy", serviceId: "billing-worker" })(broken, now);
      expect(healed.faults).toEqual({});
      expect(service(healed.state, "billing-worker").status).toBe("healthy");

      const reset = chaosTransition({ action: "reset_cluster" })(broken, now);
      expect(reset.state.services.every((s) => s.status === "healthy")).toBe(true);
    }),
  );
});

describe("Schema validation", () => {
  it.effect("rejects an unknown chaos action and an unknown service", () =>
    Effect.gen(function* () {
      const unknownAction = yield* Effect.flip(Schema.decodeUnknownEffect(ChaosActionSchema)({ action: "rm_rf" }));
      expect(unknownAction.message).toContain("action");
      const unknownService = yield* Effect.flip(
        Schema.decodeUnknownEffect(ChaosActionSchema)({ action: "emit_canary_healthy", serviceId: "payments-api" }),
      );
      expect(unknownService.message).toContain("serviceId");
    }),
  );

  it.effect("fills ingest defaults and rejects excess keys in strict mode", () =>
    Effect.gen(function* () {
      const alert = yield* Schema.decodeUnknownEffect(TelemetryEventSchema)({
        type: "alert.fired",
        id: "evt-1",
        serviceId: "checkout-api",
        summary: "error rate over SLO",
      });
      expect(alert).toMatchObject({ severity: "sev1", wake: true });

      const strict = yield* Effect.flip(
        Schema.decodeUnknownEffect(TelemetryEventSchema)(
          { type: "slo.recovered", id: "evt-2", serviceId: "checkout-api", extra: 1 },
          { onExcessProperty: "error" },
        ),
      );
      expect(strict.message).toContain("extra");

      const weight = yield* Effect.flip(
        Schema.decodeUnknownEffect(TelemetryEventSchema)({
          type: "deploy.canary_update",
          id: "evt-3",
          serviceId: "checkout-api",
          canaryWeightPct: 140,
        }),
      );
      expect(weight.message).toContain("canaryWeightPct");
    }),
  );

  it.effect("round-trips a stored cluster snapshot through ClusterStateSchema", () =>
    Effect.gen(function* () {
      const state = yield* inDir(yield* tempDataDir)(getClusterStateEffect);
      const decoded = yield* Schema.decodeUnknownEffect(ClusterStateSchema)(JSON.parse(JSON.stringify(state)));
      expect(decoded).toEqual(state);
    }),
  );

  it.effect("bridges to eve's Standard Schema + JSON Schema contract", () =>
    Effect.sync(() => {
      const noInput = toEveSchema(NoInput)["~standard"].jsonSchema.input({ target: "draft-2020-12" });
      expect(noInput).toMatchObject({ type: "object", additionalProperties: false });

      const scope = toEveSchema(Schema.Struct({ serviceId: ServiceIdSchema }), { strict: true });
      expect(scope["~standard"].jsonSchema.input({ target: "draft-2020-12" })).toMatchObject({
        type: "object",
        properties: { serviceId: { enum: ["checkout-api", "auth-edge", "billing-worker", "search-index"] } },
        required: ["serviceId"],
      });
      expect(scope["~standard"].validate({ serviceId: "auth-edge" })).toEqual({ value: { serviceId: "auth-edge" } });
      const rejected = scope["~standard"].validate({ serviceId: "auth-edge", extra: true });
      expect("issues" in rejected && rejected.issues?.length).toBeGreaterThan(0);
    }),
  );
});

describe("storage service", () => {
  it.effect("serializes concurrent writes to one key with its Semaphore", () =>
    Effect.gen(function* () {
      const dir = yield* tempDataDir;
      const run = inDir(dir);
      const writes = Array.from({ length: 25 }, (_, n) => n);
      yield* run(
        Effect.forEach(writes, (n) => withStorage((storage) => storage.putText("race/doc.json", JSON.stringify({ n }))), {
          concurrency: "unbounded",
          discard: true,
        }),
      );
      const text = yield* run(withStorage((storage) => storage.getText("race/doc.json")));
      expect(writes).toContain((JSON.parse(text!) as { n: number }).n);
      expect(yield* Effect.promise(() => filesUnder(dir))).toEqual(["race/doc.json"]);
    }),
  );

  it.effect("caches one ManagedRuntime per data directory", () =>
    Effect.gen(function* () {
      const dir = yield* tempDataDir;
      const other = yield* tempDataDir;
      expect(wardRuntime(dir)).toBe(wardRuntime(dir));
      expect(wardRuntime(dir)).not.toBe(wardRuntime(other));
    }),
  );

  it.live("retries a failing Blob call twice with exponential backoff", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const error = yield* Effect.flip(
        Effect.suspend(() => {
          attempts++;
          return Effect.fail("blob 503");
        }).pipe(Effect.retry(blobRetrySchedule)),
      );
      expect(error).toBe("blob 503");
      expect(attempts).toBe(3);
    }),
  );

  it.effect("keeps the Blob token Redacted", () =>
    Effect.sync(() => {
      const token = Redacted.make("vercel_blob_rw_secret");
      const api = makeVercelBlobStorage(token);
      expect(api.backend).toBe("vercel-blob");
      expect(String(token)).not.toContain("vercel_blob_rw_secret");
      expect(JSON.stringify({ token })).not.toContain("vercel_blob_rw_secret");
    }),
  );
});

describe("Clock", () => {
  it.effect("stamps cluster updates with the Clock in context (TestClock here)", () =>
    Effect.gen(function* () {
      const at = Date.parse("2026-12-08T18:30:00.000Z");
      yield* TestClock.setTime(at);
      const state = yield* inDir(yield* tempDataDir)(applyChaosActionEffect({ action: "inject_billing_5xx" }));
      expect(state.updatedAt).toBe("2026-12-08T18:30:00.000Z");
    }),
  );
});

describe("rollback programs (behind the workflow steps)", () => {
  const sev1: IncidentRecord = {
    incidentId: "INC-TEST-ROLLBACK",
    serviceId: "checkout-api",
    severity: "sev1",
    status: "mitigating",
    title: "checkout-api pool exhaustion after v2.14.3",
    suspectedVersion: "v2.14.3",
    blastRadiusSummary: "checkout-api 5xx for half of traffic; auth-edge latency elevated",
    diagnosedAt: "2026-12-08T18:00:00.000Z",
  };

  it.effect("fails planning with IncidentNotFoundError / IncidentServiceMismatchError", () =>
    Effect.gen(function* () {
      const run = inDir(yield* tempDataDir);
      yield* run(recordIncidentEffect(sev1));

      const missing = yield* run(Effect.flip(planRollbackProgram({ incidentId: "INC-NOPE", serviceId: "checkout-api" })));
      expect(missing._tag).toBe("IncidentNotFoundError");

      const mismatch = yield* run(
        Effect.flip(planRollbackProgram({ incidentId: sev1.incidentId, serviceId: "billing-worker" })),
      );
      expect(mismatch._tag).toBe("IncidentServiceMismatchError");
    }),
  );

  it.effect("turns fatal typed errors into the step's FatalError", () =>
    Effect.gen(function* () {
      yield* tempDataDir; // sets WARD_DATA_DIR for the default runtime
      class FatalMarker extends Error {}
      const rejected = yield* Effect.promise(() =>
        runRollbackStep(planRollbackProgram({ incidentId: "INC-NOPE", serviceId: "checkout-api" }), (message) => new FatalMarker(message)).then(
          () => undefined,
          (error: unknown) => error,
        ),
      );
      expect(rejected).toBeInstanceOf(FatalMarker);
      expect((rejected as Error).message).toContain("INC-NOPE");
    }),
  );

  it.effect("plans, rolls back, verifies and writes the postmortem", () =>
    Effect.gen(function* () {
      const run = inDir(yield* tempDataDir);
      yield* run(applyChaosActionEffect({ action: "deploy_bad_checkout" }));
      yield* run(recordIncidentEffect(sev1));

      const plan = yield* run(planRollbackProgram({ incidentId: sev1.incidentId, serviceId: "checkout-api" }));
      expect(plan).toMatchObject({ from: "v2.14.3", to: "v2.14.2", canaryWeightPct: 50 });

      const rollback = yield* run(performRollbackProgram("checkout-api", undefined));
      const health = yield* run(checkHealthProgram("checkout-api"));
      expect(health.healthy).toBe(true);

      const written = yield* run(
        writePostmortemProgram({
          plan,
          rootCause: "v2.14.3 leaks pool connections on the retry path",
          mitigationSoFar: [],
          rollback,
          health,
          narrative: undefined,
        }),
      );
      expect(written).toEqual({ postmortemId: `PM-${sev1.incidentId}`, incidentStatus: "resolved" });

      const incident = yield* run(requireIncidentEffect(sev1.incidentId));
      expect(incident.status).toBe("resolved");
      const postmortems = yield* run(listPostmortemsEffect);
      expect(postmortems.find((pm) => pm.postmortemId === written.postmortemId)?.markdown).toContain("v2.14.3 → v2.14.2");
      expect((yield* run(getClusterStateEffect)).remediationGate).toBe("locked");
    }),
  );
});
