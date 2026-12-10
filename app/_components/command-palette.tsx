"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";

export interface Command {
  readonly key: string;
  readonly group: string;
  readonly label: string;
  readonly em?: string;
  /** The tool, id or state the command maps to, shown on the right. */
  readonly tag?: string;
  readonly on?: boolean;
  readonly disabled?: boolean;
  /** Writes to the live cluster: a person runs it, never the page agent. */
  readonly confirm?: string;
  readonly run: () => void;
}

/**
 * ⌘K: chaos drills, Commander actions and jumps in one list. Used many times a day, so it opens
 * and closes without animation; it owns the keyboard while open and hands focus back on close.
 */
export function CommandPalette({ commands, onClose }: { readonly commands: readonly Command[]; readonly onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const returnTo = useRef<Element | null>(null);
  const listId = useId();

  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    return commands.filter((c) => !q || `${c.label} ${c.em ?? ""} ${c.tag ?? ""} ${c.group}`.toLowerCase().includes(q));
  }, [commands, query]);
  const active = Math.min(index, Math.max(0, items.length - 1));

  useEffect(() => {
    returnTo.current = document.activeElement;
    inputRef.current?.focus();
    return () => {
      const back = returnTo.current;
      if (back instanceof HTMLElement && document.contains(back)) back.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    listRef.current?.querySelector(`[data-i="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  function run(i: number) {
    const command = items[i];
    if (!command || command.disabled) return;
    onClose();
    command.run();
  }

  let group = "";
  return (
    <div
      className="scrim"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="pal" role="dialog" aria-modal="true" aria-label="Command palette">
        <div className="pal-in">
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden>
            <circle cx="7" cy="7" r="4.5" />
            <path d="m10.5 10.5 3 3" />
          </svg>
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={items.length > 0 ? `${listId}-${active}` : undefined}
            placeholder="Run a drill, triage, or jump to…"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setIndex(0);
            }}
            onKeyDown={(event) => {
              const n = Math.max(1, items.length);
              if (event.key === "ArrowDown" || (event.ctrlKey && event.key === "n")) {
                event.preventDefault();
                setIndex((active + 1) % n);
              } else if (event.key === "ArrowUp" || (event.ctrlKey && event.key === "p")) {
                event.preventDefault();
                setIndex((active - 1 + n) % n);
              } else if (event.key === "Enter") {
                event.preventDefault();
                run(active);
              } else if (event.key === "Escape") {
                event.preventDefault();
                onClose();
              }
            }}
          />
          <kbd className="k">Esc</kbd>
        </div>
        <ul className="pal-list" id={listId} role="listbox" aria-label="Commands" ref={listRef}>
          {items.length === 0 ? (
            <li className="pal-empty">No command matches &ldquo;{query.trim()}&rdquo;.</li>
          ) : (
            items.map((command, i) => {
              const head = command.group !== group ? (group = command.group) : undefined;
              return (
                <PaletteRow
                  key={command.key}
                  head={head}
                  id={`${listId}-${i}`}
                  i={i}
                  command={command}
                  selected={i === active}
                  onHover={() => i !== active && setIndex(i)}
                  onRun={() => run(i)}
                />
              );
            })
          )}
        </ul>
      </div>
    </div>
  );
}

function PaletteRow({
  head,
  id,
  i,
  command,
  selected,
  onHover,
  onRun,
}: {
  readonly head: string | undefined;
  readonly id: string;
  readonly i: number;
  readonly command: Command;
  readonly selected: boolean;
  readonly onHover: () => void;
  readonly onRun: () => void;
}) {
  return (
    <>
      {head ? (
        <li className="pal-g" role="presentation">
          {head}
        </li>
      ) : null}
      <li
        className="pal-i"
        role="option"
        id={id}
        data-i={i}
        aria-selected={selected}
        aria-disabled={command.disabled || undefined}
        data-agent-confirm={command.confirm}
        onPointerMove={onHover}
        onClick={onRun}
      >
        <span className="lbl">
          {command.label}
          {command.em ? <em>{command.em}</em> : null}
        </span>
        {command.on ? <span className="on">Active</span> : null}
        {command.tag ? <span className="pid">{command.tag}</span> : null}
      </li>
    </>
  );
}
