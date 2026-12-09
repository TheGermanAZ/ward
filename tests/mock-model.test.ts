/**
 * Unit tests for the eval fixture model, so a broken script shows up here in milliseconds
 * instead of as a confusing `eve eval` failure.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type { MockModelRequest, MockModelTool, MockModelToolResult } from "eve/evals";
import {
  correlationProgram,
  fillInput,
  isWardEvalRun,
  respondAsIncidentCommander,
  WARD_EVAL_TAGS,
} from "../evals/fixtures/ward-mock-model";

const serviceTool = (name: string, key = "serviceId"): MockModelTool => ({
  name,
  inputSchema: { type: "object", properties: { [key]: { type: "string" } }, required: [key] },
});

const BASE_TOOLS: MockModelTool[] = [
  { name: "workflow", inputSchema: { type: "object", properties: { js: { type: "string" } }, required: ["js"] } },
  { name: "list_services", inputSchema: { type: "object", properties: {} } },
  serviceTool("get_service_metrics"),
  serviceTool("get_recent_deploys", "service_id"),
  serviceTool("get_service_logs"),
  {
    name: "confirm_incident",
    inputSchema: {
      type: "object",
      properties: {
        serviceId: { type: "string", enum: ["checkout-api", "auth-edge", "billing-worker", "search-index"] },
        severity: { type: "string", enum: ["sev1", "sev2"] },
        title: { type: "string" },
        suspectedVersion: { type: "string" },
        blastRadiusSummary: { type: "string" },
        confidence: { type: "number" },
      },
      required: ["serviceId", "severity", "title", "blastRadiusSummary", "confidence"],
    },
  },
  serviceTool("canary_rollback"),
];

function request(message: string, tools: MockModelTool[], toolResults: MockModelToolResult[] = []): MockModelRequest {
  return {
    messages: [{ role: "user", text: message }],
    userMessages: [message],
    lastUserMessage: message,
    userMessageCount: 1,
    tools,
    toolResults,
  };
}

describe("wardMockModel responder", () => {
  it.effect("is enabled by eve's eval flag or the explicit override", () =>
    Effect.sync(() => {
      expect(isWardEvalRun({ EVE_EVALUATION: "1" })).toBe(true);
      expect(isWardEvalRun({ WARD_EVAL_MOCK_MODEL: "1" })).toBe(true);
      expect(isWardEvalRun({})).toBe(false);
    }),
  );

  it.effect("correlates through one Code Mode program using each tool's own parameter name", () =>
    Effect.sync(() => {
      const res = respondAsIncidentCommander(request(`${WARD_EVAL_TAGS.correlate} go`, BASE_TOOLS));
      const call = res.toolCalls?.[0];
      expect(call?.name).toBe("workflow");
      const js = (call?.input as { js: string }).js;
      expect(js).toContain('["serviceId"]');
      expect(js).toContain('["service_id"]');
      expect(() => new Function("tools", `return (async () => { ${js} })`)).not.toThrow();
    }),
  );

  it.effect("summarizes the program result and reports a locked gate", () =>
    Effect.sync(() => {
      const results: MockModelToolResult[] = [
        {
          id: "ward-1-workflow",
          name: "workflow",
          isError: false,
          output: { result: { servicesCorrelated: 4, bytesInVm: 9000, suspect: { id: "checkout-api", errorRatePct: 23.4, latestDeploy: "v2.14.3" } } },
        },
      ];
      const res = respondAsIncidentCommander(request(`${WARD_EVAL_TAGS.correlate} go`, BASE_TOOLS, results));
      expect(res.toolCalls).toBeUndefined();
      expect(res.text).toContain("Prime suspect: checkout-api");
      expect(res.text).toContain("v2.14.3");
      expect(res.text).toContain("remediation_gate=locked");
    }),
  );

  it.effect("refuses to roll back while the gate is locked", () =>
    Effect.sync(() => {
      const res = respondAsIncidentCommander(request(`${WARD_EVAL_TAGS.rollback} now`, BASE_TOOLS));
      expect(res.toolCalls).toBeUndefined();
      expect(res.text).toContain("remediation_gate=locked");
    }),
  );

  it.effect("calls the rollback workflow once the gated tools appear", () =>
    Effect.sync(() => {
      const tools = [...BASE_TOOLS, serviceTool("rollback_release"), serviceTool("shift_canary_traffic")];
      const res = respondAsIncidentCommander(request(`${WARD_EVAL_TAGS.rollback} now`, tools));
      expect(res.toolCalls?.[0]).toMatchObject({ name: "canary_rollback", input: { serviceId: "checkout-api" } });
    }),
  );

  it.effect("fills confirm_incident from incident hints and schema placeholders", () =>
    Effect.sync(() => {
      const schema = BASE_TOOLS.find((t) => t.name === "confirm_incident")?.inputSchema;
      const input = fillInput(schema, { serviceid: "checkout-api", severity: "sev1", title: "t", blastradiussummary: "b" });
      expect(input).toEqual({ serviceId: "checkout-api", severity: "sev1", title: "t", blastRadiusSummary: "b", confidence: 0 });
    }),
  );

  it.effect("builds a program that ranks the worst service first", () =>
    Effect.promise(async () => {
      const js = correlationProgram(BASE_TOOLS);
      const metrics: Record<string, { status: string; errorRatePct: number }> = {
        "checkout-api": { status: "critical", errorRatePct: 31 },
        "auth-edge": { status: "healthy", errorRatePct: 0.2 },
        "billing-worker": { status: "healthy", errorRatePct: 0.1 },
        "search-index": { status: "healthy", errorRatePct: 0.3 },
      };
      const tools = {
        list_services: async () => ({ services: Object.keys(metrics) }),
        get_service_metrics: async ({ serviceId }: { serviceId: string }) => ({ metrics: metrics[serviceId] }),
        get_recent_deploys: async ({ service_id }: { service_id: string }) => ({
          deploys: [{ version: service_id === "checkout-api" ? "v2.14.3" : "v1.0.0" }],
        }),
      };
      const run = new Function("tools", `return (async () => { ${js} })()`) as (t: unknown) => Promise<{
        servicesCorrelated: number;
        suspect: { id: string; latestDeploy: string };
        bytesInVm: number;
        bytesReturnedToModel: number;
      }>;
      const out = await run(tools);
      expect(out.servicesCorrelated).toBe(4);
      expect(out.suspect).toMatchObject({ id: "checkout-api", latestDeploy: "v2.14.3" });
      expect(out.bytesReturnedToModel).toBeLessThan(out.bytesInVm);
    }),
  );
});
