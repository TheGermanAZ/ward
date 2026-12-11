/**
 * The war-room's pure frontend helpers: the json-render briefing builder, spec extraction from
 * Commander replies (Effect `Schema` decoded), and the eve → AI Elements tool-state mapping.
 */
import { describe, expect, it } from "@effect/vitest";
import { Result } from "effect";
import {
  buildIncidentBriefingSpec,
  clockOf,
  decodeGenUiSpecResult,
  extractJsonRenderSpecs,
  GEN_UI_COMPONENTS,
  type GenUiSpec,
  splitJsonRenderSegments,
  toJsonRenderSpec,
} from "../app/_lib/gen-ui";
import { isEveToolLive, mapEveToolState, type EveToolState } from "../components/ai-elements/tool-state";
import type { ClusterState, IncidentRecord, ServiceHealth, ServiceId, ServiceStatus } from "../lib/contracts";

function svc(id: ServiceId, status: ServiceStatus, overrides: Partial<ServiceHealth> = {}): ServiceHealth {
  return {
    id,
    name: id,
    status,
    activeVersion: "v1.0.0",
    previousVersion: "v1.0.0",
    canaryWeightPct: 0,
    errorRatePct: status === "critical" ? 12.5 : status === "degraded" ? 2.1 : 0.1,
    p99LatencyMs: status === "critical" ? 1800 : 180,
    rps: 400,
    errorSeries: [],
    p99Series: [],
    recentDeploys: [],
    recentLogs: [],
    ...overrides,
  };
}

function clusterWith(services: ServiceHealth[], extra: Partial<ClusterState> = {}): ClusterState {
  return {
    updatedAt: "2026-12-08T10:15:30.000Z",
    storageBackend: "local",
    services,
    remediationGate: "locked",
    subscriptions: [],
    ...extra,
  };
}

const INCIDENT: IncidentRecord = {
  incidentId: "INC-42",
  serviceId: "checkout-api",
  severity: "sev1",
  status: "open",
  title: "checkout-api 5xx spike after canary",
  suspectedVersion: "v2.4.0",
  blastRadiusSummary: "checkout-api and billing-worker failing payments.",
  diagnosedAt: "2026-12-08T10:14:00.000Z",
};

const BROKEN = clusterWith(
  [
    svc("search-index", "healthy"),
    svc("checkout-api", "critical", { activeVersion: "v2.4.0", previousVersion: "v2.3.9", canaryWeightPct: 25 }),
    svc("billing-worker", "degraded"),
    svc("auth-edge", "healthy"),
  ],
  { activeIncidentId: "INC-42", codeModeLastStats: { bytesInVm: 482_113, bytesReturnedToModel: 2_048, servicesCorrelated: 4 } },
);

/** Every element reachable from the root, in depth-first order. */
function walk(spec: GenUiSpec): GenUiSpec["elements"][string][] {
  const out: GenUiSpec["elements"][string][] = [];
  const visit = (key: string) => {
    const element = spec.elements[key]!;
    out.push(element);
    for (const child of element.children ?? []) visit(child);
  };
  visit(spec.root);
  return out;
}

const ofType = (spec: GenUiSpec, type: string) => walk(spec).filter((element) => element.type === type);

describe("buildIncidentBriefingSpec", () => {
  it("leads with the active incident and sizes the blast radius from the fleet", () => {
    const spec = buildIncidentBriefingSpec(BROKEN, [INCIDENT], { timeZone: "UTC" });

    expect(spec.root).toBe("briefing");
    expect(spec.elements.briefing).toMatchObject({ type: "Card", props: { title: "Incident & Blast-Radius Briefing" } });

    const [alert] = ofType(spec, "Alert");
    expect(alert?.props).toMatchObject({ title: "SEV1 · checkout-api 5xx spike after canary", type: "error" });
    expect(String(alert?.props.message)).toContain("Suspected version v2.4.0");

    const [blast, canary] = ofType(spec, "Progress");
    expect(blast?.props).toMatchObject({ value: 50, label: "Blast radius: 2 of 4 services impacted" });
    expect(canary?.props).toMatchObject({ value: 25, label: "checkout-api canary v2.4.0 at 25% over v2.3.9" });

    const [table] = ofType(spec, "Table");
    const rows = table?.props.rows as string[][];
    // Most impacted first: critical, then degraded, then healthy by id.
    expect(rows.map((row) => row[0])).toEqual(["checkout-api", "billing-worker", "auth-edge", "search-index"]);
    expect(rows[0]).toEqual(["checkout-api", "critical", "12.50", "1800 ms", "v2.4.0 @ 25%"]);
    expect(table?.props.caption).toBe("Snapshot 10:15:30");

    const [accordion] = ofType(spec, "Accordion");
    expect(accordion?.props.items).toEqual([
      expect.objectContaining({ title: "INC-42 · checkout-api · sev1 · open" }),
    ]);

    const texts = ofType(spec, "Text").map((element) => String(element.props.text));
    expect(texts[0]).toContain("approve a rollback to v2.3.9");
    expect(texts[1]).toContain("482,113 B scanned");
  });

  it("writes clock times in the viewer's zone, like the rest of the war room, with no UTC suffix", () => {
    const spec = buildIncidentBriefingSpec(BROKEN, [INCIDENT], { timeZone: "America/New_York" });
    expect(ofType(spec, "Table")[0]?.props.caption).toBe("Snapshot 05:15:30");
    expect(String(spec.elements.briefing?.props.description)).toContain("· 05:15:30 ·");
    expect(String((ofType(spec, "Accordion")[0]?.props.items as { content: string }[])[0]?.content)).toContain("Diagnosed 05:14:00.");
    expect(JSON.stringify(spec)).not.toContain("UTC");
    expect(clockOf("2026-12-08T10:15:30.000Z", "Asia/Tokyo")).toBe("19:15:30");
    expect(clockOf("not a date")).toBe("not a date");
  });

  it("labels a release as a canary only while it splits traffic", () => {
    const fleet = clusterWith([
      svc("checkout-api", "healthy", { activeVersion: "v2.14.2", previousVersion: "v2.14.3", canaryWeightPct: 100 }),
      svc("auth-edge", "healthy", { activeVersion: "v5.3.0", previousVersion: "v5.2.9", canaryWeightPct: 0 }),
      svc("billing-worker", "critical", { activeVersion: "v1.9.4", previousVersion: "v1.9.3", canaryWeightPct: 100 }),
    ]);
    const spec = buildIncidentBriefingSpec(fleet, []);
    const rows = ofType(spec, "Table")[0]?.props.rows as string[][];
    // A rollback leaves previousVersion pointing at the bad build; that is not a canary at 100%.
    expect(rows.find((row) => row[0] === "checkout-api")?.[4]).toBe("v2.14.2");
    expect(rows.find((row) => row[0] === "auth-edge")?.[4]).toBe("v5.3.0 drained, v5.2.9 serving");
    // A critical service with no canary gets a triage, not a rollback "back" to its previous version.
    const texts = ofType(spec, "Text").map((element) => String(element.props.text));
    expect(texts[0]).toBe("Ask the Commander to triage the unhealthy services in Code Mode.");
    expect(ofType(spec, "Progress")).toHaveLength(1);
  });

  it("is pure: the same inputs give the same spec", () => {
    expect(buildIncidentBriefingSpec(BROKEN, [INCIDENT])).toEqual(buildIncidentBriefingSpec(BROKEN, [INCIDENT]));
  });

  it("reports all clear on a healthy fleet with no incidents", () => {
    const healthy = clusterWith([svc("checkout-api", "healthy"), svc("auth-edge", "healthy")]);
    const spec = buildIncidentBriefingSpec(healthy, [{ ...INCIDENT, status: "resolved" }]);
    expect(ofType(spec, "Alert")[0]?.props).toMatchObject({ title: "All clear", type: "success" });
    expect(ofType(spec, "Progress")).toHaveLength(1);
    expect(ofType(spec, "Progress")[0]?.props.value).toBe(0);
    expect(ofType(spec, "Accordion")).toHaveLength(0);
  });

  it("still renders before the first snapshot arrives", () => {
    const spec = buildIncidentBriefingSpec(undefined, []);
    expect(ofType(spec, "Alert")[0]?.props).toMatchObject({ title: "Waiting for telemetry" });
    expect(ofType(spec, "Table")).toHaveLength(0);
  });

  it("only uses catalog components, and every element is reachable from the root", () => {
    const spec = buildIncidentBriefingSpec(BROKEN, [INCIDENT]);
    for (const element of Object.values(spec.elements)) {
      expect(GEN_UI_COMPONENTS).toContain(element.type);
    }
    expect(walk(spec)).toHaveLength(Object.keys(spec.elements).length);
    // The renderer copy keeps the tree intact.
    expect(toJsonRenderSpec(spec)).toEqual(JSON.parse(JSON.stringify(spec)));
  });
});

describe("extractJsonRenderSpecs", () => {
  const card = {
    root: "card",
    elements: {
      card: { type: "Card", props: { title: "Rollback plan", description: null }, children: ["note"] },
      note: { type: "Text", props: { text: "Roll checkout-api back to v2.3.9.", variant: "muted" } },
    },
  };

  it("decodes fenced specs and keeps the surrounding Markdown in order", () => {
    const reply = [
      "Root cause is **checkout-api v2.4.0**.",
      "",
      "```json-render",
      JSON.stringify(card, null, 2),
      "```",
      "",
      "Approve below.",
    ].join("\n");

    const specs = extractJsonRenderSpecs(reply);
    expect(specs).toHaveLength(1);
    expect(specs[0]?.elements.card?.children).toEqual(["note"]);

    const kinds = splitJsonRenderSegments(reply).map((segment) => segment.kind);
    expect(kinds).toEqual(["markdown", "spec", "markdown"]);
  });

  it("rejects fences that break the catalog or the tree", () => {
    const unknownComponent = { root: "a", elements: { a: { type: "Iframe", props: {} } } };
    const badProps = { root: "a", elements: { a: { type: "Progress", props: { value: "high" } } } };
    const danglingChild = { root: "a", elements: { a: { type: "Stack", props: {}, children: ["ghost"] } } };
    const cycle = {
      root: "a",
      elements: { a: { type: "Stack", props: {}, children: ["b"] }, b: { type: "Stack", props: {}, children: ["a"] } },
    };
    const fence = (value: unknown) => `\`\`\`json-render\n${typeof value === "string" ? value : JSON.stringify(value)}\n\`\`\``;
    const reply = [unknownComponent, badProps, danglingChild, cycle, "{not json"].map(fence).join("\n\n");

    expect(extractJsonRenderSpecs(reply)).toEqual([]);
    const segments = splitJsonRenderSegments(reply);
    expect(segments.map((segment) => segment.kind)).toEqual(Array(5).fill("invalid-spec"));
    const errors = segments.map((segment) => (segment.kind === "invalid-spec" ? segment.error : ""));
    expect(errors[2]).toContain('missing child "ghost"');
    expect(errors[3]).toContain("cycle");
  });

  it("leaves plain Markdown, other code fences and an unclosed (streaming) fence alone", () => {
    expect(extractJsonRenderSpecs("```json\n{}\n```")).toEqual([]);
    const streaming = "Briefing:\n\n```json-render\n{\"root\": \"card\", \"elem";
    expect(splitJsonRenderSegments(streaming)).toEqual([{ kind: "markdown", text: streaming }]);
    expect(splitJsonRenderSegments("")).toEqual([{ kind: "markdown", text: "" }]);
  });

  it("decodes through the same Effect schema the briefing builder uses", () => {
    expect(Result.isSuccess(decodeGenUiSpecResult(card))).toBe(true);
    expect(Result.isFailure(decodeGenUiSpecResult({ root: "missing", elements: {} }))).toBe(true);
  });
});

describe("mapEveToolState", () => {
  it("maps every eve call state onto an AI Elements ToolUIPart state", () => {
    const expected: Record<EveToolState, string> = {
      streaming: "input-streaming",
      requested: "input-available",
      running: "input-available",
      approval: "approval-requested",
      blocked: "approval-requested",
      completed: "output-available",
      failed: "output-error",
      rejected: "output-denied",
      cancelled: "output-denied",
    };
    for (const [state, aiState] of Object.entries(expected) as Array<[EveToolState, string]>) {
      expect(mapEveToolState(state)).toBe(aiState);
    }
  });

  it("marks only in-flight states as live", () => {
    expect((["streaming", "requested", "running"] as const).every(isEveToolLive)).toBe(true);
    expect(
      (["approval", "blocked", "completed", "failed", "rejected", "cancelled"] as const).some(isEveToolLive),
    ).toBe(false);
  });
});
