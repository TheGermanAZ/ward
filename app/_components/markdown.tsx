"use client";

import { Streamdown } from "streamdown";
import { streamdownPlugins } from "@/components/ai-elements/message";
import { cn } from "@/lib/utils";

/**
 * Markdown for postmortems, rendered by Streamdown: GFM tables, task lists, Shiki-highlighted
 * code (`@streamdown/code`) and Mermaid diagrams (`@streamdown/mermaid`). Streamdown builds React
 * elements and hardens links, so stored text never becomes raw HTML.
 */
export function Markdown({ source, className }: { readonly source: string; readonly className?: string }) {
  return (
    <Streamdown plugins={streamdownPlugins} className={cn("ward-markdown space-y-3 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0", className)}>
      {source}
    </Streamdown>
  );
}
