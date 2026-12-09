"use client";

import { activeTurn, activity } from "eve/events";
import type { EveMessage, EveMessagePart, EveToolPart, UseEveAgentReturn } from "eve/react";
import { Brain, ChevronRight, Cpu, LoaderCircle, Plus, Send, Sparkles, Square, Wrench } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ApprovalCard } from "./approval-card";
import { Markdown } from "./markdown";
import { cn, previewJson } from "./util";

const QUICK_PROMPTS: readonly string[] = [
  "Summarize the current blast radius across all 4 services.",
  "Which deploy is the most likely root cause, and why?",
  "Draft the postmortem for the last resolved incident.",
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
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

  const resuming = agent.status === "resuming";
  const turn = activeTurn(agent.view);
  const current = activity(agent.view);
  const busy = agent.status === "busy" || turn !== undefined;

  useEffect(() => {
    const element = scrollRef.current;
    if (element && stickToBottom.current) element.scrollTop = element.scrollHeight;
  }, [agent.messages]);

  async function submit(text: string) {
    const message = text.trim();
    if (!message || resuming) return;
    setSendError(undefined);
    setDraft("");
    stickToBottom.current = true;
    try {
      await agent.send(message);
    } catch (error) {
      setDraft(message);
      setSendError(error instanceof Error ? error.message : String(error));
    }
  }

  const respond = (answers: ReadonlyArray<{ interactionId: string; optionId?: string; text?: string }>) =>
    agent.respond(answers.map((answer) => ({ ...answer })));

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
            <button
              type="button"
              onClick={() => void agent.cancel().catch((error: unknown) => setSendError(String(error)))}
              className="inline-flex items-center gap-1 rounded-md border border-line px-2 py-1 text-[11px] text-ink-2 hover:border-crit/40 hover:text-crit"
            >
              <Square className="size-3" /> Stop
            </button>
          ) : null}
          <button
            type="button"
            onClick={onNewInvestigation}
            title="Start a fresh Commander session"
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-ink-3 hover:bg-panel-2 hover:text-ink"
          >
            <Plus className="size-3" /> New
          </button>
        </div>
      </header>

      <div
        ref={scrollRef}
        onScroll={(event) => {
          const element = event.currentTarget;
          stickToBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 64;
        }}
        className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4"
      >
        {agent.messages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 py-10 text-center">
            <p className="text-[13px] font-medium text-ink">No investigation running</p>
            <p className="max-w-[300px] text-[12px] text-ink-3">
              Start a chaos drill, then press <span className="text-ink-2">Investigate active incident</span>. The Commander triages all
              four services in Code Mode and asks you before it rolls anything back.
            </p>
            <div className="mt-2 flex flex-col gap-1.5">
              {QUICK_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  disabled={resuming}
                  onClick={() => void submit(prompt)}
                  className="rounded-md border border-line px-3 py-1.5 text-left text-[12px] text-ink-2 transition hover:border-line-strong hover:text-ink"
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        ) : (
          agent.messages.map((message) => <MessageView key={message.id} message={message} respond={respond} disabled={resuming} />)
        )}
        {busy && current.kind === "thinking" ? (
          <p className="flex items-center gap-2 font-mono text-[11px] text-ink-3">
            <LoaderCircle className="size-3 animate-spin" /> thinking…
          </p>
        ) : null}
      </div>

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
          <textarea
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
            placeholder={resuming ? "Reattaching to session…" : busy ? "Steer the Commander…" : "Ask the Commander…"}
            className="max-h-32 min-h-[22px] flex-1 resize-none bg-transparent text-[13px] text-ink placeholder:text-ink-3 focus:outline-none"
          />
          <button
            type="submit"
            disabled={resuming || draft.trim().length === 0}
            className="grid size-7 shrink-0 place-items-center rounded-md bg-ink text-canvas transition disabled:opacity-30"
          >
            <Send className="size-3.5" />
            <span className="sr-only">Send</span>
          </button>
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
  readonly respond: Parameters<typeof ApprovalCard>[0]["respond"];
  readonly disabled: boolean;
}) {
  if (message.role === "user") {
    const text = message.parts.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    return (
      <div className="flex justify-end">
        <div
          className={cn(
            "max-w-[88%] rounded-lg rounded-br-sm border border-line-strong bg-panel-2 px-3 py-2 text-[12.5px] text-ink",
            message.metadata?.status === "failed" && "border-crit/40",
            message.metadata?.status === "submitted" && "opacity-70",
          )}
        >
          <p className="mb-0.5 font-mono text-[9.5px] uppercase tracking-wider text-ink-3">Operator</p>
          <p className="whitespace-pre-wrap">{text}</p>
          {message.metadata?.status === "failed" ? <p className="mt-1 text-[11px] text-crit">Failed to send.</p> : null}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {message.parts.map((part, index) => (
        <PartView key={partKey(part, index)} part={part} respond={respond} disabled={disabled} />
      ))}
    </div>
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
  readonly respond: Parameters<typeof ApprovalCard>[0]["respond"];
  readonly disabled: boolean;
}) {
  switch (part.type) {
    case "text":
      return (
        <div className="text-[13px]">
          <Markdown source={part.text} compact />
          {part.state === "streaming" ? <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-ink-2 align-middle" /> : null}
        </div>
      );
    case "reasoning":
      return <ReasoningView text={part.text} streaming={part.state === "streaming"} />;
    case "tool":
      if (part.hidden || part.kind === "control") {
        return part.interaction ? (
          <ApprovalCard interaction={part.interaction} callName={part.name} callInput={part.input} respond={respond} disabled={disabled} />
        ) : null;
      }
      return (
        <div className="space-y-2">
          <ToolBadge part={part} />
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

function ReasoningView({ text, streaming }: { readonly text: string; readonly streaming: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-md border border-line/70 bg-panel-2/30">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left font-mono text-[10.5px] uppercase tracking-wider text-ink-3 hover:text-ink-2"
      >
        <Brain className={cn("size-3", streaming && "animate-pulse text-violet")} />
        {streaming ? "Reasoning…" : "Reasoning"}
        <ChevronRight className={cn("ml-auto size-3 transition", open && "rotate-90")} />
      </button>
      {open ? <p className="whitespace-pre-wrap border-t border-line/70 px-2.5 py-2 text-[12px] leading-relaxed text-ink-3">{text}</p> : null}
    </div>
  );
}

const TOOL_STATE_TONE: Record<string, string> = {
  streaming: "text-info border-info/30",
  requested: "text-info border-info/30",
  running: "text-info border-info/30",
  approval: "text-warn border-warn/40",
  blocked: "text-warn border-warn/40",
  completed: "text-ok border-ok/30",
  failed: "text-crit border-crit/40",
  rejected: "text-crit border-crit/40",
  cancelled: "text-ink-3 border-line",
};

const CODE_MODE = /code|workflow|bash|sandbox|script|vm/i;

function ToolBadge({ part }: { readonly part: EveToolPart }) {
  const [open, setOpen] = useState(false);
  const live = part.state === "streaming" || part.state === "requested" || part.state === "running";
  const codeMode = CODE_MODE.test(part.name);
  const tone = TOOL_STATE_TONE[part.state] ?? "text-ink-3 border-line";

  return (
    <div className="rounded-md border border-line bg-canvas/60">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left"
      >
        {part.kind === "agent" ? <Sparkles className="size-3 text-violet" /> : codeMode ? <Cpu className="size-3 text-violet" /> : <Wrench className="size-3 text-ink-3" />}
        <span className="truncate font-mono text-[11.5px] text-ink">{part.label || part.name}</span>
        {codeMode ? <span className="rounded bg-violet/15 px-1 font-mono text-[9.5px] uppercase tracking-wider text-violet">code mode</span> : null}
        {part.kind === "agent" ? <span className="rounded bg-violet/15 px-1 font-mono text-[9.5px] uppercase tracking-wider text-violet">subagent</span> : null}
        <span className={cn("ml-auto inline-flex items-center gap-1 rounded border px-1.5 font-mono text-[10px]", tone)}>
          {live ? <LoaderCircle className="size-2.5 animate-spin" /> : null}
          {part.state}
        </span>
        <ChevronRight className={cn("size-3 text-ink-3 transition", open && "rotate-90")} />
      </button>
      {open ? (
        <div className="space-y-2 border-t border-line px-2.5 py-2 font-mono text-[10.5px]">
          <IoBlock label="input" value={part.state === "streaming" ? part.inputText : part.input} />
          {part.output !== undefined ? <IoBlock label="output" value={part.output} /> : null}
          {part.error ? <IoBlock label="error" value={part.error} tone="text-crit" /> : null}
        </div>
      ) : null}
    </div>
  );
}

function IoBlock({ label, value, tone = "text-ink-2" }: { readonly label: string; readonly value: unknown; readonly tone?: string }) {
  const text = previewJson(value);
  return (
    <div>
      <p className="mb-0.5 uppercase tracking-wider text-ink-3">{label}</p>
      <pre className={cn("max-h-48 overflow-auto whitespace-pre-wrap break-all rounded border border-line bg-canvas p-1.5", tone)}>{text || "—"}</pre>
    </div>
  );
}
