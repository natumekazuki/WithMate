import { useEffect, useState } from "react";
import type { LocalPrChatLink } from "../../../src-shared/local-pr/local-pr-chat.js";
import type { SessionTarget } from "../../../src-shared/session/session-target.js";
import { getWithMateApi } from "../../app/renderer-withmate-api.js";

/** 読み込んだ会話と実行中の Turn に対応する、保存済みの PR 操作を取得する。 */
export function useLocalPrChatLinks(
  target: SessionTarget | undefined,
  messageSeqs: readonly (number | undefined)[],
  liveTurnId: string | undefined,
  active: boolean,
) {
  const owner = JSON.stringify(target);
  const requestKey = JSON.stringify(
    messageSeqs.filter((seq) => seq !== undefined),
  );
  const [snapshot, setSnapshot] = useState<{
    owner: string | undefined;
    links: LocalPrChatLink[];
  }>();
  const [failure, setFailure] = useState<{
    owner: string | undefined;
    message: string;
  }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const api = getWithMateApi();
    if (
      !active ||
      !target ||
      !api?.readSessionLocalPrLinks ||
      (requestKey === "[]" && !liveTurnId)
    )
      return;
    let current = true;
    let revision = 0;
    /** 同じ会話の新しい通知が来たら、古い読み取り結果を採用しない。 */
    const load = async () => {
      const attempt = ++revision;
      try {
        const links = await api.readSessionLocalPrLinks({
          target,
          messageSeqs: JSON.parse(requestKey) as number[],
          liveTurnId,
        });
        if (current && attempt === revision) {
          setSnapshot({ owner, links });
          setFailure(undefined);
        }
      } catch (error) {
        if (current && attempt === revision)
          setFailure({
            owner,
            message: error instanceof Error ? error.message : String(error),
          });
      }
    };
    const unsubscribe = api.onSessionLocalPrChanged?.((sessionId) => {
      if (sessionId === target.sessionId) void load();
    });
    void load();
    return () => {
      current = false;
      unsubscribe?.();
    };
  }, [owner, requestKey, liveTurnId, active, retry]);
  return {
    links: snapshot?.owner === owner ? (snapshot?.links ?? []) : [],
    error: failure?.owner === owner ? failure?.message : undefined,
    /** 現在の表示範囲をもう一度読む。 */
    retry: () => setRetry((value) => value + 1),
  };
}
