import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  applyChaosAction,
  applyChaosActionEffect,
  executeServiceRollbackEffect,
  getClusterState,
  getClusterStateEffect,
  shiftCanaryWeight,
  shiftCanaryWeightEffect,
} from "../agent/lib/chaos-cluster";
import type { ClusterState, ServiceId } from "../lib/contracts";
import { filesUnder, inDir, service, SERVICE_IDS, tempDataDir, useTempDataDir } from "./helpers";

function snapshot(state: ClusterState) {
  return state.services.map((s) => ({
    id: s.id,
    status: s.status,
    activeVersion: s.activeVersion,
    previousVersion: s.previousVersion,
    canaryWeightPct: s.canaryWeightPct,
  }));
}

describe("baseline cluster", () => {
  it.effect("seeds four healthy services with a locked remediation gate on local storage", () =>
    Effect.gen(function* () {
      const dir = yield* tempDataDir;
      const state = yield* inDir(dir)(getClusterStateEffect);

      expect(state.services.map((s) => s.id).sort()).toEqual([...SERVICE_IDS].sort());
      for (const s of state.services) {
        expect(s.status).toBe("healthy");
        expect(s.activeVersion).not.toBe(s.previousVersion);
        expect(s.canaryWeightPct).toBeGreaterThanOrEqual(0);
        expect(s.canaryWeightPct).toBeLessThanOrEqual(100);
        expect(s.errorSeries.length).toBeGreaterThan(0);
        expect(s.p99Series.length).toBeGreaterThan(0);
      }
      expect(state.remediationGate).toBe("locked");
      expect(state.activeIncidentId).toBeUndefined();
      expect(state.storageBackend).toBe("local");
      expect(Number.isNaN(Date.parse(state.updatedAt))).toBe(false);
    }),
  );

  it.effect("is isolated per data directory", () =>
    Effect.gen(function* () {
      const dir = yield* tempDataDir;
      const other = yield* tempDataDir;
      yield* inDir(dir)(applyChaosActionEffect({ action: "deploy_bad_checkout" }));
      const fresh = yield* inDir(other)(getClusterStateEffect);
      expect(service(fresh, "checkout-api").status).toBe("healthy");
    }),
  );
});

describe("chaos actions", () => {
  it.effect("deploy_bad_checkout ships checkout-api v2.14.3 and degrades it", () =>
    Effect.gen(function* () {
      const run = inDir(yield* tempDataDir);
      const before = service(yield* run(getClusterStateEffect), "checkout-api");
      const state = yield* run(applyChaosActionEffect({ action: "deploy_bad_checkout" }));
      const checkout = service(state, "checkout-api");

      expect(checkout.status).not.toBe("healthy");
      expect(checkout.activeVersion).toBe("v2.14.3");
      expect(checkout.previousVersion).toBe(before.activeVersion);
      expect(checkout.errorRatePct).toBeGreaterThan(before.errorRatePct);
      expect(checkout.recentDeploys[0]?.version).toBe("v2.14.3");
      expect(checkout.recentLogs.some((l) => l.level === "error")).toBe(true);
      // A bad deploy alone is not a diagnosis: remediation stays locked.
      expect(state.remediationGate).toBe("locked");
    }),
  );

  it.effect("inject_billing_5xx degrades billing-worker and raises its error rate", () =>
    Effect.gen(function* () {
      const run = inDir(yield* tempDataDir);
      const before = service(yield* run(getClusterStateEffect), "billing-worker");
      const state = yield* run(applyChaosActionEffect({ action: "inject_billing_5xx" }));
      const billing = service(state, "billing-worker");

      expect(billing.status).not.toBe("healthy");
      expect(billing.errorRatePct).toBeGreaterThan(before.errorRatePct);
      expect(service(state, "search-index").status).toBe("healthy");
    }),
  );

  it.effect("emit_canary_healthy reports a healthy canary for the named service", () =>
    Effect.gen(function* () {
      const run = inDir(yield* tempDataDir);
      yield* run(applyChaosActionEffect({ action: "deploy_bad_checkout" }));
      yield* run(executeServiceRollbackEffect("checkout-api"));
      const state = yield* run(applyChaosActionEffect({ action: "emit_canary_healthy", serviceId: "checkout-api" }));

      expect(service(state, "checkout-api").status).toBe("healthy");
    }),
  );

  it.effect("emit_canary_healthy defaults to a service and keeps the cluster valid", () =>
    Effect.gen(function* () {
      const run = inDir(yield* tempDataDir);
      const state = yield* run(applyChaosActionEffect({ action: "emit_canary_healthy" }));
      expect(state.services).toHaveLength(SERVICE_IDS.length);
      expect(state.services.every((s) => s.status === "healthy")).toBe(true);
    }),
  );

  it.effect("reset_cluster restores the baseline after any chaos", () =>
    Effect.gen(function* () {
      const run = inDir(yield* tempDataDir);
      const baseline = snapshot(yield* run(getClusterStateEffect));
      yield* run(applyChaosActionEffect({ action: "deploy_bad_checkout" }));
      yield* run(applyChaosActionEffect({ action: "inject_billing_5xx" }));
      yield* run(shiftCanaryWeightEffect("auth-edge", 40));

      const state = yield* run(applyChaosActionEffect({ action: "reset_cluster" }));

      expect(snapshot(state)).toEqual(baseline);
      expect(state.remediationGate).toBe("locked");
      expect(state.activeIncidentId).toBeUndefined();
    }),
  );

  it.effect("persists every transition to the data directory", () =>
    Effect.gen(function* () {
      const dir = yield* tempDataDir;
      yield* inDir(dir)(applyChaosActionEffect({ action: "deploy_bad_checkout" }));

      // Re-read through the Promise facade: a separate runtime sees the same files.
      const reread = yield* Effect.promise(() => getClusterState(dir));
      expect(service(reread, "checkout-api").activeVersion).toBe("v2.14.3");
      expect((yield* Effect.promise(() => filesUnder(dir))).length).toBeGreaterThan(0);
    }),
  );
});

describe("rollback", () => {
  it.effect("rolls checkout-api back from v2.14.3 to the previous version by default", () =>
    Effect.gen(function* () {
      const run = inDir(yield* tempDataDir);
      const bad = service(yield* run(applyChaosActionEffect({ action: "deploy_bad_checkout" })), "checkout-api");

      const result = yield* run(executeServiceRollbackEffect("checkout-api"));

      expect(result.rolledBackFrom).toBe("v2.14.3");
      expect(result.rolledBackTo).toBe(bad.previousVersion);
      expect(service(result.state, "checkout-api").activeVersion).toBe(bad.previousVersion);
      expect(service(yield* run(getClusterStateEffect), "checkout-api").activeVersion).toBe(bad.previousVersion);
    }),
  );

  it.effect("honors an explicit target version", () =>
    Effect.gen(function* () {
      const run = inDir(yield* tempDataDir);
      yield* run(applyChaosActionEffect({ action: "deploy_bad_checkout" }));

      const result = yield* run(executeServiceRollbackEffect("checkout-api", "v2.13.0"));

      expect(result.rolledBackTo).toBe("v2.13.0");
      expect(service(result.state, "checkout-api").activeVersion).toBe("v2.13.0");
    }),
  );

  it.effect("leaves other services untouched", () =>
    Effect.gen(function* () {
      const run = inDir(yield* tempDataDir);
      const before = yield* run(applyChaosActionEffect({ action: "deploy_bad_checkout" }));
      const { state } = yield* run(executeServiceRollbackEffect("checkout-api"));

      for (const id of SERVICE_IDS.filter((s): s is ServiceId => s !== "checkout-api")) {
        expect(service(state, id).activeVersion).toBe(service(before, id).activeVersion);
      }
    }),
  );
});

describe("canary weight", () => {
  it.effect("shifts the canary weight and persists it", () =>
    Effect.gen(function* () {
      const run = inDir(yield* tempDataDir);
      const state = yield* run(shiftCanaryWeightEffect("checkout-api", 25));
      expect(service(state, "checkout-api").canaryWeightPct).toBe(25);
      expect(service(yield* run(getClusterStateEffect), "checkout-api").canaryWeightPct).toBe(25);

      const full = yield* run(shiftCanaryWeightEffect("checkout-api", 100));
      expect(service(full, "checkout-api").canaryWeightPct).toBe(100);
    }),
  );

  it.effect.each([-5, 150, Number.NaN])("never stores an out-of-range weight (%s)", (weight) =>
    Effect.gen(function* () {
      const dir = yield* tempDataDir;
      // The Promise facade rejects with the typed error itself, a real `Error`.
      const outcome = yield* Effect.promise(() =>
        shiftCanaryWeight("checkout-api", weight, dir).then(
          (state) => ({ state }) as const,
          (error: unknown) => ({ error }) as const,
        ),
      );
      if ("error" in outcome) {
        expect(outcome.error).toBeInstanceOf(Error);
        expect((outcome.error as { _tag?: string })._tag).toBe("InvalidCanaryWeightError");
        return;
      }
      const pct = service(outcome.state, "checkout-api").canaryWeightPct;
      expect(pct).toBeGreaterThanOrEqual(0);
      expect(pct).toBeLessThanOrEqual(100);
    }),
  );
});

describe("Promise facades", () => {
  it.effect("keep their original signatures for steps, channels and evals", () =>
    Effect.gen(function* () {
      const temp = yield* Effect.acquireRelease(
        Effect.promise(() => useTempDataDir()),
        (t) => Effect.promise(() => t.cleanup()),
      );
      const state = yield* Effect.promise(() => applyChaosAction({ action: "inject_billing_5xx" }, temp.dir));
      expect(service(state, "billing-worker").status).not.toBe("healthy");
      const reread = yield* inDir(temp.dir)(getClusterStateEffect);
      expect(service(reread, "billing-worker").status).toBe(service(state, "billing-worker").status);
    }),
  );
});
