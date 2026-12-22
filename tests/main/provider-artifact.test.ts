import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
  MessageOperation,
  ProviderUsage,
} from "../../src-shared/session/runtime-state.js";
import type { Session } from "../../src-shared/session/session-state.js";
import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import type {
  ModelCatalogProvider,
  ResolvedModelSelection,
} from "../../src-shared/settings/model-catalog.js";
import { buildArtifactFromOperations } from "../../src-electron/providers/provider-artifact.js";
import { normalizeMessage } from "../../src-shared/session/session-state.js";

/** 履歴の正規化で新しい失敗・進行中操作は順序と取得済み詳細を保持し、旧操作には状態や終了コードを付け足さない。 */
it("履歴の操作結果を保持し旧操作の未記録を補完しない", () => {
  const operations: MessageOperation[] = [
    { type: "command_execution", summary: "old", details: "old detail" },
    {
      id: "failed",
      type: "command_execution",
      summary: "new",
      status: "failed",
      exitCode: 9,
      error: { message: "failure", code: "E_TOOL" },
      truncated: true,
      details: "partial",
    },
    {
      id: "pending",
      type: "command_execution",
      summary: "pending",
      status: "in_progress",
    },
  ];
  const message = normalizeMessage({
    role: "assistant",
    text: "body",
    artifact: {
      title: "Result",
      activitySummary: [],
      changedFiles: [],
      runChecks: [],
      operationTimeline: operations,
    },
  })!;
  const recorded = message.artifact!.operationTimeline!;
  assert.deepEqual(JSON.parse(JSON.stringify(recorded)), operations);
  assert.equal(recorded[0].status, undefined);
  assert.equal(recorded[0].exitCode, undefined);
  assert.equal(recorded[0].truncated, undefined);
  assert.equal(message.text, "body");
});

/** Copilot の操作結果を投影するため、実行時の選択と成果物に現れるタスク名を持つ Session を用意する。 */
function createSession(): Session {
  return {
    id: "session-1",
    isPinned: false,
    sessionKind: "default",
    accessMode: "active",
    sourceSchemaVersion: 1,
    codexSpeed: "standard",
    codexReviewer: "user",
    taskTitle: "CSV を作る",
    status: "idle",
    updatedAt: "2026-03-23 00:00",
    provider: "copilot",
    catalogRevision: 1,
    workspaceLabel: "repo",
    workspacePath: "F:/repo",
    branch: "main",
    characterId: "char-1",
    character: "test",
    characterIconPath: "",
    characterThemeColors: { main: "#fff", sub: "#000" },
    characterRuntimeSnapshot: null,
    runState: "idle",
    approvalMode: "on-request",
    codexSandboxMode: "workspace-write",
    model: "gpt-5-mini",
    reasoningEffort: "medium",
    threadId: "thread-1",
    customAgentName: "",
    allowedAdditionalDirectories: [],
    messages: [],
    stream: [],
  };
}

/** Provider の実行結果から、操作履歴・差分・実行情報を成果物へ投影する経路を扱う。 */
describe("provider artifact", () => {
  /** 成果物に操作と実行情報が揃うことを確認する。 */
  it("operations と実行条件から artifact を組み立てる", () => {
    const operations: MessageOperation[] = [
      {
        type: "command_execution",
        summary: "create tmp/output.txt",
      },
    ];
    const usage: ProviderUsage = {
      inputTokens: 10,
      cachedInputTokens: 0,
      outputTokens: 20,
    };
    const providerCatalog: ModelCatalogProvider = {
      id: "copilot",
      label: "GitHub Copilot",
      defaultModelId: "gpt-5-mini",
      defaultReasoningEffort: "medium",
      models: [
        {
          id: "gpt-5-mini",
          label: "GPT-5 Mini",
          reasoningEfforts: ["low", "medium", "high"],
        },
      ],
    };
    const selection: ResolvedModelSelection = {
      requestedModel: "gpt-5-mini",
      resolvedModel: "gpt-5-mini",
      requestedReasoningEffort: "medium",
      resolvedReasoningEffort: "medium",
    };

    const artifact = buildArtifactFromOperations({
      session: createSession(),
      executionOptions: captureSessionExecutionOptions(createSession()),
      operations,
      usage,
      threadId: "thread-1",
      providerCatalog,
      selection,
    });

    assert.ok(artifact);
    assert.equal(artifact.title, "CSV を作る");
    assert.equal(
      artifact.operationTimeline?.[0]?.summary,
      "create tmp/output.txt",
    );
    assert.equal(
      artifact.runChecks.some(
        (check) =>
          check.label === "provider" && check.value === "GitHub Copilot",
      ),
      true,
    );
  });
});
