import assert from "node:assert/strict";
import test from "node:test";
import { readSessionMonitorPage } from "../../src-electron/session/session-monitor-query.js";
import {
  buildNewSession,
  getSessionIncarnationId,
  projectHomeSessionSummary,
} from "../../src-shared/session/session-state.js";
import type { AuxiliarySessionSummary } from "../../src-shared/auxiliary/auxiliary-session-state.js";
import type { LiveSessionRunState } from "../../src-shared/session/runtime-state.js";
import { buildHomeSessionProjection } from "../../src/home/home-session-projection.js";

const base = buildNewSession({
  taskTitle: "Monitor",
  workspaceLabel: "workspace",
  workspacePath: "C:/workspace",
  branch: "main",
  characterId: "character",
  character: "Character",
  characterIconPath: "",
  characterThemeColors: { main: "#ffffff", sub: "#222222" },
  approvalMode: "untrusted",
});

/** Child のライブ状態は親カードの分類を変えるが、親自身の表示状態は変えない。 */
test("managed children classify their monitored owner without replacing Main or manual Auxiliary state", async () => {
  const parent = projectHomeSessionSummary({ ...base, id: "retained" });
  const owner = {
    kind: "main",
    sessionId: parent.id,
    incarnationId: getSessionIncarnationId(parent),
  } as const;
  const manual: AuxiliarySessionSummary = {
    ...base,
    id: "manual",
    parentSessionId: parent.id,
    title: "Manual caller",
    createdAt: "manual-generation",
    runState: "idle",
    displayAfterMessageIndex: null,
  };
  const auxiliaryCaller = {
    kind: "auxiliary",
    sessionId: manual.id,
    incarnationId: manual.createdAt,
    mainSessionId: owner.sessionId,
    mainIncarnationId: owner.incarnationId,
  } as const;
  let pending = false;
  const deps = {
    /** 親 Window が閉じても監視対象に残っている状態を再現する。 */
    listMonitorSessionIds: () => [parent.id],
    /** 保存上は Idle の Main を返す。 */
    readSummaries: async () => [parent],
    /** 手動の呼出元を管理子とは別の一覧に置く。 */
    readAuxiliarySummaries: async () => [manual],
    /** 親ページの一括取得と、移動先に使えない古い呼出元の除外を確かめる。 */
    readManagedSubagents: async (ids: string[]) => {
      assert.deepEqual(ids, [parent.id]);
      return [
        { summary: { ...manual, id: "running" }, caller: owner },
        { summary: { ...manual, id: "waiting" }, caller: auxiliaryCaller },
        {
          summary: {
            ...manual,
            id: "finished-during-query",
            runState: "running" as const,
          },
          caller: owner,
        },
        {
          summary: { ...manual, id: "stale", runState: "running" as const },
          caller: { ...auxiliaryCaller, incarnationId: "previous-generation" },
        },
      ];
    },
    /** 停止待ちから承認待ちに置き換え、既存分類の優先順位を比較する。 */
    getLiveSessionRun: (id: string) =>
      id === "running" || id === "waiting" || id === "finished-during-query"
        ? ({
            sessionId: id,
            threadId: "",
            assistantText: "",
            steps: [],
            backgroundTasks: [],
            usage: null,
            errorMessage: "",
            runState: id === "running" ? "running" : "idle",
            approvalRequest:
              id === "waiting" && pending
                ? {
                    requestId: "approval",
                    provider: "codex",
                    kind: "shell",
                    title: "Review a command",
                    summary: "Read notes",
                    details: "",
                    warning: "",
                    decisionMode: "direct-decision",
                  }
                : null,
            elicitationRequest: null,
            ...(id === "waiting" && !pending
              ? { cancellationState: "terminating" as const }
              : {}),
          } satisfies LiveSessionRunState)
        : null,
    /** 未読結果は今回比較する承認・停止待ちとは別の表示。 */
    hasUnreadResult: () => false,
  };
  for (const attention of [false, true]) {
    pending = attention;
    const page = await readSessionMonitorPage(deps);
    assert.deepEqual(
      page.managedSubagents.map(({ summary }) => summary.id),
      ["running", "waiting"],
    );
    assert.equal(page.managedSubagents[1]?.summary.approvalPending, attention);
    assert.equal(
      page.managedSubagents[1]?.summary.cancellationState,
      attention ? undefined : "terminating",
    );
    assert.deepEqual(
      page.auxiliarySessions.map(({ id }) => id),
      [manual.id],
    );
    const projection = buildHomeSessionProjection(
      page.entries,
      [owner.sessionId],
      "",
      page.auxiliarySessions,
      undefined,
      page.managedSubagents,
    );
    assert.equal(projection.monitorEntries.length, 1);
    assert.equal(projection.runningMonitorEntries.length, attention ? 0 : 1);
    assert.equal(projection.approvalMonitorEntries.length, attention ? 1 : 0);
    assert.equal(projection.monitorEntries[0]?.mainState.label, "Idle");
    assert.equal(projection.nonRunningMonitorEntries.length, 0);
  }
});

// @test-value v2
// kind = "contract"
// claim = "Monitor queryは履歴pageやWindowの有無に依存せず監視対象を100件ずつ取得し、Mainと全Auxiliaryへ現在の取消・入力待ちを反映する"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#home-window" }
// fault = "閉鎖済み保持Sessionを除外する、page上限で対象を失う、またはAuxiliaryのlive状態を落とす"
// observable = "queryの親ID境界とcursor、応答のMain/Auxiliary状態"
// observation_boundary = "public-boundary"
// scope = "session-monitor-query"
// lifecycle = "permanent"
// @end-test-value
/** 100件のページ境界を越えた保持Sessionについて、親の入力待ちとAuxiliaryの取消を最新状態で返すことを確認する。 */
test("監視対象をbounded pageで取得し閉じた親のMain/Auxiliary状態を返す", async () => {
  const ids = [
    ...Array.from(
      { length: 100 },
      (_, i) => `open-${String(i).padStart(3, "0")}`,
    ),
    "retained",
  ];
  const readIds: string[][] = [];
  const auxiliary: AuxiliarySessionSummary = {
    ...base,
    id: "aux",
    parentSessionId: "retained",
    title: "Auxiliary",
    runState: "idle",
    displayAfterMessageIndex: null,
    createdAt: "",
  };
  let canceling = true;
  const deps = {
    /** 未読の影響を除き、入力待ちと取消だけを観測する。 */
    hasUnreadResult: () => false,
    /** 通常の対象100件の直後に保持Sessionを並べ、次ページを作る。 */
    listMonitorSessionIds: () => ids,
    /** 要求された親IDを記録し、そのページ分の要約だけを返す。 */
    readSummaries: async (sessionIds: string[]) => {
      readIds.push(sessionIds);
      return sessionIds.map((id) => projectHomeSessionSummary({ ...base, id }));
    },
    /** 保持Sessionのページにだけ、その子Auxiliaryを含める。 */
    readAuxiliarySummaries: async (sessionIds: string[]) =>
      sessionIds.includes("retained") ? [auxiliary] : [],
    /** このページ境界の検証には管理子を含めない。 */
    readManagedSubagents: async () => [],
    /** 親の質問待ちと子の終了処理を別々に表し、終了処理の消滅も再照会で観測できるようにする。 */
    getLiveSessionRun: (id: string): LiveSessionRunState | null => ({
      sessionId: id,
      threadId: "",
      assistantText: "",
      steps: [],
      backgroundTasks: [],
      usage: null,
      errorMessage: "",
      runState: "idle",
      approvalRequest: null,
      elicitationRequest: null,
      ...(id === "retained"
        ? { elicitationRequests: [{ id: "question" } as never] }
        : {}),
      ...(id === "aux" && canceling
        ? { cancellationState: "terminating" as const }
        : {}),
    }),
  };
  const first = await readSessionMonitorPage(deps);
  assert.equal(first.entries.length, 100);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextCursor, "open-099");
  const second = await readSessionMonitorPage(deps, {
    cursor: first.nextCursor,
  });
  assert.deepEqual(
    second.entries.map((entry) => entry.id),
    ["retained"],
  );
  assert.equal(second.entries[0]!.approvalPending, true);
  assert.equal(second.auxiliarySessions[0]!.cancellationState, "terminating");
  assert.equal(second.hasMore, false);
  assert.deepEqual(
    readIds.map((page) => page.length),
    [100, 1],
  );
  canceling = false;
  const completed = await readSessionMonitorPage(deps, {
    cursor: first.nextCursor,
  });
  assert.equal(completed.auxiliarySessions[0]!.cancellationState, undefined);
  assert.deepEqual(
    completed.entries.map((entry) => entry.id),
    ["retained"],
  );
});
