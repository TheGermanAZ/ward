/**
 * The bridge from Effect `Schema` to the Standard Schema + Standard JSON Schema contract eve accepts
 * wherever it takes a schema (`defineTool`, `defineWorkflowTool`, `defineDynamicSchedules`,
 * channel subscription catalogs, `ctx.agent().send({ outputSchema })`).
 *
 * eve validates values with the Standard Schema `validate` and advertises the JSON Schema to the
 * model, so one Effect schema drives both. `strict: true` rejects unknown keys while decoding, the
 * equivalent of Zod's `strictObject`.
 */
import { Schema } from "effect";

export interface EveSchemaOptions {
  /** Reject properties the schema does not declare instead of stripping them. */
  readonly strict?: boolean;
}

export function toEveSchema<S extends Schema.Codec<any, any, never, never>>(schema: S, options: EveSchemaOptions = {}) {
  return Schema.toStandardJSONSchemaV1(
    Schema.toStandardSchemaV1(schema, options.strict ? { parseOptions: { onExcessProperty: "error" } } : undefined),
  );
}

/** A tool input that takes no arguments: JSON Schema `{ type: "object", additionalProperties: false }`. */
export const NoInput = Schema.Record(Schema.String, Schema.Never);
