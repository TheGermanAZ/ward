"use client";

import { APPROVE_OPTION_ID, DENY_OPTION_ID, type InteractionOption } from "eve/events";
import type { Interaction } from "eve/react";
import { Ban, Check, LoaderCircle, ShieldCheck, Undo2 } from "lucide-react";
import { useState } from "react";
import { cn, previewJson } from "./util";

export type RespondFn = (answers: ReadonlyArray<{ interactionId: string; optionId?: string; text?: string }>) => Promise<unknown>;

const DEFAULT_APPROVAL_OPTIONS: readonly InteractionOption[] = [
  { id: APPROVE_OPTION_ID, label: "Approve", style: "primary" },
  { id: DENY_OPTION_ID, label: "Reject", style: "danger" },
];

/**
 * Inline card for a `ctx.ask` / approval-gated call. It stays answerable until eve settles the
 * interaction — `respond()` resolving only means eve accepted the answer, not that it decided.
 */
export function ApprovalCard({
  interaction,
  callName,
  callInput,
  respond,
  disabled,
}: {
  readonly interaction: Interaction;
  readonly callName?: string;
  readonly callInput?: unknown;
  readonly respond: RespondFn;
  readonly disabled: boolean;
}) {
  const { request } = interaction;
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();

  const haystack = `${request.title ?? ""} ${request.prompt} ${callName ?? ""}`;
  const isRollback = /roll\s?-?back|revert|canary/i.test(haystack);
  const options = request.options && request.options.length > 0 ? request.options : request.kind === "approval" ? DEFAULT_APPROVAL_OPTIONS : [];
  const freeform = request.allowFreeform === true || options.length === 0;
  const settled = interaction.status === "settled";
  const pendingAnswer = !settled && interaction.answer !== undefined;
  const chosen = interaction.answer?.optionId ? options.find((option) => option.id === interaction.answer?.optionId) : undefined;
  const details = flattenInput(callInput);

  async function submit(optionId: string | undefined) {
    setError(undefined);
    setSubmitting(optionId ?? "text");
    try {
      const text = note.trim();
      await respond([{ interactionId: interaction.interactionId, ...(optionId ? { optionId } : {}), ...(text ? { text } : {}) }]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSubmitting(undefined);
    }
  }

  return (
    <section
      id={`approval-${interaction.interactionId}`}
      aria-label={isRollback ? "Rollback approval" : "Operator decision"}
      className={cn(
        "scroll-mt-24 overflow-hidden rounded-lg border",
        settled
          ? interaction.outcome === "accepted"
            ? "border-ok/30 bg-ok/[0.03]"
            : "border-line bg-panel-2/40"
          : "border-warn/50 bg-warn/[0.04] shadow-[0_0_0_3px_rgb(245_165_36/0.08)]",
      )}
    >
      <header className="flex items-center gap-2 border-b border-line/70 px-3 py-2">
        {isRollback ? <Undo2 className="size-3.5 text-warn" /> : <ShieldCheck className="size-3.5 text-warn" />}
        <p className="text-[12px] font-semibold text-ink">
          {request.title ?? (isRollback ? "Canary rollback approval" : request.kind === "approval" ? "Approval required" : "Commander question")}
        </p>
        <span className="ml-auto font-mono text-[10px] uppercase tracking-wider">
          {settled ? (
            <span className={interaction.outcome === "accepted" ? "text-ok" : "text-ink-3"}>{interaction.outcome}</span>
          ) : pendingAnswer ? (
            <span className="text-info">answer submitted</span>
          ) : (
            <span className="inline-flex items-center gap-1 text-warn">
              <span className="size-1.5 animate-pulse-dot rounded-full bg-warn" /> awaiting operator
            </span>
          )}
        </span>
      </header>

      <div className="space-y-2.5 px-3 py-2.5">
        <p className="whitespace-pre-wrap text-[12.5px] leading-relaxed text-ink-2">{request.prompt}</p>

        {details.length > 0 ? (
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 rounded-md border border-line bg-canvas px-2.5 py-2 font-mono text-[11px]">
            {details.map(([key, value]) => (
              <div key={key} className="contents">
                <dt className="text-ink-3">{key}</dt>
                <dd className="break-all text-ink">{value}</dd>
              </div>
            ))}
          </dl>
        ) : callInput !== undefined ? (
          <pre className="max-h-40 overflow-auto rounded-md border border-line bg-canvas p-2 font-mono text-[11px] text-ink-2">{previewJson(callInput, 800)}</pre>
        ) : null}

        {request.link ? (
          <a href={request.link.url} target="_blank" rel="noreferrer" className="inline-block text-[12px] text-info hover:underline">
            {request.link.label ?? request.link.url}
          </a>
        ) : null}

        {settled ? (
          <p className="text-[11.5px] text-ink-3">
            {interaction.outcome === "accepted" || interaction.outcome === "declined" ? "Operator chose " : "Closed: "}
            <span className="font-medium text-ink-2">{chosen?.label ?? interaction.answer?.text ?? interaction.reason ?? interaction.outcome}</span>
            {chosen && interaction.answer?.text ? <span> — “{interaction.answer.text}”</span> : null}
          </p>
        ) : (
          <>
            {freeform ? (
              <textarea
                value={note}
                onChange={(event) => setNote(event.target.value)}
                rows={2}
                disabled={disabled}
                placeholder={options.length > 0 ? "Optional note for the Commander…" : "Type your answer…"}
                className="w-full resize-none rounded-md border border-line bg-canvas px-2.5 py-1.5 text-[12px] text-ink placeholder:text-ink-3 focus:border-line-strong focus:outline-none"
              />
            ) : null}
            <div className="flex flex-wrap gap-1.5">
              {options.map((option) => {
                // The tool's authored style wins; ids only fill in for bare approval prompts.
                const style = option.style ?? (option.id === APPROVE_OPTION_ID ? "primary" : option.id === DENY_OPTION_ID ? "danger" : "default");
                const destructiveConfirm = style === "danger" && option.id === APPROVE_OPTION_ID;
                const primary = style === "primary" || destructiveConfirm;
                const danger = style === "danger";
                return (
                  <button
                    key={option.id}
                    type="button"
                    title={option.description}
                    disabled={disabled || submitting !== undefined}
                    onClick={() => void submit(option.id)}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[12px] font-semibold transition disabled:cursor-not-allowed disabled:opacity-50",
                      destructiveConfirm
                        ? "bg-crit text-white hover:brightness-110"
                        : primary
                        ? "bg-ok text-canvas hover:brightness-110"
                        : danger
                          ? "border border-crit/40 text-crit hover:bg-crit/10"
                          : "border border-line text-ink-2 hover:border-line-strong hover:text-ink",
                    )}
                  >
                    {submitting === option.id ? (
                      <LoaderCircle className="size-3.5 animate-spin" />
                    ) : destructiveConfirm ? (
                      <Undo2 className="size-3.5" />
                    ) : primary ? (
                      <Check className="size-3.5" />
                    ) : danger ? (
                      <Ban className="size-3.5" />
                    ) : null}
                    {primary && isRollback && option.label === "Approve" ? "Approve rollback" : option.label}
                  </button>
                );
              })}
              {options.length === 0 ? (
                <button
                  type="button"
                  disabled={disabled || submitting !== undefined || note.trim().length === 0}
                  onClick={() => void submit(undefined)}
                  className="inline-flex items-center gap-1.5 rounded-md bg-ink px-3 py-1.5 text-[12px] font-semibold text-canvas disabled:opacity-40"
                >
                  {submitting ? <LoaderCircle className="size-3.5 animate-spin" /> : null}
                  Send answer
                </button>
              ) : null}
            </div>
            {error ? <p className="font-mono text-[11px] text-crit">{error}</p> : null}
          </>
        )}
      </div>
    </section>
  );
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
