import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyChaosAction,
  executeServiceRollback,
  getClusterState,
  shiftCanaryWeight,
} from "../agent/lib/chaos-cluster";
import type { ClusterState, ServiceId } from "../lib/contracts";
import { filesUnder, service, SERVICE_IDS, useTempDataDir } from "./helpers";

let dir: string;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  ({ dir, cleanup } = await useTempDataDir());
});

afterEach(async () => {
  await cleanup();
});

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
  it("seeds four healthy services with a locked remediation gate on local storage", async () => {
    const state = await getClusterState(dir);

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
  });

  it("is isolated per data directory", async () => {
    await applyChaosAction({ action: "deploy_bad_checkout" }, dir);
    const other = await useTempDataDir();
    try {
      const fresh = await getClusterState(other.dir);
      expect(service(fresh, "checkout-api").status).toBe("healthy");
    } finally {
      await other.cleanup();
    }
  });
});

describe("chaos actions", () => {
  it("deploy_bad_checkout ships checkout-api v2.14.3 and degrades it", async () => {
    const before = service(await getClusterState(dir), "checkout-api");
    const state = await applyChaosAction({ action: "deploy_bad_checkout" }, dir);
    const checkout = service(state, "checkout-api");

    expect(checkout.status).not.toBe("healthy");
    expect(checkout.activeVersion).toBe("v2.14.3");
    expect(checkout.previousVersion).toBe(before.activeVersion);
    expect(checkout.errorRatePct).toBeGreaterThan(before.errorRatePct);
    expect(checkout.recentDeploys[0]?.version).toBe("v2.14.3");
    expect(checkout.recentLogs.some((l) => l.level === "error")).toBe(true);
    // A bad deploy alone is not a diagnosis: remediation stays locked.
    expect(state.remediationGate).toBe("locked");
  });

  it("inject_billing_5xx degrades billing-worker and raises its error rate", async () => {
    const before = service(await getClusterState(dir), "billing-worker");
    const state = await applyChaosAction({ action: "inject_billing_5xx" }, dir);
    const billing = service(state, "billing-worker");

    expect(billing.status).not.toBe("healthy");
    expect(billing.errorRatePct).toBeGreaterThan(before.errorRatePct);
    expect(service(state, "search-index").status).toBe("healthy");
  });

  it("emit_canary_healthy reports a healthy canary for the named service", async () => {
    await applyChaosAction({ action: "deploy_bad_checkout" }, dir);
    await executeServiceRollback("checkout-api", undefined, dir);
    const state = await applyChaosAction({ action: "emit_canary_healthy", serviceId: "checkout-api" }, dir);

    expect(service(state, "checkout-api").status).toBe("healthy");
  });

  it("emit_canary_healthy defaults to a service and keeps the cluster valid", async () => {
    const state = await applyChaosAction({ action: "emit_canary_healthy" }, dir);
    expect(state.services).toHaveLength(SERVICE_IDS.length);
    expect(state.services.every((s) => s.status === "healthy")).toBe(true);
  });

  it("reset_cluster restores the baseline after any chaos", async () => {
    const baseline = snapshot(await getClusterState(dir));
    await applyChaosAction({ action: "deploy_bad_checkout" }, dir);
    await applyChaosAction({ action: "inject_billing_5xx" }, dir);
    await shiftCanaryWeight("auth-edge", 40, dir);

    const state = await applyChaosAction({ action: "reset_cluster" }, dir);

    expect(snapshot(state)).toEqual(baseline);
    expect(state.remediationGate).toBe("locked");
    expect(state.activeIncidentId).toBeUndefined();
  });

  it("persists every transition to the data directory", async () => {
    await applyChaosAction({ action: "deploy_bad_checkout" }, dir);

    const reread = await getClusterState(dir);
    expect(service(reread, "checkout-api").activeVersion).toBe("v2.14.3");
    expect((await filesUnder(dir)).length).toBeGreaterThan(0);
  });
});

describe("rollback", () => {
  it("rolls checkout-api back from v2.14.3 to the previous version by default", async () => {
    const bad = service(await applyChaosAction({ action: "deploy_bad_checkout" }, dir), "checkout-api");

    const result = await executeServiceRollback("checkout-api", undefined, dir);

    expect(result.rolledBackFrom).toBe("v2.14.3");
    expect(result.rolledBackTo).toBe(bad.previousVersion);
    expect(service(result.state, "checkout-api").activeVersion).toBe(bad.previousVersion);
    expect(service(await getClusterState(dir), "checkout-api").activeVersion).toBe(bad.previousVersion);
  });

  it("honors an explicit target version", async () => {
    await applyChaosAction({ action: "deploy_bad_checkout" }, dir);

    const result = await executeServiceRollback("checkout-api", "v2.13.0", dir);

    expect(result.rolledBackTo).toBe("v2.13.0");
    expect(service(result.state, "checkout-api").activeVersion).toBe("v2.13.0");
  });

  it("leaves other services untouched", async () => {
    const before = await applyChaosAction({ action: "deploy_bad_checkout" }, dir);
    const { state } = await executeServiceRollback("checkout-api", undefined, dir);

    for (const id of SERVICE_IDS.filter((s): s is ServiceId => s !== "checkout-api")) {
      expect(service(state, id).activeVersion).toBe(service(before, id).activeVersion);
    }
  });
});

describe("canary weight", () => {
  it("shifts the canary weight and persists it", async () => {
    const state = await shiftCanaryWeight("checkout-api", 25, dir);
    expect(service(state, "checkout-api").canaryWeightPct).toBe(25);
    expect(service(await getClusterState(dir), "checkout-api").canaryWeightPct).toBe(25);

    const full = await shiftCanaryWeight("checkout-api", 100, dir);
    expect(service(full, "checkout-api").canaryWeightPct).toBe(100);
  });

  it.each([-5, 150, Number.NaN])("never stores an out-of-range weight (%s)", async (weight) => {
    const outcome = await shiftCanaryWeight("checkout-api", weight, dir).then(
      (state) => ({ state }),
      (error: unknown) => ({ error }),
    );
    if ("error" in outcome) {
      expect(outcome.error).toBeInstanceOf(Error);
      return;
    }
    const pct = service(outcome.state, "checkout-api").canaryWeightPct;
    expect(pct).toBeGreaterThanOrEqual(0);
    expect(pct).toBeLessThanOrEqual(100);
  });
});
