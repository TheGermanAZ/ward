import { defineState } from "eve/context";

import type { ServiceId } from "../../lib/contracts";

export interface ActiveIncident {
  readonly incidentId: string;
  readonly serviceId: ServiceId;
  readonly severity: "sev1" | "sev2";
  readonly suspectedVersion?: string;
  readonly diagnosedAt: string;
}

export interface WarRoomState {
  /** `unlocked` only after `confirm_incident` records a diagnosis; remediation tools exist only then. */
  readonly remediationGate: "locked" | "unlocked";
  readonly activeIncident: ActiveIncident | null;
  readonly lastRollback: {
    readonly incidentId: string;
    readonly serviceId: ServiceId;
    readonly rolledBackFrom: string;
    readonly rolledBackTo: string;
    readonly postmortemId?: string;
    readonly at: string;
  } | null;
  /** Telemetry bytes tool calls read since the last Code Mode program settled. */
  readonly codeMode: {
    readonly pendingBytes: number;
    readonly services: readonly ServiceId[];
  };
}

/** Per-session war-room memory. Read by the remediation gates, written by `hooks/warroom.ts`. */
export const warRoomState = defineState<WarRoomState>("ward.war-room", () => ({
  remediationGate: "locked",
  activeIncident: null,
  lastRollback: null,
  codeMode: { pendingBytes: 0, services: [] },
}));
