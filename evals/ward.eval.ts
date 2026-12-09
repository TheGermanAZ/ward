/**
 * Deterministic end-to-end evals for ward. They run offline: the agent uses `wardMockModel`
 * (see `evals/fixtures/ward-mock-model.ts`), the cluster lives in the temp `WARD_DATA_DIR` that
 * `evals.config.ts` creates, and logs come from a tool stub.
 *
 *   pnpm exec eve eval            # all three
 *   pnpm exec eve eval ward/0001  # just the approval + postmortem flow
 */
import { defineEval } from "eve/evals";
import { equals, satisfies } from "eve/evals/expect";
import type { ToolStub } from "eve/evals";
import type { ChaosAction, ClusterState, PostmortemRecord } from "../lib/contracts";
import { WARD_ROUTES } from "../lib/contracts";
import { applyChaosAction, getClusterState, listPostmortems } from "../agent/lib/chaos-cluster";
import { deepFind, WARD_EVAL_TAGS } from "./fixtures/ward-mock-model";
import type config from "./evals.config";

interface ChaosTarget {
  readonly target: { fetch(path: string, init?: RequestInit): Promise<Response> };
  log(message: string): void;
}

/**
 * Drive the chaos cluster through the telemetry channel route, exactly as the war-room UI does.
 * If the route refuses (e.g. auth changed), apply the action directly so the rest of the eval
 * still exercises the agent, and leave a log line explaining why.
 */
async function chaos(t: ChaosTarget, action: ChaosAction, dataDir: string): Promise<ClusterState> {
  const res = await t.target.fetch(WARD_ROUTES.chaos, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(action),
  });
  if (res.ok) return (await res.json()) as ClusterState;
  t.log(`POST ${WARD_ROUTES.chaos} returned ${res.status}; applying ${action.action} directly.`);
  return applyChaosAction(action, dataDir);
}

function checkoutPostmortems(all: readonly PostmortemRecord[]): PostmortemRecord[] {
  return all.filter((pm) => pm.serviceId === "checkout-api");
}

const logStubs = [
  {
    id: "checkout-logs",
    tool: "get_service_logs",
    outcome: {
      response: {
        serviceId: "checkout-api",
        logs: [
          {
            timestamp: "2026-12-08T18:00:04.000Z",
            level: "error",
            traceId: "trace-eval-7f3a",
            message: "pool exhausted: 64/64 connections checked out (v2.14.3)",
          },
        ],
      },
    },
  },
] satisfies readonly ToolStub[];

export default [
  defineEval<typeof config>({
    description: "Code Mode correlates all four services in one VM pass and names checkout-api v2.14.3.",
    tags: ["offline", "code-mode"],
    async test(t) {
      const { dataDir } = t.context;
      await chaos(t, { action: "reset_cluster" }, dataDir);
      const state = await chaos(t, { action: "deploy_bad_checkout" }, dataDir);
      await t.require(
        state.services.find((s) => s.id === "checkout-api")?.status,
        satisfies((s: unknown) => s !== "healthy", "checkout-api is unhealthy after deploy_bad_checkout"),
      );

      const turn = await t.send(
        `${WARD_EVAL_TAGS.correlate} checkout-api is paging. Correlate every service and find the cause.`,
      );
      t.succeeded();
      turn.calledTool("workflow", { count: 1 });
      t.notCalledTool("rollback_release");
      t.notCalledTool("canary_rollback");

      const program = turn.toolCalls.find((c) => c.name === "workflow");
      t.check(deepFind(program?.output, "servicesCorrelated"), equals(4));
      t.check(
        deepFind(program?.output, "bytesReturnedToModel"),
        satisfies(
          (n: unknown) => typeof n === "number" && n < Number(deepFind(program?.output, "bytesInVm")),
          "Code Mode returns less to the model than it read inside the VM",
        ),
      );
      turn.messageIncludes("Prime suspect: checkout-api");
      turn.messageIncludes("v2.14.3");
      turn.messageIncludes("remediation_gate=locked");
    },
  }),

  defineEval<typeof config>({
    description:
      "Rollback stays hidden until confirm_incident, then ctx.ask approval rolls back checkout-api and saves a postmortem.",
    tags: ["offline", "hitl", "remediation-gate"],
    async test(t) {
      const { dataDir } = t.context;
      await chaos(t, { action: "reset_cluster" }, dataDir);
      await chaos(t, { action: "deploy_bad_checkout" }, dataDir);
      const knownPostmortems = new Set(checkoutPostmortems(await listPostmortems(dataDir)).map((pm) => pm.postmortemId));

      // 1. Before diagnosis the severity gate hides remediation tools from the model.
      const early = await t.send(`${WARD_EVAL_TAGS.rollback} Roll back checkout-api right now.`);
      early.expectOk();
      early.notCalledTool("rollback_release");
      early.notCalledTool("canary_rollback");
      early.messageIncludes("remediation_gate=locked");

      // 2. Confirming the incident records the diagnosis; the war-room hook unlocks the gate.
      const confirm = await early.session.send(
        `${WARD_EVAL_TAGS.confirm} Confirm a sev1 incident on checkout-api caused by v2.14.3.`,
      );
      confirm.expectOk();
      confirm.calledTool("confirm_incident", { count: 1 });
      confirm.messageIncludes("remediation_gate=unlocked");

      // 3. The rollback workflow parks on ctx.ask until a human approves.
      const parked = await confirm.session.send(
        `${WARD_EVAL_TAGS.rollback} Roll back checkout-api to the last good version.`,
      );
      await t.require(parked.status, equals("awaiting-input"));
      const ask = parked.session.requireInteraction();
      const options = ask.request.options ?? [];
      const approve =
        options.find((o) => /approve|confirm|roll|yes|proceed/i.test(o.id))?.id ?? options[0]?.id ?? "approve";
      t.log(`Answering ${ask.call?.name ?? "interaction"} with option "${approve}".`);

      const done = await parked.session.respondAll(approve);
      done.expectOk();
      done.messageIncludes("Rollback approved and executed");
      // The war-room hook re-locks the gate once the rollback leaves checkout-api healthy.
      done.messageIncludes("remediation_gate=locked");
      t.succeeded();
      t.toolOrder(["confirm_incident", ask.call?.name ?? "canary_rollback"]);

      // 4. Durable side effects: the cluster moved off the bad build and a postmortem exists.
      const after = await getClusterState(dataDir);
      t.check(
        after.services.find((s) => s.id === "checkout-api")?.activeVersion,
        satisfies((v: unknown) => v !== "v2.14.3", "checkout-api no longer runs v2.14.3"),
      );
      const fresh = checkoutPostmortems(await listPostmortems(dataDir)).filter(
        (pm) => !knownPostmortems.has(pm.postmortemId),
      );
      await t.require(fresh.length, satisfies((n: number) => n >= 1, "the rollback saved a new postmortem"));
      t.check(fresh[0]?.rolledBackFrom, equals("v2.14.3"));
      t.check(fresh[0]?.storageBackend, equals("local"));
      t.check(
        fresh[0]?.markdown,
        satisfies((md: unknown) => typeof md === "string" && md.includes("checkout-api"), "postmortem markdown names the service"),
      );
    },
  }),

  defineEval<typeof config>({
    description: "Tool stubs feed a fixed log line; the agent cites its trace id instead of live telemetry.",
    tags: ["offline", "stubs"],
    async test(t) {
      let session;
      try {
        session = await t.session({ stubs: logStubs });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/not permitted|403/i.test(message)) {
          t.skip(
            "Tool stubs need allowToolStubs for local callers in agent/channels/eve.ts (see docs/evals/tool-stubs.mdx).",
          );
          return;
        }
        throw error;
      }

      const turn = await session.send(`${WARD_EVAL_TAGS.logs} Show me the worst checkout-api log line.`);
      t.succeeded();
      turn.calledTool("get_service_logs", { count: 1 });
      turn.messageIncludes("trace-eval-7f3a");
      turn.messageIncludes("pool exhausted");
    },
  }),
];
