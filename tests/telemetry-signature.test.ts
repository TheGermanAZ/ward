import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signTelemetryPayload, verifyTelemetrySignature } from "../agent/lib/chaos-cluster";

const SECRET = "ward-test-secret";
const BODY = JSON.stringify({ event: "deploy.canary_update", serviceId: "checkout-api", healthy: true });

function expected(body: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

describe("HMAC SHA-256 telemetry signatures", () => {
  it("signs as sha256=<hex> over the raw body", () => {
    const sig = signTelemetryPayload(BODY, SECRET);
    expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(sig).toBe(expected(BODY, SECRET));
  });

  it("accepts a valid signature", () => {
    expect(verifyTelemetrySignature(BODY, signTelemetryPayload(BODY, SECRET), SECRET)).toBe(true);
    expect(verifyTelemetrySignature(BODY, expected(BODY, SECRET), SECRET)).toBe(true);
  });

  it("rejects a signature made with another secret", () => {
    expect(verifyTelemetrySignature(BODY, signTelemetryPayload(BODY, "other-secret"), SECRET)).toBe(false);
  });

  it("rejects a tampered body", () => {
    const sig = signTelemetryPayload(BODY, SECRET);
    const tampered = BODY.replace('"healthy":true', '"healthy":false');
    expect(verifyTelemetrySignature(tampered, sig, SECRET)).toBe(false);
  });

  it("rejects re-serialized JSON: the signature covers raw bytes, not the parsed object", () => {
    const sig = signTelemetryPayload(BODY, SECRET);
    const reformatted = JSON.stringify(JSON.parse(BODY), null, 2);
    expect(verifyTelemetrySignature(reformatted, sig, SECRET)).toBe(false);
  });

  it.each([
    ["missing header", null],
    ["empty header", ""],
    ["prefix only", "sha256="],
    ["wrong length", "sha256=abcd"],
    ["non-hex digest", `sha256=${"z".repeat(64)}`],
    ["wrong algorithm prefix", expected(BODY, SECRET).replace("sha256=", "sha1=")],
  ])("rejects a malformed signature: %s", (_label, header) => {
    expect(verifyTelemetrySignature(BODY, header, SECRET)).toBe(false);
  });
});
