"use client";

import { activeTurn, activity } from "eve/events";
import type { EveMessage, EveMessagePart, EveToolPart, Interaction, UseEveAgentReturn } from "eve/react";
import { type FormEvent, type ReactNode, useMemo, useState } from "react";
import { CodeBlock } from "@/components/ai-elements/code-block";
import { MessageResponse } from "@/components/ai-elements/message";
import { Reasoning, ReasoningContent, ReasoningTrigger } from "@/components/ai-elements/reasoning";
import { Terminal } from "@/components/ai-elements/terminal";
import { Tool, ToolContent, ToolHeader, ToolInput, ToolOutput } from "@/components/ai-elements/tool";
import { isEveToolLive, mapEveToolState } from "@/components/ai-elements/tool-state";
import type { ServiceHealth, ServiceId } from "@/lib/contracts";
import { SERVICE_ID_LIST } from "@/lib/contracts";
import { splitJsonRenderSegments } from "../_lib/gen-ui";
import { ApprovalCard, type RespondFn } from "./approval-card";
import { GenUiRenderer } from "./gen-ui-renderer";
import { nestedCalls, previewJson, summarizeNestedCalls } from "./util";

const SUGGESTIONS: readonly string[] = [
  "Summarize the current blast radius across all 4 services.",
  "Which deploy is the most likely root cause, and why?",
  "Draft the postmortem for the last resolved incident.",
  "Show the incident briefing as a json-render card.",
];

export type SendFn = (message: string, focus?: Record<string, unknown>) => Promise<void>;

// ---------------------------------------------------------------------------------------------
// Reading the session
// ---------------------------------------------------------------------------------------------

export interface Decision {
  readonly interaction: Interaction;
  readonly callName?: string;
  readonly callInput?: unknown;
  readonly callState?: EveToolPart["state"];
  /** The service and incident the gated call names, when it names them. */
  readonly serviceId?: ServiceId;
  readonly incidentId?: string;
}

function decisionOf(interaction: Interaction, callName?: string, callInput?: unknown, callState?: EveToolPart["state"]): Decision {
  const input = callInput && typeof callInput === "object" ? (callInput as Record<string, unknown>) : undefined;
  const serviceId = SERVICE_ID_LIST.find((id) => id === input?.serviceId);
  const incidentId = typeof input?.incidentId === "string" ? input.incidentId : undefined;
  return { interaction, callName, callInput, callState, ...(serviceId ? { serviceId } : {}), ...(incidentId ? { incidentId } : {}) };
}

/** The newest operator decision in the session: an open one if any, else the last settled one. */
export function latestDecision(messages: readonly EveMessage[]): Decision | undefined {
  const all: Decision[] = [];
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === "tool" && part.interaction) {
        all.push(decisionOf(part.interaction, part.name, part.input, part.state));
      } else if (part.type === "interaction" && part.request.kind !== "sign-in") {
        all.push(decisionOf(part, part.call?.name, part.call?.input));
      }
    }
  }
  return [...all].reverse().find((decision) => decision.interaction.status !== "settled") ?? all[all.length - 1];
}

const CODE_MODE = /code|workflow|bash|sandbox|script|vm/i;

/** The newest Code Mode call in the session: the program it ran and what it returned. */
export function latestCodeModeCall(messages: readonly EveMessage[]): EveToolPart | undefined {
  for (let m = messages.length - 1; m >= 0; m--) {
    const parts = messages[m]!.parts;
    for (let p = parts.length - 1; p >= 0; p--) {
      const part = parts[p]!;
      if (part.type === "tool" && CODE_MODE.test(part.name)) return part;
    }
  }
  return undefined;
}

/** The program text of a Code Mode call input, if it carries one. */
export function programOf(input: unknown): string | undefined {
  if (typeof input === "string") return input;
  if (!input || typeof input !== "object") return undefined;
  const record = input as Record<string, unknown>;
  // eve's Code Mode `workflow` tool takes its program as `js`.
  for (const key of ["js", "code", "program", "script", "source"]) {
    if (typeof record[key] === "string") return record[key] as string;
  }
  return undefined;
}

export function describeActivity(agent: UseEveAgentReturn): string {
  if (agent.status === "resuming") return "reattaching to the session";
  const current = activity(agent.view);
  switch (current.kind) {
    case "idle":
      return agent.status === "busy" ? "dispatching" : "standing by";
    case "thinking":
      return "reasoning";
    case "calling":
      return `running ${current.names.join(", ")}`;
    case "waiting-on-interaction":
      return "waiting for your decision";
    case "waiting-on-tasks":
      return `waiting on ${current.tasks.length} task${current.tasks.length === 1 ? "" : "s"}`;
    case "compacting":
      return "compacting context";
    default:
      return "working";
  }
}

export const isBusy = (agent: UseEveAgentReturn): boolean => agent.status === "busy" || activeTurn(agent.view) !== undefined;

// ---------------------------------------------------------------------------------------------
// The Commander section of the detail panel
// ---------------------------------------------------------------------------------------------

/**
 * The Commander inside the detail panel: what it claims about the entity, the decision it is
 * waiting on (when that decision concerns this entity), and the live conversation, with tool
 * calls, Code Mode output and json-render cards inline.
 */
export function CommanderSection({
  agent,
  decision,
  decisionHere,
  decisionService,
  claim,
  triage,
  onReview,
  onSend,
  onNewSession,
}: {
  readonly agent: UseEveAgentReturn;
  readonly onNewSession: () => void;
  readonly decision: Decision | undefined;
  /** Whether the decision belongs to the entity this section sits under. */
  readonly decisionHere: boolean;
  readonly decisionService: ServiceHealth | undefined;
  /** What the Commander can say about this entity before it has been asked anything. */
  readonly claim: ReactNode;
  readonly triage: { readonly label: string; readonly run: () => void } | undefined;
  readonly onReview: () => void;
  readonly onSend: SendFn;
}) {
  const [error, setError] = useState<string | undefined>();
  const resuming = agent.status === "resuming";
  const turn = activeTurn(agent.view);
  const busy = isBusy(agent);
  const thinking = busy && activity(agent.view).kind === "thinking";

  const respond: RespondFn = (answers) => agent.respond(answers.map((answer) => ({ ...answer })));
  const sendNote = (note: string) => {
    onSend(`Operator note for the incident timeline: ${note}`).catch((cause: unknown) => setError(String(cause)));
  };
  const empty = agent.messages.length === 0;

  return (
    <div className="d-sec">
      <h3>
        Commander <span aria-live="polite">{cap(describeActivity(agent))}</span>
      </h3>

      {decision && decisionHere ? (
        <ApprovalCard
          interaction={decision.interaction}
          callName={decision.callName}
          callInput={decision.callInput}
          callState={decision.callState}
          service={decisionService}
          respond={respond}
          onNote={sendNote}
          disabled={resuming}
        />
      ) : (
        <>
          {claim}
          {triage ? (
            <div className="acts acts-gap">
              <button type="button" className="btn ctl light" onClick={triage.run} disabled={busy || resuming}>
                {busy ? "The Commander is working" : triage.label}
              </button>
            </div>
          ) : null}
        </>
      )}

      {empty ? (
        <ul className="suggest" aria-label="Ask the Commander">
          {SUGGESTIONS.map((prompt) => (
            <li key={prompt}>
              <button type="button" disabled={resuming} onClick={() => void onSend(prompt).catch((cause: unknown) => setError(String(cause)))}>
                {prompt}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <div className="convo" aria-label="Commander conversation">
          {agent.messages.map((message) => (
            <MessageView
              key={message.id}
              message={message}
              respond={respond}
              disabled={resuming}
              docked={decision?.interaction.interactionId}
              dockedHere={decisionHere}
              onReview={onReview}
            />
          ))}
          {thinking ? <p className="thinking">Thinking…</p> : null}
        </div>
      )}

      {agent.error || error ? (
        <p className="err" role="alert" style={{ marginTop: 12 }}>
          {error ?? (agent.error instanceof Error ? agent.error.message : String(agent.error))}
        </p>
      ) : null}

      {!empty || turn !== undefined ? (
        <div className="acts acts-gap">
          {turn !== undefined ? (
            <button type="button" className="btn ctl light" onClick={() => void agent.cancel().catch((cause: unknown) => setError(String(cause)))}>
              Stop the turn
            </button>
          ) : null}
          {!empty ? (
            <button type="button" className="btn ctl text" onClick={onNewSession} title="Start a fresh Commander session">
              New session
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** The panel's composer: the context chip, the message, and send (or stop while a turn runs). */
export function Composer({ agent, chip, onSend }: { readonly agent: UseEveAgentReturn; readonly chip: string; readonly onSend: SendFn }) {
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | undefined>();
  const resuming = agent.status === "resuming";
  const busy = isBusy(agent);

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    const message = draft.trim();
    if (!message || resuming) return;
    setError(undefined);
    setDraft("");
    try {
      await onSend(message);
    } catch (cause) {
      setDraft(message);
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  return (
    <form className="composer" autoComplete="off" onSubmit={(event) => void submit(event)}>
      <div className="box">
        <span className="chip">{chip}</span>
        <textarea
          rows={1}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void submit();
            }
          }}
          disabled={resuming}
          aria-label="Message the Commander"
          placeholder={resuming ? "Reattaching to the session" : busy ? "Steer the running triage" : "Ask the Commander or steer the triage"}
        />
        <button className="send" type="submit" aria-label="Send to the Commander" disabled={resuming || draft.trim().length === 0}>
          <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M7 11.5v-9M3 6l4-4 4 4" />
          </svg>
        </button>
      </div>
      {error ? (
        <p className="err" role="alert">
          {error}
        </p>
      ) : busy && draft.length > 0 ? (
        <p className="hint">A message now steers the running turn.</p>
      ) : null}
    </form>
  );
}

// ---------------------------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------------------------

function MessageView({
  message,
  respond,
  disabled,
  docked,
  dockedHere,
  onReview,
}: {
  readonly message: EveMessage;
  readonly respond: RespondFn;
  readonly disabled: boolean;
  readonly docked: string | undefined;
  readonly dockedHere: boolean;
  readonly onReview: () => void;
}) {
  if (message.role === "user") {
    const text = message.parts.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    return (
      <div className="msg-you" data-status={message.metadata?.status}>
        {text}
        {message.metadata?.status === "failed" ? <small>Failed to send.</small> : null}
      </div>
    );
  }
  const nested = nestedCalls(message.parts);
  return (
    <div className="msg-cmd">
      {message.parts.map((part, index) =>
        isNestedCall(part) ? null : (
          <PartView
            key={partKey(part, index)}
            part={part}
            nested={part.type === "tool" ? nested.get(part.callId) : undefined}
            respond={respond}
            disabled={disabled}
            docked={docked}
            dockedHere={dockedHere}
            onReview={onReview}
          />
        ),
      )}
    </div>
  );
}

/** A call a Code Mode program made inside its VM. It folds into its parent's card unless it needs a decision. */
const isNestedCall = (part: EveMessagePart): boolean => part.type === "tool" && part.parentCallId !== undefined && part.interaction === undefined;

function partKey(part: EveMessagePart, index: number): string {
  if (part.type === "tool") return `tool-${part.callId}`;
  if (part.type === "interaction") return `ix-${part.interactionId}`;
  if ((part.type === "text" || part.type === "reasoning") && part.id) return `${part.type}-${part.id}`;
  return `${part.type}-${index}`;
}

function PartView({
  part,
  nested,
  respond,
  disabled,
  docked,
  dockedHere,
  onReview,
}: {
  readonly part: EveMessagePart;
  readonly nested: readonly EveToolPart[] | undefined;
  readonly respond: RespondFn;
  readonly disabled: boolean;
  readonly docked: string | undefined;
  readonly dockedHere: boolean;
  readonly onReview: () => void;
}) {
  const inlineDecision = (interaction: Interaction, callName?: string, callInput?: unknown, callState?: EveToolPart["state"]) =>
    interaction.interactionId === docked ? (
      <DockNote key={`dock-${interaction.interactionId}`} open={interaction.status !== "settled"} here={dockedHere} onReview={onReview} />
    ) : (
      <ApprovalCard interaction={interaction} callName={callName} callInput={callInput} callState={callState} respond={respond} disabled={disabled} />
    );
  switch (part.type) {
    case "text":
      return <ReplyText text={part.text} streaming={part.state === "streaming"} />;
    case "reasoning":
      return (
        <Reasoning isStreaming={part.state === "streaming"} defaultOpen={false} className="mb-0">
          <ReasoningTrigger className="text-[13px] text-[var(--taste-ink-faint)] hover:text-[var(--taste-ink)] [&_svg]:size-3" />
          <ReasoningContent className="mt-2 text-[13px] leading-[20px] text-[var(--taste-ink-soft)]">{part.text}</ReasoningContent>
        </Reasoning>
      );
    case "tool":
      if (part.hidden || part.kind === "control") {
        return part.interaction ? inlineDecision(part.interaction, part.name, part.input, part.state) : null;
      }
      return (
        <div className="grid gap-2.5">
          <ToolCall part={part} nested={nested} />
          {part.interaction ? inlineDecision(part.interaction, part.name, part.input, part.state) : null}
        </div>
      );
    case "interaction":
      if (part.request.kind === "sign-in") {
        const signIn = part.request.signIn;
        return (
          <div className="claim">
            <p className="m-0">{signIn?.instructions ?? part.request.prompt}</p>
            {signIn?.userCode ? <code className="mt-1 block">{signIn.userCode}</code> : null}
            {signIn?.url && part.status === "open" ? (
              <a href={signIn.url} target="_blank" rel="noreferrer" className="btn ctl light mt-2">
                Sign in to {signIn.displayName ?? signIn.name}
              </a>
            ) : null}
          </div>
        );
      }
      return inlineDecision(part, part.call?.name, part.call?.input);
    case "file":
      return <p className="dock-note mono">{part.filename ?? part.mediaType}</p>;
    default:
      return null;
  }
}

/** Where an inline decision lives once it is docked at the top of its service's Commander. */
function DockNote({ open, here, onReview }: { readonly open: boolean; readonly here: boolean; readonly onReview: () => void }) {
  if (here) return <p className={open ? "dock-note open" : "dock-note"}>{open ? "Your decision is waiting above." : "Decision recorded above."}</p>;
  return (
    <p className={open ? "dock-note open" : "dock-note"}>
      {open ? "A decision is waiting for you. " : "Decision recorded. "}
      <button type="button" className="btn text" style={{ font: "inherit", color: "var(--taste-accent)", padding: 0 }} onClick={onReview}>
        {open ? "Review it" : "Open it"}
      </button>
    </p>
  );
}

/** A reply's text: Markdown through Streamdown, with any ```json-render fences rendered as live cards. */
function ReplyText({ text, streaming }: { readonly text: string; readonly streaming: boolean }) {
  const segments = useMemo(() => splitJsonRenderSegments(text), [text]);
  return (
    <div className="grid gap-2.5">
      {segments.map((segment, index) => {
        const last = index === segments.length - 1;
        switch (segment.kind) {
          case "markdown":
            return (
              <MessageResponse key={index} isAnimating={streaming && last} className="ward-markdown">
                {segment.text}
              </MessageResponse>
            );
          case "spec":
            return <GenUiRenderer key={index} spec={segment.spec} loading={streaming && last} />;
          case "invalid-spec":
            return (
              <div key={index} className="grid gap-1.5">
                <p className="err">json-render spec rejected: {segment.error}</p>
                <CodeBlock code={segment.raw} language="json" className="max-h-40 overflow-auto text-[11px]" />
              </div>
            );
        }
      })}
    </div>
  );
}

/** One tool call as an AI Elements `Tool`; Code Mode output goes to a `Terminal`. */
function ToolCall({ part, nested }: { readonly part: EveToolPart; readonly nested?: readonly EveToolPart[] }) {
  const codeMode = CODE_MODE.test(part.name);
  const live = isEveToolLive(part.state);
  const errorText = part.error ? `${part.error.code}: ${part.error.message}` : undefined;
  const terminalOutput = codeMode && part.output !== undefined ? terminalTextOf(part.output) : undefined;

  return (
    <Tool className="mb-0 rounded-[8px] border-0 bg-[var(--taste-panel)] shadow-[0_0_0_1px_var(--taste-line)]">
      <ToolHeader
        type={`tool-${part.name}`}
        title={part.label || part.name}
        state={mapEveToolState(part.state)}
        badges={
          codeMode ? (
            <span className="font-mono text-[11px] text-[var(--taste-ink-faint)]">
              Code Mode{nested && nested.length > 0 ? ` · ${nested.length} calls in the VM` : ""}
            </span>
          ) : part.kind === "agent" ? (
            <span className="font-mono text-[11px] text-[var(--taste-ink-faint)]">Subagent</span>
          ) : null
        }
      />
      <ToolContent className="border-[var(--taste-line)]">
        <ToolInput input={part.state === "streaming" ? part.inputText : part.input} isAnimating={part.state === "streaming"} />
        {terminalOutput !== undefined ? (
          <div className="space-y-1.5 p-2.5 pt-0">
            <Terminal output={terminalOutput} isStreaming={live} />
            {errorText ? <p className="err">{errorText}</p> : null}
          </div>
        ) : (
          <ToolOutput output={part.output} errorText={errorText} />
        )}
        {nested && nested.length > 0 ? (
          <p className="dock-note mono px-2.5 pb-2.5">
            {nested.length} call{nested.length === 1 ? "" : "s"} inside the VM: {summarizeNestedCalls(nested)}
          </p>
        ) : null}
      </ToolContent>
    </Tool>
  );
}

/**
 * The console text of a Code Mode result: its stdout / log reduction when it has one, else the
 * result as bounded JSON.
 */
export function terminalTextOf(output: unknown): string {
  if (typeof output === "string") return output;
  if (output && typeof output === "object" && !Array.isArray(output)) {
    const record = output as Record<string, unknown>;
    const streams = ["stdout", "logs", "log", "output", "stderr"]
      .map((key) => record[key])
      .filter((value): value is string => typeof value === "string" && value.length > 0);
    if (streams.length > 0) return streams.join("\n");
  }
  return previewJson(output, 4000);
}

const cap = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
