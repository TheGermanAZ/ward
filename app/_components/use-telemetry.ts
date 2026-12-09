"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  WARD_ROUTES,
  type ChaosAction,
  type ClusterState,
  type IncidentsResponse,
  type PostmortemsResponse,
} from "@/lib/contracts";
import { getJson } from "./util";

const CLUSTER_POLL_MS = 2_500;
const RECORDS_POLL_MS = 8_000;

export interface Feed<T> {
  readonly data: T | undefined;
  readonly error: string | undefined;
  readonly loading: boolean;
  readonly lastFetchedAt: number | undefined;
}

const EMPTY_FEED = { data: undefined, error: undefined, loading: true, lastFetchedAt: undefined } as const;

/**
 * Poll one telemetry route while the tab is visible. A refresh in flight is aborted by the
 * next one, so a slow response can never overwrite a newer snapshot.
 */
function usePolledFeed<T>(url: string, intervalMs: number) {
  const [feed, setFeed] = useState<Feed<T>>(EMPTY_FEED);
  const inflight = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    inflight.current?.abort();
    const controller = new AbortController();
    inflight.current = controller;
    try {
      const data = await getJson<T>(url, controller.signal);
      if (controller.signal.aborted) return;
      setFeed({ data, error: undefined, loading: false, lastFetchedAt: Date.now() });
    } catch (error) {
      if (controller.signal.aborted) return;
      setFeed((previous) => ({
        ...previous,
        loading: false,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  }, [url]);

  const replace = useCallback((data: T) => {
    inflight.current?.abort();
    setFeed({ data, error: undefined, loading: false, lastFetchedAt: Date.now() });
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, intervalMs);
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      inflight.current?.abort();
    };
  }, [refresh, intervalMs]);

  return { ...feed, refresh, replace };
}

export type ChaosName = ChaosAction["action"];

export function useTelemetry() {
  const cluster = usePolledFeed<ClusterState>(WARD_ROUTES.cluster, CLUSTER_POLL_MS);
  const incidents = usePolledFeed<IncidentsResponse>(WARD_ROUTES.incidents, RECORDS_POLL_MS);
  const postmortems = usePolledFeed<PostmortemsResponse>(WARD_ROUTES.postmortems, RECORDS_POLL_MS);

  const [pendingChaos, setPendingChaos] = useState<ChaosName | undefined>();
  const [chaosResult, setChaosResult] = useState<
    { readonly action: ChaosName; readonly ok: boolean; readonly message: string; readonly at: number } | undefined
  >();

  const { refresh: refreshCluster, replace: replaceCluster } = cluster;
  const { refresh: refreshIncidents } = incidents;
  const { refresh: refreshPostmortems } = postmortems;

  const refreshAll = useCallback(async () => {
    await Promise.all([refreshCluster(), refreshIncidents(), refreshPostmortems()]);
  }, [refreshCluster, refreshIncidents, refreshPostmortems]);

  const runChaos = useCallback(
    async (body: ChaosAction) => {
      setPendingChaos(body.action);
      try {
        const response = await fetch(WARD_ROUTES.chaos, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify(body),
        });
        const text = await response.text();
        if (!response.ok) {
          throw new Error(`${response.status} ${response.statusText}${text ? ` · ${text.slice(0, 160)}` : ""}`);
        }
        // The chaos route may answer with the new cluster snapshot; use it at once if so.
        let parsed: unknown;
        try {
          parsed = text ? JSON.parse(text) : undefined;
        } catch {
          parsed = undefined;
        }
        const snapshot = extractCluster(parsed);
        if (snapshot) replaceCluster(snapshot);
        setChaosResult({ action: body.action, ok: true, message: chaosSuccessCopy(body.action), at: Date.now() });
      } catch (error) {
        setChaosResult({
          action: body.action,
          ok: false,
          message: error instanceof Error ? error.message : String(error),
          at: Date.now(),
        });
      } finally {
        setPendingChaos(undefined);
        void refreshAll();
      }
    },
    [refreshAll, replaceCluster],
  );

  return { cluster, incidents, postmortems, runChaos, pendingChaos, chaosResult, refreshAll };
}

function extractCluster(value: unknown): ClusterState | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.services) && typeof record.updatedAt === "string") return record as unknown as ClusterState;
  if (record.cluster) return extractCluster(record.cluster);
  return undefined;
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
