import { useEffect, useState } from "react";
import type {
  HomeLocalPrApi,
  LocalPrOverviewGroup,
} from "../../src-shared/local-pr/local-pr-overview.js";

/** 保持済みデータ・取得中・失敗を互いに区別する。 */
type Snapshot = {
  data: LocalPrOverviewGroup[] | null;
  pending: boolean;
  error: boolean;
};

/** Home の一覧を購読し、古い取得で現在の一覧を上書きしない。 */
export function useHomeLocalPr(api: HomeLocalPrApi | null) {
  const [snapshot, setSnapshot] = useState<Snapshot>({
    data: null,
    pending: true,
    error: false,
  });
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!api) {
      // IPC がなければ、実際に取得した空一覧とは区別する。
      setSnapshot({ data: null, pending: false, error: true });
      return;
    }

    let request = 0;
    /** 変更通知より前に始まった取得結果は、後から完了しても反映しない。 */
    const refresh = () => {
      const own = ++request;
      setSnapshot((before) => ({ ...before, pending: true }));
      void api.listHomeLocalPrs().then(
        (data) => {
          // 新着イベントまたはアンマウントより前の応答は破棄する。
          if (request === own)
            setSnapshot({ data, pending: false, error: false });
        },
        () => {
          if (request === own)
            setSnapshot((before) => ({
              ...before,
              pending: false,
              error: true,
            }));
        },
      );
    };
    // 初回照会と購読の間に確定した変更を見落とさない。
    const unsubscribe = api.subscribeHomeLocalPrs(refresh);
    refresh();
    return () => {
      request++;
      unsubscribe();
    };
  }, [api, retry]);

  return {
    ...snapshot,
    /** 明示的な再試行は新しい照会を開始し、保留中の結果を採用しない。 */
    retry: () => setRetry((before) => before + 1),
  };
}
