import type { ToolUIPart } from "ai";
import type { EveToolPart } from "eve/react";

/** Every lifecycle state an eve call can be in, as `eve/react` renders it. */
export type EveToolState = EveToolPart["state"];

/** The AI SDK tool states that AI Elements' `Tool` / `Confirmation` components render. */
export type AiToolState = ToolUIPart["state"];

const EVE_TO_AI: { readonly [K in EveToolState]: AiToolState } = {
  // The model is still writing the call's input.
  streaming: "input-streaming",
  // The input is complete and the call is queued or executing.
  requested: "input-available",
  running: "input-available",
  // eve paused the call on an operator decision (`ctx.ask` / an approval gate).
  approval: "approval-requested",
  blocked: "approval-requested",
  completed: "output-available",
  failed: "output-error",
  // The operator declined it, or the turn was stopped before it ran: either way no output.
  rejected: "output-denied",
  cancelled: "output-denied",
};

/**
 * Map an eve call state onto the AI SDK `ToolUIPart["state"]` vocabulary, so AI Elements can
 * render eve calls without knowing about eve. Pure and total over eve's states.
 */
export function mapEveToolState(state: EveToolState): AiToolState {
  return EVE_TO_AI[state];
}

/** Whether a call in this eve state is still doing work (drives spinners and `isAnimating`). */
export function isEveToolLive(state: EveToolState): boolean {
  return state === "streaming" || state === "requested" || state === "running";
}
