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
    Model["AI Gateway<br/>auto() model router"]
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

The shared types live in `lib/contracts.ts`. The signature covers the exact raw bytes, so sign the
body you send, not a re-serialized copy.

## Tests and evals

```bash
pnpm test               # Vitest: chaos engine, rollback, canary weights, postmortems, HMAC
pnpm exec eve eval      # deterministic end-to-end evals; no model key, no network
pnpm typecheck
```

**Unit tests** (`tests/`) run each case in its own temp `WARD_DATA_DIR`, so they never touch
`.data/ward` or Blob. They cover all four chaos transitions, default and explicit rollback targets,
canary weight bounds, incident and postmortem persistence, and webhook signatures (valid, wrong
secret, tampered body, re-serialized JSON, missing, malformed). `tests/mock-model.test.ts` covers
the eval fixture model itself.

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
  agent.ts                  model (auto() via AI Gateway; wardMockModel under eve eval)
  instructions.md           incident-commander runbook
  channels/eve.ts           eve channel auth + session access for operators
  channels/telemetry.ts     custom channel: ingest/chaos/read routes + experimental.subscriptions
  tools/workflow.ts         Code Mode
  tools/telemetry_tools.ts  list_services, get_service_metrics, get_service_logs, get_recent_deploys,
                            get_deploy_diff, confirm_incident
  tools/remediation.ts      defineDynamic severity gate: rollback_release, shift_canary_traffic
  tools/canary_rollback.ts  defineWorkflowTool: ctx.ask → step → sleep → verify → postmortem
  hooks/warroom.ts          call.settled → warRoomState
  schedules/slo_watch.ts    Vercel Schedule SLO sweep
  subagents/                log-forensics, postmortem-writer
  sandbox/                  JustBashSandbox (python + javascript)
  lib/chaos-cluster.ts      simulated cluster, incidents, postmortems, HMAC helpers
  lib/storage.ts            Vercel Blob / local JSON storage
app/                        war-room dashboard (Next.js)
lib/contracts.ts            shared types and route constants
tests/                      Vitest unit tests
evals/                      eve evals + deterministic mock model
```

## Learn more

- [eve documentation](https://eve.dev/docs), or the bundled copy under `node_modules/eve/docs/`
- [Evals](https://eve.dev/docs/evals), [Code Mode](https://eve.dev/docs/tools/code-mode),
  [workflow tools](https://eve.dev/docs/tools/workflows), [custom channels](https://eve.dev/docs/channels)
