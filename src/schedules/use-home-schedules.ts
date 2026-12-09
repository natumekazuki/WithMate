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

/** ページ取得 API の最小結果形。 */
export type SchedulePaginatedPage<T> = {
  items: T[];
  total: number;
  nextOffset: number | null;
};

/** 複数ページ再取得の結合結果。 */
export type LoadedSchedulePages<T> = {
  items: T[];
  total: number;
  nextOffset: number | null;
  pageCount: number;
};

/** 既存の項目列へ後続ページをキー重複なく追記する。 */
export function mergeSchedulePageItems<T>(
  existing: readonly T[],
  incoming: readonly T[],
  getItemKey: (item: T) => string,
): T[] {
  const seen = new Set(existing.map(getItemKey));
  const merged = [...existing];
  for (const item of incoming) {
    const key = getItemKey(item);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(item);
    }
  }
  return merged;
}

/** 先頭から取得済みのページ数を上限に順次取得し、末尾到達または世代変更で停止する。 */
export async function fetchSchedulePages<T>(options: {
  pageLimit: number;
  loadedPageCount: number;
  getItemKey: (item: T) => string;
  fetchPage: (
    offset: number,
    limit: number,
  ) => Promise<SchedulePaginatedPage<T>>;
  isCurrent: () => boolean;
}): Promise<LoadedSchedulePages<T> | null> {
  const maxPages = Math.max(
    1,
    Math.floor(
      Number.isFinite(options.loadedPageCount) ? options.loadedPageCount : 1,
    ),
  );
  const items: T[] = [];
  const seen = new Set<string>();
  let offset = 0;
  let total = 0;
  let nextOffset: number | null = null;
  let fetchedPages = 0;

  for (let index = 0; index < maxPages; index += 1) {
    if (!options.isCurrent()) return null;
    const page = await options.fetchPage(offset, options.pageLimit);
    if (!options.isCurrent()) return null;
    fetchedPages += 1;
    total = page.total;
    nextOffset = page.nextOffset;
    for (const item of page.items) {
      const key = options.getItemKey(item);
      if (!seen.has(key)) {
        seen.add(key);
        items.push(item);
      }
    }
    if (page.nextOffset === null || page.items.length === 0) {
      break;
    }
    offset = page.nextOffset;
  }

  return {
    items,
    total,
    nextOffset,
    pageCount: Math.max(1, fetchedPages),
  };
}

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
  isCurrent: () => boolean,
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
    if (!isCurrent()) return map;
    const chunk = allTargets.slice(i, i + TARGET_RESOLVE_CHUNK_SIZE);
    const resolved = await api.resolveSessionScheduleTargets(chunk);
    if (!isCurrent()) return map;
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
  const queryKey = `${selectedTargetKey}\0${statusFilter}`;
  const selectedTargetRef = useRef<SessionTarget | null>(selectedTarget);
  selectedTargetRef.current = selectedTarget;
  const statusFilterRef = useRef<ScheduleStatusFilter>(statusFilter);
  statusFilterRef.current = statusFilter;
  const generationRef = useRef(0);
  const loadedPagesRef = useRef(1);
  const loadingMoreRef = useRef(false);
  const prevQueryKeyRef = useRef(queryKey);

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

    const queryChanged = prevQueryKeyRef.current !== queryKey;
    if (queryChanged) {
      prevQueryKeyRef.current = queryKey;
      loadedPagesRef.current = 1;
    }

    /** 共通 list の展開済みページ数を上限に先頭から再取得し、対応する表示情報だけを解決する。 */
    const load = (replaceList: boolean) => {
      const own = ++generationRef.current;
      loadingMoreRef.current = false;
      const target = selectedTargetRef.current;
      const state = toScheduleListStateFilter(statusFilterRef.current);
      const targetPageCount = replaceList ? 1 : loadedPagesRef.current;
      setSnapshot((current) => ({
        ...current,
        ...(replaceList
          ? {
              schedules: null,
              total: 0,
              nextOffset: null,
            }
          : {}),
        pending: true,
        error: "",
        loadingMore: false,
        loadMoreError: "",
      }));
      void fetchSchedulePages<SessionSchedule>({
        pageLimit: SCHEDULE_PAGE_LIMIT,
        loadedPageCount: targetPageCount,
        /** 予約 ID を重複排除キーとして返す。 */
        getItemKey: (item) => item.id,
        /** 現在の対象・状態フィルターで指定範囲の 1 ページを取得する。 */
        fetchPage: (offset, limit) =>
          api.executeSessionSchedule("list", {
            ...(target ? { target } : {}),
            ...(state ? { state } : {}),
            offset,
            limit,
          }),
        /** この再取得が最新世代のままか判定する。 */
        isCurrent: () => generationRef.current === own,
      })
        .then(async (loaded) => {
          if (!loaded || generationRef.current !== own) return;
          const displayMap = await resolvePageTargetDisplays(
            api,
            loaded.items,
            target,
            () => generationRef.current === own,
          ).catch(() => new Map<string, SessionScheduleTargetDisplay>());
          if (generationRef.current !== own) return;
          loadedPagesRef.current = loaded.pageCount;
          setSnapshot((current) => ({
            ...current,
            schedules: loaded.items,
            total: loaded.total,
            nextOffset: loaded.nextOffset,
            targetDisplayMap: displayMap,
            pending: false,
            error: "",
            loadingMore: false,
            loadMoreError: "",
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

    const unsubscribe = api.subscribeSessionSchedulesChanged(() => {
      load(false);
    });
    load(queryChanged);
    return () => {
      generationRef.current += 1;
      loadingMoreRef.current = false;
      unsubscribe();
    };
  }, [api, active, queryKey, scheduleReloadTick]);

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
    if (
      !api ||
      snapshot.pending ||
      snapshot.loadingMore ||
      loadingMoreRef.current ||
      snapshot.nextOffset === null
    ) {
      return;
    }
    const own = ++generationRef.current;
    loadingMoreRef.current = true;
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
        if (generationRef.current !== own) return;
        const displayMap = await resolvePageTargetDisplays(
          api,
          page.items,
          target,
          () => generationRef.current === own,
        ).catch(() => new Map<string, SessionScheduleTargetDisplay>());
        if (generationRef.current !== own) return;
        loadingMoreRef.current = false;
        setSnapshot((current) => {
          const merged = mergeSchedulePageItems(
            current.schedules ?? [],
            page.items,
            (item) => item.id,
          );
          loadedPagesRef.current = Math.max(
            loadedPagesRef.current + 1,
            Math.ceil(merged.length / SCHEDULE_PAGE_LIMIT),
          );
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
        loadingMoreRef.current = false;
        setSnapshot((current) => ({
          ...current,
          loadingMore: false,
          loadMoreError:
            error instanceof Error
              ? error.message
              : "Could not load more schedules.",
        }));
      });
  }, [api, snapshot.pending, snapshot.loadingMore, snapshot.nextOffset]);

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
