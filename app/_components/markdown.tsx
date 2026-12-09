import type { ReactNode } from "react";

/**
 * A small, safe Markdown renderer for postmortems and agent replies. It builds React elements
 * (never raw HTML), covering headings, lists, fenced code, quotes, rules, tables, and inline
 * code/bold/italic/links.
 */
export function Markdown({ source, compact = false }: { readonly source: string; readonly compact?: boolean }) {
  return <div className={compact ? "space-y-2" : "space-y-3"}>{renderBlocks(source)}</div>;
}

function renderBlocks(source: string): ReactNode[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const out: ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    if (/^\s*$/.test(line)) {
      i += 1;
      continue;
    }

    const fence = /^\s*```(\S*)/.exec(line);
    if (fence) {
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i]!)) {
        body.push(lines[i]!);
        i += 1;
      }
      i += 1;
      const lang = fence[1] ?? "";
      out.push(
        <pre
          key={key++}
          className="overflow-x-auto rounded-md border border-line bg-canvas p-3 font-mono text-[12px] leading-relaxed text-ink-2"
        >
          {lang === "diff" ? <DiffLines text={body.join("\n")} /> : <code>{body.join("\n")}</code>}
        </pre>,
      );
      continue;
    }

    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      const cls =
        level === 1
          ? "text-lg font-semibold tracking-tight text-ink"
          : level === 2
            ? "mt-4 border-b border-line pb-1 text-sm font-semibold uppercase tracking-wider text-ink-2"
            : "text-sm font-semibold text-ink";
      out.push(
        <p key={key++} className={cls} role="heading" aria-level={level}>
          {inline(heading[2]!)}
        </p>,
      );
      i += 1;
      continue;
    }

    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      out.push(<hr key={key++} className="border-line" />);
      i += 1;
      continue;
    }

    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i]!)) {
        body.push(lines[i]!.replace(/^\s*>\s?/, ""));
        i += 1;
      }
      out.push(
        <blockquote key={key++} className="border-l-2 border-info/60 pl-3 text-ink-2">
          {inline(body.join(" "))}
        </blockquote>,
      );
      continue;
    }

    if (/^\s*\|.*\|\s*$/.test(line)) {
      const rows: string[][] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]!)) {
        const cells = lines[i]!.trim().slice(1, -1).split("|").map((cell) => cell.trim());
        if (!cells.every((cell) => /^:?-{2,}:?$/.test(cell))) rows.push(cells);
        i += 1;
      }
      const [head, ...rest] = rows;
      out.push(
        <div key={key++} className="overflow-x-auto rounded-md border border-line">
          <table className="w-full text-left text-[12px]">
            {head ? (
              <thead className="bg-panel-2 text-ink-2">
                <tr>
                  {head.map((cell, index) => (
                    <th key={index} className="px-2.5 py-1.5 font-medium">
                      {inline(cell)}
                    </th>
                  ))}
                </tr>
              </thead>
            ) : null}
            <tbody>
              {rest.map((row, rowIndex) => (
                <tr key={rowIndex} className="border-t border-line">
                  {row.map((cell, index) => (
                    <td key={index} className="px-2.5 py-1.5 text-ink-2">
                      {inline(cell)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    const listMatch = /^\s*([-*+]|\d+[.)])\s+/.exec(line);
    if (listMatch) {
      const ordered = /\d/.test(listMatch[1]!);
      const items: string[] = [];
      while (i < lines.length && /^\s*([-*+]|\d+[.)])\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*([-*+]|\d+[.)])\s+/, ""));
        i += 1;
      }
      const ListTag = ordered ? "ol" : "ul";
      out.push(
        <ListTag
          key={key++}
          className={`${ordered ? "list-decimal" : "list-disc"} space-y-1 pl-5 text-ink-2 marker:text-ink-3`}
        >
          {items.map((item, index) => (
            <li key={index}>{inline(item.replace(/^\[( |x)\]\s+/i, (_, mark: string) => (mark.trim() ? "✓ " : "☐ ")))}</li>
          ))}
        </ListTag>,
      );
      continue;
    }

    const paragraph: string[] = [];
    while (
      i < lines.length &&
      !/^\s*$/.test(lines[i]!) &&
      !/^(#{1,4})\s|^\s*```|^\s*>|^\s*([-*+]|\d+[.)])\s+|^\s*\|.*\|\s*$/.test(lines[i]!)
    ) {
      paragraph.push(lines[i]!);
      i += 1;
    }
    out.push(
      <p key={key++} className="leading-relaxed text-ink-2">
        {inline(paragraph.join(" "))}
      </p>,
    );
  }

  return out;
}

const INLINE = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\s][^*]*\*|_[^_\s][^_]*_)|(\[[^\]]+\]\([^)\s]+\))/g;

function inline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const match of text.matchAll(INLINE)) {
    const index = match.index ?? 0;
    if (index > last) nodes.push(text.slice(last, index));
    const token = match[0];
    if (match[1]) {
      nodes.push(
        <code key={key++} className="rounded bg-panel-2 px-1 py-px font-mono text-[0.85em] text-ink">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (match[2]) {
      nodes.push(
        <strong key={key++} className="font-semibold text-ink">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (match[3]) {
      nodes.push(<em key={key++}>{token.slice(1, -1)}</em>);
    } else if (match[4]) {
      const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(token);
      const href = link?.[2] ?? "";
      const safe = /^(https?:|\/|#)/.test(href);
      nodes.push(
        safe ? (
          <a key={key++} href={href} target="_blank" rel="noreferrer" className="text-info underline-offset-2 hover:underline">
            {link?.[1]}
          </a>
        ) : (
          <span key={key++}>{link?.[1]}</span>
        ),
      );
    }
    last = index + token.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

export function DiffLines({ text }: { readonly text: string }) {
  return (
    <code>
      {text.split("\n").map((line, index) => {
        const tone = line.startsWith("+++") || line.startsWith("---")
          ? "text-ink-3"
          : line.startsWith("+")
            ? "bg-ok/10 text-ok"
            : line.startsWith("-")
              ? "bg-crit/10 text-crit"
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
