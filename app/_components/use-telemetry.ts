"use client";

import { type QueryKey, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { track } from "@vercel/analytics";
import { Effect, Option, Schema } from "effect";
import { useCallback, useState } from "react";
import {
  ClusterStateSchema,
  IncidentsResponseSchema,
  PostmortemsResponseSchema,
  WARD_ROUTES,
  type ChaosAction,
  type ChaosName as ContractChaosName,
  type ClusterState,
} from "@/lib/contracts";
import { getJson } from "./util";

type Decodable = Schema.Codec<any, any, never, never>;

/**
 * Decode a telemetry payload with the same Effect `Schema` the server encodes it with, so a
 * shape drift shows up as a readable feed error instead of a broken render.
 */
function decodePayload<S extends Decodable>(schema: S, url: string, value: unknown): Promise<S["Type"]> {
  return Effect.runPromise(
    Schema.decodeUnknownEffect(schema)(value).pipe(
      Effect.mapError((error) => new Error(`Unexpected response from ${url}: ${error.message}`)),
    ),
  );
}

const CLUSTER_POLL_MS = 2_500;
const RECORDS_POLL_MS = 8_000;

/** Query keys for the three telemetry feeds; everything lives under `["ward"]`. */
export const WARD_QUERY_KEYS = {
  all: ["ward"] as const,
  cluster: ["ward", "cluster"] as const,
  incidents: ["ward", "incidents"] as const,
  postmortems: ["ward", "postmortems"] as const,
};

export interface Feed<T> {
  readonly data: T | undefined;
  readonly error: string | undefined;
  readonly loading: boolean;
  readonly lastFetchedAt: number | undefined;
}

/**
 * Poll one telemetry route with TanStack Query and decode each response with `schema`. The
 * query's `AbortSignal` reaches `fetch`, so a cancelled or superseded refetch never lands, and
 * polling pauses while the tab is hidden (`refetchIntervalInBackground: false` in Providers).
 */
function usePolledFeed<S extends Decodable>(queryKey: QueryKey, url: string, schema: S, intervalMs: number) {
  type T = S["Type"];
  const queryClient = useQueryClient();
  const query = useQuery<T, Error>({
    queryKey,
    queryFn: async ({ signal }) => decodePayload(schema, url, await getJson<unknown>(url, signal)),
    refetchInterval: intervalMs,
    // Telemetry is live state: never serve a cached snapshot as fresh.
    staleTime: 0,
  });

  const { refetch } = query;
  const refresh = useCallback(async () => {
    await refetch({ cancelRefetch: true });
  }, [refetch]);

  /** Drop any in-flight fetch, then show `data` at once (it is newer than what was in flight). */
  const replace = useCallback(
    async (data: T) => {
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData<T>(queryKey, data);
    },
    [queryClient, queryKey],
  );

  const feed: Feed<T> = {
    data: query.data,
    error: query.error ? query.error.message : undefined,
    loading: query.isPending,
    lastFetchedAt: query.dataUpdatedAt > 0 ? query.dataUpdatedAt : undefined,
  };

  return { ...feed, refresh, replace };
}

export type ChaosName = ContractChaosName;

export interface ChaosResult {
  readonly action: ChaosName;
  readonly ok: boolean;
  readonly message: string;
  readonly at: number;
}

export function useTelemetry() {
  const queryClient = useQueryClient();
  const cluster = usePolledFeed(WARD_QUERY_KEYS.cluster, WARD_ROUTES.cluster, ClusterStateSchema, CLUSTER_POLL_MS);
  const incidents = usePolledFeed(
    WARD_QUERY_KEYS.incidents,
    WARD_ROUTES.incidents,
    IncidentsResponseSchema,
    RECORDS_POLL_MS,
  );
  const postmortems = usePolledFeed(
    WARD_QUERY_KEYS.postmortems,
    WARD_ROUTES.postmortems,
    PostmortemsResponseSchema,
    RECORDS_POLL_MS,
  );

  const [chaosResult, setChaosResult] = useState<ChaosResult | undefined>();

  const refreshAll = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: WARD_QUERY_KEYS.all });
  }, [queryClient]);

  const chaos = useMutation<ClusterState | undefined, Error, ChaosAction>({
    mutationKey: ["ward", "chaos"],
    mutationFn: postChaos,
    onMutate: (body) => {
      track("chaos_drill_triggered", { action: body.action });
    },
    onSuccess: async (snapshot, body) => {
      // The chaos route may answer with the new cluster snapshot; show it at once if so.
      if (snapshot) {
        await queryClient.cancelQueries({ queryKey: WARD_QUERY_KEYS.cluster });
        queryClient.setQueryData<ClusterState>(WARD_QUERY_KEYS.cluster, snapshot);
      }
      setChaosResult({ action: body.action, ok: true, message: chaosSuccessCopy(body.action), at: Date.now() });
    },
    onError: (error, body) => {
      setChaosResult({ action: body.action, ok: false, message: error.message, at: Date.now() });
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: WARD_QUERY_KEYS.all });
    },
  });

  const { mutateAsync } = chaos;
  const runChaos = useCallback(
    async (body: ChaosAction) => {
      try {
        await mutateAsync(body);
      } catch {
        // Already surfaced through `chaosResult`.
      }
    },
    [mutateAsync],
  );

  const pendingChaos: ChaosName | undefined = chaos.isPending ? chaos.variables?.action : undefined;

  return { cluster, incidents, postmortems, runChaos, pendingChaos, chaosResult, refreshAll };
}

async function postChaos(body: ChaosAction): Promise<ClusterState | undefined> {
  const response = await fetch(WARD_ROUTES.chaos, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}${text ? ` · ${text.slice(0, 160)}` : ""}`);
  }
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  return extractCluster(parsed);
}

const decodeClusterOption = Schema.decodeUnknownOption(ClusterStateSchema);
const decodeWrappedClusterOption = Schema.decodeUnknownOption(Schema.Struct({ cluster: Schema.Unknown }));

/** The cluster snapshot in a chaos response: the body itself, or a `{ cluster }` wrapper around it. */
function extractCluster(value: unknown): ClusterState | undefined {
  return Option.getOrUndefined(
    Option.orElse(decodeClusterOption(value), () =>
      Option.flatMap(decodeWrappedClusterOption(value), (wrapped) => decodeClusterOption(wrapped.cluster)),
    ),
  );
}

function chaosSuccessCopy(action: ChaosName): string {
  switch (action) {
    case "deploy_bad_checkout":
      return "Bad checkout-api canary is rolling out.";
    case "inject_billing_5xx":
      return "billing-worker is now returning 5xx.";
    case "emit_canary_healthy":
      return "Healthy canary signal emitted.";
    case "reset_cluster":
      return "Cluster reset to a clean baseline.";
  }
}
