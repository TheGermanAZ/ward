"use client";

import { CheckIcon, CopyIcon } from "lucide-react";
import { type ComponentProps, createContext, type HTMLAttributes, useContext, useEffect, useRef, useState } from "react";
import { Streamdown } from "streamdown";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { streamdownPlugins } from "./message";

type CodeBlockContextType = { code: string };

const CodeBlockContext = createContext<CodeBlockContextType>({ code: "" });

/** Wrap `code` in a Markdown fence longer than any backtick run inside it, so nothing escapes. */
export function toFence(code: string, language: string): string {
  const longest = Math.max(2, ...Array.from(code.matchAll(/`+/g), (match) => match[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${language}\n${code}\n${fence}`;
}

export type CodeBlockProps = HTMLAttributes<HTMLDivElement> & {
  code: string;
  language: string;
  isAnimating?: boolean;
};

/**
 * A highlighted, read-only code block. Highlighting goes through Streamdown's Shiki `code`
 * plugin (and `mermaid` for diagrams), so it matches every other rendered reply.
 */
export const CodeBlock = ({ code, language, isAnimating = false, className, children, ...props }: CodeBlockProps) => (
  <CodeBlockContext.Provider value={{ code }}>
    <div
      className={cn(
        "group relative w-full overflow-hidden rounded-md border bg-background text-foreground",
        "[&_[data-streamdown=code-block]]:my-0 [&_[data-streamdown=code-block]]:border-0",
        className,
      )}
      {...props}
    >
      <Streamdown plugins={streamdownPlugins} isAnimating={isAnimating} controls={{ code: false }}>
        {toFence(code, language)}
      </Streamdown>
      {children ? <div className="absolute top-2 right-2 flex items-center gap-2">{children}</div> : null}
    </div>
  </CodeBlockContext.Provider>
);

export type CodeBlockCopyButtonProps = ComponentProps<typeof Button> & {
  onCopy?: () => void;
  onError?: (error: Error) => void;
  timeout?: number;
};

export const CodeBlockCopyButton = ({
  onCopy,
  onError,
  timeout = 2000,
  children,
  className,
  ...props
}: CodeBlockCopyButtonProps) => {
  const [isCopied, setIsCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const { code } = useContext(CodeBlockContext);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  const copyToClipboard = async () => {
    if (typeof window === "undefined" || !navigator?.clipboard?.writeText) {
      onError?.(new Error("Clipboard API not available"));
      return;
    }
    try {
      await navigator.clipboard.writeText(code);
      setIsCopied(true);
      onCopy?.();
      timer.current = window.setTimeout(() => setIsCopied(false), timeout);
    } catch (error) {
      onError?.(error as Error);
    }
  };

  const Icon = isCopied ? CheckIcon : CopyIcon;

  return (
    <Button
      className={cn("shrink-0", className)}
      onClick={() => void copyToClipboard()}
      size="icon-xs"
      variant="ghost"
      aria-label="Copy code"
      {...props}
    >
      {children ?? <Icon size={14} />}
    </Button>
  );
};
