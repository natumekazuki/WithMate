import type { AuxiliarySessionSummary } from "../../src-shared/auxiliary/auxiliary-session-state.js";
import { projectLiveSessionRunStatus } from "../../src-shared/session/live-session-run-status.js";
import type { LiveSessionRunState } from "../../src-shared/session/runtime-state.js";
import type { HomeSessionSummary } from "../../src-shared/session/session-state.js";
import type { MainSessionTarget } from "../../src-shared/session/session-target.js";
import {
  canClearStoppedSession,
  buildOpenSessionWindowIdsPage,
  type SessionMonitorPageRequest,
  type SessionMonitorPageResult,
  type SessionMonitorManagedSubagent,
} from "../../src-shared/window/withmate-window-types.js";

/** モニター対象をページ化し、Main と Auxiliary の保存済み要約に現在の注意状態を加えて返す。 */
export async function readSessionMonitorPage(
  deps: {
    /** モニターに載せる Main の Session ID を現在の並び順で取得する。 */
    listMonitorSessionIds(): string[];
    /** このページに属する Main の保存済み要約を取得する。 */
    readSummaries(sessionIds: string[]): Promise<HomeSessionSummary[]>;
    /** このページの Main に所属する Auxiliary の保存済み要約を取得する。 */
    readAuxiliarySummaries(
      sessionIds: string[],
    ): Promise<AuxiliarySessionSummary[]>;
    /** 現世代の親に属する候補と、その保存済み呼出元を取得する。 */
    readManagedSubagents(
      sessionIds: string[],
    ): Promise<SessionMonitorManagedSubagent[]>;
    /** 指定 Session の実行状態を取得し、ライブ表示に使えるものがなければ null を返す。 */
    getLiveSessionRun(sessionId: string): LiveSessionRunState | null;
    /** 指定 Session について、まだ読まれていない結果があるか確認する。 */
    hasUnreadResult(sessionId: string): boolean;
  },
  request?: SessionMonitorPageRequest | null,
): Promise<SessionMonitorPageResult> {
  const page = buildOpenSessionWindowIdsPage(
    deps.listMonitorSessionIds(),
    request,
  );
  const [summaries, auxiliaries, managed] = await Promise.all([
    deps.readSummaries(page.sessionIds),
    deps.readAuxiliarySummaries(page.sessionIds),
    deps.readManagedSubagents(page.sessionIds),
  ]);
  /** 保存済み要約を変えず、停止状態・承認待ち・未読の表示情報を追加する。 */
  const withLiveStatus = <T extends { id: string }>(
    summary: T,
    status = projectLiveSessionRunStatus(deps.getLiveSessionRun(summary.id)),
  ) => ({
    ...summary,
    ...(status?.runState === "running" ? { runState: "running" as const } : {}),
    cancellationState: status?.cancellationState,
    approvalPending: status?.approvalPending ?? false,
    hasUnreadResult: deps.hasUnreadResult(summary.id),
  });
  const parents = new Set(summaries.map((entry) => entry.id));
  const callers = new Map(auxiliaries.map((entry) => [entry.id, entry]));
  const managedSubagents = managed.flatMap(({ summary, caller }) => {
    const mainId =
      caller.kind === "main" ? caller.sessionId : caller.mainSessionId;
    if (summary.parentSessionId !== mainId || !parents.has(mainId)) return [];
    if (caller.kind === "auxiliary") {
      const auxiliary = callers.get(caller.sessionId);
      if (
        auxiliary?.parentSessionId !== mainId ||
        auxiliary.createdAt !== caller.incarnationId
      )
        return [];
    }
    const status = projectLiveSessionRunStatus(
      deps.getLiveSessionRun(summary.id),
    );
    const live: AuxiliarySessionSummary = withLiveStatus(summary, status);
    if (
      status?.runState === "running" ||
      status?.runState === "idle" ||
      status?.runState === "error"
    )
      live.runState = status.runState;
    return live.runState === "running" ||
      live.approvalPending ||
      live.cancellationState
      ? [{ summary: live, caller }]
      : [];
  });
  return {
    entries: summaries.map((summary) => withLiveStatus(summary)),
    auxiliarySessions: auxiliaries.map((summary) => withLiveStatus(summary)),
    managedSubagents,
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
  };
}

/** 確認ダイアログを重ねず、先行対象の取消や失敗で他の対象を飛ばさない。 */
export async function clearStoppedSessions(
  deps: Parameters<typeof readSessionMonitorPage>[0],
  targets: MainSessionTarget[],
  close: (
    target: MainSessionTarget,
    validate: () => Promise<boolean>,
  ) => Promise<boolean>,
): Promise<number> {
  let remaining = 0;
  const seen = new Set<string>();
  for (const target of targets) {
    const { sessionId, incarnationId } = target;
    if (seen.has(sessionId)) continue;
    seen.add(sessionId);
    /** 確認待ちの間に再作成された個体や新たな実行、相談を除外する。 */
    const validate = async () => {
      if (!deps.listMonitorSessionIds().includes(sessionId)) return false;
      const page = await readSessionMonitorPage({
        ...deps,
        /** 表示ページの境界をまたいでも、確認対象だけを読み直す。 */
        listMonitorSessionIds: () => [sessionId],
      });
      const main = page.entries[0];
      return (
        main?.id === sessionId &&
        main.incarnationId === incarnationId &&
        canClearStoppedSession(
          main,
          page.auxiliarySessions,
          page.managedSubagents,
        )
      );
    };
    try {
      if (!(await close(target, validate))) remaining++;
    } catch {
      remaining++;
    }
  }
  return remaining;
}
