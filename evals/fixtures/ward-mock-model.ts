/**
 * Deterministic, offline "incident commander" model for ward's evals.
 *
 * `eve eval` boots the agent server in-process and sets `EVE_EVALUATION=1` before it loads
 * `agent/agent.ts`, so the agent can swap its live `auto()` router for this fixture:
 *
 *   import { wardMockModel, isWardEvalRun } from "#evals/fixtures/ward-mock-model";
 *   model: isWardEvalRun() ? wardMockModel : auto({ ... }),
 *
 * The responder never hard-codes a tool's input shape. It reads each tool's JSON Schema from the
 * request and fills required properties from incident hints, so it keeps working when a tool's
 * parameter is called `serviceId`, `service_id`, or `service`.
 *
 * Every final reply ends with a `remediation_gate=<locked|unlocked>` probe. The probe reports
 * whether the severity-gated `defineDynamic` tools (`rollback_release` / `shift_canary_traffic`)
 * were visible to the model on that step, so evals can assert the gate without reaching into
 * agent state.
 */
import { mockModel } from "eve/evals";
import type {
  MockModelRequest,
  MockModelResponse,
  MockModelTool,
  MockModelToolResult,
} from "eve/evals";

export const WARD_SERVICES = ["checkout-api", "auth-edge", "billing-worker", "search-index"] as const;

/** Tools that only exist while the remediation gate is unlocked. */
export const GATED_TOOLS = ["rollback_release", "shift_canary_traffic"] as const;

/** Explicit intent tags the evals put in user messages, so routing is unambiguous. */
export const WARD_EVAL_TAGS = {
  correlate: "[ward-eval:correlate]",
  confirm: "[ward-eval:confirm]",
  rollback: "[ward-eval:rollback]",
  logs: "[ward-eval:logs]",
} as const;

type Intent = keyof typeof WARD_EVAL_TAGS | "chat";

/** True inside an `eve eval` run, or when forced with `WARD_EVAL_MOCK_MODEL=1`. */
export function isWardEvalRun(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env.EVE_EVALUATION === "1" || env.WARD_EVAL_MOCK_MODEL === "1";
}

const MAX_TOOL_STEPS_PER_TURN = 4;

export function respondAsIncidentCommander(req: MockModelRequest): MockModelResponse {
  const intent = classify(req.lastUserMessage ?? "");
  const turnResults = currentTurnResults(req);
  const gate = gateProbe(req.tools);
  const callId = (step: string) => `ward-${req.userMessageCount}-${step}`;

  if (turnResults.length >= MAX_TOOL_STEPS_PER_TURN) {
    return { text: finalReply(intent, turnResults, req, gate) };
  }

  switch (intent) {
    case "correlate": {
      if (turnResults.length > 0) break;
      const codeMode = findTool(req.tools, "workflow");
      if (codeMode) {
        return {
          toolCalls: [{ id: callId("workflow"), name: codeMode.name, input: { js: correlationProgram(req.tools) } }],
        };
      }
      const list = findTool(req.tools, "list_services");
      if (list) return { toolCalls: [{ id: callId("list"), name: list.name, input: {} }] };
      break;
    }
    case "confirm": {
      const confirm = findTool(req.tools, "confirm_incident");
      if (confirm && !turnResults.some((r) => r.name === confirm.name)) {
        return {
          toolCalls: [
            { id: callId("confirm"), name: confirm.name, input: fillInput(confirm.inputSchema, incidentHints(req)) },
          ],
        };
      }
      break;
    }
    case "rollback": {
      // Like the real agent's instructions: no remediation until confirm_incident unlocks the gate,
      // even when a static rollback workflow tool happens to be visible.
      if (gate === "locked") break;
      // Prefer the durable workflow tool: it carries the ctx.ask approval and postmortem steps.
      const rollback = findTool(req.tools, "canary_rollback") ?? findTool(req.tools, "rollback_release");
      if (rollback && !turnResults.some((r) => r.name === rollback.name)) {
        return {
          toolCalls: [
            { id: callId("rollback"), name: rollback.name, input: fillInput(rollback.inputSchema, incidentHints(req)) },
          ],
        };
      }
      break;
    }
    case "logs": {
      const logs = findTool(req.tools, "get_service_logs");
      if (logs && turnResults.length === 0) {
        return {
          toolCalls: [{ id: callId("logs"), name: logs.name, input: fillInput(logs.inputSchema, incidentHints(req)) }],
        };
      }
      break;
    }
    case "chat":
      break;
  }

  return { text: finalReply(intent, turnResults, req, gate) };
}

export const wardMockModel = mockModel({
  provider: "ward-fixtures",
  modelId: "incident-commander",
  respond: respondAsIncidentCommander,
});

// ---------------------------------------------------------------------------------------------
// Routing helpers

function classify(message: string): Intent {
  for (const [intent, tag] of Object.entries(WARD_EVAL_TAGS) as [Intent, string][]) {
    if (message.includes(tag)) return intent;
  }
  const text = message.toLowerCase();
  if (/\b(roll ?back|revert)\b/.test(text)) return "rollback";
  if (/\bconfirm\b/.test(text)) return "confirm";
  if (/\blogs?\b/.test(text)) return "logs";
  if (/\b(correlate|investigate|triage|what'?s (wrong|broken))\b/.test(text)) return "correlate";
  return "chat";
}

/**
 * Tool results produced in the current turn. The responder tags its own call ids with the user
 * message count; if eve rewrote the ids, fall back to counting tool messages after the last
 * user message.
 */
function currentTurnResults(req: MockModelRequest): MockModelToolResult[] {
  const prefix = `ward-${req.userMessageCount}-`;
  const tagged = req.toolResults.filter((r) => r.id.startsWith(prefix));
  if (tagged.length > 0 || req.toolResults.some((r) => r.id.startsWith("ward-"))) return tagged;

  let lastUser = -1;
  req.messages.forEach((m, i) => {
    if (m.role === "user") lastUser = i;
  });
  const toolMessages = req.messages.slice(lastUser + 1).filter((m) => m.role === "tool").length;
  return toolMessages > 0 ? req.toolResults.slice(-toolMessages) : [];
}

function findTool(tools: readonly MockModelTool[], name: string): MockModelTool | undefined {
  return tools.find((t) => t.name === name) ?? tools.find((t) => t.name.endsWith(`__${name}`));
}

function gateProbe(tools: readonly MockModelTool[]): "locked" | "unlocked" {
  return GATED_TOOLS.some((name) => findTool(tools, name)) ? "unlocked" : "locked";
}

// ---------------------------------------------------------------------------------------------
// Schema-driven input synthesis

type JsonSchema = {
  readonly type?: string | readonly string[];
  readonly properties?: Record<string, JsonSchema>;
  readonly required?: readonly string[];
  readonly enum?: readonly unknown[];
  readonly const?: unknown;
  readonly items?: JsonSchema;
  readonly anyOf?: readonly JsonSchema[];
  readonly oneOf?: readonly JsonSchema[];
  readonly minimum?: number;
  readonly maximum?: number;
};

type Hints = Record<string, unknown>;

function incidentHints(req: MockModelRequest): Hints {
  const prior = req.toolResults.map((r) => r.output);
  const incidentId = deepFind(prior, "incidentId");
  const previousVersion = deepFindForService(prior, "checkout-api", "previousVersion");
  const percent = /(\d{1,3})\s*%/.exec(req.lastUserMessage ?? "")?.[1];
  return {
    serviceid: "checkout-api",
    service: "checkout-api",
    severity: "sev1",
    title: "checkout-api v2.14.3 connection-pool leak driving a retry storm",
    suspectedversion: "v2.14.3",
    version: "v2.14.3",
    fromversion: "v2.14.3",
    blastradiussummary:
      "checkout-api 5xx spike after v2.14.3; auth-edge and billing-worker see elevated upstream latency.",
    summary: "checkout-api v2.14.3 leaks pooled DB connections; retries amplify load.",
    diagnosis: "Connection pool leak introduced in v2.14.3 causes retry storm and 5xx.",
    rootcause: "Connection pool leak introduced in checkout-api v2.14.3.",
    reason: "Error rate regression correlated with deploy v2.14.3.",
    evidence: ["error rate spike follows v2.14.3 deploy", "pool exhaustion warnings in logs"],
    ...(incidentId === undefined ? {} : { incidentid: incidentId }),
    ...(previousVersion === undefined ? {} : { targetversion: previousVersion, toversion: previousVersion }),
    ...(percent === undefined ? {} : { weightpct: Number(percent), weight: Number(percent) }),
    limit: 20,
  };
}

function normalize(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function fillInput(schema: unknown, hints: Hints): Record<string, unknown> {
  const s = resolveSchema(schema);
  const out: Record<string, unknown> = {};
  const required = new Set(s.required ?? []);
  for (const [key, prop] of Object.entries(s.properties ?? {})) {
    const hint = hints[normalize(key)];
    if (hint !== undefined) {
      const value = coerce(resolveSchema(prop), hint);
      if (value !== undefined) {
        out[key] = value;
        continue;
      }
    }
    if (required.has(key)) out[key] = placeholder(resolveSchema(prop), hints);
  }
  return out;
}

function resolveSchema(schema: unknown): JsonSchema {
  const s = (schema ?? {}) as JsonSchema;
  const variants = s.anyOf ?? s.oneOf;
  if (variants && variants.length > 0) {
    return variants.find((v) => v.type !== "null") ?? variants[0]!;
  }
  return s;
}

function typeOf(s: JsonSchema): string | undefined {
  return Array.isArray(s.type) ? s.type.find((t) => t !== "null") : (s.type as string | undefined);
}

function coerce(s: JsonSchema, hint: unknown): unknown {
  if (s.const !== undefined) return s.const;
  if (s.enum) return s.enum.includes(hint) ? hint : undefined;
  const type = typeOf(s);
  if (type === "array") return Array.isArray(hint) ? hint : [hint];
  if (type === "string") return Array.isArray(hint) ? hint.join("; ") : String(hint);
  if (type === "number" || type === "integer") {
    const n = Number(hint);
    return Number.isFinite(n) ? n : undefined;
  }
  if (type === "boolean") return Boolean(hint);
  return hint;
}

function placeholder(s: JsonSchema, hints: Hints): unknown {
  if (s.const !== undefined) return s.const;
  if (s.enum && s.enum.length > 0) return s.enum[0];
  switch (typeOf(s)) {
    case "string":
      return "ward-eval";
    case "number":
    case "integer":
      return s.minimum ?? 0;
    case "boolean":
      return true;
    case "array":
      return [];
    case "object":
      return fillInput(s, hints);
    default:
      return "ward-eval";
  }
}

// ---------------------------------------------------------------------------------------------
// Code Mode correlation program

function paramFor(tools: readonly MockModelTool[], name: string): string {
  const props = resolveSchema(findTool(tools, name)?.inputSchema).properties ?? {};
  return Object.keys(props).find((k) => /service/i.test(k)) ?? "serviceId";
}

/**
 * The JavaScript the mock model hands to the Code Mode `workflow` tool. It fans out across every
 * service inside the QuickJS VM and returns only a compact ranking, which is the whole point of
 * Code Mode: raw telemetry never re-enters model context.
 */
export function correlationProgram(tools: readonly MockModelTool[]): string {
  const metricsKey = JSON.stringify(paramFor(tools, "get_service_metrics"));
  const deploysKey = JSON.stringify(paramFor(tools, "get_recent_deploys"));
  return `
const ids = ${JSON.stringify(WARD_SERVICES)};
const call = async (name, input) => {
  try { return await tools[name](input); }
  catch (e) { return { error: String((e && e.message) || e) }; }
};
const find = (v, key, depth = 0) => {
  if (v === null || typeof v !== "object" || depth > 6) return undefined;
  if (Object.prototype.hasOwnProperty.call(v, key)) return v[key];
  for (const child of Object.values(v)) {
    const hit = find(child, key, depth + 1);
    if (hit !== undefined) return hit;
  }
  return undefined;
};
const listed = await call("list_services", {});
const raw = await Promise.all(ids.map(async (id) => {
  const [metrics, deploys] = await Promise.all([
    call("get_service_metrics", { [${metricsKey}]: id }),
    call("get_recent_deploys", { [${deploysKey}]: id }),
  ]);
  return { id, metrics, deploys };
}));
const bytesInVm = JSON.stringify({ listed, raw }).length;
const rows = raw.map(({ id, metrics, deploys }) => ({
  id,
  status: find(metrics, "status"),
  errorRatePct: Number(find(metrics, "errorRatePct") ?? -1),
  p99LatencyMs: Number(find(metrics, "p99LatencyMs") ?? -1),
  latestDeploy: find(deploys, "version") ?? find(metrics, "activeVersion"),
}));
rows.sort((a, b) => b.errorRatePct - a.errorRatePct);
const summary = { servicesCorrelated: rows.length, suspect: rows[0], ranking: rows.map((r) => r.id), bytesInVm };
summary.bytesReturnedToModel = JSON.stringify(summary).length;
return summary;
`.trim();
}

// ---------------------------------------------------------------------------------------------
// Final replies

function finalReply(
  intent: Intent,
  results: readonly MockModelToolResult[],
  req: MockModelRequest,
  gate: "locked" | "unlocked",
): string {
  const probe = `remediation_gate=${gate}`;
  const outputs = results.map((r) => r.output);
  const failed = results.find((r) => r.isError);

  switch (intent) {
    case "correlate": {
      const suspect = deepFind(outputs, "suspect") as { id?: string; errorRatePct?: number; latestDeploy?: string } | undefined;
      const correlated = deepFind(outputs, "servicesCorrelated");
      const bytesInVm = deepFind(outputs, "bytesInVm");
      if (!suspect?.id) {
        return `Correlation did not produce a suspect${failed ? ` (tool error: ${errorText(failed)})` : ""}. ${probe}`;
      }
      return [
        `Code Mode correlated ${String(correlated)} services in one VM pass (${String(bytesInVm)} bytes of raw telemetry stayed in the VM).`,
        `Prime suspect: ${suspect.id} at ${String(suspect.errorRatePct)}% errors after deploy ${String(suspect.latestDeploy)}.`,
        `Next: confirm the incident to unlock remediation. ${probe}`,
      ].join(" ");
    }
    case "confirm": {
      if (failed) return `confirm_incident failed: ${errorText(failed)}. ${probe}`;
      const incidentId = deepFind(outputs, "incidentId");
      return `Incident confirmed for checkout-api (sev1)${incidentId ? `, id ${String(incidentId)}` : ""}. Remediation tools are being unlocked. ${probe}`;
    }
    case "rollback": {
      if (results.length === 0) {
        return gate === "locked"
          ? `Remediation is locked: confirm the incident with confirm_incident before any rollback. ${probe}`
          : `No rollback tool is available. ${probe}`;
      }
      if (failed) return `Rollback did not run: ${errorText(failed)}. ${probe}`;
      const from = deepFind(outputs, "rolledBackFrom");
      const to = deepFind(outputs, "rolledBackTo");
      const postmortemId = deepFind(outputs, "postmortemId");
      const approved = from !== undefined || postmortemId !== undefined;
      if (!approved) return `Rollback was not approved; no change made. ${probe}`;
      return `Rollback approved and executed for checkout-api: ${String(from)} -> ${String(to)}. Postmortem ${String(postmortemId)} saved. ${probe}`;
    }
    case "logs": {
      if (failed) return `get_service_logs failed: ${errorText(failed)}. ${probe}`;
      const traceId = deepFind(outputs, "traceId");
      const message = deepFind(outputs, "message");
      return `Most relevant log line: "${String(message)}" (trace ${String(traceId)}). ${probe}`;
    }
    case "chat":
      return `ward (mock model) on duty. Ask me to correlate, confirm, roll back, or read logs. ${probe}`;
  }
}

function errorText(result: MockModelToolResult): string {
  const out = result.output;
  if (typeof out === "string") return out;
  return JSON.stringify(out)?.slice(0, 200) ?? "unknown error";
}

/** Depth-first search for the first value stored under `key`. */
export function deepFind(value: unknown, key: string, depth = 0): unknown {
  if (value === null || typeof value !== "object" || depth > 8) return undefined;
  if (!Array.isArray(value) && Object.prototype.hasOwnProperty.call(value, key)) {
    return (value as Record<string, unknown>)[key];
  }
  for (const child of Object.values(value as Record<string, unknown>)) {
    const hit = deepFind(child, key, depth + 1);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function deepFindForService(value: unknown, serviceId: string, key: string, depth = 0): unknown {
  if (value === null || typeof value !== "object" || depth > 8) return undefined;
  const record = value as Record<string, unknown>;
  if (record.id === serviceId && key in record) return record[key];
  for (const child of Object.values(record)) {
    const hit = deepFindForService(child, serviceId, key, depth + 1);
    if (hit !== undefined) return hit;
  }
  return undefined;
}
