import { useEffect, useRef, useState } from "react";
import type {
  SessionCommandChatExecution,
  SessionCommandChatPage,
  SessionCommandChatRead,
} from "../../../src-shared/session/session-command-chat.js";
import type { SessionTarget } from "../../../src-shared/session/session-target.js";
import { getWithMateApi } from "../../app/renderer-withmate-api.js";

/** 追加取得を始めた Turn は、最初のページが動いても過去側のカーソルを維持する。 */
type LoadedPage = SessionCommandChatPage & { expanded?: true };

/** カーソルの走査中にライブから同じ実行が到着しても一行に保つ。 */
function mergeExecutions(
  saved: SessionCommandChatExecution[],
  current: SessionCommandChatExecution[],
): SessionCommandChatExecution[] {
  const byId = new Map(
    saved.map((execution) => [execution.executionId, execution]),
  );
  for (const execution of current) byId.set(execution.executionId, execution);
  return [...byId.values()].sort((a, b) => a.position - b.position);
}

/** 会話に読み込んだ範囲だけを、通常 Turn の完了通知とは独立に更新する。 */
export function useSessionCommandChat(
  target: SessionTarget | undefined,
  messageSeqs: readonly (number | undefined)[],
  turnIds: readonly (string | undefined)[],
  active: boolean,
) {
  const range = {
    messageSeqs: [...new Set(messageSeqs.filter((seq) => seq !== undefined))],
    turnIds: [...new Set(turnIds.filter((id) => id !== undefined))],
  } satisfies Omit<SessionCommandChatRead, "target">;
  const owner = JSON.stringify(target);
  const key = JSON.stringify([owner, range]);
  const enabled =
    active && !!target && !!(range.messageSeqs.length || range.turnIds.length);
  const [snapshot, setSnapshot] = useState<{
    owner: typeof owner;
    key: string;
    pages: Map<string, LoadedPage>;
  }>();
  const saved = useRef(snapshot);
  const [failure, setFailure] = useState<{ key: string; turnId?: string }>();
  const [busyKey, setBusyKey] = useState<string>();
  const actions = useRef<{
    key: string;
    /** 既読履歴を読む操作とライブ再取得を同じ順序で処理する。 */
    load(turnId?: string): Promise<void>;
  } | null>(null);
  useEffect(() => {
    const api = getWithMateApi();
    setFailure(undefined);
    setBusyKey(undefined);
    if (!enabled || !target || !api?.readSessionCommandChat) return;
    let current = true;
    let reading = false;
    let refreshPending = false;
    /** 先に確定したページ位置を後続のライブ更新に引き継ぐ。 */
    async function read(turnId?: string) {
      if (!target || !api) return;
      const previous =
        saved.current?.owner === owner ? saved.current?.pages : undefined;
      let pages: Map<string, LoadedPage>;
      if (turnId !== undefined) {
        const prior = previous?.get(turnId);
        if (!prior || prior.nextCursor === null) return;
        const [older] = await api.readSessionCommandChat({
          target,
          ...range,
          older: { turnId, before: prior.nextCursor },
        });
        if (!current) return;
        pages = new Map(previous);
        if (older)
          pages.set(turnId, {
            ...older,
            expanded: true,
            executions: mergeExecutions(prior.executions, older.executions),
          });
        else pages.delete(turnId);
      } else {
        const expanded = [...(previous?.values() ?? [])].flatMap((page) =>
          page.expanded
            ? [
                {
                  turnId: page.turnId,
                  after: page.executions.at(-1)!.position,
                  pending: page.executions
                    .filter(
                      ({ state }) =>
                        state === "waiting" ||
                        state === "running" ||
                        state === "stopping",
                    )
                    .map(({ position }) => position),
                },
              ]
            : [],
        );
        const results = await api.readSessionCommandChat({
          target,
          ...range,
          expanded,
        });
        if (!current) return;
        pages = new Map();
        for (const page of results) {
          const prior = previous?.get(page.turnId);
          pages.set(page.turnId, {
            ...page,
            executions: mergeExecutions(
              prior?.expanded ? prior.executions : [],
              page.executions,
            ),
            ...(prior?.expanded && {
              expanded: true,
              nextCursor: prior.nextCursor,
            }),
          });
        }
      }
      const next = { owner, key, pages };
      saved.current = next;
      setSnapshot(next);
    }
    /** 追加取得中に届く変更をまとめ、最新状態を反映してから次の操作を受け付ける。 */
    async function load(turnId?: string) {
      if (!current) return;
      if (reading) {
        if (turnId === undefined) refreshPending = true;
        return;
      }
      reading = true;
      setBusyKey(key);
      do {
        refreshPending = false;
        const requestedTurn = turnId;
        try {
          await read(requestedTurn);
          if (current)
            setFailure((previous) =>
              previous?.turnId === requestedTurn ? undefined : previous,
            );
        } catch {
          if (current) setFailure({ key, turnId: requestedTurn });
        }
        turnId = undefined;
      } while (current && refreshPending);
      reading = false;
      if (current) setBusyKey(undefined);
    }
    actions.current = { key, load };
    const unsubscribe = api.onSessionCommandChatChanged?.((sessionId) => {
      if (sessionId === target.sessionId) void load();
    });
    void load();
    return () => {
      current = false;
      actions.current = null;
      unsubscribe?.();
    };
  }, [key, enabled]);
  /** 以前の会話・範囲の処理にはアクセスしない。 */
  const load = (turnId?: string) => {
    if (enabled && actions.current?.key === key)
      void actions.current.load(turnId);
  };
  return {
    pages: enabled && snapshot?.key === key ? [...snapshot.pages.values()] : [],
    failed: enabled && failure?.key === key,
    busy: enabled && busyKey === key,
    load,
    /** 履歴の追加取得に失敗したときは同じ位置から再試行する。 */
    retry: () => load(failure?.key === key ? failure.turnId : undefined),
  };
}
