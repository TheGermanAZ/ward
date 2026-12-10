"use client";

import { activeTurn, activity } from "eve/events";
import type { EveMessage, EveMessagePart, EveToolPart, Interaction, UseEveAgentReturn } from "eve/react";
import { Bot, Cpu, LoaderCircle, Paperclip, Plus, Radar, Send, Sparkles, Square, TriangleAlert } from "lucide-react";
import { useMemo, useState } from "react";
import { CodeBlock } from "@/components/ai-elements/code-block";
import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import { Message, MessageContent, MessageResponse } from "@/components/ai-elements/message";
import { Reasoning, ReasoningContent, ReasoningTrigger } from "@/components/ai-elements/reasoning";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { Suggestion, Suggestions } from "@/components/ai-elements/suggestion";
import { Terminal } from "@/components/ai-elements/terminal";
import { Tool, ToolContent, ToolHeader, ToolInput, ToolOutput } from "@/components/ai-elements/tool";
import { isEveToolLive, mapEveToolState } from "@/components/ai-elements/tool-state";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { splitJsonRenderSegments } from "../_lib/gen-ui";
import { ApprovalCard, IdleInterlock, type RespondFn } from "./approval-card";
import { GenUiRenderer } from "./gen-ui-renderer";
import { previewJson } from "./util";

const SUGGESTIONS: readonly string[] = [
  "Summarize the current blast radius across all 4 services.",
  "Which deploy is the most likely root cause, and why?",
  "Draft the postmortem for the last resolved incident.",
  "Show the incident briefing as a json-render card.",
];

export function CommanderStream({
  agent,
  onNewInvestigation,
  onInvestigate,
  investigating,
  activeIncidentId,
}: {
  readonly agent: UseEveAgentReturn;
  readonly onNewInvestigation: () => void;
  readonly onInvestigate: () => void;
  readonly investigating: boolean;
  readonly activeIncidentId: string | undefined;
}) {
  const [draft, setDraft] = useState("");
  const [sendError, setSendError] = useState<string | undefined>();

  const resuming = agent.status === "resuming";
  const turn = activeTurn(agent.view);
  const current = activity(agent.view);
  const busy = agent.status === "busy" || turn !== undefined;

  async function submit(text: string) {
    const message = text.trim();
    if (!message || resuming) return;
    setSendError(undefined);
    setDraft("");
    try {
      await agent.send(message);
    } catch (error) {
      setDraft(message);
      setSendError(error instanceof Error ? error.message : String(error));
    }
  }

  const respond: RespondFn = (answers) => agent.respond(answers.map((answer) => ({ ...answer })));
  const sendNote = (note: string) => {
    void agent.send(`Operator note for the incident timeline: ${note}`).catch((error: unknown) => setSendError(String(error)));
  };
  // The latest decision docks in the interlock under the composer; the stream points to it.
  const docked = useMemo(() => latestDecision(agent.messages), [agent.messages]);

  return (
    <section className="wd-panel flex min-h-0 flex-col" aria-labelledby="h-cmd">
      <div className="wd-hd items-center">
        <div className="flex min-w-0 items-center gap-2">
          <span className="grid size-6 flex-none place-items-center rounded-[7px] border border-line-strong bg-panel-2 text-info-t">
            <Bot className="size-3.5" aria-hidden />
          </span>
          <div className="min-w-0">
            <h2 id="h-cmd" className="wd-h2">
              Commander eve
            </h2>
            <p className="m-0 truncate text-[12px] text-ink-3" aria-live="polite">
              {describeActivity(current, agent.status)}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {turn !== undefined ? (
            <button type="button" className="wd-btn-s" onClick={() => void agent.cancel().catch((error: unknown) => setSendError(String(error)))}>
              <Square className="size-3" aria-hidden /> Stop
            </button>
          ) : null}
          <button type="button" className="wd-btn-s" onClick={onNewInvestigation} title="Start a fresh Commander session">
            <Plus className="size-3" aria-hidden /> New
          </button>
          <button
            type="button"
            onClick={onInvestigate}
            disabled={investigating || resuming}
            title="Triage all 4 services in Code Mode. Rollbacks wait for your approval."
            className="inline-flex items-center gap-1.5 rounded-lg bg-ink px-2.5 py-1.5 text-[12.5px] font-semibold whitespace-nowrap text-canvas transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {investigating ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden /> : <Radar className="size-3.5" aria-hidden />}
            {investigating ? "Triaging" : activeIncidentId ? "Investigate" : "Investigate cluster"}
            {activeIncidentId && !investigating ? <span className="font-mono text-[11.5px] opacity-85">{activeIncidentId}</span> : null}
          </button>
        </div>
      </div>

      <Conversation className="h-[clamp(260px,46dvh,520px)] min-h-0 flex-none rounded-lg border border-line bg-panel-2">
        <ConversationContent className="gap-3 px-3 py-3">
          {agent.messages.length === 0 ? (
            <ConversationEmptyState className="items-start p-3 text-left sm:p-5">
              <p className="m-0 text-[12.5px] text-ink-3">
                <b className="mb-0.5 block font-semibold text-ink">No investigation running</b>
                Start a chaos drill, then press Investigate. The Commander triages all 4 services in Code Mode and asks before any rollback.
              </p>
              <Suggestions className="mt-2 w-full flex-col items-stretch">
                {SUGGESTIONS.map((prompt) => (
                  <Suggestion
                    key={prompt}
                    suggestion={prompt}
                    disabled={resuming}
                    onClick={(text) => void submit(text)}
                    className="h-auto w-full justify-start rounded-lg border-line-strong bg-panel px-3 py-1.5 text-left text-[12px] font-normal whitespace-normal text-ink-2 hover:border-info hover:bg-panel hover:text-info-t dark:bg-panel dark:hover:bg-panel"
                  />
                ))}
              </Suggestions>
            </ConversationEmptyState>
          ) : (
            agent.messages.map((message) => (
              <MessageView key={message.id} message={message} respond={respond} disabled={resuming} dockedId={docked?.interaction.interactionId} />
            ))
          )}
          {busy && current.kind === "thinking" ? (
            <Shimmer as="p" duration={1.4} className="font-mono text-[12px]">
              Thinking
            </Shimmer>
          ) : null}
        </ConversationContent>
        <ConversationScrollButton className="size-7 border-line-strong bg-panel" />
      </Conversation>

      {agent.error || sendError ? (
        <p className="mt-2 mb-0 rounded-lg border border-crit bg-panel-2 px-3 py-2 font-mono text-[12px] text-crit-t" role="alert">
          {sendError ?? (agent.error instanceof Error ? agent.error.message : String(agent.error))}
        </p>
      ) : null}

      <form
        className="mt-2.5"
        onSubmit={(event) => {
          event.preventDefault();
          void submit(draft);
        }}
      >
        <div className="flex items-end gap-1.5 rounded-[9px] border border-line-strong bg-panel-2 py-1 pr-1 pl-2.5 focus-within:border-info">
          <Textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void submit(draft);
              }
            }}
            disabled={resuming}
            rows={1}
            aria-label="Message the Commander"
            placeholder={resuming ? "Reattaching to the session" : busy ? "Steer the running triage" : "Ask the Commander or steer the triage"}
            className="max-h-32 min-h-[28px] flex-1 resize-none rounded-none border-0 bg-transparent px-0 py-1 text-[12.5px] text-ink shadow-none placeholder:text-ink-3 focus-visible:ring-0 dark:bg-transparent md:text-[12.5px]"
          />
          <button type="submit" className="wd-icon-btn size-7 flex-none" disabled={resuming || draft.trim().length === 0} aria-label="Send message">
            <Send className="size-3.5" aria-hidden />
          </button>
        </div>
        <p className="mt-1 mb-0 flex justify-between gap-2 px-0.5 font-mono text-[11px] text-ink-3">
          <span>{busy ? "A message now steers the running turn." : "Enter to send, Shift+Enter for a new line"}</span>
          {agent.session?.sessionId ? <span className="truncate">session {agent.session.sessionId.slice(0, 12)}</span> : null}
        </p>
      </form>

      <div className="mt-3">
        {docked ? (
          <ApprovalCard
            interaction={docked.interaction}
            callName={docked.callName}
            callInput={docked.callInput}
            callState={docked.callState}
            respond={respond}
            onNote={sendNote}
            disabled={resuming}
          />
        ) : (
          <IdleInterlock />
        )}
      </div>
    </section>
  );
}

interface Decision {
  readonly interaction: Interaction;
  readonly callName?: string;
  readonly callInput?: unknown;
  readonly callState?: EveToolPart["state"];
}

/** The newest operator decision in the session: an open one if any, else the last settled one. */
function latestDecision(messages: readonly EveMessage[]): Decision | undefined {
  const all: Decision[] = [];
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === "tool" && part.interaction) {
        all.push({ interaction: part.interaction, callName: part.name, callInput: part.input, callState: part.state });
      } else if (part.type === "interaction" && part.request.kind !== "sign-in") {
        all.push({ interaction: part });
      }
    }
  }
  return [...all].reverse().find((decision) => decision.interaction.status !== "settled") ?? all[all.length - 1];
}

function describeActivity(current: ReturnType<typeof activity>, status: UseEveAgentReturn["status"]): string {
  if (status === "resuming") return "Reattaching to the session";
  switch (current.kind) {
    case "idle":
      return status === "busy" ? "Dispatching" : "Standing by";
    case "thinking":
      return "Reasoning";
    case "calling":
      return `Running ${current.names.join(", ")}`;
    case "waiting-on-interaction":
      return "Waiting for your approval";
    case "waiting-on-tasks":
      return `Waiting on ${current.tasks.length} task${current.tasks.length === 1 ? "" : "s"}`;
    case "compacting":
      return "Compacting context";
    default:
      return "Working";
  }
}

function MessageView({
  message,
  respond,
  disabled,
  dockedId,
}: {
  readonly message: EveMessage;
  readonly respond: RespondFn;
  readonly disabled: boolean;
  readonly dockedId: string | undefined;
}) {
  if (message.role === "user") {
    const text = message.parts.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    return (
      <Message from="user" className="max-w-[88%]">
        <MessageContent
          className={cn(
            "rounded-lg rounded-br-sm border border-line-strong bg-panel px-3 py-2 text-[12.5px] text-ink group-[.is-user]:bg-panel group-[.is-user]:px-3 group-[.is-user]:py-2",
            message.metadata?.status === "failed" && "border-crit",
            message.metadata?.status === "submitted" && "opacity-70",
          )}
        >
          <p className="text-[12px] text-ink-3">You</p>
          <p className="whitespace-pre-wrap">{text}</p>
          {message.metadata?.status === "failed" ? <p className="text-[12px] text-crit-t">Failed to send.</p> : null}
        </MessageContent>
      </Message>
    );
  }

  return (
    <Message from="assistant" className="max-w-full">
      <MessageContent className="gap-2">
        {message.parts.map((part, index) => (
          <PartView key={partKey(part, index)} part={part} respond={respond} disabled={disabled} dockedId={dockedId} />
        ))}
      </MessageContent>
    </Message>
  );
}

function partKey(part: EveMessagePart, index: number): string {
  if (part.type === "tool") return `tool-${part.callId}`;
  if (part.type === "interaction") return `ix-${part.interactionId}`;
  if ((part.type === "text" || part.type === "reasoning") && part.id) return `${part.type}-${part.id}`;
  return `${part.type}-${index}`;
}

function PartView({
  part,
  respond,
  disabled,
  dockedId,
}: {
  readonly part: EveMessagePart;
  readonly respond: RespondFn;
  readonly disabled: boolean;
  readonly dockedId: string | undefined;
}) {
  const inlineDecision = (interaction: Interaction, callName?: string, callInput?: unknown, callState?: EveToolPart["state"]) =>
    interaction.interactionId === dockedId ? (
      <DockPointer key={`dock-${interaction.interactionId}`} open={interaction.status !== "settled"} />
    ) : (
      <ApprovalCard interaction={interaction} callName={callName} callInput={callInput} callState={callState} respond={respond} disabled={disabled} />
    );
  switch (part.type) {
    case "text":
      return <ReplyText text={part.text} streaming={part.state === "streaming"} />;
    case "reasoning":
      return (
        <Reasoning isStreaming={part.state === "streaming"} defaultOpen={false} className="rounded-md border border-line bg-panel px-2.5 py-1.5">
          <ReasoningTrigger className="text-[12px] text-ink-3 hover:text-ink-2 [&_svg]:size-3" />
          <ReasoningContent className="mt-2 border-t border-line pt-2 text-[12px] leading-relaxed text-ink-2">{part.text}</ReasoningContent>
        </Reasoning>
      );
    case "tool":
      if (part.hidden || part.kind === "control") {
        return part.interaction ? inlineDecision(part.interaction, part.name, part.input, part.state) : null;
      }
      return (
        <div className="space-y-2">
          <ToolCall part={part} />
          {part.interaction ? inlineDecision(part.interaction, part.name, part.input, part.state) : null}
        </div>
      );
    case "interaction":
      if (part.request.kind === "sign-in") {
        const signIn = part.request.signIn;
        return (
          <div className="rounded-lg border border-info bg-panel px-3 py-2 text-[12px] text-ink-2">
            <p>{signIn?.instructions ?? part.request.prompt}</p>
            {signIn?.userCode ? <code className="mt-1 block font-mono text-ink">{signIn.userCode}</code> : null}
            {signIn?.url && part.status === "open" ? (
              <a href={signIn.url} target="_blank" rel="noreferrer" className="mt-1 inline-block text-info-t hover:underline">
                Sign in to {signIn.displayName ?? signIn.name}
              </a>
            ) : null}
          </div>
        );
      }
      return inlineDecision(part);
    case "file":
      return <p className="inline-flex items-center gap-1 font-mono text-[12px] text-ink-3">
          <Paperclip className="size-3" aria-hidden /> {part.filename ?? part.mediaType}
        </p>;
    default:
      return null;
  }
}

/** Where an inline decision lives once it is docked in the interlock below the composer. */
function DockPointer({ open }: { readonly open: boolean }) {
  return (
    <p className={cn("m-0 inline-flex items-center gap-1.5 text-[12px]", open ? "font-semibold text-warn-t" : "text-ink-3")}>
      <span className={cn("size-[7px] rounded-full bg-current", open && "animate-pulse-dot")} aria-hidden />
      {open ? "Decision waiting in the rollback interlock below." : "Decision recorded in the rollback interlock below."}
    </p>
  );
}

/** A reply's text: Markdown through Streamdown, with any ```json-render fences rendered as live cards. */
function ReplyText({ text, streaming }: { readonly text: string; readonly streaming: boolean }) {
  // Re-split only when the text changes; each closed fence is decoded once per change.
  const segments = useMemo(() => splitJsonRenderSegments(text), [text]);
  return (
    <div className="space-y-2 text-[13px]">
      {segments.map((segment, index) => {
        const last = index === segments.length - 1;
        switch (segment.kind) {
          case "markdown":
            return (
              <MessageResponse key={index} isAnimating={streaming && last} className="ward-markdown text-[13px] leading-relaxed text-ink-2">
                {segment.text}
              </MessageResponse>
            );
          case "spec":
            return <GenUiRenderer key={index} spec={segment.spec} loading={streaming && last} />;
          case "invalid-spec":
            return (
              <div key={index} className="space-y-1.5 rounded-md border border-warn bg-panel p-2">
                <p className="flex items-center gap-1.5 font-mono text-[12px] text-warn-t">
                  <TriangleAlert className="size-3" /> json-render spec rejected: {segment.error}
                </p>
                <CodeBlock code={segment.raw} language="json" className="max-h-40 overflow-auto text-[11px]" />
              </div>
            );
        }
      })}
    </div>
  );
}

const CODE_MODE = /code|workflow|bash|sandbox|script|vm/i;

/** One tool call as an AI Elements `Tool`; Code Mode output goes to a `Terminal`. */
function ToolCall({ part }: { readonly part: EveToolPart }) {
  const codeMode = CODE_MODE.test(part.name);
  const live = isEveToolLive(part.state);
  const errorText = part.error ? `${part.error.code}: ${part.error.message}` : undefined;
  const terminalOutput = codeMode && part.output !== undefined ? terminalTextOf(part.output) : undefined;

  return (
    <Tool className="border-line bg-panel">
      <ToolHeader
        type={`tool-${part.name}`}
        title={part.label || part.name}
        state={mapEveToolState(part.state)}
        icon={
          part.kind === "agent" ? (
            <Sparkles className="size-3 text-violet" />
          ) : codeMode ? (
            <Cpu className="size-3 text-violet" />
          ) : undefined
        }
        badges={
          <>
            {codeMode ? (
              <span className="rounded bg-panel-2 px-1 font-mono text-[11px] text-violet">Code Mode</span>
            ) : null}
            {part.kind === "agent" ? (
              <span className="rounded bg-panel-2 px-1 font-mono text-[11px] text-violet">Subagent</span>
            ) : null}
          </>
        }
      />
      <ToolContent className="border-line">
        <ToolInput input={part.state === "streaming" ? part.inputText : part.input} isAnimating={part.state === "streaming"} />
        {terminalOutput !== undefined ? (
          <div className="space-y-1.5 p-2.5 pt-0">
            <h4 className="text-[12px] font-medium text-muted-foreground">Code Mode output</h4>
            <Terminal output={terminalOutput} isStreaming={live} />
            {errorText ? <p className="font-mono text-[12px] text-crit-t">{errorText}</p> : null}
          </div>
        ) : (
          <ToolOutput output={part.output} errorText={errorText} />
        )}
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
