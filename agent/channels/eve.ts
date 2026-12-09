import { localDev, placeholderAuth, vercelOidc } from "eve/channels/auth";
import { eveChannel, type EveAuthFn } from "eve/channels/eve";

import { demoTokenAuth, isOperator, TELEMETRY_AUTHENTICATOR } from "../lib/auth";

function localDevForEvals(): EveAuthFn {
  const local = localDev();
  return async (request) => {
    const caller = await local(request);
    return caller ? { ...caller, allowToolStubs: true, allowAgentInfo: true } : null;
  };
}

export default eveChannel({
  auth: [
    // Dashboard / curl callers holding WARD_DEMO_TOKEN act as the on-call operator.
    demoTokenAuth(),
    // Lets the eve TUI and your Vercel deployments (the Next.js dashboard) reach the deployed agent.
    vercelOidc(),
    // Open on localhost for `eve dev` and `eve eval`, allowing offline tool stubs.
    localDevForEvals(),
    localDev(),
    // Rejects every other production request with a setup-focused 401.
    placeholderAuth(),
  ],
  /**
   * War-room sessions are often started by the telemetry webhook as the `ward-telemetry` service
   * principal, so the human operator is not a member. Admit operators (demo token, local dev, the
   * deployment's own runtime) to every session so they can stream it and answer rollback approvals.
   * Telemetry itself never reads sessions over HTTP, so its principal gets no extra access.
   */
  sessionAccess: (caller) => caller.authenticator !== TELEMETRY_AUTHENTICATOR && isOperator(caller),
});
