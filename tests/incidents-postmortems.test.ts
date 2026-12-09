import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  applyChaosActionEffect,
  executeServiceRollbackEffect,
  listIncidents,
  listIncidentsEffect,
  listPostmortems,
  listPostmortemsEffect,
  recordIncident,
  recordIncidentEffect,
  savePostmortem,
  savePostmortemEffect,
} from "../agent/lib/chaos-cluster";
import type { IncidentRecord, PostmortemRecord } from "../lib/contracts";
import { inDir, tempDataDir } from "./helpers";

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
  it.effect("records an incident and lists it back", () =>
    Effect.gen(function* () {
      const dir = yield* tempDataDir;
      const saved = yield* Effect.promise(() => recordIncident(incident(), dir));
      expect(saved.incidentId).toBe("inc-test-0001");

      const all = yield* Effect.promise(() => listIncidents(dir));
      expect(all.find((i) => i.incidentId === "inc-test-0001")).toMatchObject(incident());
    }),
  );

  it.effect("only seeds incidents that are flagged as samples", () =>
    Effect.gen(function* () {
      const seeded = yield* inDir(yield* tempDataDir)(listIncidentsEffect);
      expect(seeded.length).toBeGreaterThan(0);
      for (const i of seeded) {
        expect(i.isSample).toBe(true);
        expect(i.status).toBe("resolved");
      }
    }),
  );

  it.effect("updates an incident in place when the same id is recorded again", () =>
    Effect.gen(function* () {
      const run = inDir(yield* tempDataDir);
      yield* run(recordIncidentEffect(incident()));
      yield* run(recordIncidentEffect(incident({ status: "resolved", resolvedAt: "2026-12-08T18:06:00.000Z" })));

      const matches = (yield* run(listIncidentsEffect)).filter((i) => i.incidentId === "inc-test-0001");
      expect(matches).toHaveLength(1);
      expect(matches[0]?.status).toBe("resolved");
    }),
  );
});

describe("postmortems", () => {
  it.effect("persists a postmortem and lists it back unchanged", () =>
    Effect.gen(function* () {
      const dir = yield* tempDataDir;
      const pm = postmortem();
      yield* Effect.promise(() => savePostmortem(pm, dir));

      const all = yield* Effect.promise(() => listPostmortems(dir));
      expect(all.find((p) => p.postmortemId === pm.postmortemId)).toEqual(pm);
    }),
  );

  it.effect("keeps postmortems in their own data directory", () =>
    Effect.gen(function* () {
      const dir = yield* tempDataDir;
      const other = yield* tempDataDir;
      yield* inDir(dir)(savePostmortemEffect(postmortem()));
      const elsewhere = yield* inDir(other)(listPostmortemsEffect);
      expect(elsewhere.some((p) => p.postmortemId === "pm-test-0001")).toBe(false);
    }),
  );

  it.effect("captures a full bad-deploy -> rollback -> postmortem cycle", () =>
    Effect.gen(function* () {
      const run = inDir(yield* tempDataDir);
      yield* run(applyChaosActionEffect({ action: "deploy_bad_checkout" }));
      yield* run(recordIncidentEffect(incident()));
      const { rolledBackFrom, rolledBackTo } = yield* run(executeServiceRollbackEffect("checkout-api"));

      yield* run(
        savePostmortemEffect(
          postmortem({
            postmortemId: "pm-cycle",
            rolledBackFrom,
            rolledBackTo,
            markdown: `# checkout-api\n\nRolled back ${rolledBackFrom} -> ${rolledBackTo}.`,
          }),
        ),
      );

      const saved = (yield* run(listPostmortemsEffect)).find((p) => p.postmortemId === "pm-cycle");
      expect(saved?.rolledBackFrom).toBe("v2.14.3");
      expect(saved?.rolledBackTo).toBe(rolledBackTo);
      expect(saved?.markdown).toContain(rolledBackTo);
    }),
  );
});
