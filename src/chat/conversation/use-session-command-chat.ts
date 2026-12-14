import { useEffect, useState } from "react";
import type {
  SessionCommandChatExecution,
  SessionCommandChatRead,
} from "../../../src-shared/session/session-command-chat.js";
import type { SessionTarget } from "../../../src-shared/session/session-target.js";
import { getWithMateApi } from "../../app/renderer-withmate-api.js";

/** 会話に読み込んだ範囲だけを、通常 Turn の完了通知とは独立に更新する。 */
export function useSessionCommandChat(
  target: SessionTarget | undefined,
  messageSeqs: readonly (number | undefined)[],
  turnIds: readonly (string | undefined)[],
  active: boolean,
) {
  const owner = JSON.stringify(target);
  const scope = JSON.stringify({
    messageSeqs: [...new Set(messageSeqs.filter((seq) => seq !== undefined))],
    turnIds: [...new Set(turnIds.filter((id) => id !== undefined))],
  });
  const [snapshot, setSnapshot] = useState<{
    owner: string | undefined;
    executions: SessionCommandChatExecution[];
    failed: boolean;
  }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const api = getWithMateApi();
    if (!active || !target || !api?.readSessionCommandChat) return;
    const range = JSON.parse(scope) as Omit<SessionCommandChatRead, "target">;
    if (!range.messageSeqs.length && !range.turnIds.length) return;
    let current = true;
    let revision = 0;
    /** 遅れて届いた古い読み取り結果で、新しい保存状態を上書きしない。 */
    const read = async () => {
      const attempt = ++revision;
      try {
        const executions = await api.readSessionCommandChat({
          target,
          ...range,
        });
        if (current && attempt === revision)
          setSnapshot({ owner, executions, failed: false });
      } catch {
        if (current && attempt === revision)
          setSnapshot((previous) => ({
            owner,
            executions:
              previous?.owner === owner ? (previous?.executions ?? []) : [],
            failed: true,
          }));
      }
    };
    const unsubscribe = api.onSessionCommandChatChanged?.((sessionId) => {
      if (sessionId === target.sessionId) void read();
    });
    void read();
    return () => {
      current = false;
      unsubscribe?.();
    };
  }, [owner, scope, active, retry]);
  return {
    executions:
      active && snapshot?.owner === owner ? (snapshot?.executions ?? []) : [],
    failed: active && snapshot?.owner === owner && snapshot?.failed,
    /** すでに取得した内容を残したまま、表示範囲を再取得する。 */
    retry: () => setRetry((value) => value + 1),
  };
}
