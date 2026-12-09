import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyChaosAction,
  executeServiceRollback,
  listIncidents,
  listPostmortems,
  recordIncident,
  savePostmortem,
} from "../agent/lib/chaos-cluster";
import type { IncidentRecord, PostmortemRecord } from "../lib/contracts";
import { useTempDataDir } from "./helpers";

let dir: string;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  ({ dir, cleanup } = await useTempDataDir());
});

afterEach(async () => {
  await cleanup();
});

function incident(overrides: Partial<IncidentRecord> = {}): IncidentRecord {
  return {
    incidentId: "inc-test-0001",
    serviceId: "checkout-api",
    severity: "sev1",
    status: "open",
    title: "checkout-api 5xx after v2.14.3",
    suspectedVersion: "v2.14.3",
    blastRadiusSummary: "checkout-api returns 5xx; auth-edge latency elevated",
    diagnosedAt: "2026-12-08T18:00:00.000Z",
    sessionId: "sess-test",
    ...overrides,
  };
}

function postmortem(overrides: Partial<PostmortemRecord> = {}): PostmortemRecord {
  return {
    postmortemId: "pm-test-0001",
    incidentId: "inc-test-0001",
    serviceId: "checkout-api",
    title: "checkout-api connection-pool leak",
    rootCause: "v2.14.3 leaks pooled DB connections; retries amplify load.",
    mitigationSteps: ["Approved rollback", "Rolled back to v2.14.2", "Canary verified healthy"],
    rolledBackFrom: "v2.14.3",
    rolledBackTo: "v2.14.2",
    createdAt: "2026-12-08T18:05:00.000Z",
    markdown: "# checkout-api connection-pool leak\n\nRolled back v2.14.3 -> v2.14.2.",
    storageBackend: "local",
    ...overrides,
  };
}

describe("incidents", () => {
  it("records an incident and lists it back", async () => {
    const saved = await recordIncident(incident(), dir);
    expect(saved.incidentId).toBe("inc-test-0001");

    const all = await listIncidents(dir);
    expect(all.find((i) => i.incidentId === "inc-test-0001")).toMatchObject(incident());
  });

  it("only seeds incidents that are flagged as samples", async () => {
    const seeded = await listIncidents(dir);
    for (const i of seeded) {
      expect(i.isSample).toBe(true);
      expect(i.status).toBe("resolved");
    }
  });

  it("updates an incident in place when the same id is recorded again", async () => {
    await recordIncident(incident(), dir);
    await recordIncident(incident({ status: "resolved", resolvedAt: "2026-12-08T18:06:00.000Z" }), dir);

    const matches = (await listIncidents(dir)).filter((i) => i.incidentId === "inc-test-0001");
    expect(matches).toHaveLength(1);
    expect(matches[0]?.status).toBe("resolved");
  });
});

describe("postmortems", () => {
  it("persists a postmortem and lists it back unchanged", async () => {
    const pm = postmortem();
    await savePostmortem(pm, dir);

    const all = await listPostmortems(dir);
    expect(all.find((p) => p.postmortemId === pm.postmortemId)).toEqual(pm);
  });

  it("keeps postmortems in their own data directory", async () => {
    await savePostmortem(postmortem(), dir);
    const other = await useTempDataDir();
    try {
      const elsewhere = await listPostmortems(other.dir);
      expect(elsewhere.some((p) => p.postmortemId === "pm-test-0001")).toBe(false);
    } finally {
      await other.cleanup();
    }
  });

  it("captures a full bad-deploy -> rollback -> postmortem cycle", async () => {
    await applyChaosAction({ action: "deploy_bad_checkout" }, dir);
    await recordIncident(incident(), dir);
    const { rolledBackFrom, rolledBackTo } = await executeServiceRollback("checkout-api", undefined, dir);

    await savePostmortem(
      postmortem({
        postmortemId: "pm-cycle",
        rolledBackFrom,
        rolledBackTo,
        markdown: `# checkout-api\n\nRolled back ${rolledBackFrom} -> ${rolledBackTo}.`,
      }),
      dir,
    );

    const saved = (await listPostmortems(dir)).find((p) => p.postmortemId === "pm-cycle");
    expect(saved?.rolledBackFrom).toBe("v2.14.3");
    expect(saved?.rolledBackTo).toBe(rolledBackTo);
    expect(saved?.markdown).toContain(rolledBackTo);
  });
});
