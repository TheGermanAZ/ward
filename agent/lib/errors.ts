/**
 * Typed failures for ward's Effect programs. Each is a `Data.TaggedError`, so programs can
 * `Effect.catchTag` them precisely, and the Promise facades reject with the same instance (a real
 * `Error` with a readable `message`).
 */
import { Data } from "effect";

/** A storage key that could escape the data directory or is otherwise malformed. */
export class InvalidStorageKeyError extends Data.TaggedError("InvalidStorageKeyError")<{
  readonly key: string;
}> {
  override get message() {
    return `Invalid storage key: ${this.key}`;
  }
}

/** A Vercel Blob call failed after retries. */
export class BlobStorageError extends Data.TaggedError("BlobStorageError")<{
  readonly operation: "get" | "put" | "head" | "list" | "del";
  readonly key: string;
  readonly cause: unknown;
}> {
  override get message() {
    return `Vercel Blob ${this.operation} ${this.key} failed: ${describe(this.cause)}`;
  }
}

/** A local filesystem read or write failed. */
export class LocalStorageError extends Data.TaggedError("LocalStorageError")<{
  readonly operation: "read" | "write" | "stat" | "list" | "delete" | "parse";
  readonly key: string;
  readonly cause: unknown;
}> {
  override get message() {
    return `Local storage ${this.operation} ${this.key} failed: ${describe(this.cause)}`;
  }
}

/** A stored document did not match its schema. */
export class ClusterDecodeError extends Data.TaggedError("ClusterDecodeError")<{
  readonly key: string;
  readonly issue: string;
}> {
  override get message() {
    return `Stored document ${this.key} is invalid: ${this.issue}`;
  }
}

export class ServiceNotFoundError extends Data.TaggedError("ServiceNotFoundError")<{
  readonly serviceId: string;
}> {
  override get message() {
    return `Unknown service: ${this.serviceId}`;
  }
}

export class IncidentNotFoundError extends Data.TaggedError("IncidentNotFoundError")<{
  readonly incidentId: string;
}> {
  override get message() {
    return `Unknown incident ${this.incidentId}. Use the incidentId confirm_incident returned.`;
  }
}

export class IncidentServiceMismatchError extends Data.TaggedError("IncidentServiceMismatchError")<{
  readonly incidentId: string;
  readonly incidentServiceId: string;
  readonly requestedServiceId: string;
}> {
  override get message() {
    return `Incident ${this.incidentId} is on ${this.incidentServiceId}, not ${this.requestedServiceId}.`;
  }
}

export class IncidentAlreadyResolvedError extends Data.TaggedError("IncidentAlreadyResolvedError")<{
  readonly incidentId: string;
}> {
  override get message() {
    return `Incident ${this.incidentId} is already resolved.`;
  }
}

/** The rollback target is the version already running. */
export class RollbackNoopError extends Data.TaggedError("RollbackNoopError")<{
  readonly serviceId: string;
  readonly version: string;
}> {
  override get message() {
    return `${this.serviceId} already runs ${this.version}; nothing to roll back.`;
  }
}

export class InvalidCanaryWeightError extends Data.TaggedError("InvalidCanaryWeightError")<{
  readonly weightPct: number;
}> {
  override get message() {
    return `Canary weight must be between 0 and 100, got ${this.weightPct}.`;
  }
}

export class InvalidRecordIdError extends Data.TaggedError("InvalidRecordIdError")<{
  readonly id: string;
}> {
  override get message() {
    return `Invalid record id: ${this.id}`;
  }
}

/** Why a telemetry webhook signature was refused. */
export class WebhookSignatureError extends Data.TaggedError("WebhookSignatureError")<{
  readonly reason: "missing_secret" | "missing_header" | "malformed" | "mismatch";
}> {
  override get message() {
    return `Telemetry signature did not verify (${this.reason}).`;
  }
}

export type StorageError = InvalidStorageKeyError | BlobStorageError | LocalStorageError;

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
