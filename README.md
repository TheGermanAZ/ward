# ward: an incident war room that sleeps until production breaks

`ward` is an [eve](https://eve.dev) agent that runs an on-call incident from first page to postmortem. It
subscribes to telemetry, sleeps at zero compute until something fires, correlates four services in
one Code Mode pass, and hides every remediation tool until it has a written diagnosis. Rollbacks wait
for a human approval that survives `kill -9`. Every resolved incident gets a postmortem in Vercel Blob.

It ships with a **Chaos Cluster**: four simulated services (`checkout-api`, `auth-edge`,
`billing-worker`, `search-index`) with real-looking metrics, deploy diffs and logs. You can break
them from the dashboard or with `curl`, so the whole demo runs without any real infrastructure.

```text
deploy_bad_checkout ─► alert.fired ─► session wakes ─► Code Mode correlates 4 services
      ─► confirm_incident (gate unlocks) ─► canary_rollback ─► ctx.ask "Roll back?"
      ─► approve ─► rollback step ─► sleep("2s") ─► canary verified ─► postmortem saved
```

## Architecture

```mermaid
flowchart LR
  subgraph Sources["Telemetry sources"]
    UI["War-room dashboard<br/>(Next.js, app/)"]
    Hook["CI / pager webhook<br/>x-ward-signature: sha256=…"]
    Cron["Vercel Schedules<br/>schedules/slo_watch"]
  end

  subgraph Channel["Custom channel · channels/telemetry.ts"]
    Ingest["POST /eve/v1/telemetry/ingest<br/>HMAC SHA-256 verify"]
    Chaos["POST /eve/v1/telemetry/chaos"]
    Reads["GET cluster · incidents · postmortems"]
    Subs["experimental.subscriptions<br/>deploy.canary_update · alert.fired · slo.recovered"]
  end

  subgraph Agent["ward agent · durable session"]
    Model["AI Gateway auto() router<br/>(or Claude direct via ANTHROPIC_API_KEY)"]
    CodeMode["Code Mode · tools/workflow.ts<br/>QuickJS fan-out over telemetry tools"]
    Telemetry["telemetry tools<br/>metrics · logs · deploys · diff"]
    Confirm["confirm_incident"]
    State[("defineState<br/>warRoomState")]
    Gate{"defineDynamic<br/>severity gate"}
    Remediate["rollback_release<br/>shift_canary_traffic"]
    Rollback["canary_rollback<br/>defineWorkflowTool"]
    Ask["ctx.ask<br/>human approval"]
    Sleep["sleep('2s')<br/>canary verify"]
    Sandbox["JustBashSandbox<br/>python + javascript"]
    Subagents["subagents<br/>log-forensics · postmortem-writer"]
  end

  subgraph Storage["Vercel Blob (or .data/ward locally)"]
    Cluster[("cluster.json")]
    Incidents[("incidents/*.json")]
    PMs[("postmortems/*.json")]
  end

  UI --> Chaos
  UI --> Reads
  Hook --> Ingest
  Cron --> Agent
  Chaos --> Subs
  Ingest --> Subs
  Subs -- "wakes the subscribed session" --> Model
  Model --> CodeMode --> Telemetry
  Model --> Confirm --> State
  State --> Gate --> Remediate
  Model --> Rollback --> Ask --> Sleep
  Model --> Sandbox
  Model --> Subagents
  Telemetry --> Cluster
  Confirm --> Incidents
  Rollback --> Cluster
  Rollback --> PMs
  Reads --> Cluster
  Reads --> Incidents
  Reads --> PMs
```

### The five ideas that make it work

1. **Sleep until paged.** The telemetry channel declares an `experimental.subscriptions` catalog.
   A war-room session subscribes to `alert.fired` and `deploy.canary_update` for its service, then
   ends its turn and holds no compute. When the webhook verifies a signed event, eve emits it to
   every subscribed session and wakes it.
2. **Correlate in code, not in context.** Code Mode (`workflow({ mode: "execute", tools: true })`)
   lets the model write one JavaScript program that calls the telemetry tools for all four services
   in parallel inside a QuickJS VM and returns a ranked summary. Raw metrics and logs stay in the VM;
   the dashboard shows bytes read in the VM vs. bytes returned to the model.
3. **No diagnosis, no remediation.** `rollback_release` and `shift_canary_traffic` come from a
   `defineDynamic` resolver that reads `warRoomState`. Until `confirm_incident` records a diagnosis,
   the resolver returns `null` and the model cannot see those tools at all. A sev2 diagnosis unlocks
   traffic shifting only; a sev1 unlocks rollback too.
4. **Approval that survives a crash.** `canary_rollback` is a `defineWorkflowTool`. It parks on
   `ctx.ask` until a human approves, runs the rollback as a `"use step"`, waits with a durable
   `sleep`, verifies the canary, and writes the postmortem. Each step's result is recorded, so a
   killed process replays to the same point instead of rolling back twice.
5. **Evidence in a sandbox.** `JustBashSandbox` with `python: true, javascript: true` lets the
   log-forensics subagent run real statistics over log dumps with no container to provision.

## Vercel platform services

| Service | Where | What ward uses it for |
| --- | --- | --- |
| **AI Gateway** | `agent/agent.ts` (`auto()` from `eve/models`) | One key routes between OpenAI and Anthropic models, with a fallback model. |
| **Vercel Functions + Workflow** | every eve session and `canary_rollback` | Durable sessions, `ctx.ask` parking, `"use step"` replay, `sleep()` timers that survive restarts. |
| **Vercel Blob** | `agent/lib/storage.ts` | Cluster state, incidents and postmortems as private JSON documents under `ward/`. Falls back to `.data/ward/` when `BLOB_READ_WRITE_TOKEN` is unset. |
| **Vercel Schedules** | `agent/schedules/slo_watch.ts` | Periodic SLO sweep that opens a war room for any service breaching its error-rate or p99 SLO. |
| **Vercel OIDC** | `agent/channels/eve.ts`, `channels/telemetry.ts` | The dashboard deployment calls the agent with its own OIDC token. No shared secret to rotate. |
| **Deployment Protection / bypass** | `eve eval --url` | Evals can run against a protected preview deployment. |
| **Next.js on Vercel** | `app/`, `next.config.ts` (`withEve`) | The war-room dashboard and the agent's `/eve/v1/*` routes deploy as one project. |
| **Observability** | `agent/instrumentation/slo.ts` | Instrumentation spans for every tool call and incident transition. |

## Effect v4 inside ward

ward's runtime code is written with [Effect](https://effect.website) v4 (`effect@4.2.1`). Zod is gone:
every schema, from tool inputs to webhook bodies to the dashboard's fetch decoding, is an Effect `Schema`.

| Effect piece | Where | What it does |
| --- | --- | --- |
| **`Schema`** | `lib/contracts.ts` | One browser-safe module (only `effect` + plain TypeScript, no `node:*`) defines cluster state, services, deploys, logs, incidents, postmortems, chaos actions, subscriptions and the telemetry webhook DTOs. Types are inferred from the schemas (`typeof ClusterStateSchema.Type`), so the Next.js client, the channel and the engine share one definition. Numbers use `Schema.Finite` / `Schema.Int`; optional fields use `Schema.optionalKey`; ingest defaults use `Schema.withDecodingDefaultKey(Effect.succeed(...))`. |
| **`toEveSchema`** | `agent/lib/effect-schema.ts` | `Schema.toStandardJSONSchemaV1(Schema.toStandardSchemaV1(schema))`: the Standard Schema + JSON Schema contract eve takes in `defineTool`, `defineWorkflowTool`, `defineDynamicSchedules`, subscription catalogs and `ctx.agent().send({ outputSchema })`. `{ strict: true }` rejects unknown keys (Zod's `strictObject`). `NoInput` is a zero-argument tool input. |
| **`Context.Service` + `Layer`** | `agent/lib/storage.ts` | `WardStorageService` with `VercelBlobWardStorageLive` (`@vercel/blob` `put`/`get`/`head`/`list`/`del`), `LocalFsWardStorageLive` (temp file + rename), and `WardStorageLive`, which picks one from the environment. Tests swap in an in-memory layer. |
| **`ManagedRuntime`** | `agent/lib/storage.ts` (`wardRuntime`) | One cached runtime per backend and data directory. The Promise facades (`getJSON`, `putJSON`, `getClusterState`, `executeServiceRollback`, ...) run Effect programs on it, so `"use step"` helpers, channels, schedules and evals keep calling plain async functions. |
| **`Semaphore`** | `agent/lib/storage.ts` | A per-key semaphore serializes local writes to one document; `withLock` serializes each cluster read-modify-write. |
| **`Config` + `Redacted`** | `storage.ts`, `chaos-cluster.ts` | `Config.Redacted("BLOB_READ_WRITE_TOKEN")` and `Config.Redacted("WARD_TELEMETRY_SECRET")` keep secrets out of logs and `toString`. |
| **`Schedule`** | `agent/lib/storage.ts` | Blob calls retry transient failures with `Schedule.exponential("100 millis")` capped at two retries (`Schedule.upTo({ times: 2 })`). A not-found result is not retried. |
| **`Data.TaggedError`** | `agent/lib/errors.ts` | `InvalidStorageKeyError`, `BlobStorageError`, `LocalStorageError`, `ClusterDecodeError`, `ServiceNotFoundError`, `IncidentNotFoundError`, `IncidentServiceMismatchError`, `WebhookSignatureError` and a few more. Programs recover from them with `Effect.catchTag`; an unreadable cluster document is caught and reseeded. |
| **`Match`** | `agent/lib/chaos-cluster.ts` (`chaosTransition`) | Chaos actions dispatch through `Match.value(action)` with `Match.exhaustive`, so a new action without a transition is a type error. |
| **`Clock`, spans, logs** | everywhere | Timestamps come from `Clock` (tests pin them with `TestClock`). Programs run in `ward.blob.*`, `ward.local.*`, `ward.cluster.*`, `ward.rollback.*`, `ward.tool.*`, `ward.telemetry.*` and `ward.sloWatch` spans, and log with `Effect.logInfo`. |
| **`@effect/vitest`** | `tests/` | Every test is `it.effect` (or `it.live`) with scoped temp directories (`Effect.acquireRelease`), shared layers (`layer(...)`) and `Effect.flip` for typed failures. |

### Where Effect runs, and where it doesn't

The `canary_rollback` workflow driver (`"use workflow"`) replays deterministically and may not import
`node:*` builtins, so it never runs an Effect. It only calls the `"use step"` helpers in
`agent/lib/rollback-steps.ts`, `ctx.ask`, `ctx.agent` and `sleep`, and `defineDynamic` still returns the
top-level tool constant or `null`. Each step dynamically imports `agent/lib/rollback-program.ts` and runs
its Effect program there; typed failures a retry cannot fix (`IncidentNotFoundError`,
`IncidentServiceMismatchError`, `RollbackNoopError`, ...) become eve's `FatalError`, and storage failures
stay retryable. Regular tools, the telemetry channel, the hook and both schedules run Effect programs
directly.

## Frontend stack

The war-room dashboard (`app/`) is a Next.js 16 app that deploys with the agent as one project.

| Concern | Implementation |
| --- | --- |
| Data fetching | TanStack Query in `app/_components/use-telemetry.ts`: `useQuery` polls the feeds, and `useMutation` runs chaos drills with optimistic cluster snapshot updates. Responses are decoded with Effect `Schema`. |
| Components | 12 `shadcn/ui` primitives and 9 AI Elements: `Conversation`, `Message`, `Reasoning`, `Tool`, `Confirmation`, `Suggestions`, `Terminal`, `CodeBlock`, `Shimmer`. |
| Markdown | `Streamdown` with `@streamdown/code` and `@streamdown/mermaid` replaces the custom parser in `app/_components/markdown.tsx`. |
| UI SDK | `@ui-sdk/react` `Drawer`, `Tabs`, `Tooltip`, and `Collapsible`, plus the WebMCP `ui-agent-bridge.ts`. Its `data-agent-confirm` and `data-agent-hidden` attributes are safety guards. |
| Generative UI | `@json-render/shadcn` renders the Incident & Blast-Radius Briefing Card. Inline ```` ```json-render ```` fences render the same way. |
| Analytics | `@vercel/analytics` events `chaos_drill_triggered` and `rollback_decision`, plus `@vercel/speed-insights`. |

**Test totals:** 96 Vitest tests across 7 test files, including `tests/frontend-ui.test.ts` and `tests/demo-commander.test.ts`.

**Podman hosts:** prefix local `eve` commands with `EVE_DOCKER_PATH=/nonexistent/docker` when Podman lacks `policy.json`.

## Offline demo

Walk through every feature with no model key and no network:

```bash
pnpm install
pnpm demo           # http://localhost:3103
```

`pnpm demo` sets `WARD_MOCK_MODEL=1`, which runs the Commander and the postmortem writer on a
deterministic script (`agent/lib/demo-commander.ts`). It wipes `.data/demo` on every start, so the
cluster begins healthy with one sample incident and postmortem; `.data/ward` is untouched. Without
the flag, `pnpm dev` and production use the live models as before. Set `PORT` to use another port.

1. Open http://localhost:3103. The lead reads "All 4 services are within SLO" and the gate is locked.
2. Press Ctrl+K (⌘K on macOS) and pick **Deploy bad checkout**. checkout-api turns Critical, auth-edge
   Degraded, the lead sentence and 5xx trends react, and a `chaos` event appears in Events.
3. Click checkout-api. The detail panel opens: **Overview** (traffic split), **Logs** (the leaked
   connection error), **Deploy** (the `MAX_ATTEMPTS = 3 → 10` diff) and **Code Mode** (empty until a run).
4. In the Commander, click **Ask the Commander to triage checkout-api**. It runs one Code Mode program
   (the card reads "Code Mode · 13 calls in the VM"), reads logs and the diff, records a sev1 with
   `confirm_incident`, and opens a **Canary rollback** approval card. The top bar reads
   "Commander: 1 rollback waiting for you".
5. Click **Cancel** to reject it: "Rollback cancelled. Nothing changed." Then type
   `roll back checkout-api`: it re-reads the diff and opens the approval card again.
6. Click **Roll back to v2.14.2**. About 30 seconds later the Commander reports "Rolled back
   checkout-api v2.14.3 → v2.14.2", the fleet is back within SLO and the gate relocks.
7. Press 3 for **Postmortems**: the new `PM-INC-…` postmortem with its narrative. Press 2 for
   **Incidents**: the sev1 is Resolved.
8. Ctrl+K → **Inject billing 5xx**. The lead says billing-worker is critical with no deploy behind it.
   Type `Triage billing-worker`: a sev2 "upstream dependency failure, not a deploy", and the Commander
   refuses to roll back. `roll back billing-worker` is refused with the reason.
9. Ctrl+K → **Emit healthy canary** (it targets billing-worker) to resolve the sev2, or **Reset cluster**
   to put every service back to baseline and resolve any open incident.
10. Try the suggestion chips and free-form chat: the blast-radius summary, the root-cause question, the
    postmortem draft, `Show the incident briefing as a json-render card`, `drain the canary` while a
    bad canary is live, or anything else (it answers with what it can do).

## Run against Claude with an Anthropic key

No AI Gateway key? Put an Anthropic key in `.env.local` and run the war room on real Claude:

```bash
echo 'ANTHROPIC_API_KEY=...' >> .env.local
pnpm live           # http://localhost:3103
```

When neither `AI_GATEWAY_API_KEY` nor `VERCEL_OIDC_TOKEN` is set, `ANTHROPIC_API_KEY` makes ward call
Claude directly through eve's `anthropic()` helper (`agent/lib/model-mode.ts`): the Commander runs on
`claude-opus-5-5`, and the `log-forensics` and `postmortem-writer` subagents on `claude-sonnet-5-5`.
Compaction uses the turn's model, so it follows. There is no `auto()` routing on this path, because its
decider runs on the gateway. Override the IDs with `WARD_ANTHROPIC_COMMANDER_MODEL` and
`WARD_ANTHROPIC_SUBAGENT_MODEL`. A gateway key or OIDC token always wins, and the mock flags
(`WARD_MOCK_MODEL`, `EVE_EVALUATION`) win over both.

`pnpm live` clears the mock flags, prints which route it will use (key names only, never values), and
refuses to start without a key. Like `pnpm demo`, it wipes its own data directory, `.data/live`, on
every start, so each drill begins from the seeded cluster. Then follow the walkthrough above: the
Commander's words, tool order and timing differ from the scripted demo. Real Claude usually drains the
bad canary to 0% before it opens the rollback approval, and subscribes to `slo.recovered` afterwards.
`pnpm dev` picks the same route from `.env.local` but keeps `.data/ward`.

## Local quickstart

Requires Node 26 and pnpm.

```bash
pnpm install
pnpm dev            # dashboard + agent on http://localhost:3000 (agent routes under /eve/v1/*)
# or, agent only with the eve TUI:
pnpm dev:eve
```

No keys are needed to explore the cluster: storage falls back to `.data/ward/` and the telemetry
routes accept local callers on `eve dev`. To talk to the agent you need a model key:

```bash
# .env.local
AI_GATEWAY_API_KEY=...            # or run `vercel env pull` after `eve link`
ANTHROPIC_API_KEY=...             # alternative: Claude directly, used only without a gateway key
WARD_TELEMETRY_SECRET=dev-secret  # optional: require signed webhooks
WARD_DEMO_TOKEN=dev-token         # optional: bearer token the dashboard/curl can use as the operator
BLOB_READ_WRITE_TOKEN=...         # optional: store state in Vercel Blob instead of .data/ward
```

Break something and page the agent:

```bash
# Ship the bad checkout build (v2.14.3 leaks pooled connections and starts a retry storm)
curl -s -X POST localhost:3000/eve/v1/telemetry/chaos \
  -H 'content-type: application/json' -d '{"action":"deploy_bad_checkout"}' | jq '.services[0]'

# Fire a signed alert, exactly as a pager would
BODY='{"type":"alert.fired","id":"evt-1","serviceId":"checkout-api","severity":"sev1","summary":"checkout 5xx > 5%"}'
SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$WARD_TELEMETRY_SECRET" -hex | awk '{print $2}')"
curl -s -X POST localhost:3000/eve/v1/telemetry/ingest \
  -H 'content-type: application/json' -H "x-ward-signature: $SIG" -d "$BODY"

# Read what the dashboard reads
curl -s localhost:3000/eve/v1/telemetry/incidents | jq
curl -s localhost:3000/eve/v1/telemetry/postmortems | jq '.postmortems[0].markdown' -r
```

Other chaos actions: `{"action":"inject_billing_5xx"}`, `{"action":"emit_canary_healthy","serviceId":"checkout-api"}`,
`{"action":"reset_cluster"}`.

### Telemetry API

| Route | Method | Auth | Body / response |
| --- | --- | --- | --- |
| `/eve/v1/telemetry/ingest` | POST | `x-ward-signature: sha256=<hex>` HMAC over the raw body, or an operator caller | `alert.fired`, `deploy.canary_update` or `slo.recovered` event |
| `/eve/v1/telemetry/chaos` | POST | signature or operator caller | a `ChaosAction`; returns `ClusterState` |
| `/eve/v1/telemetry/cluster` | GET | open | `ClusterState` |
| `/eve/v1/telemetry/incidents` | GET | open | `IncidentsResponse` |
| `/eve/v1/telemetry/postmortems` | GET | open | `PostmortemsResponse` |

The shared schemas and types live in `lib/contracts.ts`. The signature covers the exact raw bytes, so sign the
body you send, not a re-serialized copy.

## Tests and evals

```bash
pnpm typecheck          # tsc --noEmit
pnpm test               # vitest run (@effect/vitest): chaos engine, storage layers, rollback, HMAC
pnpm build              # next build (dashboard + agent routes)
pnpm build:eve          # eve build (agent + workflow bundles)
pnpm exec eve info      # compile check: diagnostics, tools, subagents, schedules
pnpm exec eve eval      # deterministic end-to-end evals; no model key, no network
```

With Podman instead of Docker, prefix the `eve` commands with `EVE_DOCKER_PATH=/nonexistent/docker`.

**Unit tests** (`tests/`) are `@effect/vitest` suites. Each case gets its own temp `WARD_DATA_DIR` as
a scoped resource, so it never touches `.data/ward` or Blob. They cover all four chaos transitions,
default and explicit rollback targets, canary weight bounds, incident and postmortem persistence,
and webhook signatures (valid, wrong secret, tampered body, re-serialized JSON, missing, malformed,
and each `WebhookSignatureError` reason with a `Redacted` secret). `tests/effect-services.test.ts`
covers the Effect layer: an in-memory `WardStorageService` layer, `catchTag` recovery,
`ClusterDecodeError` reseeding, `Match` dispatch, Schema validation and the `toEveSchema` bridge,
concurrent writes under the `Semaphore`, the `ManagedRuntime` cache, the Blob retry `Schedule`,
`TestClock` timestamps, and the rollback programs with their `FatalError` mapping.
`tests/mock-model.test.ts` covers the eval fixture model itself.

**Evals** (`evals/`) drive the real agent over eve's HTTP API with a deterministic model:

| Eval | Checks |
| --- | --- |
| `ward/0000` | After `deploy_bad_checkout`, one Code Mode `workflow` call correlates all 4 services, returns fewer bytes than it read, and names `checkout-api` and `v2.14.3`. Remediation stays locked. |
| `ward/0001` | Rollback is refused while the gate is locked; `confirm_incident` unlocks it; `canary_rollback` parks on `ctx.ask`; approving it rolls checkout-api off `v2.14.3` and saves a new postmortem. |
| `ward/0002` | A tool stub replaces `get_service_logs`; the reply cites the stubbed trace id. |

How they stay offline:

- `evals/evals.config.ts` creates a temp `WARD_DATA_DIR`, removes `BLOB_READ_WRITE_TOKEN`, and runs
  evals one at a time because they share one cluster.
- `eve eval` sets `EVE_EVALUATION=1` before it starts the in-process agent server. In that mode the
  agent uses `wardMockModel` (`evals/fixtures/ward-mock-model.ts`) instead of the AI Gateway router.
  The mock reads each tool's JSON Schema, so it fills inputs by the tool's real parameter names.
- Each mock reply ends with `remediation_gate=locked|unlocked`, which reports whether the gated
  tools were visible to the model on that step. That is how the evals assert the `defineDynamic`
  gate from outside the agent.
- `ward/0002` needs `allowToolStubs` for local callers in `agent/channels/eve.ts`. Without it, the
  eval reports itself as skipped and says why.

## Deploy with `eve deploy`

```bash
eve link --non-interactive --project ward     # once: link or create the Vercel project
# once: in the Vercel dashboard, Storage → Create → Blob, connect it to the project (adds BLOB_READ_WRITE_TOKEN)
vercel env add WARD_TELEMETRY_SECRET production
vercel env add WARD_DEMO_TOKEN production      # optional
eve deploy --non-interactive --yes
```

- The AI Gateway authenticates with the project's OIDC token on Vercel, so production needs no
  provider keys.
- `agent/schedules/slo_watch.ts` becomes a Vercel Schedule on deploy.
- Point your pager or CI at `https://<deployment>/eve/v1/telemetry/ingest` and sign each body with
  `WARD_TELEMETRY_SECRET`.
- Run the evals against the deployment with `pnpm exec eve eval --url https://<deployment>`. The mock
  model is only selected by `EVE_EVALUATION`, so a production deployment keeps the real router; deploy
  a separate eval project if you want the mocked agent remotely.

## 90-second demo script

| Time | On screen | Say |
| --- | --- | --- |
| 0:00 | War-room dashboard: four green services, the remediation gate shows **locked**, subscriptions list `alert.fired · checkout-api`. | "This is ward. It's subscribed to checkout's alerts, and right now it's asleep. No process, no polling." |
| 0:08 | Click **Deploy bad checkout**. checkout-api goes red, its error sparkline climbs, the deploy list shows `v2.14.3`. | "I just shipped a build that leaks database connections." |
| 0:15 | The signed `alert.fired` webhook lands. The session wakes, and the chat streams. | "The pager webhook is HMAC-signed. ward verified it and woke the subscribed session." |
| 0:22 | A single `workflow` tool call. The Code Mode gauge reads about 40 KB in the VM and about 0.5 KB to the model. | "Instead of four rounds of tool calls, it wrote one program that pulled metrics, deploys and logs for every service in parallel. Raw telemetry never entered the context window." |
| 0:32 | Reply: "Prime suspect: checkout-api, v2.14.3." The `confirm_incident` card appears and the gate flips to **unlocked**. | "Until it writes a diagnosis, rollback tools don't exist for the model. Now they do." |
| 0:40 | `canary_rollback` starts. An approval card: **Roll back checkout-api v2.14.3 → v2.14.2?** | "It wants to roll back, and it has to ask me first." |
| 0:45 | In a terminal: `pkill -9 -f "eve start"`. The dashboard shows *reconnecting*. | "Let's kill the server with the approval still pending." |
| 0:52 | `pnpm exec eve start` again. The dashboard reconnects; the same approval card is still waiting. | "The approval lives in the durable workflow log, not in memory. Nothing was lost." |
| 0:58 | Click **Approve**. The rollback step runs and checkout-api's canary weight returns to 100%. The workflow sleeps 2 seconds. | "The rollback is a recorded step, so a replay can't do it twice. Now it waits for the canary." |
| 1:05 | Click **Emit canary healthy** (a `deploy.canary_update` webhook). The sleeping session wakes, and checkout-api turns green. | "The canary webhook woke it again. Healthy." |
| 1:12 | The postmortem panel slides in: root cause, timeline, `v2.14.3 → v2.14.2`, storage badge **Vercel Blob**. | "Postmortem written and stored in Blob before I closed the tab." |
| 1:20 | Split screen: `pnpm test` and `pnpm exec eve eval`, both green. | "And the whole flow is covered by deterministic evals that run with no model key." |
| 1:28 | Logo. | "ward. It sleeps until production breaks." |

Before recording: `pnpm build:eve && pnpm exec eve start` (the local Workflow world keeps run state in
`.eve/.workflow-data`, which is what lets the pending approval survive `kill -9`), point the dashboard
at it, run `reset_cluster`, set `WARD_TELEMETRY_SECRET`, and put the dashboard and a terminal side by
side. If the restart is slow on your machine, cut from 0:45 to 0:52.

## Project layout

```text
agent/
  agent.ts                  model (auto() via AI Gateway, Claude direct with only ANTHROPIC_API_KEY; mocks under eval/demo)
  instructions.md           incident-commander runbook
  channels/eve.ts           eve channel auth + session access for operators
  channels/telemetry.ts     custom channel: ingest/chaos/read routes + experimental.subscriptions
  tools/workflow.ts         Code Mode
  tools/telemetry_tools.ts  list_services, get_service_metrics, get_service_logs, get_recent_deploys,
                            get_deploy_diff, confirm_incident
  tools/remediation.ts      defineDynamic severity gate: rollback_release, shift_canary_traffic
  tools/canary_rollback.ts  defineWorkflowTool: ctx.ask → step → sleep → verify → postmortem
  hooks/warroom.ts          call.settled → warRoomState (settled outputs decoded with Schema)
  schedules/slo_watch.ts    Vercel Schedule SLO sweep (Effect program, ward.sloWatch span)
  schedules/followups.ts    defineDynamicSchedules: agent-scheduled SLO re-checks
  subagents/                log-forensics, postmortem-writer
  sandbox/                  JustBashSandbox (python + javascript)
  lib/chaos-cluster.ts      simulated cluster, incidents, postmortems, HMAC helpers (Effect programs + Promise facades)
  lib/storage.ts            WardStorageService: Vercel Blob / local layers, ManagedRuntime cache
  lib/errors.ts             Data.TaggedError failures
  lib/effect-schema.ts      toEveSchema: Effect Schema → eve's Standard Schema contract
  lib/rollback-steps.ts     "use step" helpers for canary_rollback
  lib/rollback-program.ts   the Effect programs those steps run
app/                        war-room dashboard (Next.js); use-telemetry.ts decodes feeds with Schema
lib/contracts.ts            browser-safe Effect Schemas, inferred types and route constants
tests/                      @effect/vitest unit tests
evals/                      eve evals + deterministic mock model
```

## Learn more

- [eve documentation](https://eve.dev/docs), or the bundled copy under `node_modules/eve/docs/`
- [Evals](https://eve.dev/docs/evals), [Code Mode](https://eve.dev/docs/tools/code-mode),
  [workflow tools](https://eve.dev/docs/tools/workflows), [custom channels](https://eve.dev/docs/channels)
