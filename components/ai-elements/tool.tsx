"use client";

import type { ToolUIPart } from "ai";
import {
  CheckCircleIcon,
  ChevronDownIcon,
  CircleIcon,
  ClockIcon,
  LoaderCircleIcon,
  WrenchIcon,
  XCircleIcon,
} from "lucide-react";
import { type ComponentProps, isValidElement, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { cn } from "@/lib/utils";
import { CodeBlock } from "./code-block";

export type ToolProps = ComponentProps<typeof Collapsible>;

export const Tool = ({ className, ...props }: ToolProps) => (
  <Collapsible className={cn("not-prose mb-1 w-full rounded-md border", className)} {...props} />
);

export type ToolHeaderProps = {
  title?: string;
  type: ToolUIPart["type"] | `tool-${string}`;
  state: ToolUIPart["state"];
  className?: string;
  /** Leading icon; defaults to a wrench. */
  icon?: ReactNode;
  /** Extra chips after the title, like a "code mode" tag. */
  badges?: ReactNode;
};

const STATUS_LABEL: Record<ToolUIPart["state"], string> = {
  "input-streaming": "Pending",
  "input-available": "Running",
  "approval-requested": "Awaiting Approval",
  "approval-responded": "Responded",
  "output-available": "Completed",
  "output-error": "Error",
  "output-denied": "Denied",
};

const STATUS_ICON: Record<ToolUIPart["state"], ReactNode> = {
  "input-streaming": <CircleIcon className="size-3.5" />,
  "input-available": <LoaderCircleIcon className="size-3.5 animate-spin" />,
  "approval-requested": <ClockIcon className="size-3.5 text-warn" />,
  "approval-responded": <CheckCircleIcon className="size-3.5 text-info" />,
  "output-available": <CheckCircleIcon className="size-3.5 text-ok" />,
  "output-error": <XCircleIcon className="size-3.5 text-crit" />,
  "output-denied": <XCircleIcon className="size-3.5 text-warn" />,
};

export const getStatusBadge = (status: ToolUIPart["state"]) => (
  <Badge className="gap-1 rounded-full px-1.5 font-mono text-[10px]" variant="secondary">
    {STATUS_ICON[status]}
    {STATUS_LABEL[status]}
  </Badge>
);

export const ToolHeader = ({ className, title, type, state, icon, badges, ...props }: ToolHeaderProps) => (
  <CollapsibleTrigger
    className={cn("group/tool flex w-full items-center justify-between gap-3 px-2.5 py-1.5", className)}
    {...props}
  >
    <div className="flex min-w-0 items-center gap-2">
      {icon ?? <WrenchIcon className="size-3.5 text-muted-foreground" />}
      <span className="truncate font-mono text-[11.5px] font-medium">{title ?? type.split("-").slice(1).join("-")}</span>
      {badges}
    </div>
    <div className="flex shrink-0 items-center gap-1.5">
      {getStatusBadge(state)}
      <ChevronDownIcon className="size-3.5 text-muted-foreground transition-transform group-data-[state=open]/tool:rotate-180" />
    </div>
  </CollapsibleTrigger>
);

export type ToolContentProps = ComponentProps<typeof CollapsibleContent>;

export const ToolContent = ({ className, ...props }: ToolContentProps) => (
  <CollapsibleContent
    className={cn(
      "border-t text-popover-foreground outline-none data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0",
      className,
    )}
    {...props}
  />
);

export type ToolInputProps = ComponentProps<"div"> & {
  input: unknown;
  isAnimating?: boolean;
};

export const ToolInput = ({ className, input, isAnimating, ...props }: ToolInputProps) => (
  <div className={cn("space-y-1.5 overflow-hidden p-2.5", className)} {...props}>
    <h4 className="font-mono text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Parameters</h4>
    <CodeBlock
      code={typeof input === "string" ? input : (JSON.stringify(input, null, 2) ?? "")}
      language={typeof input === "string" ? "text" : "json"}
      isAnimating={isAnimating}
      className="max-h-56 overflow-auto text-[11px]"
    />
  </div>
);

export type ToolOutputProps = ComponentProps<"div"> & {
  output: ReactNode | unknown;
  errorText: ToolUIPart["errorText"];
};

export const ToolOutput = ({ className, output, errorText, ...props }: ToolOutputProps) => {
  if (!(output || errorText)) return null;

  let body: ReactNode;
  if (isValidElement(output)) {
    body = output;
  } else if (typeof output === "object" && output !== null) {
    body = <CodeBlock code={JSON.stringify(output, null, 2) ?? ""} language="json" className="max-h-72 overflow-auto text-[11px]" />;
  } else if (typeof output === "string") {
    body = <CodeBlock code={output} language="text" className="max-h-72 overflow-auto text-[11px]" />;
  } else {
    body = <div>{output as ReactNode}</div>;
  }

  return (
    <div className={cn("space-y-1.5 p-2.5", className)} {...props}>
      <h4 className="font-mono text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
        {errorText ? "Error" : "Result"}
      </h4>
      <div
        className={cn(
          "overflow-x-auto rounded-md text-xs [&_table]:w-full",
          errorText ? "bg-destructive/10 text-destructive" : "bg-muted/50 text-foreground",
        )}
      >
        {errorText && <div className="p-2 font-mono text-[11px]">{errorText}</div>}
        {body}
      </div>
    </div>
  );
};
