/**
 * Generative UI for the war-room, on `@json-render`.
 *
 * The catalog is built only from the prebuilt shadcn definitions (`@json-render/shadcn/catalog`),
 * so this module never imports `zod` itself. Every spec we render, whether ward builds it
 * (`buildIncidentBriefingSpec`) or the Commander writes it into a reply (`extractJsonRenderSpecs`),
 * is decoded with Effect `Schema` first: shape, per-component props and element references.
 *
 * Pure and React-free on purpose, so it runs in vitest's node environment and on the server.
 */
import { defineCatalog, type Spec } from "@json-render/core";
import { schema } from "@json-render/react/schema";
import { shadcnComponentDefinitions } from "@json-render/shadcn/catalog";
import { Data, Effect, Result, Schema } from "effect";
import type { ClusterState, IncidentRecord, ServiceHealth, ServiceStatus } from "../../lib/contracts";

// ---------------------------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------------------------

export const wardCatalog = defineCatalog(schema, {
  components: {
    Card: shadcnComponentDefinitions.Card,
    Stack: shadcnComponentDefinitions.Stack,
    Grid: shadcnComponentDefinitions.Grid,
    Heading: shadcnComponentDefinitions.Heading,
    Text: shadcnComponentDefinitions.Text,
    Badge: shadcnComponentDefinitions.Badge,
    Alert: shadcnComponentDefinitions.Alert,
    Table: shadcnComponentDefinitions.Table,
    Progress: shadcnComponentDefinitions.Progress,
    Separator: shadcnComponentDefinitions.Separator,
    Accordion: shadcnComponentDefinitions.Accordion,
    Tabs: shadcnComponentDefinitions.Tabs,
  },
  actions: {},
});

export const GEN_UI_COMPONENTS = [
  "Card",
  "Stack",
  "Grid",
  "Heading",
  "Text",
  "Badge",
  "Alert",
  "Table",
  "Progress",
  "Separator",
  "Accordion",
  "Tabs",
] as const;
export type GenUiComponent = (typeof GEN_UI_COMPONENTS)[number];

// ---------------------------------------------------------------------------------------------
// Effect schemas mirroring the catalog's prop contracts (nullable fields may also be omitted)
// ---------------------------------------------------------------------------------------------

const opt = <S extends Schema.Top>(s: S) => Schema.optionalKey(Schema.NullOr(s));
const className = opt(Schema.String);

const PROPS_SCHEMAS = {
  Card: Schema.Struct({
    title: opt(Schema.String),
    description: opt(Schema.String),
    maxWidth: opt(Schema.Literals(["sm", "md", "lg", "full"])),
    centered: opt(Schema.Boolean),
    className,
  }),
  Stack: Schema.Struct({
    direction: opt(Schema.Literals(["horizontal", "vertical"])),
    gap: opt(Schema.Literals(["none", "sm", "md", "lg", "xl"])),
    align: opt(Schema.Literals(["start", "center", "end", "stretch"])),
    justify: opt(Schema.Literals(["start", "center", "end", "between", "around"])),
    className,
  }),
  Grid: Schema.Struct({
    columns: opt(Schema.Finite),
    gap: opt(Schema.Literals(["sm", "md", "lg", "xl"])),
    className,
  }),
  Heading: Schema.Struct({ text: Schema.String, level: opt(Schema.Literals(["h1", "h2", "h3", "h4"])) }),
  Text: Schema.Struct({ text: Schema.String, variant: opt(Schema.Literals(["body", "caption", "muted", "lead", "code"])) }),
  Badge: Schema.Struct({ text: Schema.String, variant: opt(Schema.Literals(["default", "secondary", "destructive", "outline"])) }),
  Alert: Schema.Struct({
    title: Schema.String,
    message: opt(Schema.String),
    type: opt(Schema.Literals(["info", "success", "warning", "error"])),
  }),
  Table: Schema.Struct({
    columns: Schema.Array(Schema.String),
    rows: Schema.Array(Schema.Array(Schema.String)),
    caption: opt(Schema.String),
  }),
  Progress: Schema.Struct({ value: Schema.Finite, max: opt(Schema.Finite), label: opt(Schema.String) }),
  Separator: Schema.Struct({ orientation: opt(Schema.Literals(["horizontal", "vertical"])) }),
  Accordion: Schema.Struct({
    items: Schema.Array(Schema.Struct({ title: Schema.String, content: Schema.String })),
    type: opt(Schema.Literals(["single", "multiple"])),
  }),
  Tabs: Schema.Struct({
    tabs: Schema.Array(Schema.Struct({ label: Schema.String, value: Schema.String })),
    defaultValue: opt(Schema.String),
    value: opt(Schema.String),
  }),
} satisfies Record<GenUiComponent, Schema.Top>;

export const GenUiElementSchema = Schema.Struct({
  type: Schema.Literals(GEN_UI_COMPONENTS),
  props: Schema.Record(Schema.String, Schema.Unknown),
  children: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type GenUiElement = typeof GenUiElementSchema.Type;

/** The flat json-render spec shape, restricted to ward's catalog. */
export const GenUiSpecSchema = Schema.Struct({
  root: Schema.String,
  elements: Schema.Record(Schema.String, GenUiElementSchema),
});
export type GenUiSpec = typeof GenUiSpecSchema.Type;

/** A spec that decoded but breaks a catalog or tree rule. */
export class GenUiSpecError extends Data.TaggedError("GenUiSpecError")<{ readonly message: string }> {}

/**
 * Decode an unknown value into a ward spec: the flat shape, each element's props against its
 * component's contract, a root that exists, and children that all resolve (no cycles).
 */
export const decodeGenUiSpec = (input: unknown): Effect.Effect<GenUiSpec, Schema.SchemaError | GenUiSpecError> =>
  Effect.gen(function* () {
    const spec = yield* Schema.decodeUnknownEffect(GenUiSpecSchema)(input);
    if (!(spec.root in spec.elements)) {
      return yield* new GenUiSpecError({ message: `root "${spec.root}" is not an element` });
    }
    for (const [key, element] of Object.entries(spec.elements)) {
      yield* Schema.decodeUnknownEffect(PROPS_SCHEMAS[element.type])(element.props).pipe(
        Effect.mapError((error) => new GenUiSpecError({ message: `${key} (${element.type}): ${error.message}` })),
      );
      for (const child of element.children ?? []) {
        if (!(child in spec.elements)) {
          return yield* new GenUiSpecError({ message: `${key} references missing child "${child}"` });
        }
      }
    }
    const seen = new Set<string>();
    const visit = (key: string, path: ReadonlySet<string>): string | undefined => {
      if (path.has(key)) return key;
      seen.add(key);
      const next = new Set(path).add(key);
      for (const child of spec.elements[key]?.children ?? []) {
        const cycle = visit(child, next);
        if (cycle) return cycle;
      }
      return undefined;
    };
    const cycle = visit(spec.root, new Set());
    if (cycle) return yield* new GenUiSpecError({ message: `cycle through "${cycle}"` });
    return spec;
  });

/** `decodeGenUiSpec` as a plain `Result`, for synchronous callers. */
export const decodeGenUiSpecResult = (input: unknown): Result.Result<GenUiSpec, Schema.SchemaError | GenUiSpecError> =>
  Effect.runSync(Effect.result(decodeGenUiSpec(input)));

/** The mutable `Spec` shape `@json-render/react`'s `Renderer` takes. */
export function toJsonRenderSpec(spec: GenUiSpec): Spec {
  const elements: Spec["elements"] = {};
  for (const [key, element] of Object.entries(spec.elements)) {
    elements[key] = {
      type: element.type,
      props: { ...element.props },
      ...(element.children ? { children: [...element.children] } : {}),
    };
  }
  return { root: spec.root, elements };
}

// ---------------------------------------------------------------------------------------------
// Incident & blast-radius briefing
// ---------------------------------------------------------------------------------------------

const STATUS_RANK: Record<ServiceStatus, number> = { critical: 0, degraded: 1, healthy: 2 };
const SEVERITY_RANK: Record<IncidentRecord["severity"], number> = { sev1: 0, sev2: 1 };

/** A canary taking part of the traffic. A finished rollout or a rollback runs at 100% and is no canary. */
const isSplit = (s: ServiceHealth): boolean => s.activeVersion !== s.previousVersion && s.canaryWeightPct > 0 && s.canaryWeightPct < 100;
const isDrainedCanary = (s: ServiceHealth): boolean => s.activeVersion !== s.previousVersion && s.canaryWeightPct === 0;

/** The table's release cell: the version, plus its traffic share while it is a canary. */
function releaseOf(s: ServiceHealth): string {
  if (isSplit(s)) return `${s.activeVersion} @ ${Math.round(s.canaryWeightPct)}%`;
  if (isDrainedCanary(s)) return `${s.activeVersion} drained, ${s.previousVersion} serving`;
  return s.activeVersion;
}

function byImpact(a: ServiceHealth, b: ServiceHealth): number {
  return STATUS_RANK[a.status] - STATUS_RANK[b.status] || b.errorRatePct - a.errorRatePct || a.id.localeCompare(b.id);
}

/**
 * `HH:MM:SS` in the viewer's local time, the same clock the fleet table, events and logs use
 * (`clock` in `fleet-model.ts`). `timeZone` pins it, for tests and server renders.
 */
export function clockOf(iso: string, timeZone?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit", ...(timeZone ? { timeZone } : {}) });
}

export interface BriefingOptions {
  /** IANA zone for the card's clock times. Defaults to the runtime's local zone. */
  readonly timeZone?: string;
}

/** The incident a briefing leads with: the cluster's active one, else the most severe open one. */
export function leadIncident(
  cluster: ClusterState | undefined,
  incidents: readonly IncidentRecord[],
): IncidentRecord | undefined {
  const open = incidents.filter((incident) => incident.status !== "resolved");
  return (
    open.find((incident) => incident.incidentId === cluster?.activeIncidentId) ??
    [...open].sort(
      (a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || b.diagnosedAt.localeCompare(a.diagnosedAt),
    )[0]
  );
}

/**
 * Build the live "Incident & Blast-Radius Briefing" card from telemetry. Pure: the same cluster
 * and incidents always give the same spec. The result is decoded with `decodeGenUiSpec` before
 * it is returned, so a catalog drift fails here, in tests, rather than in the renderer.
 */
export function buildIncidentBriefingSpec(
  cluster: ClusterState | undefined,
  incidents: readonly IncidentRecord[],
  options: BriefingOptions = {},
): GenUiSpec {
  const clock = (iso: string) => clockOf(iso, options.timeZone);
  const elements: Record<string, GenUiElement> = {};
  const add = (key: string, type: GenUiComponent, props: Record<string, unknown>, children?: readonly string[]) => {
    elements[key] = children ? { type, props, children } : { type, props };
    return key;
  };

  const services = [...(cluster?.services ?? [])].sort(byImpact);
  const impacted = services.filter((service) => service.status !== "healthy");
  const critical = services.filter((service) => service.status === "critical").length;
  const degraded = services.filter((service) => service.status === "degraded").length;
  const open = incidents.filter((incident) => incident.status !== "resolved");
  const lead = leadIncident(cluster, incidents);
  const suspect = lead ? services.find((service) => service.id === lead.serviceId) : impacted[0];

  const body: string[] = [];

  // Headline: what is on fire, or that nothing is.
  if (!cluster) {
    body.push(add("alert", "Alert", { title: "Waiting for telemetry", message: "No cluster snapshot yet.", type: "info" }));
  } else if (lead) {
    body.push(
      add("alert", "Alert", {
        title: `${lead.severity.toUpperCase()} · ${lead.title}`,
        message: `${lead.blastRadiusSummary}${lead.suspectedVersion ? ` Suspected version ${lead.suspectedVersion}.` : ""}`,
        type: lead.severity === "sev1" ? "error" : "warning",
      }),
    );
  } else if (impacted.length > 0) {
    body.push(
      add("alert", "Alert", {
        title: `${impacted.length} service${impacted.length === 1 ? "" : "s"} unhealthy, no incident opened yet`,
        message: `Worst: ${impacted[0]!.id} at ${impacted[0]!.errorRatePct.toFixed(2)}% errors.`,
        type: "warning",
      }),
    );
  } else {
    body.push(add("alert", "Alert", { title: "All clear", message: "Every service is healthy.", type: "success" }));
  }

  // Status chips.
  const chips = [
    add("chip-critical", "Badge", { text: `${critical} critical`, variant: critical > 0 ? "destructive" : "outline" }),
    add("chip-degraded", "Badge", { text: `${degraded} degraded`, variant: degraded > 0 ? "secondary" : "outline" }),
    add("chip-incidents", "Badge", {
      text: `${open.length} open incident${open.length === 1 ? "" : "s"}`,
      variant: open.length > 0 ? "destructive" : "outline",
    }),
  ];
  if (cluster) chips.push(add("chip-gate", "Badge", { text: `gate ${cluster.remediationGate}`, variant: "outline" }));
  body.push(add("chips", "Stack", { direction: "horizontal", gap: "sm", align: "center" }, chips));

  if (cluster && services.length > 0) {
    // Blast radius as a share of the fleet, plus the suspect canary's traffic share.
    const meters = [
      add("blast-radius", "Progress", {
        value: Math.round((impacted.length / services.length) * 100),
        max: 100,
        label: `Blast radius: ${impacted.length} of ${services.length} services impacted`,
      }),
    ];
    if (suspect && (isSplit(suspect) || isDrainedCanary(suspect))) {
      meters.push(
        add("canary", "Progress", {
          value: Math.round(suspect.canaryWeightPct),
          max: 100,
          label: `${suspect.id} canary ${suspect.activeVersion} at ${Math.round(suspect.canaryWeightPct)}% over ${suspect.previousVersion}`,
        }),
      );
    }
    body.push(add("meters", "Grid", { columns: meters.length, gap: "md" }, meters));

    body.push(
      add("fleet", "Table", {
        columns: ["Service", "Status", "Error %", "p99", "Canary"],
        rows: services.map((service) => [
          service.id,
          service.status,
          service.errorRatePct.toFixed(2),
          `${Math.round(service.p99LatencyMs)} ms`,
          releaseOf(service),
        ]),
        caption: `Snapshot ${clock(cluster.updatedAt)}`,
      }),
    );
  }

  if (open.length > 0) {
    body.push(add("sep-incidents", "Separator", {}));
    body.push(add("incidents-heading", "Heading", { text: "Open incidents", level: "h4" }));
    body.push(
      add("incidents", "Accordion", {
        type: "multiple",
        items: open.map((incident) => ({
          title: `${incident.incidentId} · ${incident.serviceId} · ${incident.severity} · ${incident.status}`,
          content: `${incident.blastRadiusSummary}${incident.suspectedVersion ? ` Suspect ${incident.suspectedVersion}.` : ""} Diagnosed ${clock(incident.diagnosedAt)}.`,
        })),
      }),
    );
  }

  // The recommended next step.
  body.push(add("sep-next", "Separator", {}));
  body.push(add("next-heading", "Heading", { text: "Recommended next step", level: "h4" }));
  body.push(add("next", "Text", { text: nextStep(cluster, suspect, lead), variant: "body" }));

  const stats = cluster?.codeModeLastStats;
  if (stats) {
    body.push(
      add("code-mode", "Text", {
        text: `Last Code Mode pass: ${stats.bytesInVm.toLocaleString("en-US")} B scanned in the VM → ${stats.bytesReturnedToModel.toLocaleString("en-US")} B to the model across ${stats.servicesCorrelated} services.`,
        variant: "muted",
      }),
    );
  }

  const contentKey = add("content", "Stack", { direction: "vertical", gap: "md" }, body);
  add(
    "briefing",
    "Card",
    {
      title: "Incident & Blast-Radius Briefing",
      description: cluster
        ? `Live from telemetry · ${clock(cluster.updatedAt)} · ${cluster.storageBackend === "vercel-blob" ? "Vercel Blob" : "local"} storage`
        : "Live from telemetry",
      maxWidth: "full",
    },
    [contentKey],
  );

  return Effect.runSync(decodeGenUiSpec({ root: "briefing", elements }));
}

function nextStep(
  cluster: ClusterState | undefined,
  suspect: ServiceHealth | undefined,
  lead: IncidentRecord | undefined,
): string {
  if (!cluster) return "Wait for the first telemetry snapshot.";
  if (suspect && suspect.status !== "healthy" && (isSplit(suspect) || isDrainedCanary(suspect))) {
    return `Have the Commander confirm ${suspect.id} ${suspect.activeVersion} as root cause, then approve a rollback to ${suspect.previousVersion}. Ward asks the operator before any rollback.`;
  }
  if (lead) return `Investigate ${lead.incidentId} with the Commander to name the root cause.`;
  if (cluster.services.some((service) => service.status !== "healthy")) {
    return "Ask the Commander to triage the unhealthy services in Code Mode.";
  }
  return "Nothing to do. Run a chaos drill to rehearse the response.";
}

// ---------------------------------------------------------------------------------------------
// Specs inside Commander replies
// ---------------------------------------------------------------------------------------------

/** One piece of a reply: Markdown to render, or a fenced json-render spec (valid or not). */
export type ReplySegment =
  | { readonly kind: "markdown"; readonly text: string }
  | { readonly kind: "spec"; readonly spec: GenUiSpec }
  | { readonly kind: "invalid-spec"; readonly raw: string; readonly error: string };

/** A closed fence tagged `json-render` (or `jsonrender`) holding one spec as JSON. */
const SPEC_FENCE = /^([ \t]*)(`{3,}|~{3,})[ \t]*(?:json-render|jsonrender)[ \t]*\r?\n([\s\S]*?)\r?\n\1\2[ \t]*$/gm;

const decodeSpecJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

function decodeFence(raw: string): ReplySegment {
  const result = Effect.runSync(Effect.result(Effect.flatMap(decodeSpecJson(raw), decodeGenUiSpec)));
  return Result.isSuccess(result)
    ? { kind: "spec", spec: result.success }
    : { kind: "invalid-spec", raw, error: result.failure.message };
}

/**
 * Split a Markdown reply around its ```json-render fences, decoding each with Effect `Schema`.
 * Text between fences is kept in order; an unclosed fence (still streaming) stays Markdown.
 */
export function splitJsonRenderSegments(markdown: string): ReplySegment[] {
  const segments: ReplySegment[] = [];
  let last = 0;
  for (const match of markdown.matchAll(SPEC_FENCE)) {
    const index = match.index ?? 0;
    const before = markdown.slice(last, index);
    if (before.trim()) segments.push({ kind: "markdown", text: before });
    segments.push(decodeFence(match[3] ?? ""));
    last = index + match[0].length;
  }
  const rest = markdown.slice(last);
  if (rest.trim() || segments.length === 0) segments.push({ kind: "markdown", text: rest });
  return segments;
}

/** Every valid json-render spec fenced in a Markdown reply, in order; invalid fences are skipped. */
export function extractJsonRenderSpecs(markdown: string): GenUiSpec[] {
  return splitJsonRenderSegments(markdown).flatMap((segment) => (segment.kind === "spec" ? [segment.spec] : []));
}
