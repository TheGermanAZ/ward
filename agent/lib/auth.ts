/**
 * Demo operator auth shared by the eve channel and the telemetry channel.
 *
 * Set `WARD_DEMO_TOKEN` to let the dashboard (or `curl`) call the agent with
 * `Authorization: Bearer <token>`. Every caller holding the token is the same on-call operator, so
 * they share sessions, including war-room sessions the telemetry webhook starts.
 */
import { extractBearerToken, withAuthChallenges, type AuthFn } from "eve/channels/auth";
import { timingSafeEqual } from "node:crypto";

export const DEMO_AUTHENTICATOR = "ward-demo";
export const TELEMETRY_AUTHENTICATOR = "ward-telemetry";

/** The identity the telemetry webhook uses when it opens or wakes a war-room session. */
export const TELEMETRY_SERVICE_AUTH = {
  authenticator: TELEMETRY_AUTHENTICATOR,
  principalType: "service",
  principalId: "ward-telemetry",
  attributes: { role: "pager" },
} as const;

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function demoTokenAuth(): AuthFn<Request> {
  return withAuthChallenges(
    (request: Request) => {
      const expected = process.env.WARD_DEMO_TOKEN;
      if (!expected) return null;
      const header = request.headers.get("authorization");
      if (!header) return null;
      let token: string | null;
      try {
        token = extractBearerToken(header);
      } catch {
        return null;
      }
      if (!token || !safeEqual(token, expected)) return null;
      return {
        authenticator: DEMO_AUTHENTICATOR,
        principalType: "user",
        principalId: "ward-oncall",
        attributes: { role: "incident-commander" },
      };
    },
    [{ scheme: "Bearer" }],
  );
}

/** Callers that act as the on-call operator: the demo token, or the local dev stand-in. */
export function isOperator(
  auth:
    | { readonly authenticator: string; readonly principalId: string; readonly principalType: string }
    | null
    | undefined,
): boolean {
  if (!auth) return false;
  return auth.authenticator === DEMO_AUTHENTICATOR || auth.principalId === "local-dev" || auth.principalType === "runtime";
}
