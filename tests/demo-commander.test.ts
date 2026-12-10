/**
 * The offline demo Commander (`WARD_MOCK_MODEL=1`): intent routing, the scripted investigate →
 * diagnose → rollback pipeline, and the postmortem-writer stand-in. Each test drives the responder
 * step by step, feeding back the tool results eve would, so a broken script fails here instead of
 * as a dead end in the browser.
 */
import { describe, expect, it } from "@effect/vitest";
import { Result } from "effect";
import type { MockModelRequest, MockModelResponse, MockModelTool, MockModelToolResult } from "eve/evals";
import {
  type CorrelatedService,
  classifyDemoIntent,
  demoBriefingSpec,
  demoCorrelationProgram,
  explicitTarget,
  readClientContext,
  respondAsDemoCommander,
  respondAsPostmortemWriter,
  turnResults,
} from "../agent/lib/demo-commander";
import { wardAnthropicModelId, wardModelMode } from "../agent/lib/model-mode";
import { summarizeNestedCalls } from "../app/_components/util";
import { postmortemHeadline, recoveryTarget, summarizeRecords } from "../app/_components/fleet-model";
import { decodeGenUiSpecResult } from "../app/_lib/gen-ui";
import type { ClusterState, IncidentRecord, PostmortemRecord, ServiceHealth, ServiceId } from "../lib/contracts";

const tool = (name: string): MockModelTool => ({ name, inputSchema: { type: "object", properties: {} } });
const BASE = ["workflow", "list_services", "get_service_logs", "get_deploy_diff", "get_recent_deploys", "confirm_incident"].map(tool);
const GATED = [...BASE, tool("canary_rollback"), tool("shift_canary_traffic")];

/** One model call: client context, the operator's message, then this turn's tool results. */
function request(message: string, tools: readonly MockModelTool[], results: readonly MockModelToolResult[] = [], context: object = {}): MockModelRequest {
  return {
    messages: [
      { role: "user", text: `Client context:\n${JSON.stringify(context)}` },
      { role: "user", text: message },
      ...results.map(() => ({ role: "tool" as const, text: "" })),
    ],
    userMessages: [message],
    lastUserMessage: message,
    userMessageCount: 1,
    tools,
    toolResults: results,
  };
}

const row = (id: ServiceId, overrides: Partial<CorrelatedService> = {}): CorrelatedService => ({
  id,
  status: "healthy",
  errorRatePct: 0.1,
  p99LatencyMs: 180,
  activeVersion: "v1.0.0",
  previousVersion: "v1.0.0",
  canaryWeightPct: 0,
  latestDeploy: { version: "v1.0.0", summary: "steady", minutesAgo: 9000 },
  deployCorrelated: false,
  errorLines: 0,
  topError: null,
  ...overrides,
});

const BAD_CHECKOUT = [
  row("checkout-api", {
    status: "critical",
    errorRatePct: 23.4,
    p99LatencyMs: 2400,
    activeVersion: "v2.14.3",
    previousVersion: "v2.14.2",
    canaryWeightPct: 25,
    latestDeploy: { version: "v2.14.3", summary: "retry tuning", minutesAgo: 3 },
    deployCorrelated: true,
    errorLines: 12,
    topError: { message: "connection pool exhausted", traceId: "t-1" },
  }),
  row("auth-edge"),
  row("billing-worker"),
  row("search-index"),
];

const BILLING_UPSTREAM = [
  row("billing-worker", {
    status: "critical",
    errorRatePct: 14,
    p99LatencyMs: 900,
    errorLines: 8,
    topError: { message: "payment processor returned 503 upstream", traceId: "t-2" },
  }),
  row("checkout-api"),
  row("auth-edge"),
  row("search-index"),
];

const ok = (name: string, output: unknown): MockModelToolResult => ({ id: `${name}-1`, name, output, isError: false });

/** Run one turn to completion, answering each tool call from `answers`; returns the calls and the final response. */
function runTurn(message: string, tools: readonly MockModelTool[], answers: Record<string, unknown>, context: object = {}) {
  const results: MockModelToolResult[] = [];
  const calls: string[] = [];
  let res: MockModelResponse = {};
  for (let step = 0; step < 10; step++) {
    res = respondAsDemoCommander(request(message, tools, results, context));
    const next = res.toolCalls?.[0];
    if (!next) return { calls, res };
    calls.push(next.name);
    if (!(next.name in answers)) return { calls, res };
    results.push(ok(next.name, answers[next.name]));
  }
  throw new Error("the demo Commander did not finish within 10 steps");
}

describe("demo Commander intents", () => {
  it("routes triage prompts to investigate even when they mention a rollback", () => {
    expect(classifyDemoIntent("Triage checkout-api and roll back if needed")).toBe("investigate");
    expect(classifyDemoIntent("Investigate the cluster")).toBe("investigate");
    expect(classifyDemoIntent("roll back checkout-api")).toBe("rollback");
    expect(classifyDemoIntent("drain the canary")).toBe("drain");
    expect(classifyDemoIntent("Render a json-render briefing card")).toBe("briefing");
    expect(classifyDemoIntent("Draft the postmortem for the last resolved incident")).toBe("postmortem");
    expect(classifyDemoIntent("Summarize the current blast radius across all 4 services.")).toBe("status");
    expect(classifyDemoIntent("hello")).toBe("help");
    expect(classifyDemoIntent("what's the weather like")).toBe("chat");
  });

  it("finds the one service a message is about", () => {
    expect(explicitTarget("Triage billing-worker now")).toBe("billing-worker");
    expect(explicitTarget("show the logs on auth-edge")).toBe("auth-edge");
    expect(explicitTarget("compare checkout-api and auth-edge")).toBeUndefined();
    expect(explicitTarget("what is going on")).toBeUndefined();
  });

  it("reads the client context and only this turn's tool results", () => {
    const req = request("hi", BASE, [ok("workflow", {})], { serviceId: "auth-edge" });
    expect(readClientContext(req).serviceId).toBe("auth-edge");
    expect(turnResults(req).map((r) => r.name)).toEqual(["workflow"]);
    // A result from an earlier turn (before the operator's message) is not this turn's.
    const earlier: MockModelRequest = { ...req, messages: req.messages.slice(0, 2), toolResults: [ok("workflow", {})] };
    expect(turnResults(earlier)).toEqual([]);
  });

  it("answers small talk with help instead of dead-ending", () => {
    const res = respondAsDemoCommander(request("tell me a joke", BASE));
    expect(res.toolCalls).toBeUndefined();
    expect(res.text).toContain("offline demo script");
  });
});

describe("demo Commander pipeline", () => {
  it("investigates a bad deploy in Code Mode, records a sev1 and asks to roll back", () => {
    const { calls, res } = runTurn("Investigate the cluster", GATED, {
      workflow: { result: { ranking: BAD_CHECKOUT } },
      get_service_logs: { logs: [] },
      get_deploy_diff: { diff: "+ maxRetries: 8\n+ pool: 4", summary: "retry tuning", commitSha: "abc1234def" },
      confirm_incident: { incidentId: "INC-1", serviceId: "checkout-api", severity: "sev1" },
    });
    expect(calls).toEqual(["workflow", "get_service_logs", "get_deploy_diff", "confirm_incident", "canary_rollback"]);
    expect(res.toolCalls?.[0]?.input).toMatchObject({ incidentId: "INC-1", serviceId: "checkout-api", targetVersion: "v2.14.2" });
    expect(res.text).toContain("The approval prompt is open");
  });

  it("explains a cancelled rollback once the operator rejects it", () => {
    const { res } = runTurn("Investigate the cluster", GATED, {
      workflow: { result: { ranking: BAD_CHECKOUT } },
      get_service_logs: { logs: [] },
      get_deploy_diff: { diff: "", summary: "retry tuning", commitSha: "abc1234" },
      confirm_incident: { incidentId: "INC-1", serviceId: "checkout-api", severity: "sev1" },
      canary_rollback: { outcome: "cancelled", serviceId: "checkout-api", incidentId: "INC-1" },
    });
    expect(res.text).toContain("Rollback cancelled. Nothing changed");
  });

  it("records an upstream failure as sev2 and never rolls it back", () => {
    const { calls, res } = runTurn("Triage billing-worker", GATED, {
      workflow: { result: { ranking: BILLING_UPSTREAM } },
      get_service_logs: { logs: [] },
      confirm_incident: { incidentId: "INC-2", serviceId: "billing-worker", severity: "sev2" },
    });
    expect(calls).toEqual(["workflow", "get_service_logs", "confirm_incident"]);
    expect(res.text).toContain("upstream dependency failure, not a deploy");
    expect(res.text).toContain("I will not roll back");
  });

  it("reports a healthy fleet without inventing findings", () => {
    const { res } = runTurn("Investigate the cluster", BASE, { workflow: { result: { ranking: BAD_CHECKOUT.map((r) => row(r.id)) } } });
    expect(res.text).toContain("All 4 services are within SLO");
  });

  it("ships a correlation program that parses as an async function body", () => {
    expect(() => new Function("tools", `return (async () => { ${demoCorrelationProgram()} })`)).not.toThrow();
  });
});

describe("demo Commander outputs", () => {
  it("writes a briefing spec that decodes against ward's json-render catalog", () => {
    const services = BAD_CHECKOUT.map(({ id, status, errorRatePct, p99LatencyMs, activeVersion, previousVersion, canaryWeightPct }) => ({
      id,
      status,
      errorRatePct,
      p99LatencyMs,
      activeVersion,
      previousVersion,
      canaryWeightPct,
    }));
    const spec = demoBriefingSpec(services, []);
    expect(Result.isSuccess(decodeGenUiSpecResult(spec))).toBe(true);
  });

  it("returns the postmortem narrative through eve__reply", () => {
    const payload = {
      incident: { incidentId: "INC-1", serviceId: "checkout-api", severity: "sev1" },
      rootCause: "retry tuning exhausted the pool",
      rollback: { rolledBackFrom: "v2.14.3", rolledBackTo: "v2.14.2" },
      health: { healthy: true, errorRatePct: 0.2, p99LatencyMs: 190 },
    };
    const req = request(`You are a subagent.\n\nCaller message:\n${JSON.stringify(payload)}`, [tool("eve__reply")]);
    const res = respondAsPostmortemWriter(req);
    const narrative = (res.toolCalls?.[0]?.input as { narrative: string }).narrative;
    expect(res.toolCalls?.[0]?.name).toBe("eve__reply");
    expect(narrative).toContain("rolled back v2.14.3 → v2.14.2");
    expect(narrative).toContain("retry tuning exhausted the pool.");
  });

  it("picks the model mode: eval beats demo beats the gateway beats a bare Anthropic key", () => {
    const key = "sk-ant-test";
    expect(wardModelMode({ EVE_EVALUATION: "1", WARD_MOCK_MODEL: "1", ANTHROPIC_API_KEY: key })).toBe("eval");
    expect(wardModelMode({ WARD_MOCK_MODEL: "1", ANTHROPIC_API_KEY: key })).toBe("demo");
    expect(wardModelMode({ WARD_MOCK_MODEL: "0" })).toBe("gateway");
    expect(wardModelMode({})).toBe("gateway");
    expect(wardModelMode({ AI_GATEWAY_API_KEY: "gw", ANTHROPIC_API_KEY: key })).toBe("gateway");
    expect(wardModelMode({ VERCEL_OIDC_TOKEN: "oidc", ANTHROPIC_API_KEY: key })).toBe("gateway");
    expect(wardModelMode({ AI_GATEWAY_API_KEY: " ", ANTHROPIC_API_KEY: key })).toBe("anthropic");
    expect(wardModelMode({ ANTHROPIC_API_KEY: "" })).toBe("gateway");
  });

  it("calls Opus for the Commander and Sonnet for subagents on a direct Anthropic key, unless overridden", () => {
    expect(wardAnthropicModelId("commander", {})).toBe("claude-opus-5-5");
    expect(wardAnthropicModelId("subagent", {})).toBe("claude-sonnet-5-5");
    const env = { WARD_ANTHROPIC_COMMANDER_MODEL: " claude-sonnet-5-5 ", WARD_ANTHROPIC_SUBAGENT_MODEL: "claude-haiku-5" };
    expect(wardAnthropicModelId("commander", env)).toBe("claude-sonnet-5-5");
    expect(wardAnthropicModelId("subagent", env)).toBe("claude-haiku-5");
  });
});

describe("war-room helpers the demo relies on", () => {
  const svc = (id: ServiceId, status: ServiceHealth["status"], errorRatePct: number): ServiceHealth =>
    ({ id, name: id, status, activeVersion: "v1", previousVersion: "v1", canaryWeightPct: 0, errorRatePct, p99LatencyMs: 100, rps: 1 }) as ServiceHealth;
  const cluster = (services: ServiceHealth[], activeIncidentId?: string) => ({ services, activeIncidentId }) as unknown as ClusterState;
  const incident = (overrides: Partial<IncidentRecord>) =>
    ({
      incidentId: "INC-1",
      serviceId: "billing-worker",
      severity: "sev2",
      status: "investigating",
      title: "t",
      blastRadiusSummary: "b",
      diagnosedAt: "2026-12-10T10:00:00.000Z",
      ...overrides,
    }) as IncidentRecord;

  it("folds Code Mode's nested calls into one summary line", () => {
    const names = ["list_services", "get_service_metrics", "get_service_metrics", "get_service_logs"].map((name) => ({ name }));
    expect(summarizeNestedCalls(names)).toBe("list_services · get_service_metrics ×2 · get_service_logs");
  });

  it("keeps service ids lower-case in postmortem headlines", () => {
    expect(postmortemHeadline("checkout-api v2.14.3 regression")).toMatch(/^checkout-api/);
  });

  it("recovers the worst unhealthy service when no incident is live", () => {
    const fleet = cluster([svc("checkout-api", "healthy", 0.1), svc("billing-worker", "critical", 14), svc("auth-edge", "degraded", 2)]);
    expect(recoveryTarget(fleet, [])).toBe("billing-worker");
    expect(recoveryTarget(cluster([svc("auth-edge", "healthy", 0.1)]), [])).toBe("checkout-api");
  });

  it("summarizes open, last resolved and latest postmortem records for the Commander", () => {
    const records = summarizeRecords(
      [
        incident({ incidentId: "INC-OPEN" }),
        incident({ incidentId: "INC-OLD", status: "resolved", resolvedAt: "2026-12-09T10:00:00.000Z" }),
        incident({ incidentId: "INC-NEW", status: "resolved", resolvedAt: "2026-12-10T11:00:00.000Z" }),
      ],
      [{ postmortemId: "PM-1", incidentId: "INC-NEW", createdAt: "2026-12-10T11:01:00.000Z" } as PostmortemRecord],
    );
    expect(records.openIncidents.map((i) => i.incidentId)).toEqual(["INC-OPEN"]);
    expect(records.lastResolvedIncident?.incidentId).toBe("INC-NEW");
    expect(records.latestPostmortem?.postmortemId).toBe("PM-1");
  });
});
