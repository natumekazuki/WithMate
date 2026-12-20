import { useCallback, useEffect, useRef, useState } from "react";
import type {
  HomeLocalPrApi,
  HomeLocalPrRowsInput,
} from "../../src-shared/local-pr/local-pr-overview.js";

/** 保持済みデータ・取得中・失敗を互いに区別する。 */
type Snapshot<T> = {
  key: string;
  data: T | null;
  pending: boolean;
  error: boolean;
};

/** Home の一覧を購読し、古い取得で現在の一覧を上書きしない。 */
function useHomeLocalPrRead<T>(
  api: HomeLocalPrApi | null,
  key: string,
  read: (inspect: boolean) => Promise<T>,
  enabled: boolean,
  repositoryId: string | null,
  reviewsVisible = false,
) {
  const [snapshot, setSnapshot] = useState<Snapshot<T>>({
    key,
    data: null,
    pending: true,
    error: false,
  });
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    if (!api) {
      // IPC がなければ、実際に取得した空一覧とは区別する。
      setSnapshot({ key, data: null, pending: false, error: true });
      return;
    }

    let request = 0;
    let inspecting = false;
    let refreshAfterInspection = false;
    /** 変更通知より前に始まった取得結果は、後から完了しても反映しない。 */
    const refresh = (inspect: boolean) => {
      if (!inspect && inspecting) {
        // 明示操作の結果は適用し、重なった購読更新は保存値から一度だけ反映する。
        refreshAfterInspection = true;
        return;
      }
      const own = ++request;
      inspecting = inspect;
      setSnapshot((before) => ({
        key,
        data: before.key === key ? before.data : null,
        pending: true,
        error: false,
      }));
      void read(inspect)
        .then(
          (data) => {
            // 新着イベントまたはアンマウントより前の応答は破棄する。
            if (request === own)
              setSnapshot({ key, data, pending: false, error: false });
          },
          () => {
            if (request === own)
              setSnapshot((before) => ({
                ...before,
                pending: false,
                error: true,
              }));
          },
        )
        .finally(() => {
          if (!inspect || request !== own) return;
          inspecting = false;
          if (refreshAfterInspection) {
            refreshAfterInspection = false;
            refresh(false);
          }
        });
    };
    // 初回照会と購読の間に確定した変更を見落とさない。
    const unsubscribe = api.subscribeHomeLocalPrs((change) => {
      if (
        change &&
        "reviewOnly" in change &&
        change.reviewOnly &&
        !reviewsVisible
      )
        return;
      if (change && repositoryId && change.repositoryId !== repositoryId)
        return;
      refresh(change?.kind === "repository-moved" && reviewsVisible);
    });
    refresh(true);
    return () => {
      request++;
      unsubscribe();
    };
  }, [api, enabled, key, read, repositoryId, retry, reviewsVisible]);

  return {
    ...(snapshot.key === key
      ? snapshot
      : { data: null, pending: true, error: false }),
    /** 明示的な再試行は新しい照会を開始し、保留中の結果を採用しない。 */
    retry: () => setRetry((before) => before + 1),
  };
}

/** リポジトリの件数では、選択中の PR の再照合を行わない。 */
export function useHomeLocalPr(api: HomeLocalPrApi | null) {
  const read = useCallback(() => api!.listHomeLocalPrs(), [api]);
  return useHomeLocalPrRead(api, "repositories", read, true, null);
}

/** 通常通知は保存値だけを読み、移動時は選択中の Open PR を新しい場所で照合する。 */
export function useHomeLocalPrRows(
  api: HomeLocalPrApi | null,
  repositoryId: string | null,
  state: HomeLocalPrRowsInput["state"],
) {
  const read = useCallback(
    (inspect: boolean) =>
      api!.listHomeLocalPrRows({ repositoryId: repositoryId!, state, inspect }),
    [api, repositoryId, state],
  );
  return useHomeLocalPrRead(
    api,
    JSON.stringify([repositoryId, state]),
    read,
    repositoryId !== null,
    repositoryId,
    state === "open" || state === "all",
  );
}

/** 対象未指定の PR ウィンドウ起動処理と、その待機・失敗状態。 */
export type HomeLocalPrOpenState = {
  opening: boolean;
  error: boolean;
  open: () => Promise<void>;
};

/** 共通 PR 画面の重複起動を防ぎながら開き、失敗時の再試行状態も管理する。 */
export function useHomeLocalPrOpen(
  openTarget: () => Promise<void>,
): HomeLocalPrOpenState {
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState(false);
  const openingRef = useRef(false);
  const openTargetRef = useRef(openTarget);
  openTargetRef.current = openTarget;

  const open = useCallback(async () => {
    if (openingRef.current) return;
    openingRef.current = true;
    setOpening(true);
    try {
      await openTargetRef.current();
      setError(false);
    } catch {
      // 起動の失敗を一覧や他領域の取得失敗と混同しない。
      setError(true);
    } finally {
      openingRef.current = false;
      setOpening(false);
    }
  }, []);

  return { opening, error, open };
}
