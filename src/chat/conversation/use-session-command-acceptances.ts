import { useEffect, useState } from "react";
import type {
  CommandAcceptanceAnchor,
  CommandAcceptanceRead,
} from "../../../src-shared/session/session-command-chat.js";
import type { SessionTarget } from "../../../src-shared/session/session-target.js";
import { getWithMateApi } from "../../app/renderer-withmate-api.js";

/** 表示範囲または実行中の Turn に結び付く、確定済みコマンド受付だけを読む。 */
export function useSessionCommandAcceptances(
  target: SessionTarget | undefined,
  messageSeqs: readonly (number | undefined)[],
  liveTurnId: string | undefined,
  active: boolean,
) {
  const key =
    active && target
      ? JSON.stringify({
          target,
          messageSeqs: messageSeqs.filter((seq) => seq !== undefined),
          liveTurnId,
        })
      : "";
  const [snapshot, setSnapshot] = useState<{
    key: string;
    anchors: CommandAcceptanceAnchor[];
    error?: string;
  }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const api = getWithMateApi();
    if (!key || !api?.readSessionCommandAcceptances) return;
    const request = JSON.parse(key) as CommandAcceptanceRead;
    if (!request.messageSeqs.length && !request.liveTurnId) return;
    let current = true;
    let reading = false;
    let pending = false;
    /** 読み取り中の受付通知は、保存状態を読む次の一回にまとめる。 */
    const refresh = async () => {
      pending = true;
      if (reading) return;
      reading = true;
      try {
        while (current && pending) {
          pending = false;
          try {
            const anchors = await api.readSessionCommandAcceptances(request);
            if (current) setSnapshot({ key, anchors });
          } catch (error) {
            if (current)
              setSnapshot((previous) => ({
                key,
                anchors: previous?.key === key ? previous.anchors : [],
                error: error instanceof Error ? error.message : String(error),
              }));
          }
        }
      } finally {
        reading = false;
      }
    };
    const unsubscribe = api.onSessionCommandAcceptancesChanged?.(
      (sessionId) => {
        if (sessionId === request.target.sessionId) void refresh();
      },
    );
    void refresh();
    return () => {
      current = false;
      unsubscribe?.();
    };
  }, [key, retry]);
  return {
    anchors: snapshot?.key === key ? snapshot.anchors : [],
    error: snapshot?.key === key ? snapshot.error : undefined,
    /** 再試行時は同じ表示範囲を読む。 */
    retry: () => setRetry((value) => value + 1),
  };
}
