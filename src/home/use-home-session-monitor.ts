import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import type { LiveSessionRunStatus } from "../../src-shared/session/live-session-run-status.js";
import type { HomeSessionSummary } from "../../src-shared/session/session-state.js";
import type { MainSessionTarget } from "../../src-shared/session/session-target.js";
import type { AuxiliarySessionSummary } from "../../src-shared/auxiliary/auxiliary-session-state.js";
import type { SessionMonitorManagedSubagent } from "../../src-shared/window/withmate-window-types.js";
import { getWithMateApi } from "../app/renderer-withmate-api.js";

/** Monitor の Stopped 一括解除で実行中の操作種別。 */
export type MonitorClearAction = "except" | "all";

/** Monitor 用に同じ取得で集めた Main の要約と、対応する Auxiliary の要約。 */
type HomeSessionMonitorSnapshot = {
  entries: HomeSessionSummary[];
  auxiliarySessions: AuxiliarySessionSummary[];
  managedSubagents: SessionMonitorManagedSubagent[];
};

/** 現行の間だけページを進め、同じ ID の要約を統合する。カーソルが進まなければ失敗にする。 */
export async function fetchHomeSessionMonitorSnapshot(
  api: Pick<WithMateWindowApi, "listSessionMonitorPage">,
  isCurrent: () => boolean,
): Promise<HomeSessionMonitorSnapshot> {
  const entries = new Map<string, HomeSessionSummary>();
  const auxiliarySessions = new Map<string, AuxiliarySessionSummary>();
  const managedSubagents = new Map<string, SessionMonitorManagedSubagent>();
  let cursor: string | null = null;
  do {
    const page = await api.listSessionMonitorPage({ cursor, limit: 100 });
    if (!isCurrent()) break;
    for (const entry of page.entries) entries.set(entry.id, entry);
    for (const entry of page.auxiliarySessions)
      auxiliarySessions.set(entry.id, entry);
    for (const entry of page.managedSubagents)
      managedSubagents.set(entry.summary.id, entry);
    if (!page.hasMore) break;
    if (!page.nextCursor || (cursor !== null && page.nextCursor <= cursor)) {
      throw new Error("Could not advance the Session Monitor page.");
    }
    cursor = page.nextCursor;
  } while (isCurrent());
  return {
    entries: [...entries.values()],
    auxiliarySessions: [...auxiliarySessions.values()],
    managedSubagents: [...managedSubagents.values()],
  };
}

/** Monitor を有効にしている間だけ変更を購読し、最新世代の完全な一覧を維持する。 */
export function useHomeSessionMonitor(
  enabled: boolean,
  openSessionWindowIds: readonly string[],
) {
  const [snapshot, setSnapshot] = useState<HomeSessionMonitorSnapshot>({
    entries: [],
    auxiliarySessions: [],
    managedSubagents: [],
  });
  const [status, setStatus] = useState<"loading" | "loaded" | "error">(
    "loading",
  );
  const [feedback, setFeedback] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [clearingAction, setClearingAction] =
    useState<MonitorClearAction | null>(null);
  const clearingRef = useRef(false);
  const clearing = clearingAction !== null;
  const [clearError, setClearError] = useState("");
  const refreshRef = useRef<() => void>(() => {});
  const refresh = useCallback(() => refreshRef.current(), []);
  const retryRef = useRef<() => void>(() => {});
  const retry = useCallback(() => retryRef.current(), []);

  /** タブを切り替えても進行中の一括解除は重ねず、対象は操作時点の個体に固定する。 */
  const clear = async (
    targets: MainSessionTarget[],
    action: MonitorClearAction = "all",
  ) => {
    const api = getWithMateApi();
    if (!api || clearingRef.current || !targets.length) return;
    clearingRef.current = true;
    setClearingAction(action);
    setClearError("");
    try {
      const remaining = await api.clearStoppedSessions(targets);
      if (remaining)
        setClearError(`Not Cleared (${remaining.toLocaleString("en-US")})`);
    } catch (error) {
      setClearError(error instanceof Error ? error.message : "Clear Failed");
    } finally {
      clearingRef.current = false;
      setClearingAction(null);
      refresh();
    }
  };

  useEffect(() => {
    if (!enabled) return;
    const api = getWithMateApi();
    if (!api) {
      setStatus("loaded");
      return;
    }
    let active = true;
    let generation = 0;
    let inFlight = false;
    let hasLoaded = false;
    /** 一度に一件だけ取得し、処理中に更新通知が来た場合は結果を置き換えず再取得する。 */
    const load = async () => {
      if (!active) return;
      const requestGeneration = ++generation;
      if (inFlight) return;
      inFlight = true;
      setRefreshing(true);
      /** 購読が有効で、後から別の取得要求を受けていないことを確かめる。 */
      const isCurrent = () => active && generation === requestGeneration;
      if (!hasLoaded)
        setStatus((current) => (current === "error" ? current : "loading"));
      try {
        const next = await fetchHomeSessionMonitorSnapshot(api, isCurrent);
        if (!isCurrent()) return;
        setSnapshot(next);
        hasLoaded = true;
        setStatus("loaded");
        setFeedback("");
      } catch (error) {
        if (!isCurrent()) return;
        setStatus("error");
        setFeedback(
          error instanceof Error
            ? error.message
            : "Could not load Session Monitor.",
        );
      } finally {
        inFlight = false;
        if (active && generation !== requestGeneration) {
          void load();
        } else if (active) {
          setRefreshing(false);
        }
      }
    };
    refreshRef.current = () => {
      void load();
    };
    retryRef.current = () => {
      if (!inFlight) void load();
    };
    const liveStates = new Map<string, LiveSessionRunStatus>();
    const unsubscribeLive = api.subscribeLiveSessionRunStatus(
      (sessionId, state) => {
        const next = {
          runState: state?.runState,
          cancellationState: state?.cancellationState,
          approvalPending: state?.approvalPending,
        };
        const previous = liveStates.get(sessionId);
        if (
          previous &&
          previous.runState === next.runState &&
          previous.cancellationState === next.cancellationState &&
          previous.approvalPending === next.approvalPending
        )
          return;
        liveStates.set(sessionId, next);
        refresh();
      },
    );
    const unsubscribeSession = api.subscribeSessionInvalidation(refresh);
    const unsubscribeCoordination = api.subscribeCoordinationChanged?.(refresh);
    const unsubscribeTurn = api.onSessionTurnUpdated(refresh);
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      refreshRef.current = () => {};
      retryRef.current = () => {};
      unsubscribeLive();
      unsubscribeSession();
      unsubscribeCoordination?.();
      unsubscribeTurn();
      window.removeEventListener("focus", refresh);
    };
  }, [enabled, refresh]);

  const openIdsKey = JSON.stringify(openSessionWindowIds);
  // 一括解除による窓の連続閉鎖は finally でまとめて反映する。実行・相談などの通知は止めない。
  const onOpenWindowsChanged = useEffectEvent(() => {
    if (!clearingRef.current) refresh();
  });
  useEffect(() => {
    if (enabled) onOpenWindowsChanged();
  }, [enabled, openIdsKey]);

  return {
    ...snapshot,
    status,
    feedback,
    refreshing,
    refresh,
    retry,
    clearing,
    clearingAction,
    clear,
    clearError,
  };
}

/** Crew 候補は検索前の一覧から取り、検索入力の適用待ちは解除を受け付けない。 */
export type MonitorControls = Pick<
  ReturnType<typeof useHomeSessionMonitor>,
  "entries" | "clear" | "clearing" | "clearError"
> & {
  clearingAction?: MonitorClearAction | null;
  searchPending: boolean;
};
