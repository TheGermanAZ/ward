"use client";

import { Streamdown } from "streamdown";
import { streamdownPlugins } from "@/components/ai-elements/message";
import { cn } from "@/lib/utils";

/**
 * Markdown for postmortems and agent replies, rendered by Streamdown: GFM tables, task lists,
 * Shiki-highlighted code (`@streamdown/code`) and Mermaid diagrams (`@streamdown/mermaid`).
 * Streamdown builds React elements and hardens links, so model output never becomes raw HTML.
 */
export function Markdown({
  source,
  compact = false,
  isAnimating = false,
  className,
}: {
  readonly source: string;
  readonly compact?: boolean;
  readonly isAnimating?: boolean;
  readonly className?: string;
}) {
  return (
    <Streamdown
      plugins={streamdownPlugins}
      isAnimating={isAnimating}
      className={cn(
        "ward-markdown text-ink-2 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
        compact ? "space-y-2 text-[13px] leading-relaxed" : "space-y-3 leading-relaxed",
        className,
      )}
    >
      {source}
    </Streamdown>
  );
}

/** A unified diff, one line per row, tinted by add / remove / hunk. */
export function DiffLines({ text }: { readonly text: string }) {
  return (
    <code>
      {text.split("\n").map((line, index) => {
        const tone =
          line.startsWith("+++") || line.startsWith("---")
            ? "text-ink-3"
            : line.startsWith("+")
              ? "bg-ok/10 text-ok-t"
              : line.startsWith("-")
                ? "bg-crit/10 text-crit-t"
                : line.startsWith("@@")
                  ? "text-violet"
                  : "text-ink-2";
        return (
          <span key={index} className={`block px-1 ${tone}`}>
            {line || " "}
          </span>
        );
      })}
    </code>
  );
}
