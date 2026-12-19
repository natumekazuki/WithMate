import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  userMentionItemKey,
  type HomeUnreadUserMentionItem,
  type SessionUserMentionWindowApi,
} from "../../src-shared/session/session-user-mention.js";
import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import { getWithMateApi } from "../app/renderer-withmate-api.js";
import { collectUnreadMentionSessionIds } from "./home-mentions-projection.js";

/** Home の Mentions 一覧と Monitor 強調に必要な API 契約。 */
export type HomeUserMentionsApi = Pick<
  SessionUserMentionWindowApi,
  "listUnreadUserMentions" | "openUserMention" | "subscribeUserMentionsChanged"
> &
  Partial<Pick<WithMateWindowApi, "subscribeSessionInvalidation">>;

/** Home と独立 Monitor 向けに未読メンション一覧を購読し、遷移操作と状態を返す。 */
export type HomeUserMentionsState = {
  items: HomeUnreadUserMentionItem[];
  totalCount: number;
  unreadSessionIds: ReadonlySet<string>;
  status: "loading" | "loaded" | "error";
  refreshing: boolean;
  readError: string;
  openError: string;
  openingKey: string | null;
  retry: () => void;
  openMention: (item: HomeUnreadUserMentionItem) => Promise<void>;
};

/** Monitor 一覧とは独立した専用 IPC で未読メンション一覧を取得・購読し、該当返信への遷移を扱う。 */
export function useHomeUserMentions(
  enabled: boolean,
  suppliedApi?: HomeUserMentionsApi | null,
): HomeUserMentionsState {
  const [items, setItems] = useState<HomeUnreadUserMentionItem[]>([]);
  const [status, setStatus] = useState<"loading" | "loaded" | "error">(
    "loading",
  );
  const [refreshing, setRefreshing] = useState(false);
  const [readError, setReadError] = useState("");
  const [openError, setOpenError] = useState("");
  const [openingKey, setOpeningKey] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const openingKeyRef = useRef<string | null>(null);
  const refreshRef = useRef<() => void>(() => {});
  const retryRef = useRef<() => void>(() => {});

  const api = suppliedApi === undefined ? getWithMateApi() : suppliedApi;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!enabled) return;
    if (!api?.listUnreadUserMentions) {
      setStatus("loaded");
      setItems([]);
      setReadError("");
      return;
    }
    let active = true;
    let generation = 0;
    let inFlight = false;
    let hasLoaded = false;

    /** 同時取得を避け、取得中に変更通知が来たら最新世代でもう一度読み直す。 */
    const load = async () => {
      if (!active) return;
      const requestGeneration = ++generation;
      if (inFlight) return;
      inFlight = true;
      setRefreshing(true);
      if (!hasLoaded) {
        setStatus((current) => (current === "error" ? current : "loading"));
      }
      try {
        const next = await api.listUnreadUserMentions!();
        if (!active || generation !== requestGeneration) return;
        setItems(next);
        hasLoaded = true;
        setStatus("loaded");
        setReadError("");
      } catch (error) {
        if (!active || generation !== requestGeneration) return;
        setStatus("error");
        setReadError(
          error instanceof Error
            ? error.message
            : "Could not load unread mentions.",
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

    const unsubscribeMentions = api.subscribeUserMentionsChanged?.(() => {
      void load();
    });
    const unsubscribeSessions = api.subscribeSessionInvalidation?.(() => {
      void load();
    });
    /** ウィンドウ復帰時に最新の未読メンション一覧を取り直す。 */
    const handleFocus = () => {
      void load();
    };
    window.addEventListener("focus", handleFocus);
    void load();

    return () => {
      active = false;
      refreshRef.current = () => {};
      retryRef.current = () => {};
      unsubscribeMentions?.();
      unsubscribeSessions?.();
      window.removeEventListener("focus", handleFocus);
    };
  }, [api, enabled]);

  const retry = useCallback(() => retryRef.current(), []);

  const openMention = useCallback(
    async (item: HomeUnreadUserMentionItem) => {
      if (!api?.openUserMention) return;
      const key = userMentionItemKey(item.target, item.turnId);
      if (openingKeyRef.current === key) return;
      openingKeyRef.current = key;
      setOpeningKey(key);
      setOpenError("");
      try {
        await api.openUserMention({
          target: item.target,
          turnId: item.turnId,
          assistantMessageSeq: item.assistantMessageSeq,
        });
      } catch (error) {
        if (!mountedRef.current) return;
        setOpenError(
          error instanceof Error
            ? error.message
            : "Could not open the mentioned reply.",
        );
        refreshRef.current();
      } finally {
        if (openingKeyRef.current === key) {
          openingKeyRef.current = null;
          if (mountedRef.current) setOpeningKey(null);
        }
      }
    },
    [api],
  );

  const unreadSessionIds = useMemo(
    () => collectUnreadMentionSessionIds(items),
    [items],
  );

  return {
    items,
    totalCount: items.length,
    unreadSessionIds,
    status,
    refreshing,
    readError,
    openError,
    openingKey,
    retry,
    openMention,
  };
}
