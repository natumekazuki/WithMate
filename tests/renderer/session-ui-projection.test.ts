import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
  MessageOperation,
  LiveBackgroundTask,
  LiveRunStep,
} from "../../src-shared/session/runtime-state.js";
import type {
  GlossaryProjectionState,
  SessionGlossaryProjection,
} from "../../src-shared/glossary/glossary-contract.js";
import {
  buildContextPaneProjection,
  buildLatestCommandProjection,
  buildLatestCommandView,
  buildRunningDetailsEntries,
  buildSessionContextTelemetryProjection,
  cycleContextPaneTab,
  contextPaneTabLabel,
  findLatestCommandOperation,
  findLatestLiveCommandStep,
  resolveAvailableContextPaneTabs,
  shouldIncludeGlossaryContextPane,
  isGlossarySearchRevisionCurrent,
} from "../../src/chat/runtime/session-ui-projection.js";

/** 投影の比較に使うバックグラウンドタスクを、詳細なしを既定として組み立てる。 */
function makeBackgroundTask(
  partial: Partial<LiveBackgroundTask> &
    Pick<LiveBackgroundTask, "id" | "kind" | "status" | "title" | "updatedAt">,
): LiveBackgroundTask {
  return {
    details: undefined,
    ...partial,
  };
}

/** Session の実行記録・利用枠・コンテキスト情報を表示へ変換する際の選択条件と表示値を検査する。 */
describe("session-ui-projection", () => {
  /** Glossary の検索は、結果が現在と同じリビジョンを持つときだけ採用し、未選択時や旧版の応答を捨てる。 */
  it("Glossary検索結果は初回・追加取得ともcurrent projection revisionだけを採用する", () => {
    assert.equal(
      isGlossarySearchRevisionCurrent("revision-a", "revision-a"),
      true,
    );
    assert.equal(
      isGlossarySearchRevisionCurrent("revision-b", "revision-a"),
      false,
    );
    assert.equal(isGlossarySearchRevisionCurrent("revision-a", null), false);
  });

  /** ライブ手順と保存済み操作のどちらからも、別種別の項目を飛ばして配列の最後のコマンドを探す。 */
  it("latest command helpers は末尾の command_execution を拾う", () => {
    const liveSteps: LiveRunStep[] = [
      {
        id: "cmd-old",
        type: "command_execution",
        summary: "npm test",
        status: "completed",
      },
      {
        id: "reasoning-1",
        type: "reasoning",
        summary: "考慮中",
        status: "completed",
      },
      {
        id: "cmd-new",
        type: "command_execution",
        summary: "npm run build",
        status: "in_progress",
      },
    ];
    const operations: MessageOperation[] = [
      {
        type: "command_execution",
        summary: "git status",
      },
      {
        type: "response_item",
        summary: "assistant text",
      },
      {
        type: "command_execution",
        summary: "npm test",
      },
    ];

    assert.equal(findLatestLiveCommandStep(liveSteps)?.id, "cmd-new");
    assert.equal(findLatestCommandOperation(operations)?.summary, "npm test");
  });

  /** 実行配列に推論やアシスタント応答しかない場合、それらをコマンドと見なさず null を返す。 */
  it("latest command helpers は command_execution がなければ null を返す", () => {
    assert.equal(
      findLatestLiveCommandStep([
        {
          id: "reasoning-1",
          type: "reasoning",
          summary: "考慮中",
          status: "completed",
        },
      ]),
      null,
    );
    assert.equal(
      findLatestCommandOperation([
        {
          type: "response_item",
          summary: "assistant text",
        },
      ]),
      null,
    );
  });

  /** ライブがなければ保存アーティファクトの出力を表示し、保存されていない実行状態は成功ではなく不明にする。 */
  it("LatestCommand projection は live がなければ 通常artifact を使い未記録statusを保持する", () => {
    const projection = buildLatestCommandProjection({
      liveSteps: [],
      operations: [
        {
          type: "command_execution",
          summary: "npm test",
          details: "ok",
        },
      ],
    });

    assert.equal(projection.latestLiveCommandStep, null);
    assert.deepEqual(projection.latestCommandView, {
      status: "unknown",
      summary: "npm test",
      details: "ok",
      sourceLabel: "latest run",
      riskLabels: [],
    });
  });

  /** 保存履歴があっても現在のライブコマンドを採用し、進行状態とライブ由来の表示を保持する。 */
  it("LatestCommand projection は 通常artifactよりlive command を優先する", () => {
    const projection = buildLatestCommandProjection({
      liveSteps: [
        {
          id: "cmd-live",
          type: "command_execution",
          summary: "npm run build",
          status: "in_progress",
        },
      ],
      operations: [
        {
          type: "command_execution",
          summary: "npm test",
        },
      ],
    });

    assert.equal(projection.latestLiveCommandStep?.id, "cmd-live");
    assert.deepEqual(projection.latestCommandView, {
      status: "in_progress",
      summary: "npm run build",
      details: undefined,
      sourceLabel: "live",
      riskLabels: [],
    });
  });

  /** 保存コマンドの部分出力を表示しても、失敗状態、終了コード、エラーと切り詰め情報を落とさない。 */
  it("Latest Command keeps individual results beside output preview", () => {
    const projection = buildLatestCommandProjection({
      liveSteps: [],
      operations: [
        {
          type: "command_execution",
          summary: "npm test",
          status: "failed",
          exitCode: 2,
          error: { message: "Command failed", code: "EXIT" },
          truncated: true,
          details: "partial stdout",
        },
      ],
    });
    assert.deepEqual(projection.latestCommandView, {
      status: "failed",
      summary: "npm test",
      exitCode: 2,
      errorMessage: "Command failed",
      truncated: true,
      details: "partial stdout",
      sourceLabel: "latest run",
      riskLabels: [],
    });
  });

  /** いま実行中のコマンドを保存済みコマンドより優先し、詳細と削除リスクを状態と合わせて表示する。 */
  it("live command があれば latest run より優先して LatestCommand view を作る", () => {
    const latestCommandOperation: MessageOperation = {
      type: "command_execution",
      summary: "git status",
    };

    const view = buildLatestCommandView({
      latestLiveCommandStep: {
        id: "step-1",
        type: "command_execution",
        summary: "rm -rf dist",
        status: "in_progress",
        details: "destructive command",
      },
      latestCommandOperation,
    });

    assert.deepEqual(view, {
      status: "in_progress",
      summary: "rm -rf dist",
      details: "destructive command",
      sourceLabel: "live",
      riskLabels: ["Delete"],
    });
  });

  /** Latest Command 選択中は、失敗したバックグラウンドタスクがあっても、コマンドの完了と前回実行由来の表示を保つ。 */
  it("ContextPaneProjection は LatestCommand tab の表示情報を作る", () => {
    const projection = buildContextPaneProjection({
      activeContextPaneTab: "latest-command",
      latestCommandView: {
        status: "completed",
        summary: "npm run build",
        sourceLabel: "latest run",
        riskLabels: ["WRITE"],
      },
      backgroundTasks: [
        makeBackgroundTask({
          id: "agent:1",
          kind: "agent",
          status: "failed",
          title: "sub agent",
          updatedAt: "2026-03-28T00:00:00.000Z",
        }),
      ],
    });

    assert.equal(projection.badgeLabel, "");
    assert.equal(projection.toneClassName, "completed");
    assert.equal(projection.latestCommandToneClassName, "completed");
    assert.equal(projection.latestCommandStatusLabel, "Completed");
    assert.equal(projection.latestCommandSourceCopy, "Last Run");
    assert.equal(projection.tasksToneClassName, "failed");
  });

  /** Tasks 選択中は、コマンドの成功にかかわらず、バックグラウンドタスクの失敗をペインのトーンとバッジに出す。 */
  it("ContextPaneProjection は Tasks tab の tone を background task 状態から作る", () => {
    const projection = buildContextPaneProjection({
      activeContextPaneTab: "tasks",
      latestCommandView: {
        status: "completed",
        summary: "npm run build",
        sourceLabel: "latest run",
        riskLabels: [],
      },
      backgroundTasks: [
        makeBackgroundTask({
          id: "agent:1",
          kind: "agent",
          status: "failed",
          title: "sub agent",
          updatedAt: "2026-03-28T00:00:00.000Z",
        }),
      ],
    });

    assert.equal(projection.toneClassName, "failed");
    assert.equal(projection.tasksToneClassName, "failed");
    assert.equal(projection.badgeLabel, "Failed");
    assert.equal(projection.latestCommandToneClassName, "completed");
  });

  /** 実行の詳細には完了済みの手順を残し、最新コマンドとして別に表示する進行中の項目を重ねて出さない。 */
  it("running details は確定済み step だけを末尾から拾い、最新 command は重複表示しない", () => {
    const entries = buildRunningDetailsEntries({
      liveSteps: [
        {
          id: "cmd-old",
          type: "command_execution",
          summary: "npm test",
          details: "ok",
          status: "completed",
        },
        {
          id: "tool-1",
          type: "mcp_tool_call",
          summary: "github/search",
          details: '{"count":1}',
          status: "completed",
        },
        {
          id: "cmd-live",
          type: "command_execution",
          summary: "npm run build",
          details: "building",
          status: "in_progress",
        },
      ],
      latestLiveCommandStepId: "cmd-live",
    });

    assert.deepEqual(entries, [
      {
        id: "cmd-old",
        type: "command_execution",
        status: "completed",
        summary: "npm test",
        details: "ok",
      },
      {
        id: "tool-1",
        type: "mcp_tool_call",
        status: "completed",
        summary: "github/search",
        details: '{"count":1}',
      },
    ]);
  });

  /** 未確定の手順を表示せず、指定件数に収まる直近の完了済み手順を元の順序で残す。 */
  it("running details は pending / in_progress を除外し、件数を絞る", () => {
    const entries = buildRunningDetailsEntries({
      liveSteps: [
        {
          id: "1",
          type: "reasoning",
          summary: "first",
          status: "completed",
        },
        {
          id: "2",
          type: "reasoning",
          summary: "second",
          status: "completed",
        },
        {
          id: "3",
          type: "reasoning",
          summary: "third",
          status: "completed",
        },
        {
          id: "4",
          type: "reasoning",
          summary: "fourth",
          status: "completed",
        },
        {
          id: "5",
          type: "mcp_tool_call",
          summary: "pending",
          status: "pending",
        },
      ],
      maxEntries: 2,
    });

    assert.deepEqual(entries, [
      {
        id: "3",
        type: "reasoning",
        status: "completed",
        summary: "third",
        details: undefined,
      },
      {
        id: "4",
        type: "reasoning",
        status: "completed",
        summary: "fourth",
        details: undefined,
      },
    ]);
  });

  /** コンテキスト利用量と上限の要約に加え、会話・システムの内訳とメッセージ数を整形して返す。 */
  it("SessionContextTelemetry projection は表示用の文字列をまとめる", () => {
    const projection = buildSessionContextTelemetryProjection({
      provider: "copilot",
      sessionId: "session-1",
      updatedAt: "2026-03-28T00:00:00.000Z",
      tokenLimit: 128000,
      currentTokens: 3210,
      messagesLength: 14,
      systemTokens: 120,
      conversationTokens: 3090,
    });

    assert.equal(projection.summaryLabel, "3,210 / 128,000");
    assert.equal(projection.currentTokensLabel, "3,210");
    assert.equal(projection.tokenLimitLabel, "128,000");
    assert.equal(projection.messagesLengthLabel, "14");
    assert.equal(projection.systemTokensLabel, "120");
    assert.equal(projection.conversationTokensLabel, "3,090");
  });

  /** すべての標準タブで前後へ移動し、末尾と先頭が指定順でつながることを確認する。 */
  it("cycleContextPaneTab は利用可能な command pane を循環する", () => {
    const order = [
      "latest-command",
      "coordination",
      "messages",
      "glossary",
      "reasoning",
      "tasks",
    ] as const;
    order.forEach((tab, index) => {
      assert.equal(
        cycleContextPaneTab(tab, 1),
        order[(index + 1) % order.length],
      );
      assert.equal(
        cycleContextPaneTab(tab, -1),
        order[(index + order.length - 1) % order.length],
      );
    });
  });

  /** 通常 Session の Coordination は残し、Tasks は Copilot のみ、Reasoning は能力や本文がある場合に追加する。 */
  it("available tabs は non-Copilot で Tasks を除外し、Reasoning は capability がある時点で表示する", () => {
    assert.deepEqual(
      resolveAvailableContextPaneTabs({ isCopilotSession: false }),
      ["latest-command", "coordination"],
    );
    assert.deepEqual(
      resolveAvailableContextPaneTabs({ isCopilotSession: true }),
      ["latest-command", "coordination", "tasks"],
    );
    assert.deepEqual(
      resolveAvailableContextPaneTabs({
        isCopilotSession: false,
        hasReasoningCapability: true,
      }),
      ["latest-command", "coordination", "reasoning"],
    );
    assert.deepEqual(
      resolveAvailableContextPaneTabs({
        isCopilotSession: true,
        hasReasoningCapability: true,
      }),
      ["latest-command", "coordination", "reasoning", "tasks"],
    );
    assert.deepEqual(
      resolveAvailableContextPaneTabs({
        isCopilotSession: true,
        hasReasoningText: true,
      }),
      ["latest-command", "coordination", "reasoning", "tasks"],
    );
  });

  /** 非 Copilot の基本構成では利用不可のタブを飛ばし、Latest Command と Coordination だけを双方向に循環する。 */
  it("cycleContextPaneTab は利用可能 tab だけを循環する", () => {
    const availableTabs = resolveAvailableContextPaneTabs({
      isCopilotSession: false,
    });
    assert.equal(
      cycleContextPaneTab("latest-command", 1, availableTabs),
      "coordination",
    );
    assert.equal(
      cycleContextPaneTab("latest-command", -1, availableTabs),
      "coordination",
    );
    assert.equal(
      cycleContextPaneTab("coordination", 1, availableTabs),
      "latest-command",
    );
    assert.equal(
      cycleContextPaneTab("coordination", -1, availableTabs),
      "latest-command",
    );
  });

  /** Messages を有効にしたウィンドウだけに、既存順でタブとラベルを追加し、切替先として使えるようにする。 */
  it("Messages tab は明示的に有効化したSession Windowだけへ既存順で追加される", () => {
    assert.deepEqual(
      resolveAvailableContextPaneTabs({
        isCopilotSession: true,
        includeMessages: true,
        hasReasoningCapability: true,
      }),
      ["latest-command", "coordination", "messages", "reasoning", "tasks"],
    );
    assert.deepEqual(
      resolveAvailableContextPaneTabs({ isCopilotSession: true }),
      ["latest-command", "coordination", "tasks"],
    );
    assert.equal(contextPaneTabLabel("messages"), "Messages");
    assert.equal(
      cycleContextPaneTab("latest-command", 1, ["latest-command", "messages"]),
      "messages",
    );
  });

  /** Glossary を有効にすると、Coordination と Messages の後ろに表示名付きのタブが加わる。 */
  it("Glossary tabはAgent Sessionで明示的に有効化し、既存right pane順へ追加する", () => {
    assert.deepEqual(
      resolveAvailableContextPaneTabs({
        isCopilotSession: false,
        includeMessages: true,
        includeGlossary: true,
      }),
      ["latest-command", "coordination", "messages", "glossary"],
    );
    assert.equal(contextPaneTabLabel("glossary"), "Glossary");
  });

  /** Glossary の読み込み中、欠損、空、失敗でも、状態を確認する入口となるタブを表示し続ける。 */
  it("Glossary tabはloading・missing・空を含む全状態で安定して表示する", () => {
    /** リポジトリとスコープを固定したまま、Glossary の状態だけを差し替える。 */
    const projection = (
      state: GlossaryProjectionState,
    ): SessionGlossaryProjection => ({
      sessionId: "session-1",
      scopeRevision: "scope-1",
      sequence: 1,
      checkout: {
        repositoryName: "repository",
        branch: "main",
        pathLabel: "repository",
      },
      state,
    });
    const issue = { path: "$", code: "INVALID_YAML", message: "invalid" };

    assert.equal(shouldIncludeGlossaryContextPane(null), true);
    assert.equal(
      shouldIncludeGlossaryContextPane(
        projection({
          status: "missing",
          relativePath: ".withmate/glossary.yaml",
          revision: null,
        }),
      ),
      true,
    );
    assert.equal(
      shouldIncludeGlossaryContextPane(
        projection({
          status: "valid",
          relativePath: ".withmate/glossary.yaml",
          revision: "empty",
          entries: [],
        }),
      ),
      true,
    );
    assert.equal(
      shouldIncludeGlossaryContextPane(
        projection({
          status: "valid",
          relativePath: ".withmate/glossary.yaml",
          revision: "populated",
          entries: [{ term: "Runtime", aliases: [], definition: "definition" }],
        }),
      ),
      true,
    );
    assert.equal(
      shouldIncludeGlossaryContextPane(
        projection({
          status: "invalid",
          relativePath: ".withmate/glossary.yaml",
          revision: "invalid",
          issues: [issue],
        }),
      ),
      true,
    );
    assert.equal(
      shouldIncludeGlossaryContextPane(
        projection({
          status: "unsupported",
          relativePath: ".withmate/glossary.yaml",
          revision: "unsupported",
          schemaVersion: 2,
          issues: [issue],
        }),
      ),
      true,
    );
    assert.equal(
      shouldIncludeGlossaryContextPane(
        projection({
          status: "watch-error",
          relativePath: ".withmate/glossary.yaml",
          revision: null,
          message: "watch failed",
        }),
      ),
      true,
    );
  });
});
