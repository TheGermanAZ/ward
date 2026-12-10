"use client";

import { track } from "@vercel/analytics";
import type { ToolUIPart } from "ai";
import { APPROVE_OPTION_ID, DENY_OPTION_ID, type InteractionOption } from "eve/events";
import type { EveToolPart, Interaction } from "eve/react";
import { useId, useState } from "react";
import {
  Confirmation,
  ConfirmationAccepted,
  ConfirmationActions,
  ConfirmationRejected,
  ConfirmationRequest,
  type ToolUIPartApproval,
} from "@/components/ai-elements/confirmation";
import type { ServiceHealth } from "@/lib/contracts";
import { previewJson } from "./util";

export type RespondFn = (answers: ReadonlyArray<{ interactionId: string; optionId?: string; text?: string }>) => Promise<unknown>;

const DEFAULT_APPROVAL_OPTIONS: readonly InteractionOption[] = [
  { id: APPROVE_OPTION_ID, label: "Approve", style: "primary" },
  { id: DENY_OPTION_ID, label: "Reject", style: "danger" },
];

/** The `canary_rollback` durable run, step by step. */
const LADDER = [
  { step: "detect_burn", word: "5xx burn found" },
  { step: "snapshot_canary", word: "Canary saved" },
  { step: "await_approval", word: "Your call" },
  { step: "shift_traffic", word: "Traffic moves" },
  { step: "verify_slo", word: "SLO checked" },
] as const;

type StepState = "done" | "now" | "stop" | "";
type Run = "awaiting" | "shifting" | "complete" | "drained" | "declined" | "failed";

/**
 * Where an eve interaction stands, in AI Elements' `Confirmation` vocabulary. Open with no
 * answer is a request; an answer eve has not settled yet is "responded"; a settled interaction
 * is accepted (`output-available`) or anything else (`output-denied`).
 */
export function confirmationStateOf(interaction: Interaction): {
  readonly state: ToolUIPart["state"];
  readonly approval: ToolUIPartApproval;
} {
  const id = interaction.interactionId;
  if (interaction.status === "settled") {
    const approved = interaction.outcome === "accepted";
    return {
      state: approved ? "output-available" : "output-denied",
      approval: { id, approved, ...(interaction.reason ? { reason: interaction.reason } : {}) },
    };
  }
  if (interaction.answer !== undefined) {
    return { state: "approval-responded", approval: { id, approved: interaction.answer.optionId !== DENY_OPTION_ID } };
  }
  return { state: "approval-requested", approval: { id } };
}

const isStopAnswer = (optionId: string | undefined) => optionId === "cancel" || optionId === DENY_OPTION_ID;

/** Whether an interaction is the Commander asking to roll a release back. */
export function isRollbackAsk(interaction: Interaction, callName?: string): boolean {
  return /roll\s?-?back|revert|canary/i.test(`${interaction.request.title ?? ""} ${interaction.request.prompt} ${callName ?? ""}`);
}

function ladderOf(interaction: Interaction, callState: EveToolPart["state"] | undefined): readonly StepState[] {
  const optionId = interaction.answer?.optionId;
  const stopped = (interaction.status === "settled" && interaction.outcome !== "accepted") || isStopAnswer(optionId);
  if (stopped) return ["done", "done", "stop", "", ""];
  if (interaction.status !== "settled" && interaction.answer === undefined) return ["done", "done", "now", "", ""];
  if (callState === "completed") return ["done", "done", "done", "done", "done"];
  if (callState === "failed" || callState === "cancelled" || callState === "rejected") return ["done", "done", "done", "stop", ""];
  return ["done", "done", "done", "now", ""];
}

function runOf(interaction: Interaction, ladder: readonly StepState[]): Run {
  if (ladder[2] === "now") return "awaiting";
  if (ladder[2] === "stop") return "declined";
  if (ladder[3] === "stop") return "failed";
  if (ladder[4] === "done") return interaction.answer?.optionId === "drain" ? "drained" : "complete";
  return "shifting";
}

const RUN_LABEL: Record<Run, { readonly text: string; readonly tone: "" | "done" | "off" }> = {
  awaiting: { text: "Awaiting you", tone: "" },
  shifting: { text: "Shifting traffic", tone: "" },
  complete: { text: "Rolled back", tone: "done" },
  drained: { text: "Canary drained", tone: "done" },
  declined: { text: "Cancelled", tone: "off" },
  failed: { text: "Run failed", tone: "done" },
};

function hintFor(run: Run, options: readonly InteractionOption[], canaryVersion: string | undefined): string {
  switch (run) {
    case "awaiting":
      return options.some((option) => option.id === "drain")
        ? `Drain keeps ${canaryVersion ?? "the canary"} deployed at 0% for debugging. The run holds, using no compute, until you decide.`
        : "The run holds, using no compute, until you decide.";
    case "shifting":
      return "Moving traffic. The run is durable, so it resumes if this page reloads.";
    case "complete":
      return "Done. The gate relocks and the postmortem lands in Postmortems.";
    case "drained":
      return `Customer impact stopped. ${canaryVersion ?? "The canary"} stays deployed at 0% for debugging.`;
    case "failed":
      return "The run stopped before the SLO check. Ask the Commander what failed.";
    case "declined":
      return "Nothing changed. Ask the Commander to investigate again.";
  }
}

/** The look of one authored option: the decisive one dark, the alternative light, cancel as text. */
function optionClass(option: InteractionOption): string {
  if (isStopAnswer(option.id) || option.id === "cancel") return "btn ctl text";
  const decisive = option.id === APPROVE_OPTION_ID || option.id === "approve" || option.style === "primary" || option.style === "danger";
  return decisive ? "btn pill dark" : "btn pill light";
}

/**
 * The durable interlock for a `ctx.ask` / approval-gated call, in the fleet table's idiom: a
 * header with where the run stands, the call it gates, the five-step ladder, an operator note,
 * every authored option, and a hint. It stays answerable until eve settles the interaction:
 * `respond()` resolving only means eve accepted the answer, not that it decided.
 */
export function ApprovalCard({
  interaction,
  callName,
  callInput,
  callState,
  service,
  respond,
  onNote,
  disabled,
}: {
  readonly interaction: Interaction;
  readonly callName?: string;
  readonly callInput?: unknown;
  readonly callState?: EveToolPart["state"];
  /** The service the call targets, for its versions. */
  readonly service?: ServiceHealth;
  readonly respond: RespondFn;
  /** Sends an operator note to the Commander when the question itself takes no free text. */
  readonly onNote?: (note: string) => void;
  readonly disabled: boolean;
}) {
  const { request } = interaction;
  const noteId = useId();
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();

  const isRollback = isRollbackAsk(interaction, callName);
  const options = request.options && request.options.length > 0 ? request.options : request.kind === "approval" ? DEFAULT_APPROVAL_OPTIONS : [];
  const freeform = request.allowFreeform === true || options.length === 0;
  const chosen = interaction.answer?.optionId ? options.find((option) => option.id === interaction.answer?.optionId) : undefined;
  const input = recordOf(callInput);
  const { state, approval } = confirmationStateOf(interaction);
  const ladder = ladderOf(interaction, callState);
  const run: Run = isRollback
    ? runOf(interaction, ladder)
    : interaction.status === "settled"
      ? interaction.outcome === "accepted"
        ? "complete"
        : "declined"
      : interaction.answer
        ? "shifting"
        : "awaiting";
  const label = isRollback
    ? RUN_LABEL[run]
    : run === "awaiting"
      ? { text: "Awaiting you", tone: "" as const }
      : run === "shifting"
        ? { text: "Answer sent", tone: "" as const }
        : { text: cap(interaction.outcome ?? "Settled"), tone: run === "complete" ? ("done" as const) : ("off" as const) };

  // The tool writes "Roll <service> back <from> → <to>." into its prompt; that survives the rollback.
  const authored = /back\s+(\S+)\s+→\s+(\S+?)\.?$/m.exec(request.prompt);
  const canaryVersion =
    authored?.[1] ?? (service && service.activeVersion !== service.previousVersion ? service.activeVersion : undefined);
  const target = authored?.[2] ?? (typeof input?.targetVersion === "string" ? input.targetVersion : service?.previousVersion);
  const incidentId = typeof input?.incidentId === "string" ? input.incidentId : undefined;
  const rootCause = typeof input?.rootCause === "string" ? input.rootCause : undefined;
  const details = isRollback ? [] : flattenInput(callInput);

  async function submit(optionId: string | undefined) {
    setError(undefined);
    setSubmitting(optionId ?? "text");
    const text = note.trim();
    if (isRollback) {
      track("rollback_decision", { option: optionId ?? "freeform", tool: callName ?? request.kind, withNote: text.length > 0 });
    }
    try {
      const sendText = text.length > 0 && (freeform || optionId === undefined);
      await respond([{ interactionId: interaction.interactionId, ...(optionId ? { optionId } : {}), ...(sendText ? { text } : {}) }]);
      if (text.length > 0 && !sendText) onNote?.(text);
      setNote("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSubmitting(undefined);
    }
  }

  const outcome = (
    <p className="outcome">
      {interaction.status === "settled" ? "Operator chose " : "Sent "}
      <b>{chosen ? chosen.label : (interaction.answer?.text ?? interaction.reason ?? interaction.outcome)}</b>
      {chosen && interaction.answer?.text ? <>, with the note &ldquo;{interaction.answer.text}&rdquo;</> : null}.
    </p>
  );

  return (
    <section
      id={`approval-${interaction.interactionId}`}
      className="ask"
      aria-label={isRollback ? "Canary rollback approval" : "Operator decision"}
      data-run={run}
      data-agent-hidden
    >
      {isRollback && rootCause ? (
        <p className="claim" style={{ marginBottom: 20 }}>
          <b>Roll back {canaryVersion ?? service?.activeVersion ?? "the release"}.</b> {rootCause}
        </p>
      ) : null}
      <Confirmation approval={approval} state={state} className="block rounded-none border-0 bg-transparent p-0 text-[length:inherit] text-inherit">
        <div className="ask-h">
          <b>{request.title ?? (request.kind === "approval" ? "Approval required" : "The Commander asks")}</b>
          <span className={`st2 ${label.tone}`} role="status">
            {label.text}
          </span>
        </div>
        <div className="ask-b">
          {isRollback ? (
            <p className="callline">
              <span className="mono">{callName ?? "canary_rollback"}</span>
              {incidentId ? ` · ${incidentId}` : ""}
              {canaryVersion && target ? (
                <>
                  {" · "}
                  <span className="mono">
                    {canaryVersion} → {target}
                  </span>
                </>
              ) : null}
            </p>
          ) : (
            <p style={{ whiteSpace: "pre-wrap" }}>{request.prompt}</p>
          )}

          {isRollback ? (
            <ol className="ladder" aria-label="Durable run progress">
              {LADDER.map((rung, index) => (
                <li key={rung.step} data-s={ladder[index]} title={rung.step}>
                  <i className="pip" />
                  <span>
                    {rung.word}
                    <span className="sr">
                      , {rung.step},{" "}
                      {ladder[index] === "done" ? "done" : ladder[index] === "now" ? "in progress" : ladder[index] === "stop" ? "stopped" : "pending"}
                    </span>
                  </span>
                </li>
              ))}
            </ol>
          ) : null}

          {details.length > 0 ? (
            <dl className="call">
              {details.map(([key, value]) => (
                <div key={key} className="contents">
                  <dt>{key}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          ) : !isRollback && callInput !== undefined ? (
            <pre className="code">
              <span>{previewJson(callInput, 800)}</span>
            </pre>
          ) : null}

          {request.link ? (
            <a href={request.link.url} target="_blank" rel="noreferrer" className="hint" style={{ color: "var(--taste-accent)" }}>
              {request.link.label ?? request.link.url}
            </a>
          ) : null}

          <ConfirmationRequest>
            <label className="field" htmlFor={noteId}>
              <span className="sr">{options.length > 0 ? "Operator note, optional" : "Your answer"}</span>
              <input
                id={noteId}
                type="text"
                maxLength={240}
                value={note}
                onChange={(event) => setNote(event.target.value)}
                disabled={disabled}
                placeholder={options.length > 0 ? "Operator note (optional), added to the timeline" : "Type your answer"}
              />
            </label>
          </ConfirmationRequest>

          <ConfirmationActions className="acts justify-start self-auto" data-agent-confirm="Decides a production rollback; only the operator answers this">
            {options.map((option) => (
              <button
                key={option.id}
                type="button"
                className={optionClass(option)}
                title={option.description ?? option.label}
                disabled={disabled || submitting !== undefined}
                onClick={() => void submit(option.id)}
              >
                {submitting === option.id ? "Sending…" : option.label}
              </button>
            ))}
            {options.length === 0 ? (
              <button
                type="button"
                className="btn pill dark"
                disabled={disabled || submitting !== undefined || note.trim().length === 0}
                onClick={() => void submit(undefined)}
              >
                {submitting ? "Sending…" : "Send answer"}
              </button>
            ) : null}
          </ConfirmationActions>

          <ConfirmationAccepted>{outcome}</ConfirmationAccepted>
          <ConfirmationRejected>{outcome}</ConfirmationRejected>

          <p className="hint" aria-live="polite">
            {hintFor(run, options, canaryVersion)}
          </p>
          {error ? (
            <p className="err" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      </Confirmation>
    </section>
  );
}

const cap = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** Flat primitive fields of a call input, for the "what will this do" summary. */
function flattenInput(input: unknown): Array<[string, string]> {
  const record = recordOf(input);
  if (!record) return [];
  const rows: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(record)) {
    if (value === null || value === undefined) continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      rows.push([key, String(value)]);
    } else {
      return [];
    }
  }
  return rows.slice(0, 10);
}
