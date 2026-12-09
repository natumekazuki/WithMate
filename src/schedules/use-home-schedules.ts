import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionSchedule } from "../../src-shared/session/session-schedule.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import type {
  SessionScheduleTargetDisplay,
  SessionScheduleTargetOption,
  SessionScheduleWindowApi,
} from "../../src-shared/session/session-schedule-window-contract.js";
import {
  scheduleActorToTarget,
  sessionTargetKey,
  toScheduleListStateFilter,
  type ScheduleStatusFilter,
} from "./schedule-projection.js";

const SCHEDULE_PAGE_LIMIT = 50;
const TARGET_RESOLVE_CHUNK_SIZE = 200;

/** 予約管理 API が返す一覧ページ・候補・表示メタデータの取得状態。 */
export type HomeSchedulesSnapshot = {
  schedules: SessionSchedule[] | null;
  total: number;
  nextOffset: number | null;
  loadingMore: boolean;
  loadMoreError: string;
  targetOptions: SessionScheduleTargetOption[];
  targetDisplayMap: ReadonlyMap<string, SessionScheduleTargetDisplay>;
  pending: boolean;
  error: string;
  targetsPending: boolean;
  targetsError: string;
};

/** 表示中の予約ページとフィルターが参照するターゲットだけを重複排除して表示メタデータへ解決する。 */
async function resolvePageTargetDisplays(
  api: Pick<SessionScheduleWindowApi, "resolveSessionScheduleTargets">,
  schedules: readonly SessionSchedule[],
  selectedTarget: SessionTarget | null,
): Promise<Map<string, SessionScheduleTargetDisplay>> {
  const unique = new Map<string, SessionTarget>();
  if (selectedTarget) {
    unique.set(sessionTargetKey(selectedTarget), selectedTarget);
  }
  for (const schedule of schedules) {
    unique.set(sessionTargetKey(schedule.target), schedule.target);
    const actorTarget = scheduleActorToTarget(schedule.registrar);
    if (actorTarget) {
      unique.set(sessionTargetKey(actorTarget), actorTarget);
    }
  }
  const allTargets = [...unique.values()];
  const map = new Map<string, SessionScheduleTargetDisplay>();
  for (let i = 0; i < allTargets.length; i += TARGET_RESOLVE_CHUNK_SIZE) {
    const chunk = allTargets.slice(i, i + TARGET_RESOLVE_CHUNK_SIZE);
    const resolved = await api.resolveSessionScheduleTargets(chunk);
    for (const item of resolved) {
      map.set(sessionTargetKey(item.target), item);
    }
  }
  return map;
}

/** Home の Schedules パネルのページ取得・購読・再試行を所有する。古い応答で最新の一覧を上書きしない。 */
export function useHomeSchedules(
  api: SessionScheduleWindowApi | null,
  selectedTarget: SessionTarget | null,
  statusFilter: ScheduleStatusFilter,
  active: boolean,
): HomeSchedulesSnapshot & {
  refresh: () => void;
  loadMore: () => void;
  retryTargets: () => void;
} {
  const [snapshot, setSnapshot] = useState<HomeSchedulesSnapshot>({
    schedules: null,
    total: 0,
    nextOffset: null,
    loadingMore: false,
    loadMoreError: "",
    targetOptions: [],
    targetDisplayMap: new Map(),
    pending: true,
    error: "",
    targetsPending: true,
    targetsError: "",
  });
  const [scheduleReloadTick, setScheduleReloadTick] = useState(0);
  const [targetReloadTick, setTargetReloadTick] = useState(0);
  const selectedTargetKey = selectedTarget
    ? sessionTargetKey(selectedTarget)
    : "";
  const selectedTargetRef = useRef<SessionTarget | null>(selectedTarget);
  selectedTargetRef.current = selectedTarget;
  const statusFilterRef = useRef<ScheduleStatusFilter>(statusFilter);
  statusFilterRef.current = statusFilter;
  const generationRef = useRef(0);
  const loadedCountRef = useRef(SCHEDULE_PAGE_LIMIT);

  useEffect(() => {
    loadedCountRef.current = SCHEDULE_PAGE_LIMIT;
  }, [selectedTargetKey, statusFilter]);

  useEffect(() => {
    if (!active) return;
    if (!api) {
      setSnapshot((current) => ({
        ...current,
        pending: false,
        error: "Schedules API is unavailable.",
      }));
      return;
    }

    /** 共通 list の先頭ページ（または現在展開済みの件数上限）と対応する表示情報だけを取得する。 */
    const load = () => {
      const own = ++generationRef.current;
      const target = selectedTargetRef.current;
      const state = toScheduleListStateFilter(statusFilterRef.current);
      const limit = Math.min(
        Math.max(loadedCountRef.current, SCHEDULE_PAGE_LIMIT),
        100,
      );
      setSnapshot((current) => ({
        ...current,
        pending: true,
        error: "",
        loadingMore: false,
        loadMoreError: "",
      }));
      void api
        .executeSessionSchedule("list", {
          ...(target ? { target } : {}),
          ...(state ? { state } : {}),
          offset: 0,
          limit,
        })
        .then(async (page) => {
          const displayMap = await resolvePageTargetDisplays(
            api,
            page.items,
            target,
          ).catch(() => new Map<string, SessionScheduleTargetDisplay>());
          if (generationRef.current !== own) return;
          setSnapshot((current) => ({
            ...current,
            schedules: page.items,
            total: page.total,
            nextOffset: page.nextOffset,
            targetDisplayMap: displayMap,
            pending: false,
            error: "",
          }));
        })
        .catch((error) => {
          if (generationRef.current !== own) return;
          setSnapshot((current) => ({
            ...current,
            pending: false,
            error:
              error instanceof Error
                ? error.message
                : "Could not load schedules.",
          }));
        });
    };

    const unsubscribe = api.subscribeSessionSchedulesChanged(load);
    load();
    return () => {
      generationRef.current += 1;
      unsubscribe();
    };
  }, [api, active, selectedTargetKey, statusFilter, scheduleReloadTick]);

  useEffect(() => {
    if (!active) return;
    if (!api) {
      setSnapshot((current) => ({
        ...current,
        targetsPending: false,
        targetsError: "Schedules API is unavailable.",
      }));
      return;
    }

    let requestId = 0;
    /** 閉じた Session を含む通常の Main / Auxiliary 候補を取得する。 */
    const loadTargets = () => {
      const own = ++requestId;
      setSnapshot((current) => ({
        ...current,
        targetsPending: true,
        targetsError: "",
      }));
      void api
        .listSessionScheduleTargets()
        .then((targetOptions) => {
          if (requestId !== own) return;
          setSnapshot((current) => ({
            ...current,
            targetOptions,
            targetsPending: false,
            targetsError: "",
          }));
        })
        .catch((error) => {
          if (requestId !== own) return;
          setSnapshot((current) => ({
            ...current,
            targetsPending: false,
            targetsError:
              error instanceof Error
                ? error.message
                : "Could not load sessions.",
          }));
        });
    };

    loadTargets();
    return () => {
      requestId += 1;
    };
  }, [api, active, targetReloadTick, scheduleReloadTick]);

  const loadMore = useCallback(() => {
    if (!api || snapshot.loadingMore || snapshot.nextOffset === null) return;
    const own = generationRef.current;
    const offset = snapshot.nextOffset;
    const target = selectedTargetRef.current;
    const state = toScheduleListStateFilter(statusFilterRef.current);
    setSnapshot((current) => ({
      ...current,
      loadingMore: true,
      loadMoreError: "",
    }));
    void api
      .executeSessionSchedule("list", {
        ...(target ? { target } : {}),
        ...(state ? { state } : {}),
        offset,
        limit: SCHEDULE_PAGE_LIMIT,
      })
      .then(async (page) => {
        const displayMap = await resolvePageTargetDisplays(
          api,
          page.items,
          target,
        ).catch(() => new Map<string, SessionScheduleTargetDisplay>());
        if (generationRef.current !== own) return;
        setSnapshot((current) => {
          const existing = current.schedules ?? [];
          const seen = new Set(existing.map((item) => item.id));
          const merged = [
            ...existing,
            ...page.items.filter((item) => !seen.has(item.id)),
          ];
          loadedCountRef.current = merged.length;
          const nextMap = new Map(current.targetDisplayMap);
          for (const [key, value] of displayMap) {
            nextMap.set(key, value);
          }
          return {
            ...current,
            schedules: merged,
            total: page.total,
            nextOffset: page.nextOffset,
            targetDisplayMap: nextMap,
            loadingMore: false,
            loadMoreError: "",
          };
        });
      })
      .catch((error) => {
        if (generationRef.current !== own) return;
        setSnapshot((current) => ({
          ...current,
          loadingMore: false,
          loadMoreError:
            error instanceof Error
              ? error.message
              : "Could not load more schedules.",
        }));
      });
  }, [api, snapshot.loadingMore, snapshot.nextOffset]);

  const refresh = useCallback(() => {
    setScheduleReloadTick((tick) => tick + 1);
  }, []);

  const retryTargets = useCallback(() => {
    setTargetReloadTick((tick) => tick + 1);
  }, []);

  return {
    ...snapshot,
    refresh,
    loadMore,
    retryTargets,
  };
}
