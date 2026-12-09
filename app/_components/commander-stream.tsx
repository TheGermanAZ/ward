"use client";

import { activeTurn, activity } from "eve/events";
import type { EveMessage, EveMessagePart, EveToolPart, UseEveAgentReturn } from "eve/react";
import { Cpu, Plus, Send, Sparkles, Square, TriangleAlert } from "lucide-react";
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
import { ApprovalCard, type RespondFn } from "./approval-card";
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
}: {
  readonly agent: UseEveAgentReturn;
  readonly onNewInvestigation: () => void;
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

  return (
    <section aria-label="Commander stream" className="flex h-full min-h-0 flex-col overflow-hidden rounded-xl border border-line bg-panel">
      <header className="flex items-center gap-2.5 border-b border-line px-4 py-2.5">
        <span className="relative grid size-6 place-items-center rounded-md bg-gradient-to-br from-info/30 to-violet/30 ring-1 ring-line-strong">
          <Sparkles className="size-3.5 text-ink" />
        </span>
        <div className="min-w-0 leading-tight">
          <p className="text-[13px] font-semibold">Commander</p>
          <p className="truncate font-mono text-[10.5px] text-ink-3">{describeActivity(current, agent.status)}</p>
        </div>
        <div className="ml-auto flex items-center gap-1">
          {turn !== undefined ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => void agent.cancel().catch((error: unknown) => setSendError(String(error)))}
              className="border-line bg-transparent text-[11px] text-ink-2 hover:border-crit/40 hover:bg-transparent hover:text-crit dark:bg-transparent"
            >
              <Square className="size-3" /> Stop
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={onNewInvestigation}
            title="Start a fresh Commander session"
            className="text-[11px] text-ink-3 hover:bg-panel-2 hover:text-ink"
          >
            <Plus className="size-3" /> New
          </Button>
        </div>
      </header>

      <Conversation className="min-h-0">
        <ConversationContent className="gap-4 px-4 py-4">
          {agent.messages.length === 0 ? (
            <ConversationEmptyState className="py-10">
              <p className="text-[13px] font-medium text-ink">No investigation running</p>
              <p className="max-w-[300px] text-[12px] text-ink-3">
                Start a chaos drill, then press <span className="text-ink-2">Investigate active incident</span>. The Commander triages all
                four services in Code Mode and asks you before it rolls anything back.
              </p>
              <Suggestions className="mt-2 flex-col items-stretch">
                {SUGGESTIONS.map((prompt) => (
                  <Suggestion
                    key={prompt}
                    suggestion={prompt}
                    disabled={resuming}
                    onClick={(text) => void submit(text)}
                    className="h-auto justify-start whitespace-normal rounded-md border-line bg-transparent px-3 py-1.5 text-left text-[12px] font-normal text-ink-2 hover:border-line-strong hover:bg-transparent hover:text-ink dark:bg-transparent"
                  />
                ))}
              </Suggestions>
            </ConversationEmptyState>
          ) : (
            agent.messages.map((message) => <MessageView key={message.id} message={message} respond={respond} disabled={resuming} />)
          )}
          {busy && current.kind === "thinking" ? (
            <Shimmer as="p" duration={1.4} className="font-mono text-[11px]">
              thinking…
            </Shimmer>
          ) : null}
        </ConversationContent>
        <ConversationScrollButton className="size-7 border-line bg-panel-2" />
      </Conversation>

      {agent.error || sendError ? (
        <p className="border-t border-crit/30 bg-crit/5 px-4 py-2 font-mono text-[11px] text-crit">
          {sendError ?? (agent.error instanceof Error ? agent.error.message : String(agent.error))}
        </p>
      ) : null}

      <form
        className="border-t border-line p-3"
        onSubmit={(event) => {
          event.preventDefault();
          void submit(draft);
        }}
      >
        <div className="flex items-end gap-2 rounded-lg border border-line bg-canvas px-2.5 py-2 focus-within:border-line-strong">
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
            placeholder={resuming ? "Reattaching to session…" : busy ? "Steer the Commander…" : "Ask the Commander…"}
            className="max-h-32 min-h-[22px] flex-1 resize-none rounded-none border-0 bg-transparent p-0 text-[13px] text-ink shadow-none placeholder:text-ink-3 focus-visible:ring-0 dark:bg-transparent md:text-[13px]"
          />
          <Button
            type="submit"
            size="icon-xs"
            disabled={resuming || draft.trim().length === 0}
            className="size-7 shrink-0 bg-ink text-canvas hover:bg-ink/90 disabled:opacity-30"
          >
            <Send className="size-3.5" />
            <span className="sr-only">Send</span>
          </Button>
        </div>
        <p className="mt-1.5 px-0.5 font-mono text-[10px] text-ink-3">
          {busy ? "A message now steers the running turn." : "Enter to send · Shift+Enter for a newline"}
          {agent.session?.sessionId ? <span className="float-right">session {agent.session.sessionId.slice(0, 12)}</span> : null}
        </p>
      </form>
    </section>
  );
}

function describeActivity(current: ReturnType<typeof activity>, status: UseEveAgentReturn["status"]): string {
  if (status === "resuming") return "reattaching to session…";
  switch (current.kind) {
    case "idle":
      return status === "busy" ? "dispatching…" : "standing by";
    case "thinking":
      return "reasoning…";
    case "calling":
      return `running ${current.names.join(", ")}`;
    case "waiting-on-interaction":
      return "waiting on operator decision";
    case "waiting-on-tasks":
      return `waiting on ${current.tasks.length} task${current.tasks.length === 1 ? "" : "s"}`;
    case "compacting":
      return "compacting context…";
    default:
      return "working…";
  }
}

function MessageView({
  message,
  respond,
  disabled,
}: {
  readonly message: EveMessage;
  readonly respond: RespondFn;
  readonly disabled: boolean;
}) {
  if (message.role === "user") {
    const text = message.parts.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    return (
      <Message from="user" className="max-w-[88%]">
        <MessageContent
          className={cn(
            "rounded-lg rounded-br-sm border border-line-strong bg-panel-2 px-3 py-2 text-[12.5px] text-ink group-[.is-user]:bg-panel-2 group-[.is-user]:px-3 group-[.is-user]:py-2",
            message.metadata?.status === "failed" && "border-crit/40",
            message.metadata?.status === "submitted" && "opacity-70",
          )}
        >
          <p className="font-mono text-[9.5px] uppercase tracking-wider text-ink-3">Operator</p>
          <p className="whitespace-pre-wrap">{text}</p>
          {message.metadata?.status === "failed" ? <p className="text-[11px] text-crit">Failed to send.</p> : null}
        </MessageContent>
      </Message>
    );
  }

  return (
    <Message from="assistant" className="max-w-full">
      <MessageContent className="gap-2">
        {message.parts.map((part, index) => (
          <PartView key={partKey(part, index)} part={part} respond={respond} disabled={disabled} />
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
}: {
  readonly part: EveMessagePart;
  readonly respond: RespondFn;
  readonly disabled: boolean;
}) {
  switch (part.type) {
    case "text":
      return <ReplyText text={part.text} streaming={part.state === "streaming"} />;
    case "reasoning":
      return (
        <Reasoning isStreaming={part.state === "streaming"} defaultOpen={false} className="rounded-md border border-line/70 bg-panel-2/30 px-2.5 py-1.5">
          <ReasoningTrigger className="font-mono text-[10.5px] uppercase tracking-wider text-ink-3 hover:text-ink-2 [&_svg]:size-3" />
          <ReasoningContent className="mt-2 border-t border-line/70 pt-2 text-[12px] leading-relaxed text-ink-3">{part.text}</ReasoningContent>
        </Reasoning>
      );
    case "tool":
      if (part.hidden || part.kind === "control") {
        return part.interaction ? (
          <ApprovalCard interaction={part.interaction} callName={part.name} callInput={part.input} respond={respond} disabled={disabled} />
        ) : null;
      }
      return (
        <div className="space-y-2">
          <ToolCall part={part} />
          {part.interaction ? (
            <ApprovalCard interaction={part.interaction} callName={part.name} callInput={part.input} respond={respond} disabled={disabled} />
          ) : null}
        </div>
      );
    case "interaction":
      if (part.request.kind === "sign-in") {
        const signIn = part.request.signIn;
        return (
          <div className="rounded-lg border border-info/30 bg-info/5 px-3 py-2 text-[12px] text-ink-2">
            <p>{signIn?.instructions ?? part.request.prompt}</p>
            {signIn?.userCode ? <code className="mt-1 block font-mono text-ink">{signIn.userCode}</code> : null}
            {signIn?.url && part.status === "open" ? (
              <a href={signIn.url} target="_blank" rel="noreferrer" className="mt-1 inline-block text-info hover:underline">
                Sign in to {signIn.displayName ?? signIn.name}
              </a>
            ) : null}
          </div>
        );
      }
      return <ApprovalCard interaction={part} respond={respond} disabled={disabled} />;
    case "file":
      return <p className="font-mono text-[11px] text-ink-3">📎 {part.filename ?? part.mediaType}</p>;
    default:
      return null;
  }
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
              <div key={index} className="space-y-1.5 rounded-md border border-warn/40 bg-warn/5 p-2">
                <p className="flex items-center gap-1.5 font-mono text-[10.5px] text-warn">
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
    <Tool className="border-line bg-canvas/60">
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
              <span className="rounded bg-violet/15 px-1 font-mono text-[9.5px] uppercase tracking-wider text-violet">code mode</span>
            ) : null}
            {part.kind === "agent" ? (
              <span className="rounded bg-violet/15 px-1 font-mono text-[9.5px] uppercase tracking-wider text-violet">subagent</span>
            ) : null}
          </>
        }
      />
      <ToolContent className="border-line">
        <ToolInput input={part.state === "streaming" ? part.inputText : part.input} isAnimating={part.state === "streaming"} />
        {terminalOutput !== undefined ? (
          <div className="space-y-1.5 p-2.5 pt-0">
            <h4 className="font-mono text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Code Mode output</h4>
            <Terminal output={terminalOutput} isStreaming={live} />
            {errorText ? <p className="font-mono text-[11px] text-crit">{errorText}</p> : null}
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
