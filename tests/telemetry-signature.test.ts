import { createHmac } from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import {
  signTelemetryPayload,
  verifyTelemetrySignature,
  verifyTelemetrySignatureEffect,
} from "../agent/lib/chaos-cluster";

const SECRET = "ward-test-secret";
const BODY = JSON.stringify({ event: "deploy.canary_update", serviceId: "checkout-api", healthy: true });

function expected(body: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

describe("HMAC SHA-256 telemetry signatures", () => {
  it.effect("signs as sha256=<hex> over the raw body", () =>
    Effect.sync(() => {
      const sig = signTelemetryPayload(BODY, SECRET);
      expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);
      expect(sig).toBe(expected(BODY, SECRET));
    }),
  );

  it.effect("accepts a valid signature", () =>
    Effect.sync(() => {
      expect(verifyTelemetrySignature(BODY, signTelemetryPayload(BODY, SECRET), SECRET)).toBe(true);
      expect(verifyTelemetrySignature(BODY, expected(BODY, SECRET), SECRET)).toBe(true);
    }),
  );

  it.effect("rejects a signature made with another secret", () =>
    Effect.sync(() => {
      expect(verifyTelemetrySignature(BODY, signTelemetryPayload(BODY, "other-secret"), SECRET)).toBe(false);
    }),
  );

  it.effect("rejects a tampered body", () =>
    Effect.sync(() => {
      const sig = signTelemetryPayload(BODY, SECRET);
      const tampered = BODY.replace('"healthy":true', '"healthy":false');
      expect(verifyTelemetrySignature(tampered, sig, SECRET)).toBe(false);
    }),
  );

  it.effect("rejects re-serialized JSON: the signature covers raw bytes, not the parsed object", () =>
    Effect.sync(() => {
      const sig = signTelemetryPayload(BODY, SECRET);
      const reformatted = JSON.stringify(JSON.parse(BODY), null, 2);
      expect(verifyTelemetrySignature(reformatted, sig, SECRET)).toBe(false);
    }),
  );

  it.effect.each([
    ["missing header", null],
    ["empty header", ""],
    ["prefix only", "sha256="],
    ["wrong length", "sha256=abcd"],
    ["non-hex digest", `sha256=${"z".repeat(64)}`],
    ["wrong algorithm prefix", expected(BODY, SECRET).replace("sha256=", "sha1=")],
  ] as const)("rejects a malformed signature: %s", ([_label, header]) =>
    Effect.sync(() => {
      expect(verifyTelemetrySignature(BODY, header, SECRET)).toBe(false);
    }),
  );
});

describe("verifyTelemetrySignatureEffect with a Redacted secret", () => {
  const secret = Redacted.make(SECRET);

  it.effect("succeeds for a valid signature without revealing the secret", () =>
    Effect.gen(function* () {
      yield* verifyTelemetrySignatureEffect(BODY, signTelemetryPayload(BODY, secret), secret);
      expect(String(secret)).not.toContain(SECRET);
      expect(signTelemetryPayload(BODY, secret)).toBe(expected(BODY, SECRET));
    }),
  );

  it.effect.each([
    ["missing_secret", BODY, expected(BODY, SECRET), undefined],
    ["missing_header", BODY, null, secret],
    ["malformed", BODY, "sha256=abcd", secret],
    ["mismatch", `${BODY} `, expected(BODY, SECRET), secret],
  ] as const)("fails with WebhookSignatureError(%s)", ([reason, body, header, key]) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(verifyTelemetrySignatureEffect(body, header, key));
      expect(error._tag).toBe("WebhookSignatureError");
      expect(error.reason).toBe(reason);
    }),
  );

  it.effect("is recoverable with catchTag", () =>
    verifyTelemetrySignatureEffect(BODY, "sha256=nope", secret).pipe(
      Effect.as("verified"),
      Effect.catchTag("WebhookSignatureError", (error) => Effect.succeed(`refused:${error.reason}`)),
      Effect.map((outcome) => expect(outcome).toBe("refused:malformed")),
    ),
  );
});
