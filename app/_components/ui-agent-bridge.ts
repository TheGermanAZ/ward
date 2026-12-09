"use client";

import { createAgent, registerTools } from "@ui-sdk/react/agent";
import { useEffect } from "react";

type UiAgent = ReturnType<typeof createAgent>;

declare global {
  interface Window {
    /** The war-room's ui-sdk agent bridge: `snapshot()`, `act()`, `query()` over its components. */
    wardUiAgent?: UiAgent;
  }
}

let bridge: UiAgent | undefined;

/**
 * Anything marked `data-agent-confirm` (chaos drills) waits for a person, so the bridge refuses
 * those steps rather than answering for the operator. Rollback decisions are not ui-sdk
 * components at all: they stay with the operator in the Commander's approval cards.
 */
const allow = (step: { readonly confirm?: string }) => !step.confirm;

/**
 * Mount the `@ui-sdk/react/agent` bridge once per page (it registers the ui-sdk components on
 * the page as they mount: the ops drawer and its tabs, the service cards' collapsibles and
 * tooltips) and expose it to browser agents through WebMCP where the browser supports it.
 */
export function useUiAgentBridge(): void {
  useEffect(() => {
    bridge ??= createAgent({ allow });
    window.wardUiAgent = bridge;
    const unregister = registerTools(bridge, { allow });
    return () => {
      unregister();
      if (window.wardUiAgent === bridge) delete window.wardUiAgent;
    };
  }, []);
}
