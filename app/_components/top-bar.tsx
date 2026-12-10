"use client";

import { useSyncExternalStore } from "react";

export type Surface = "fleet" | "incidents" | "postmortems";

export const SURFACES: ReadonlyArray<{ readonly id: Surface; readonly label: string; readonly key: string }> = [
  { id: "fleet", label: "Fleet", key: "1" },
  { id: "incidents", label: "Incidents", key: "2" },
  { id: "postmortems", label: "Postmortems", key: "3" },
];

export interface WaitingReading {
  readonly text: string;
  readonly active: boolean;
  readonly title?: string;
}

const subscribeNothing = () => () => {};
/** ⌘K on Apple platforms, Ctrl K elsewhere; the server renders the Apple form. */
function usePaletteKey(): string {
  return useSyncExternalStore(
    subscribeNothing,
    () => (/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl K"),
    () => "⌘K",
  );
}

export function TopBar({
  surface,
  onSurface,
  sync,
  waiting,
  onWaiting,
  onPalette,
}: {
  readonly surface: Surface;
  readonly onSurface: (surface: Surface) => void;
  readonly sync: string;
  readonly waiting: WaitingReading;
  readonly onWaiting: () => void;
  readonly onPalette: () => void;
}) {
  const paletteKey = usePaletteKey();
  return (
    <header className="top">
      <a
        className="brand"
        href="#fleet"
        aria-label="ward, Fleet"
        onClick={(event) => {
          event.preventDefault();
          onSurface("fleet");
        }}
      >
        <svg viewBox="0 0 18 18" aria-hidden>
          <rect x="2" y="2" width="14" height="14" rx="1.5" fill="#171717" />
          <path d="M5.5 9h7" stroke="#fff" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
        ward <small>Chaos Cluster</small>
      </a>
      <nav className="nav" role="tablist" aria-label="Surfaces">
        {SURFACES.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={surface === item.id}
            aria-keyshortcuts={item.key}
            onClick={() => onSurface(item.id)}
          >
            {item.label} <kbd className="k">{item.key}</kbd>
          </button>
        ))}
      </nav>
      <div className="top-right">
        <span className="sync" aria-live="off">
          {sync}
        </span>
        <button
          type="button"
          className={waiting.active ? "waiting" : "waiting idle"}
          disabled={!waiting.active}
          title={waiting.title}
          onClick={onWaiting}
        >
          <span>Commander:</span> {waiting.text}
        </button>
        <button type="button" className="search" aria-keyshortcuts="Meta+K Control+K" aria-label="Open the command palette" onClick={onPalette}>
          <svg viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden>
            <circle cx="6" cy="6" r="4" />
            <path d="m9 9 3 3" />
          </svg>
          <span>Run a drill, triage, or jump to…</span>
          <kbd className="k">{paletteKey}</kbd>
        </button>
      </div>
    </header>
  );
}
