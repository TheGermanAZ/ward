/**
 * The offline demo Commander: a deterministic, scripted incident commander for `pnpm demo`.
 *
 * `WARD_MOCK_MODEL=1` swaps the AI Gateway router for this model (see `agent/agent.ts`), so the
 * whole war room runs with no model key and no network. Unlike the eval fixture
 * (`evals/fixtures/ward-mock-model.ts`), which answers tagged eval prompts one step at a time, this
 * responder understands what the dashboard actually sends: "Triage checkout-api …", "Investigate
 * incident …", the suggestion chips, and free-form questions. It drives the real tools, so every
 * side effect (incidents, the remediation gate, the rollback approval, the postmortem) is the
 * agent's own, not a fake.
 *
 * One investigation turn runs the runbook in `agent/instructions.md`:
 *
 *   workflow (Code Mode correlation over all 4 services)
 *     → get_service_logs on the target
 *     → get_deploy_diff on the suspect version (deploy-caused regressions only)
 *     → confirm_incident (sev1 for a critical bad deploy, sev2 otherwise)
 *     → canary_rollback (sev1 deploy regressions only; parks on the operator's approval)
 *
 * An upstream failure (billing-worker's payment-processor 503s) is confirmed but never rolled back.
 * Every reply is written from tool output and the per-turn client context, never invented.
 */
import { mockModel } from "eve/evals";
import type { MockModelRequest, MockModelResponse, MockModelTool, MockModelToolResult } from "eve/evals";

import { SERVICE_ID_LIST, type ServiceId } from "../../lib/contracts";

// ---------------------------------------------------------------------------------------------
// Intents
// ---------------------------------------------------------------------------------------------

export type DemoIntent =
  | "note"
  | "investigate"
  | "briefing"
  | "postmortem"
  | "drain"
  | "rollback"
  | "rootcause"
  | "logs"
  | "deploys"
  | "status"
  | "help"
  | "chat";

/** What the operator (or the pager) is asking for. Order matters: dashboard prompts mention several. */
export function classifyDemoIntent(message: string): DemoIntent {
  const text = message.trim().toLowerCase();
  if (text.startsWith("operator note")) return "note";
  if (/^(page|slo watch)\b/.test(text)) return "investigate";
  if (/\b(investigate|triage|correlate|diagnose|what'?s (wrong|broken|happening))\b/.test(text)) return "investigate";
  if (/json-?render|briefing|\bcard\b/.test(text)) return "briefing";
  if (/post-?mortem/.test(text)) return "postmortem";
  if (/\bdrain\b|\bto 0 ?%/.test(text)) return "drain";
  if (/\b(roll ?back|revert)\b/.test(text)) return "rollback";
  if (/root cause|culprit|suspect|which deploy|\bwhy\b/.test(text)) return "rootcause";
  if (/\blogs?\b|\btraces?\b|\berrors?\b/.test(text)) return "logs";
  if (/\b(deploys?|diff|release|commit)\b/.test(text)) return "deploys";
  if (/blast radius|status|summar|health|overview|how (is|are)|fleet|\bslo\b|impact/.test(text)) return "status";
  if (/^(hi|hello|hey|help)\b|what can you|who are you|\bhelp\b/.test(text)) return "help";
  return "chat";
}

// ---------------------------------------------------------------------------------------------
// Reading the request
// ---------------------------------------------------------------------------------------------

interface ContextService {
  readonly id: ServiceId;
  readonly status: string;
  readonly activeVersion: string;
  readonly previousVersion: string;
  readonly canaryWeightPct: number;
  readonly errorRatePct: number;
  readonly p99LatencyMs: number;
}

interface ContextIncident {
  readonly incidentId: string;
  readonly serviceId: ServiceId;
  readonly severity: string;
  readonly status: string;
  readonly title: string;
  readonly suspectedVersion?: string;
  readonly blastRadiusSummary?: string;
  readonly diagnosedAt?: string;
  readonly resolvedAt?: string;
}

interface ContextPostmortem {
  readonly postmortemId: string;
  readonly incidentId: string;
  readonly serviceId: ServiceId;
  readonly title: string;
  readonly rootCause: string;
  readonly mitigationSteps: readonly string[];
  readonly rolledBackFrom: string;
  readonly rolledBackTo: string;
  readonly createdAt?: string;
}

/** The per-turn client context the dashboard sends (`war-room.tsx`), when it sends one. */
export interface DemoClientContext {
  readonly serviceId?: string;
  readonly incidentId?: string;
  readonly cluster?: { readonly remediationGate?: string; readonly services?: readonly ContextService[] };
  readonly records?: {
    readonly openIncidents?: readonly ContextIncident[];
    readonly lastResolvedIncident?: ContextIncident | null;
    readonly latestPostmortem?: ContextPostmortem | null;
  };
}

const CONTEXT_PREFIX = "Client context:";

/** eve renders `clientContext` as a user-role message, `Client context:\n<json>`, before the turn's message. */
export function readClientContext(req: MockModelRequest): DemoClientContext {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const message = req.messages[i]!;
    if (message.role !== "user" || !message.text.startsWith(CONTEXT_PREFIX)) continue;
    try {
      const parsed: unknown = JSON.parse(message.text.slice(CONTEXT_PREFIX.length).trim());
      return parsed && typeof parsed === "object" ? (parsed as DemoClientContext) : {};
    } catch {
      return {};
    }
  }
  return {};
}

/** The operator's message: the last user message that is not eve scaffolding or client context. */
function operatorMessage(req: MockModelRequest): string {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const message = req.messages[i]!;
    if (message.role === "user" && !message.text.startsWith(CONTEXT_PREFIX)) return message.text;
  }
  return req.lastUserMessage ?? "";
}

/**
 * Tool results from this turn: the results of the tool messages after the operator's message.
 * Positional, so call ids (which eve may rewrite) don't matter.
 */
export function turnResults(req: MockModelRequest): MockModelToolResult[] {
  let lastUser = -1;
  req.messages.forEach((message, index) => {
    if (message.role === "user") lastUser = index;
  });
  const toolMessages = req.messages.slice(lastUser + 1).filter((message) => message.role === "tool").length;
  return toolMessages > 0 ? req.toolResults.slice(-toolMessages) : [];
}

const isService = (value: unknown): value is ServiceId => SERVICE_ID_LIST.some((id) => id === value);

function findTool(tools: readonly MockModelTool[], name: string): MockModelTool | undefined {
  return tools.find((tool) => tool.name === name) ?? tools.find((tool) => tool.name.endsWith(`__${name}`));
}

const resultOf = (results: readonly MockModelToolResult[], name: string) =>
  [...results].reverse().find((result) => result.name === name || result.name.endsWith(`__${name}`));

/** Depth-first search for the first value stored under `key`. */
function deepFind(value: unknown, key: string, depth = 0): unknown {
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

/** The one service a message is about: "Triage X", "… on X", or the only service it names. */
export function explicitTarget(message: string): ServiceId | undefined {
  const triage = /^\s*triage\s+([a-z-]+)/i.exec(message)?.[1];
  if (isService(triage)) return triage;
  const on = /\bon ([a-z]+-[a-z]+)\b/.exec(message)?.[1];
  if (isService(on)) return on;
  const named = SERVICE_ID_LIST.filter((id) => message.includes(id));
  return named.length === 1 ? named[0] : undefined;
}

// ---------------------------------------------------------------------------------------------
// Code Mode correlation
// ---------------------------------------------------------------------------------------------

/** One service, as the correlation program reports it back to the model. */
export interface CorrelatedService {
  readonly id: ServiceId;
  readonly status: string;
  readonly errorRatePct: number;
  readonly p99LatencyMs: number;
  readonly activeVersion: string;
  readonly previousVersion: string;
  readonly canaryWeightPct: number;
  readonly latestDeploy: { readonly version: string; readonly summary: string; readonly minutesAgo: number } | null;
  readonly deployCorrelated: boolean;
  readonly errorLines: number;
  readonly topError: { readonly message: string; readonly traceId: string } | null;
}

/**
 * The JavaScript the demo Commander runs in the Code Mode VM: metrics, deploys and warn+ logs for
 * every service in parallel, reduced to one compact row each. Raw telemetry stays in the VM.
 */
export function demoCorrelationProgram(): string {
  return `
const ids = ${JSON.stringify(SERVICE_ID_LIST)};
const call = async (name, input) => {
  try { return await tools[name](input); }
  catch (e) { return { error: String((e && e.message) || e) }; }
};
const listed = await call("list_services", {});
const byId = {};
for (const s of listed.services || []) byId[s.id] = s;
const raw = await Promise.all(ids.map(async (id) => {
  const [metrics, deploys, logs] = await Promise.all([
    call("get_service_metrics", { serviceId: id }),
    call("get_recent_deploys", { serviceId: id }),
    call("get_service_logs", { serviceId: id, level: "warn" }),
  ]);
  return { id, metrics, deploys, logs };
}));
const bytesInVm = JSON.stringify({ listed, raw }).length;
const now = Date.now();
const rows = raw.map(({ id, metrics, deploys, logs }) => {
  const svc = byId[id] || {};
  const latest = (deploys.deploys || [])[0];
  const minutesAgo = latest ? Math.max(0, Math.round((now - Date.parse(latest.deployedAt)) / 60000)) : null;
  const canary = svc.activeVersion !== svc.previousVersion && svc.canaryWeightPct > 0 && svc.canaryWeightPct < 100;
  const lines = logs.logs || [];
  const errors = lines.filter((l) => l.level === "error");
  const top = errors[errors.length - 1] || lines[lines.length - 1];
  return {
    id,
    status: metrics.status || svc.status,
    errorRatePct: Number(metrics.errorRatePct ?? svc.errorRatePct),
    p99LatencyMs: Number(metrics.p99LatencyMs ?? svc.p99LatencyMs),
    activeVersion: svc.activeVersion,
    previousVersion: svc.previousVersion,
    canaryWeightPct: svc.canaryWeightPct,
    latestDeploy: latest ? { version: latest.version, summary: latest.summary, minutesAgo } : null,
    deployCorrelated: canary || (minutesAgo !== null && minutesAgo <= 60 && latest.version === svc.activeVersion),
    errorLines: errors.length,
    topError: top ? { message: top.message, traceId: top.traceId } : null,
  };
});
rows.sort((a, b) => b.errorRatePct - a.errorRatePct);
const summary = {
  servicesCorrelated: rows.length,
  breaching: rows.filter((r) => r.status !== "healthy").map((r) => r.id),
  ranking: rows,
  bytesInVm,
};
summary.bytesReturnedToModel = JSON.stringify(summary).length;
return summary;
`.trim();
}

function correlation(results: readonly MockModelToolResult[]): readonly CorrelatedService[] | undefined {
  const workflow = resultOf(results, "workflow");
  const ranking = workflow && !workflow.isError ? deepFind(workflow.output, "ranking") : undefined;
  return Array.isArray(ranking) ? (ranking as CorrelatedService[]) : undefined;
}

// ---------------------------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------------------------

const pct = (value: number) => `${value >= 10 ? value.toFixed(1) : value.toFixed(2)}%`;
const ms = (value: number) => (value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${Math.round(value)} ms`);
const svcLine = (s: { id: string; status: string; errorRatePct: number; p99LatencyMs: number }) =>
  `\`${s.id}\` ${s.status}: ${pct(s.errorRatePct)} 5xx, p99 ${ms(s.p99LatencyMs)}`;

function errorText(result: MockModelToolResult): string {
  const out = result.output;
  if (typeof out === "string") return out;
  const message = deepFind(out, "message");
  if (typeof message === "string") return message;
  return JSON.stringify(out)?.slice(0, 240) ?? "unknown error";
}

/** The diff lines that matter: added lines that touch retries, pools or connections. */
function keyDiffLines(diff: string): string[] {
  return diff
    .split("\n")
    .filter((line) => /^[+-](?![+-])/.test(line) && /retr|pool|connect|release|backoff|attempt/i.test(line))
    .slice(0, 4);
}

function isUpstream(row: CorrelatedService | undefined): boolean {
  return row !== undefined && !row.deployCorrelated && /upstream|processor|503|dependency/i.test(row.topError?.message ?? "");
}

function blastRadius(rows: readonly CorrelatedService[], target: CorrelatedService): string {
  const others = rows.filter((row) => row.id !== target.id && row.status !== "healthy");
  const head = `${target.id} at ${pct(target.errorRatePct)} 5xx and p99 ${ms(target.p99LatencyMs)}`;
  return others.length === 0
    ? `${head}; no other service is outside its SLO.`
    : `${head}; ${others.map((row) => `${row.id} ${row.status} at ${pct(row.errorRatePct)} 5xx`).join(", ")}.`;
}

const HELP = [
  "I'm the **offline demo Commander** (`WARD_MOCK_MODEL=1`): a scripted model that drives the real tools. Try:",
  "",
  "- **Investigate the cluster** (or *Triage checkout-api*): Code Mode correlation, diagnosis, and a rollback that waits for your approval",
  "- **Which deploy is the most likely root cause?**",
  "- **Show me checkout-api's logs** / **What did the last deploy change?**",
  "- **Roll back checkout-api** or **Drain the canary** after a diagnosis",
  "- **Summarize the blast radius** / **Show the incident briefing as a json-render card**",
  "- **Draft the postmortem for the last resolved incident**",
].join("\n");

// ---------------------------------------------------------------------------------------------
// The responder
// ---------------------------------------------------------------------------------------------

interface Turn {
  readonly req: MockModelRequest;
  readonly message: string;
  readonly ctx: DemoClientContext;
  readonly results: readonly MockModelToolResult[];
}

const ran = (turn: Turn, name: string) => resultOf(turn.results, name) !== undefined;

/**
 * A fresh call id. eve's derived mock ids repeat across sessions, and `confirm_incident` builds the
 * incident id from the call id, so a second drill would overwrite the first drill's incident.
 */
const callId = () => `demo-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

function call(req: MockModelRequest, name: string, input: Record<string, unknown>): MockModelResponse | undefined {
  const tool = findTool(req.tools, name);
  return tool ? { toolCalls: [{ id: callId(), name: tool.name, input }] } : undefined;
}

/** The newest confirmed diagnosis in the session, if the remediation gate is still open for it. */
interface Diagnosis {
  readonly incidentId: string;
  readonly serviceId: ServiceId;
  readonly severity: string;
  readonly suspectedVersion?: string;
}

function openDiagnosis(req: MockModelRequest): Diagnosis | undefined {
  let latest: Diagnosis | undefined;
  let latestIndex = -1;
  req.toolResults.forEach((result, index) => {
    if (result.isError || !result.name.endsWith("confirm_incident")) return;
    const incidentId = deepFind(result.output, "incidentId");
    const serviceId = deepFind(result.output, "serviceId");
    const severity = deepFind(result.output, "severity");
    const suspectedVersion = deepFind(result.output, "suspectedVersion");
    if (typeof incidentId === "string" && isService(serviceId)) {
      latest = { incidentId, serviceId, severity: String(severity), ...(typeof suspectedVersion === "string" ? { suspectedVersion } : {}) };
      latestIndex = index;
    }
  });
  if (!latest) return undefined;
  // A completed rollback after it closes it.
  const closed = req.toolResults.slice(latestIndex + 1).some((result) => {
    const outcome = deepFind(result.output, "outcome");
    return result.name.endsWith("canary_rollback") && outcome === "rolled_back";
  });
  const gateOpen = findTool(req.tools, "shift_canary_traffic") !== undefined || findTool(req.tools, "canary_rollback") !== undefined;
  return closed || !gateOpen ? undefined : latest;
}

/** The service a request is about, before any telemetry is read. */
function focusOf(turn: Turn): ServiceId | undefined {
  const explicit = explicitTarget(turn.message);
  if (explicit) return explicit;
  const fromIncident = turn.ctx.records?.openIncidents?.find((incident) => incident.incidentId === turn.ctx.incidentId)?.serviceId;
  if (fromIncident) return fromIncident;
  if (isService(turn.ctx.serviceId)) return turn.ctx.serviceId;
  const worst = [...(turn.ctx.cluster?.services ?? [])].sort((a, b) => b.errorRatePct - a.errorRatePct)[0];
  return worst && worst.status !== "healthy" ? worst.id : undefined;
}

function investigate(turn: Turn, lead?: string): MockModelResponse {
  const { req } = turn;
  const prefix = lead ? `${lead}\n\n` : "";
  if (!ran(turn, "workflow")) {
    return (
      call(req, "workflow", { js: demoCorrelationProgram() }) ??
      call(req, "list_services", {}) ?? { text: "Code Mode is not available in this session." }
    );
  }
  const rows = correlation(turn.results);
  if (!rows || rows.length === 0) {
    const failed = resultOf(turn.results, "workflow");
    return { text: `${prefix}The Code Mode correlation failed${failed ? `: ${errorText(failed)}` : ""}. Ask me to retry.` };
  }
  const wanted = explicitTarget(turn.message) ?? turn.ctx.records?.openIncidents?.find((i) => i.incidentId === turn.ctx.incidentId)?.serviceId;
  const focus = isService(turn.ctx.serviceId) ? turn.ctx.serviceId : undefined;
  const byId = (id: ServiceId | undefined) => rows.find((row) => row.id === id);
  const suspect = rows[0]!;
  const target =
    (wanted ? byId(wanted) : undefined) ??
    (byId(focus)?.status !== "healthy" ? byId(focus) : undefined) ??
    (suspect.status !== "healthy" ? suspect : undefined);
  const correlated = `Code Mode correlated all ${rows.length} services in one VM pass; only a ${rows.length}-row summary came back to me.`;

  if (!target || target.status === "healthy") {
    const who = target ?? byId(wanted ?? focus);
    const breaching = rows.filter((row) => row.status !== "healthy");
    const head = who
      ? `**${who.id} is within SLO**: ${pct(who.errorRatePct)} 5xx, p99 ${ms(who.p99LatencyMs)}, on ${who.activeVersion}. No findings, nothing to roll back.`
      : `**All ${rows.length} services are within SLO.** No findings, nothing to roll back.`;
    const rest =
      breaching.length > 0
        ? `\n\nBut ${breaching.map(svcLine).join("; ")}. Ask me to triage ${breaching[0]!.id}.`
        : "\n\nRun a chaos drill from the command palette (Ctrl+K or ⌘K) (*Deploy bad checkout* or *Inject billing 5xx*) to rehearse the response.";
    return { text: `${prefix}${head}${rest}\n\n${correlated}` };
  }

  if (!ran(turn, "get_service_logs")) {
    return call(req, "get_service_logs", { serviceId: target.id, level: "warn" }) ?? { text: "get_service_logs is not available." };
  }
  const upstream = isUpstream(target) || !target.deployCorrelated;
  if (!upstream && !ran(turn, "get_deploy_diff")) {
    return call(req, "get_deploy_diff", { serviceId: target.id, version: target.activeVersion }) ?? { text: "get_deploy_diff is not available." };
  }

  const diffResult = resultOf(turn.results, "get_deploy_diff");
  const diff = diffResult && !diffResult.isError ? String(deepFind(diffResult.output, "diff") ?? "") : "";
  const diffSummary = diffResult && !diffResult.isError ? String(deepFind(diffResult.output, "summary") ?? "") : "";
  const commit = diffResult && !diffResult.isError ? String(deepFind(diffResult.output, "commitSha") ?? "").slice(0, 7) : "";
  const severity = !upstream && target.status === "critical" ? "sev1" : "sev2";
  const rootCause = upstream
    ? `${target.id} is failing upstream calls: ${target.topError?.message ?? "upstream 5xx"} (trace ${target.topError?.traceId ?? "n/a"}). Its last deploy, ${target.latestDeploy?.version ?? "unknown"}, shipped ${target.latestDeploy ? `${Math.round(target.latestDeploy.minutesAgo / 1440)} days` : "long"} ago, so no deploy lines up.`
    : `${target.id} ${target.activeVersion}${commit ? ` (${commit})` : ""}, "${diffSummary || target.latestDeploy?.summary || "canary"}", regressed it at ${target.canaryWeightPct}% canary: ${target.topError?.message ?? "5xx"} (trace ${target.topError?.traceId ?? "n/a"}).`;

  const prior = openDiagnosis(req);
  const reuse = prior && prior.serviceId === target.id ? prior : undefined;
  if (!reuse && !ran(turn, "confirm_incident")) {
    return (
      call(req, "confirm_incident", {
        serviceId: target.id,
        severity,
        title: upstream
          ? `${target.id} upstream dependency failure`
          : `${target.id} ${target.activeVersion} regression at ${target.canaryWeightPct}% canary`,
        ...(upstream ? {} : { suspectedVersion: target.activeVersion }),
        blastRadiusSummary: blastRadius(rows, target),
      }) ?? { text: "confirm_incident is not available." }
    );
  }
  const confirmed = resultOf(turn.results, "confirm_incident");
  if (confirmed?.isError) return { text: `${prefix}I could not record the diagnosis: ${errorText(confirmed)}.` };
  const incidentId = reuse?.incidentId ?? String(deepFind(confirmed?.output, "incidentId") ?? "");

  const evidence = [
    `- ${svcLine(target)}${target.canaryWeightPct < 100 && target.activeVersion !== target.previousVersion ? `, ${target.activeVersion} at ${target.canaryWeightPct}% over ${target.previousVersion}` : ""}`,
    target.topError ? `- Log: "${target.topError.message}" (trace \`${target.topError.traceId}\`)` : undefined,
    ...rows.filter((row) => row.id !== target.id && row.status !== "healthy").map((row) => `- Blast radius: ${svcLine(row)}${row.topError ? `, "${row.topError.message}"` : ""}`),
    ...keyDiffLines(diff).map((line) => `- Diff: \`${line}\``),
  ].filter((line): line is string => line !== undefined);

  if (upstream) {
    return {
      text: [
        `${prefix}**${target.id}: upstream dependency failure, not a deploy.** Recorded as ${incidentId} (${severity}). I will not roll back: the last deploy is old and a rollback cannot fix a third-party outage.`,
        "",
        ...evidence,
        "",
        `**Next:** fail over to the secondary processor or queue the jobs until it recovers. When it does, run *Emit healthy canary* from the command palette (Ctrl+K or ⌘K) and ${incidentId} resolves.`,
        "",
        correlated,
      ].join("\n"),
    };
  }

  if (!ran(turn, "canary_rollback") && severity === "sev1") {
    const rollback = call(req, "canary_rollback", {
      incidentId,
      serviceId: target.id,
      targetVersion: target.previousVersion,
      rootCause,
      mitigationSoFar: [],
    });
    if (rollback) {
      return {
        ...rollback,
        text: [
          `${prefix}**${target.id} ${target.activeVersion} is the root cause.** Diagnosis recorded as ${incidentId} (${severity}), which unlocked remediation for ${target.id} only.`,
          "",
          ...evidence,
          "",
          `**Your call:** I want to roll ${target.id} back ${target.activeVersion} → ${target.previousVersion}. The approval prompt is open; the run holds until you decide.`,
        ].join("\n"),
      };
    }
  }
  const rollbackResult = resultOf(turn.results, "canary_rollback");
  if (rollbackResult) return { text: `${prefix}${rollbackReply(rollbackResult, target)}` };

  return {
    text: [
      `${prefix}**${target.id} ${target.activeVersion} is the prime suspect.** Diagnosis recorded as ${incidentId} (${severity}); remediation is unlocked for ${target.id}.`,
      "",
      ...evidence,
      "",
      severity === "sev1"
        ? `**Next:** say *roll back ${target.id}* and I'll ask for your approval.`
        : `**Next:** say *drain the canary* to move ${target.id} off ${target.activeVersion} without a rollback.`,
      "",
      correlated,
    ].join("\n"),
  };
}

function rollbackReply(result: MockModelToolResult, target?: { id: string }): string {
  if (result.isError) return `**The rollback did not run.** ${errorText(result)}`;
  const out = result.output;
  const outcome = deepFind(out, "outcome");
  const service = String(deepFind(out, "serviceId") ?? target?.id ?? "the service");
  const incidentId = String(deepFind(out, "incidentId") ?? "");
  const health = deepFind(out, "health") as { healthy?: boolean; errorRatePct?: number; p99LatencyMs?: number } | undefined;
  const healthLine =
    health && typeof health.errorRatePct === "number" && typeof health.p99LatencyMs === "number"
      ? `${pct(health.errorRatePct)} 5xx, p99 ${ms(health.p99LatencyMs)}`
      : "";
  switch (outcome) {
    case "rolled_back":
      return [
        `**Rolled back ${service} ${String(deepFind(out, "rolledBackFrom"))} → ${String(deepFind(out, "rolledBackTo"))}. It is back within SLO** (${healthLine}), verified over several health checks.`,
        "",
        `- ${incidentId} is resolved and the remediation gate is locked again.`,
        `- Postmortem **${String(deepFind(out, "postmortemId"))}** is saved: open **Postmortems** (press 3).`,
      ].join("\n");
    case "rolled_back_unhealthy":
      return `**Rolled back ${service}, but it is still outside its SLO** (${healthLine}). The deploy was not the whole story; ask me to triage ${service} again. Postmortem ${String(deepFind(out, "postmortemId"))} records what happened.`;
    case "drained":
      return `**Canary drained: ${service} sends 0% of traffic to the new version** (${healthLine}). The deploy stays in place for debugging and ${incidentId} stays open. Say *roll back ${service}* to finish the job.`;
    case "cancelled":
      return `**Rollback cancelled. Nothing changed:** ${service} keeps its canary and ${incidentId} stays open. Say *roll back ${service}* when you're ready, or *drain the canary* to stop customer impact without a rollback.`;
    default:
      return `The rollback finished with outcome \`${String(outcome)}\`.`;
  }
}

function rollback(turn: Turn): MockModelResponse {
  const { req } = turn;
  const done = resultOf(turn.results, "canary_rollback") ?? resultOf(turn.results, "rollback_release");
  if (done) return { text: rollbackReply(done) };
  const diagnosis = openDiagnosis(req);
  const named = explicitTarget(turn.message);
  if (diagnosis && (named === undefined || named === diagnosis.serviceId)) {
    if (findTool(req.tools, "canary_rollback")) {
      // Re-read the evidence first, so the rollback (and its postmortem) cites the diff.
      const version = diagnosis.suspectedVersion;
      if (version && !ran(turn, "get_deploy_diff")) {
        const diffCall = call(req, "get_deploy_diff", { serviceId: diagnosis.serviceId, version });
        if (diffCall) return diffCall;
      }
      const diff = resultOf(turn.results, "get_deploy_diff");
      const ok = diff && !diff.isError;
      const commit = ok ? String(deepFind(diff.output, "commitSha") ?? "").slice(0, 7) : "";
      const summary = ok ? String(deepFind(diff.output, "summary") ?? "") : "";
      const lines = ok ? keyDiffLines(String(deepFind(diff.output, "diff") ?? "")) : [];
      const service = turn.ctx.cluster?.services?.find((s) => s.id === diagnosis.serviceId);
      const rollbackCall = call(req, "canary_rollback", {
        incidentId: diagnosis.incidentId,
        serviceId: diagnosis.serviceId,
        ...(service ? { targetVersion: service.previousVersion } : {}),
        rootCause: `${diagnosis.serviceId} ${version ?? "the canary"}${commit ? ` (${commit})` : ""}${summary ? `, "${summary}"` : ""}, diagnosed in ${diagnosis.incidentId}.${lines.length > 0 ? ` Diff: ${lines.join(" ")}` : ""}`.slice(0, 2000),
        mitigationSoFar: service && service.canaryWeightPct === 0 ? ["Drained the canary to 0%."] : [],
      })!;
      return {
        ...rollbackCall,
        text: `**Rolling back ${diagnosis.serviceId}${version ? ` off ${version}` : ""} for ${diagnosis.incidentId}.** ${lines.length > 0 ? `The diff still shows it: \`${lines[0]}\` → \`${lines[1] ?? ""}\`. ` : ""}The approval prompt is open; the run holds until you decide.`,
      };
    }
    return {
      text: `**No rollback for ${diagnosis.serviceId}.** ${diagnosis.incidentId} is a ${diagnosis.severity} with no bad deploy behind it, so rolling back would not help. Recommended: fail over or queue work until the dependency recovers.`,
    };
  }
  return investigate(turn, "No diagnosis is on record yet, so I investigated before touching anything.");
}

function drain(turn: Turn): MockModelResponse {
  const { req } = turn;
  const done = resultOf(turn.results, "shift_canary_traffic");
  if (done) {
    if (done.isError) return { text: `**The drain did not run.** ${errorText(done)}` };
    const out = done.output;
    return {
      text: `**Drained ${String(deepFind(out, "serviceId"))} to ${String(deepFind(out, "canaryWeightPct"))}% on ${String(deepFind(out, "activeVersion"))}.** It is now ${String(deepFind(out, "status"))} at ${pct(Number(deepFind(out, "errorRatePct")))} 5xx. The deploy stays in place; say *roll back* to remove it.`,
    };
  }
  const diagnosis = openDiagnosis(req);
  if (diagnosis && findTool(req.tools, "shift_canary_traffic")) {
    return call(req, "shift_canary_traffic", {
      serviceId: diagnosis.serviceId,
      weightPct: 0,
      reason: `Stop customer impact for ${diagnosis.incidentId} while the rollback is decided.`,
    })!;
  }
  return {
    text: "**Remediation is locked.** I can only shift traffic after a diagnosis is recorded. Ask me to *investigate* first.",
  };
}

function rootCause(turn: Turn): MockModelResponse {
  const { req } = turn;
  if (!ran(turn, "workflow")) return call(req, "workflow", { js: demoCorrelationProgram() }) ?? { text: "Code Mode is not available." };
  const rows = correlation(turn.results);
  const suspect = rows?.[0];
  if (!rows || !suspect) return { text: "The correlation returned nothing usable. Ask me to investigate." };
  if (suspect.status === "healthy") {
    const latest = rows
      .filter((row) => row.latestDeploy)
      .sort((a, b) => a.latestDeploy!.minutesAgo - b.latestDeploy!.minutesAgo)[0];
    return {
      text: `**No deploy is hurting anything right now.** All ${rows.length} services are within SLO.${latest?.latestDeploy ? ` The newest deploy is ${latest.id} ${latest.latestDeploy.version} ("${latest.latestDeploy.summary}"), and its service is healthy.` : ""}`,
    };
  }
  if (isUpstream(suspect) || !suspect.deployCorrelated) {
    return {
      text: `**No deploy is the root cause.** ${svcLine(suspect)}, but its last deploy (${suspect.latestDeploy?.version ?? "unknown"}) is ${Math.round((suspect.latestDeploy?.minutesAgo ?? 0) / 1440)} days old. The logs point upstream: "${suspect.topError?.message ?? "n/a"}" (trace \`${suspect.topError?.traceId ?? "n/a"}\`). A rollback would not help.`,
    };
  }
  if (!ran(turn, "get_deploy_diff")) {
    return call(req, "get_deploy_diff", { serviceId: suspect.id, version: suspect.activeVersion }) ?? { text: "get_deploy_diff is not available." };
  }
  const diff = resultOf(turn.results, "get_deploy_diff");
  const lines = diff && !diff.isError ? keyDiffLines(String(deepFind(diff.output, "diff") ?? "")) : [];
  return {
    text: [
      `**Most likely root cause: ${suspect.id} ${suspect.activeVersion}**, "${suspect.latestDeploy?.summary ?? ""}", shipped ${suspect.latestDeploy?.minutesAgo ?? "?"} min ago at ${suspect.canaryWeightPct}% canary.`,
      "",
      `- Errors start with the canary: ${svcLine(suspect)}`,
      suspect.topError ? `- Log: "${suspect.topError.message}" (trace \`${suspect.topError.traceId}\`)` : "",
      ...lines.map((line) => `- Diff: \`${line}\``),
      ...rows.filter((row) => row.id !== suspect.id && row.status !== "healthy").map((row) => `- Spillover: ${svcLine(row)}`),
      "",
      `Ask me to *investigate* to record the diagnosis and roll it back with your approval.`,
    ]
      .filter((line, index, all) => line !== "" || (index > 0 && all[index - 1] !== ""))
      .join("\n"),
  };
}

function logs(turn: Turn): MockModelResponse {
  const { req } = turn;
  const target = focusOf(turn) ?? "checkout-api";
  const result = resultOf(turn.results, "get_service_logs");
  if (!result) return call(req, "get_service_logs", { serviceId: target, level: "warn" }) ?? { text: "get_service_logs is not available." };
  if (result.isError) return { text: `get_service_logs failed: ${errorText(result)}` };
  const entries = (deepFind(result.output, "logs") as { level: string; message: string; traceId: string }[] | undefined) ?? [];
  const service = String(deepFind(result.output, "serviceId") ?? target);
  if (entries.length === 0) return { text: `**${service} has no warnings or errors** in its recent logs. Only health checks and served requests.` };
  return {
    text: [
      `**${service}: ${entries.length} warning or error line${entries.length === 1 ? "" : "s"}**, oldest first:`,
      "",
      ...entries.slice(-5).map((entry) => `- \`${entry.level}\` ${entry.message} (trace \`${entry.traceId}\`)`),
    ].join("\n"),
  };
}

function deploys(turn: Turn): MockModelResponse {
  const { req } = turn;
  const target = focusOf(turn) ?? "checkout-api";
  const list = resultOf(turn.results, "get_recent_deploys");
  if (!list) return call(req, "get_recent_deploys", { serviceId: target }) ?? { text: "get_recent_deploys is not available." };
  if (list.isError) return { text: `get_recent_deploys failed: ${errorText(list)}` };
  const items = (deepFind(list.output, "deploys") as { version: string; summary: string; author: string; deployedAt: string }[] | undefined) ?? [];
  const latest = items[0];
  if (!latest) return { text: `No recent deploys for ${target}.` };
  const diff = resultOf(turn.results, "get_deploy_diff");
  if (!diff) return call(req, "get_deploy_diff", { serviceId: target, version: latest.version }) ?? { text: "get_deploy_diff is not available." };
  const lines = diff.isError ? [] : String(deepFind(diff.output, "diff") ?? "").split("\n").filter((line) => /^[+-](?![+-])/.test(line)).slice(0, 6);
  return {
    text: [
      `**${target} ${latest.version}** by ${latest.author}: "${latest.summary}".`,
      "",
      ...lines.map((line) => `- \`${line}\``),
      "",
      `Earlier: ${items.slice(1, 4).map((item) => `${item.version} ("${item.summary}")`).join(", ") || "none"}.`,
    ].join("\n"),
  };
}

interface ListedService {
  readonly id: ServiceId;
  readonly status: string;
  readonly errorRatePct: number;
  readonly p99LatencyMs: number;
  readonly activeVersion: string;
  readonly previousVersion: string;
  readonly canaryWeightPct: number;
}

function listed(turn: Turn): readonly ListedService[] | undefined {
  const result = resultOf(turn.results, "list_services");
  const services = result && !result.isError ? deepFind(result.output, "services") : undefined;
  return Array.isArray(services) ? (services as ListedService[]) : undefined;
}

function status(turn: Turn): MockModelResponse {
  const services = listed(turn);
  if (!services) return call(turn.req, "list_services", {}) ?? { text: "list_services is not available." };
  const impacted = services.filter((s) => s.status !== "healthy").sort((a, b) => b.errorRatePct - a.errorRatePct);
  const open = turn.ctx.records?.openIncidents ?? [];
  const gate = turn.ctx.cluster?.remediationGate;
  if (impacted.length === 0) {
    return {
      text: `**All ${services.length} services are within SLO.** Blast radius: none.${open.length > 0 ? ` ${open.length} incident${open.length === 1 ? " is" : "s are"} still open: ${open.map((i) => i.incidentId).join(", ")}.` : ""}${gate ? ` Remediation gate: ${gate}.` : ""}`,
    };
  }
  return {
    text: [
      `**Blast radius: ${impacted.length} of ${services.length} services outside SLO.**`,
      "",
      ...impacted.map((s) => `- ${svcLine(s)}${s.activeVersion !== s.previousVersion && s.canaryWeightPct < 100 ? `, canary ${s.activeVersion} at ${s.canaryWeightPct}%` : ""}`),
      `- Healthy: ${services.filter((s) => s.status === "healthy").map((s) => `\`${s.id}\``).join(", ") || "none"}`,
      "",
      open.length > 0
        ? `Open: ${open.map((i) => `${i.incidentId} (${i.serviceId}, ${i.severity})`).join(", ")}.${gate ? ` Gate ${gate}.` : ""}`
        : `No incident is recorded yet. Ask me to *investigate* ${impacted[0]!.id}.`,
    ].join("\n"),
  };
}

/** A json-render spec (ward's catalog, see `app/_lib/gen-ui.ts`) built from `list_services`. */
export function demoBriefingSpec(services: readonly ListedService[], openIncidents: readonly ContextIncident[]) {
  const impacted = services.filter((s) => s.status !== "healthy").sort((a, b) => b.errorRatePct - a.errorRatePct);
  const lead = openIncidents[0];
  const worst = impacted[0];
  const alert = lead
    ? { title: `${lead.severity.toUpperCase()} · ${lead.title}`, message: lead.blastRadiusSummary ?? `${lead.serviceId} is ${lead.status}.`, type: lead.severity === "sev1" ? "error" : "warning" }
    : worst
      ? { title: `${impacted.length} service${impacted.length === 1 ? "" : "s"} outside SLO`, message: `Worst: ${worst.id} at ${pct(worst.errorRatePct)} 5xx.`, type: "warning" }
      : { title: "All clear", message: `All ${services.length} services are within SLO.`, type: "success" };
  return {
    root: "card",
    elements: {
      card: { type: "Card", props: { title: "Incident briefing", description: "Written by the Commander from list_services", maxWidth: "full" }, children: ["body"] },
      body: { type: "Stack", props: { direction: "vertical", gap: "md" }, children: ["alert", "radius", "table"] },
      alert: { type: "Alert", props: alert },
      radius: {
        type: "Progress",
        props: { value: Math.round((impacted.length / Math.max(1, services.length)) * 100), max: 100, label: `Blast radius: ${impacted.length} of ${services.length} services` },
      },
      table: {
        type: "Table",
        props: {
          columns: ["Service", "Status", "5xx", "p99", "Release"],
          rows: services.map((s) => [
            s.id,
            s.status,
            pct(s.errorRatePct),
            ms(s.p99LatencyMs),
            s.activeVersion === s.previousVersion || s.canaryWeightPct >= 100
              ? s.activeVersion
              : s.canaryWeightPct === 0
                ? `${s.activeVersion} drained, ${s.previousVersion} serving`
                : `${s.activeVersion} @ ${s.canaryWeightPct}%`,
          ]),
        },
      },
    },
  };
}

function briefing(turn: Turn): MockModelResponse {
  const services = listed(turn);
  if (!services) return call(turn.req, "list_services", {}) ?? { text: "list_services is not available." };
  const spec = demoBriefingSpec(services, turn.ctx.records?.openIncidents ?? []);
  return { text: `Here is the briefing, live from \`list_services\`:\n\n\`\`\`json-render\n${JSON.stringify(spec, null, 2)}\n\`\`\`` };
}

function postmortem(turn: Turn): MockModelResponse {
  const records = turn.ctx.records;
  const incident = records?.lastResolvedIncident ?? undefined;
  const latest = records?.latestPostmortem ?? undefined;
  const pm = incident ? (latest?.incidentId === incident.incidentId ? latest : undefined) : latest;
  if (!incident && !pm) {
    return {
      text: "No incident has been resolved yet, so there is nothing to write up. `canary_rollback` writes a postmortem after every verified rollback: run *Deploy bad checkout* from the command palette (Ctrl+K or ⌘K) and ask me to investigate.",
    };
  }
  const id = incident?.incidentId ?? pm!.incidentId;
  const service = incident?.serviceId ?? pm!.serviceId;
  const rolledBack = pm ? ` Rolled back ${pm.rolledBackFrom} → ${pm.rolledBackTo}.` : " No rollback: the service recovered once the cause cleared.";
  const rootCause = pm?.rootCause ?? (incident?.suspectedVersion ? `Deploy ${incident.suspectedVersion} on ${service}.` : `An upstream dependency of ${service} failed; no deploy was involved.`);
  const steps = pm?.mitigationSteps ?? ["Recorded the diagnosis and held off on a rollback.", "Watched until the dependency recovered and the SLOs were met."];
  const followUps = pm
    ? `Halt a canary automatically when its 5xx crosses the SLO; add a regression test for ${pm.rolledBackFrom}'s failure mode.`
    : `Add a failover path for ${service}'s upstream and queue work while it is down.`;
  return {
    text: [
      `**Draft postmortem for ${id}** (${service})${pm ? `, from ${pm.postmortemId}` : ""}:`,
      "",
      `**Summary.** ${incident?.title ?? pm!.title.replace(/^Postmortem:\s*/, "")}.${rolledBack}`,
      "",
      `**Impact.** ${incident?.blastRadiusSummary ?? "See the incident record."}`,
      "",
      `**Root cause.** ${rootCause}`,
      "",
      "**Mitigation.**",
      ...steps.map((step, index) => `${index + 1}. ${step}`),
      "",
      `**Follow-ups.** ${followUps}`,
      ...(pm ? ["", "The stored version is in **Postmortems** (press 3)."] : []),
    ].join("\n"),
  };
}

function chat(turn: Turn, intent: "help" | "chat"): MockModelResponse {
  const services = turn.ctx.cluster?.services ?? [];
  const impacted = services.filter((s) => s.status !== "healthy");
  const now =
    services.length === 0
      ? ""
      : impacted.length === 0
        ? `\n\nRight now all ${services.length} services are within SLO.`
        : `\n\nRight now ${impacted.map(svcLine).join("; ")}. Ask me to *investigate*.`;
  const lead = intent === "chat" ? "I'm running on the offline demo script, so I only understand incident work.\n\n" : "";
  return { text: `${lead}${HELP}${now}` };
}

export function respondAsDemoCommander(req: MockModelRequest): MockModelResponse {
  const message = operatorMessage(req);
  const turn: Turn = { req, message, ctx: readClientContext(req), results: turnResults(req) };
  const intent = classifyDemoIntent(message);
  switch (intent) {
    case "note":
      return { text: `Noted on the incident timeline: "${message.replace(/^operator note[^:]*:\s*/i, "")}"` };
    case "investigate":
      return investigate(turn);
    case "rollback":
      return rollback(turn);
    case "drain":
      return drain(turn);
    case "rootcause":
      return rootCause(turn);
    case "logs":
      return logs(turn);
    case "deploys":
      return deploys(turn);
    case "status":
      return status(turn);
    case "briefing":
      return briefing(turn);
    case "postmortem":
      return postmortem(turn);
    case "help":
    case "chat":
      return chat(turn, intent);
  }
}

/**
 * The `postmortem-writer` subagent's offline stand-in. `canary_rollback` sends it the incident,
 * root cause, rollback and health as JSON and asks for `{ narrative }`; this writes a short
 * blameless narrative from exactly those fields.
 */
export function respondAsPostmortemWriter(req: MockModelRequest): MockModelResponse {
  let input: Record<string, unknown> = {};
  // eve wraps the caller's message in a subagent preamble; the JSON starts at the first brace.
  const message = operatorMessage(req);
  try {
    const parsed: unknown = JSON.parse(message.slice(message.indexOf("{")));
    if (parsed && typeof parsed === "object") input = parsed as Record<string, unknown>;
  } catch {
    // Not JSON: write the generic narrative below.
  }
  const incident = (input.incident ?? {}) as Record<string, unknown>;
  const rollback = (input.rollback ?? {}) as Record<string, unknown>;
  const health = (input.health ?? {}) as Record<string, unknown>;
  const service = String(incident.serviceId ?? "the service");
  const narrative = [
    `${String(incident.incidentId ?? "The incident")} (${String(incident.severity ?? "sev1").toUpperCase()}) hit ${service}: ${String(incident.blastRadiusSummary ?? "customer-facing errors rose above the SLO")}`,
    `ward's Commander correlated all four services in one Code Mode pass and traced it to ${String(rollback.rolledBackFrom ?? "the new release")}: ${String(input.rootCause ?? "a regression in the new release").replace(/\.?\s*$/, ".")}`,
    `After the on-call approved, ${service} was rolled back ${String(rollback.rolledBackFrom ?? "")} → ${String(rollback.rolledBackTo ?? "")} and verified ${health.healthy === true ? "healthy" : "still unhealthy"} at ${String(health.errorRatePct ?? "?")}% 5xx and ${String(health.p99LatencyMs ?? "?")} ms p99.`,
    "Nobody did anything wrong: the canary caught the regression at partial traffic, and the gate kept remediation behind a written diagnosis.",
  ].join(" ");
  // With an outputSchema, eve offers `eve__reply`; its input is the structured result.
  const reply = findTool(req.tools, "eve__reply") ?? req.tools.find((tool) => tool.name.endsWith("reply"));
  return reply ? { toolCalls: [{ name: reply.name, input: { narrative } }] } : { text: narrative };
}

export const wardDemoPostmortemWriter = mockModel({
  provider: "ward-demo",
  modelId: "offline-postmortem-writer",
  respond: respondAsPostmortemWriter,
});

export const wardDemoModel = mockModel({
  provider: "ward-demo",
  modelId: "offline-commander",
  respond: respondAsDemoCommander,
});
