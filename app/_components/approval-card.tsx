"use client";

import { track } from "@vercel/analytics";
import type { ToolUIPart } from "ai";
import { APPROVE_OPTION_ID, DENY_OPTION_ID, type InteractionOption } from "eve/events";
import type { EveToolPart, Interaction } from "eve/react";
import { Check, ChevronsDown, Info, LoaderCircle, ShieldCheck, Undo2, X } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import {
  Confirmation,
  ConfirmationAccepted,
  ConfirmationAction,
  ConfirmationActions,
  ConfirmationRejected,
  ConfirmationRequest,
  ConfirmationTitle,
  type ToolUIPartApproval,
} from "@/components/ai-elements/confirmation";
import { cn } from "@/lib/utils";
import { previewJson } from "./util";

export type RespondFn = (answers: ReadonlyArray<{ interactionId: string; optionId?: string; text?: string }>) => Promise<unknown>;

const DEFAULT_APPROVAL_OPTIONS: readonly InteractionOption[] = [
  { id: APPROVE_OPTION_ID, label: "Approve", style: "primary" },
  { id: DENY_OPTION_ID, label: "Reject", style: "danger" },
];

/** The `canary_rollback` durable run, as the interlock shows it. */
const LADDER = [
  { step: "detect_burn", word: "5xx burn found" },
  { step: "snapshot_canary", word: "Canary saved" },
  { step: "await_approval", word: "Your call" },
  { step: "shift_traffic", word: "Traffic moves" },
  { step: "verify_slo", word: "SLO checked" },
] as const;

type StepState = "done" | "now" | "stop" | "";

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

function isStopAnswer(optionId: string | undefined): boolean {
  return optionId === "cancel" || optionId === DENY_OPTION_ID;
}

/** The five-step ladder for a rollback interaction, from the interaction and its tool call. */
function ladderOf(interaction: Interaction, callState: EveToolPart["state"] | undefined): readonly StepState[] {
  const optionId = interaction.answer?.optionId;
  const stopped = (interaction.status === "settled" && interaction.outcome !== "accepted") || isStopAnswer(optionId);
  if (stopped) return ["done", "done", "stop", "", ""];
  if (interaction.status !== "settled" && interaction.answer === undefined) return ["done", "done", "now", "", ""];
  if (callState === "completed") return ["done", "done", "done", "done", "done"];
  if (callState === "failed" || callState === "cancelled" || callState === "rejected") return ["done", "done", "done", "stop", ""];
  // Answered; the durable run is moving traffic and then checking the SLO.
  return ["done", "done", "done", "now", ""];
}

function runLabel(interaction: Interaction, ladder: readonly StepState[]): { readonly text: string; readonly tone: string; readonly run: string } {
  if (ladder[2] === "now") return { text: "Awaiting operator", tone: "text-warn-t", run: "awaiting" };
  if (ladder[2] === "stop") return { text: interaction.status === "settled" && interaction.outcome !== "accepted" ? "Closed" : "Cancelled", tone: "text-ink-3", run: "declined" };
  if (ladder[4] === "done") return { text: "Rolled back", tone: "text-ok-t", run: "complete" };
  if (ladder[3] === "stop") return { text: "Run failed", tone: "text-crit-t", run: "declined" };
  return { text: "Shifting traffic", tone: "text-info-t", run: "shifting" };
}

/**
 * Tactile hardware switch styling over the shadcn `Button` `ghost` variant (which sets no base
 * background), merged with twMerge so these fills win in both finishes.
 */
const HW_BASE =
  "h-auto min-h-10 gap-[7px] rounded-[9px] border px-2.5 py-1.5 text-[13px] font-semibold transition-[transform,box-shadow,filter] active:translate-y-0.5 disabled:opacity-100 disabled:shadow-none disabled:border-line disabled:bg-panel disabled:bg-none disabled:text-ink-3";
const HW_KEY =
  "border-key-edge bg-key-bot bg-gradient-to-b from-key-top to-key-bot text-ink shadow-[0_2px_0_var(--key-edge),inset_0_1px_0_var(--key-hi)] hover:bg-key-bot hover:text-ink hover:brightness-105 dark:hover:bg-key-bot";
const HW_APPROVE =
  "col-span-full border-crit-fill bg-crit-fill text-on-crit shadow-[0_2px_0_color-mix(in_srgb,var(--crit-fill)_60%,#000)] hover:bg-crit-fill hover:text-on-crit hover:brightness-110 dark:hover:bg-crit-fill";
const HW_PRIMARY =
  "col-span-full border-ok-fill bg-ok-fill text-on-ok shadow-[0_2px_0_color-mix(in_srgb,var(--ok-fill)_60%,#000)] hover:bg-ok-fill hover:text-on-ok hover:brightness-110 dark:hover:bg-ok-fill";

/**
 * The durable interlock for a `ctx.ask` / approval-gated call, built on AI Elements'
 * `Confirmation`. It keeps every authored option (approve / drain / cancel …) and an operator
 * note, and stays answerable until eve settles the interaction: `respond()` resolving only means
 * eve accepted the answer, not that it decided.
 */
export function ApprovalCard({
  interaction,
  callName,
  callInput,
  callState,
  respond,
  onNote,
  disabled,
}: {
  readonly interaction: Interaction;
  readonly callName?: string;
  readonly callInput?: unknown;
  readonly callState?: EveToolPart["state"];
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

  const haystack = `${request.title ?? ""} ${request.prompt} ${callName ?? ""}`;
  const isRollback = /roll\s?-?back|revert|canary/i.test(haystack);
  const options = request.options && request.options.length > 0 ? request.options : request.kind === "approval" ? DEFAULT_APPROVAL_OPTIONS : [];
  const freeform = request.allowFreeform === true || options.length === 0;
  const settled = interaction.status === "settled";
  const chosen = interaction.answer?.optionId ? options.find((option) => option.id === interaction.answer?.optionId) : undefined;
  const details = flattenInput(callInput);
  const { state, approval } = confirmationStateOf(interaction);
  const ladder = ladderOf(interaction, callState);
  const status = isRollback
    ? runLabel(interaction, ladder)
    : settled
      ? { text: interaction.outcome ?? "Settled", tone: interaction.outcome === "accepted" ? "text-ok-t" : "text-ink-3", run: interaction.outcome === "accepted" ? "complete" : "declined" }
      : interaction.answer
        ? { text: "Answer sent", tone: "text-info-t", run: "shifting" }
        : { text: "Awaiting operator", tone: "text-warn-t", run: "awaiting" };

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

  const outcomeLine = (
    <p className="m-0 text-[12px] text-ink-2">
      {settled ? "Operator chose " : "Sent "}
      <b className="font-semibold">{chosen ? switchLabel(chosen, isRollback) : (interaction.answer?.text ?? interaction.reason ?? interaction.outcome)}</b>
      {chosen && interaction.answer?.text ? <>, with the note &ldquo;{interaction.answer.text}&rdquo;</> : null}.
    </p>
  );

  return (
    <section
      id={`approval-${interaction.interactionId}`}
      aria-label={isRollback ? "Canary rollback approval" : "Operator decision"}
      className="wd-lock scroll-mt-24"
      data-run={status.run}
      data-agent-hidden
    >
      <Confirmation approval={approval} state={state} className="block rounded-none border-0 bg-transparent p-0 text-ink">
        <header className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line bg-panel px-3 py-2.5">
          {isRollback ? <Undo2 className="size-3.5 flex-none text-warn-t" aria-hidden /> : <ShieldCheck className="size-3.5 flex-none text-warn-t" aria-hidden />}
          <b className="min-w-0 text-[13px] font-semibold break-words">
            {isRollback ? "Canary rollback approval" : (request.title ?? (request.kind === "approval" ? "Approval required" : "Commander question"))}
          </b>
          <span className={cn("ml-auto inline-flex items-center gap-1.5 text-[12px] font-semibold whitespace-nowrap", status.tone)} role="status">
            <span className={cn("size-[7px] rounded-full bg-current", status.run === "awaiting" && "animate-pulse-dot")} aria-hidden />
            {status.text}
          </span>
        </header>

        <div className="grid gap-2.5 px-3 pt-2.5 pb-3">
          <ConfirmationTitle className="m-0 block text-[12.5px] leading-relaxed whitespace-pre-wrap text-ink-2">
            {isRollback && callName ? (
              <>
                <code className="font-mono text-[12px] font-medium text-ink">{callName}</code>
                {": "}
              </>
            ) : null}
            {request.prompt}
          </ConfirmationTitle>

          {isRollback ? (
            <ol className="wd-ladder" aria-label="Durable run progress">
              {LADDER.map((rung, index) => (
                <li key={rung.step} data-s={ladder[index]}>
                  <span className="wd-pip">{ladder[index] === "done" ? <Check className="size-2.5" strokeWidth={2.6} aria-hidden /> : null}</span>
                  <span>{rung.step}</span>
                  <span className="wd-ladder-word">
                    {rung.word}
                    <span className="sr-only">
                      {ladder[index] === "done" ? ", done" : ladder[index] === "now" ? ", in progress" : ladder[index] === "stop" ? ", stopped" : ", pending"}
                    </span>
                  </span>
                </li>
              ))}
            </ol>
          ) : null}

          {details.length > 0 ? (
            <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 rounded-lg border border-line bg-panel px-2.5 py-2 font-mono text-[11.5px]">
              {details.map(([key, value]) => (
                <div key={key} className="contents">
                  <dt className="text-ink-3">{key}</dt>
                  <dd className="m-0 break-all text-ink">{value}</dd>
                </div>
              ))}
            </dl>
          ) : callInput !== undefined ? (
            <pre className="m-0 max-h-40 overflow-auto rounded-lg border border-line bg-panel p-2 font-mono text-[11.5px] text-ink-2">{previewJson(callInput, 800)}</pre>
          ) : null}

          {request.link ? (
            <a href={request.link.url} target="_blank" rel="noreferrer" className="text-[12px] text-info-t hover:underline">
              {request.link.label ?? request.link.url}
            </a>
          ) : null}

          <ConfirmationRequest>
            {freeform || isRollback ? (
              <div>
                <label htmlFor={noteId} className="mb-1 block text-[12px] text-ink-3">
                  {options.length > 0 ? "Operator note, optional. The Commander adds it to the incident timeline." : "Your answer"}
                </label>
                <input
                  id={noteId}
                  type="text"
                  maxLength={240}
                  value={note}
                  onChange={(event) => setNote(event.target.value)}
                  disabled={disabled}
                  placeholder={options.length > 0 ? "Example: rc1 changed the cart serializer" : "Type your answer"}
                  className="w-full rounded-lg border border-line-strong bg-panel px-2.5 py-[7px] text-[12.5px] text-ink outline-none placeholder:text-ink-3 focus-visible:border-info disabled:opacity-60"
                />
              </div>
            ) : null}
          </ConfirmationRequest>

          <ConfirmationActions className="grid grid-cols-2 gap-2" data-agent-confirm="Decides a production rollback; only the operator answers this">
            {options.map((option) => {
              // The tool's authored style wins; ids only fill in for bare approval prompts.
              const style = option.style ?? (option.id === APPROVE_OPTION_ID ? "primary" : option.id === DENY_OPTION_ID ? "danger" : "default");
              const approve = option.id === APPROVE_OPTION_ID || option.id === "approve";
              const look = approve && (style === "danger" || isRollback) ? HW_APPROVE : style === "primary" ? HW_PRIMARY : HW_KEY;
              return (
                <ConfirmationAction
                  key={option.id}
                  title={option.description ?? option.label}
                  disabled={disabled || submitting !== undefined}
                  onClick={() => void submit(option.id)}
                  variant="ghost"
                  className={cn(HW_BASE, look)}
                >
                  {submitting === option.id ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden /> : switchIcon(option, approve)}
                  {switchLabel(option, isRollback)}
                </ConfirmationAction>
              );
            })}
            {options.length === 0 ? (
              <ConfirmationAction
                disabled={disabled || submitting !== undefined || note.trim().length === 0}
                onClick={() => void submit(undefined)}
                variant="ghost"
                className={cn(HW_BASE, HW_KEY, "col-span-full")}
              >
                {submitting ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden /> : null}
                Send answer
              </ConfirmationAction>
            ) : null}
          </ConfirmationActions>

          <ConfirmationAccepted>{outcomeLine}</ConfirmationAccepted>
          <ConfirmationRejected>{outcomeLine}</ConfirmationRejected>

          <p className="m-0 flex items-start gap-1.5 text-[12px] leading-snug text-ink-3" aria-live="polite">
            <Info className="mt-0.5 size-3 flex-none" aria-hidden />
            {hintFor(status.run, options)}
          </p>

          {error ? <p className="m-0 font-mono text-[12px] text-crit-t">{error}</p> : null}
        </div>
      </Confirmation>
    </section>
  );
}

/** The resting interlock when no rollback is open. */
export function IdleInterlock() {
  return (
    <section className="wd-lock" data-run="idle" aria-label="Canary rollback approval">
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line bg-panel px-3 py-2.5">
        <Undo2 className="size-3.5 flex-none text-ink-3" aria-hidden />
        <b className="text-[13px] font-semibold">Canary rollback approval</b>
        <span className="ml-auto inline-flex items-center gap-1.5 text-[12px] font-semibold text-ink-3">
          <span className="size-[7px] rounded-full bg-current" aria-hidden />
          No run
        </span>
      </header>
      <div className="grid gap-2.5 px-3 pt-2.5 pb-3">
        <p className="m-0 text-[12.5px] leading-relaxed text-ink-2">
          No rollback requested. <code className="font-mono text-[12px] font-medium text-ink">canary_rollback</code> asks here when the Commander wants
          one.
        </p>
        <ol className="wd-ladder" aria-label="Durable run progress">
          {LADDER.map((rung) => (
            <li key={rung.step} data-s="">
              <span className="wd-pip" />
              <span>{rung.step}</span>
              <span className="wd-ladder-word">{rung.word}</span>
            </li>
          ))}
        </ol>
        <p className="m-0 flex items-start gap-1.5 text-[12px] leading-snug text-ink-3">
          <Info className="mt-0.5 size-3 flex-none" aria-hidden />
          The switches unlock when the Commander requests a rollback.
        </p>
      </div>
    </section>
  );
}

function switchLabel(option: InteractionOption, isRollback: boolean): string {
  if (!isRollback) return option.label;
  if (option.id === "approve" || option.id === APPROVE_OPTION_ID) return "Approve rollback";
  if (option.id === "drain") return "Drain canary";
  if (option.id === "cancel" || option.id === DENY_OPTION_ID) return "Cancel";
  return option.label;
}

function switchIcon(option: InteractionOption, approve: boolean): ReactNode {
  if (approve) return <Undo2 className="size-3.5" aria-hidden />;
  if (option.id === "drain") return <ChevronsDown className="size-3.5" aria-hidden />;
  if (option.id === "cancel" || option.id === DENY_OPTION_ID || option.style === "danger") return <X className="size-3.5" aria-hidden />;
  return <Check className="size-3.5" aria-hidden />;
}

function hintFor(run: string, options: readonly InteractionOption[]): string {
  switch (run) {
    case "awaiting":
      return options.some((option) => option.id === "drain")
        ? "Drain moves canary traffic back to the stable version but keeps the canary deployed for debugging."
        : "The run holds, using no compute, until you decide.";
    case "shifting":
      return "Moving traffic. The run is durable, so it resumes if this page reloads.";
    case "complete":
      return "Done. The gate relocks and the postmortem lands in Postmortems.";
    default:
      return "Nothing changed. Press Investigate to ask again.";
  }
}

/** Flat primitive fields of a call input, for the "what will this rollback do" summary. */
function flattenInput(input: unknown): Array<[string, string]> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return [];
  const rows: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (value === null || value === undefined) continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      rows.push([key, String(value)]);
    } else {
      return [];
    }
  }
  return rows.slice(0, 10);
}
