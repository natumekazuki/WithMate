import { useCallback, useEffect, useRef, useState } from "react";
import type {
  SessionSchedule,
  SessionScheduleOperation,
  SessionScheduleRequest,
} from "../../src-shared/session/session-schedule.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import type { SessionSummaryInvalidation } from "../../src-shared/session/session-state.js";
import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import type {
  SessionScheduleTargetDisplay,
  SessionScheduleTargetOption,
  SessionScheduleWindowApi,
  SessionScheduleWindowExecuteResult,
} from "../../src-shared/session/session-schedule-window-contract.js";

/** Home の Schedules 画面が使う予約操作と任意の Session 更新購読 API。 */
export type HomeSchedulesApi = SessionScheduleWindowApi &
  Partial<
    Pick<
      WithMateWindowApi,
      "subscribeSessionInvalidation" | "subscribeOpenSessionWindowIds"
    >
  >;
import {
  matchesScheduleSearch,
  scheduleActorToTarget,
  sessionTargetKey,
  toScheduleListStateFilter,
  type ScheduleStatusFilter,
} from "./schedule-projection.js";

const SCHEDULE_PAGE_LIMIT = 50;
const SCHEDULE_SEARCH_SCAN_LIMIT = 100;
const TARGET_RESOLVE_CHUNK_SIZE = 200;

/** 予約操作を実行し、IPC 断線などの予期せぬ例外も結果不明として統一的に返す。 */
export async function invokeScheduleOperation<
  K extends SessionScheduleOperation,
>(
  api: Pick<SessionScheduleWindowApi, "executeSessionSchedule">,
  operation: K,
  request: SessionScheduleRequest<K>,
): Promise<SessionScheduleWindowExecuteResult<K>> {
  try {
    return await api.executeSessionSchedule(operation, request);
  } catch (error) {
    return {
      ok: false,
      effect: "unknown",
      message:
        error instanceof Error
          ? error.message
          : "The schedule operation result could not be confirmed.",
    };
  }
}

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
  existingMap?: ReadonlyMap<string, SessionScheduleTargetDisplay>,
): Promise<Map<string, SessionScheduleTargetDisplay>> {
  const map = new Map<string, SessionScheduleTargetDisplay>(existingMap ?? []);
  const unique = new Map<string, SessionTarget>();
  if (selectedTarget) {
    const key = sessionTargetKey(selectedTarget);
    if (!map.has(key)) unique.set(key, selectedTarget);
  }
  for (const schedule of schedules) {
    const targetKey = sessionTargetKey(schedule.target);
    if (!map.has(targetKey)) unique.set(targetKey, schedule.target);
    const actorTarget = scheduleActorToTarget(schedule.registrar);
    if (actorTarget) {
      const actorKey = sessionTargetKey(actorTarget);
      if (!map.has(actorKey)) unique.set(actorKey, actorTarget);
    }
  }
  const allTargets = [...unique.values()];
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

/** 検索語があるとき、既存のページ取得と表示メタデータ解決を順に辿って全一致を抽出しページ化する。 */
async function fetchSearchedSchedules(options: {
  api: Pick<
    SessionScheduleWindowApi,
    "executeSessionSchedule" | "resolveSessionScheduleTargets"
  >;
  target: SessionTarget | null;
  state: ReturnType<typeof toScheduleListStateFilter>;
  searchText: string;
  loadedPageCount: number;
  isCurrent: () => boolean;
}): Promise<{
  allMatched: SessionSchedule[];
  visible: SessionSchedule[];
  total: number;
  nextOffset: number | null;
  pageCount: number;
  displayMap: Map<string, SessionScheduleTargetDisplay>;
} | null> {
  const seen = new Set<string>();
  const allMatched: SessionSchedule[] = [];
  let displayMap = new Map<string, SessionScheduleTargetDisplay>();
  let offset = 0;

  while (true) {
    if (!options.isCurrent()) return null;
    const result = await invokeScheduleOperation(options.api, "list", {
      ...(options.target ? { target: options.target } : {}),
      ...(options.state ? { state: options.state } : {}),
      offset,
      limit: SCHEDULE_SEARCH_SCAN_LIMIT,
    });
    if (!options.isCurrent()) return null;
    if (!result.ok) {
      throw new Error(result.message);
    }
    const page = result.data;
    displayMap = await resolvePageTargetDisplays(
      options.api,
      page.items,
      options.target,
      options.isCurrent,
      displayMap,
    );
    if (!options.isCurrent()) return null;
    for (const item of page.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      const display = displayMap.get(sessionTargetKey(item.target));
      if (matchesScheduleSearch(item, options.searchText, display)) {
        allMatched.push(item);
      }
    }
    if (page.nextOffset === null || page.items.length === 0) {
      break;
    }
    offset = page.nextOffset;
  }

  const maxPages = Math.max(
    1,
    Math.floor(
      Number.isFinite(options.loadedPageCount) ? options.loadedPageCount : 1,
    ),
  );
  const visibleLimit = maxPages * SCHEDULE_PAGE_LIMIT;
  const visible = allMatched.slice(0, visibleLimit);
  const actualPages = Math.max(
    1,
    Math.ceil(visible.length / SCHEDULE_PAGE_LIMIT),
  );
  return {
    allMatched,
    visible,
    total: allMatched.length,
    nextOffset: visible.length < allMatched.length ? visible.length : null,
    pageCount: actualPages,
    displayMap,
  };
}

/** 予約の対象・登録元として一覧に現れる Session ID を、Auxiliary の所属 Main も含めて集める。 */
function collectScheduleSessionIds(
  schedules: readonly SessionSchedule[],
  selectedTarget: SessionTarget | null,
): Set<string> {
  const ids = new Set<string>();
  /** 対象個体と所属 Main の ID を追加する。 */
  const add = (target: SessionTarget | null) => {
    if (!target) return;
    ids.add(target.sessionId);
    if (target.kind === "auxiliary") ids.add(target.mainSessionId);
  };
  add(selectedTarget);
  for (const schedule of schedules) {
    add(schedule.target);
    add(scheduleActorToTarget(schedule.registrar));
  }
  return ids;
}

/** Session 概要の無効化が、表示中の予約行・表示名・検索結果に影響するか判定する。 */
function affectsVisibleSchedules(
  payload: SessionSummaryInvalidation,
  schedules: readonly SessionSchedule[],
  selectedTarget: SessionTarget | null,
  searching: boolean,
): boolean {
  if (payload.scope === "all" || searching) return true;
  const visible = collectScheduleSessionIds(schedules, selectedTarget);
  return payload.sessionIds.some((id) => visible.has(id));
}

/** Home の Schedules パネルのページ取得・検索・購読・再試行を所有する。古い応答で最新の一覧を上書きしない。 */
export function useHomeSchedules(
  api: HomeSchedulesApi | null,
  selectedTarget: SessionTarget | null,
  statusFilter: ScheduleStatusFilter,
  active: boolean,
  searchText = "",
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
  const normalizedSearch = searchText.trim();
  const queryKey = `${selectedTargetKey}\0${statusFilter}\0${normalizedSearch}`;
  const selectedTargetRef = useRef<SessionTarget | null>(selectedTarget);
  selectedTargetRef.current = selectedTarget;
  const statusFilterRef = useRef<ScheduleStatusFilter>(statusFilter);
  statusFilterRef.current = statusFilter;
  const searchTextRef = useRef(normalizedSearch);
  searchTextRef.current = normalizedSearch;
  const generationRef = useRef(0);
  const loadedPagesRef = useRef(1);
  const loadingMoreRef = useRef(false);
  const prevQueryKeyRef = useRef(queryKey);
  const searchMatchedRef = useRef<SessionSchedule[] | null>(null);
  const visibleSchedulesRef = useRef<SessionSchedule[]>([]);
  visibleSchedulesRef.current = snapshot.schedules ?? [];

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
      searchMatchedRef.current = null;
    }

    /** 検索なしの通常ページ取得または検索一致の全件ページングを実行する。 */
    const load = (replaceList: boolean) => {
      const own = ++generationRef.current;
      loadingMoreRef.current = false;
      const target = selectedTargetRef.current;
      const state = toScheduleListStateFilter(statusFilterRef.current);
      const search = searchTextRef.current;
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

      if (search) {
        void fetchSearchedSchedules({
          api,
          target,
          state,
          searchText: search,
          loadedPageCount: targetPageCount,
          /** この検索取得が最新世代のままか判定する。 */
          isCurrent: () => generationRef.current === own,
        })
          .then((loaded) => {
            if (!loaded || generationRef.current !== own) return;
            searchMatchedRef.current = loaded.allMatched;
            loadedPagesRef.current = loaded.pageCount;
            setSnapshot((current) => ({
              ...current,
              schedules: loaded.visible,
              total: loaded.total,
              nextOffset: loaded.nextOffset,
              targetDisplayMap: loaded.displayMap,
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
        return;
      }

      searchMatchedRef.current = null;
      void fetchSchedulePages<SessionSchedule>({
        pageLimit: SCHEDULE_PAGE_LIMIT,
        loadedPageCount: targetPageCount,
        /** 予約 ID を重複排除キーとして返す。 */
        getItemKey: (item) => item.id,
        /** 現在の対象・状態フィルターで指定範囲の 1 ページを取得する。 */
        fetchPage: async (offset, limit) => {
          const result = await invokeScheduleOperation(api, "list", {
            ...(target ? { target } : {}),
            ...(state ? { state } : {}),
            offset,
            limit,
          });
          if (!result.ok) {
            throw new Error(result.message);
          }
          return result.data;
        },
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
    // Session の改名・削除は予約の変更通知を出さないため、影響する範囲なら行と表示名を取り直す。
    const unsubscribeSessions = api.subscribeSessionInvalidation?.(
      (payload) => {
        if (
          affectsVisibleSchedules(
            payload,
            visibleSchedulesRef.current,
            selectedTargetRef.current,
            Boolean(searchTextRef.current),
          )
        ) {
          load(false);
        }
      },
    );
    load(queryChanged);
    return () => {
      generationRef.current += 1;
      loadingMoreRef.current = false;
      unsubscribe();
      unsubscribeSessions?.();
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

    const unsubscribeSession = api.subscribeSessionInvalidation?.(() => {
      loadTargets();
    });
    const unsubscribeWindows = api.subscribeOpenSessionWindowIds?.(() => {
      loadTargets();
    });
    loadTargets();
    return () => {
      requestId += 1;
      unsubscribeSession?.();
      unsubscribeWindows?.();
    };
  }, [api, active, targetReloadTick]);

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
    if (searchTextRef.current && searchMatchedRef.current) {
      const allMatched = searchMatchedRef.current;
      const nextPages = loadedPagesRef.current + 1;
      const visible = allMatched.slice(0, nextPages * SCHEDULE_PAGE_LIMIT);
      loadedPagesRef.current = Math.max(
        nextPages,
        Math.ceil(visible.length / SCHEDULE_PAGE_LIMIT),
      );
      setSnapshot((current) => ({
        ...current,
        schedules: visible,
        total: allMatched.length,
        nextOffset: visible.length < allMatched.length ? visible.length : null,
        loadingMore: false,
        loadMoreError: "",
      }));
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
    void invokeScheduleOperation(api, "list", {
      ...(target ? { target } : {}),
      ...(state ? { state } : {}),
      offset,
      limit: SCHEDULE_PAGE_LIMIT,
    })
      .then(async (result) => {
        if (generationRef.current !== own) return;
        if (!result.ok) {
          throw new Error(result.message);
        }
        const page = result.data;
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
