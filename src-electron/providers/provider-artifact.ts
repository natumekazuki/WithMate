import type {
  MessageOperation,
  ProviderUsage,
  ChangedFile,
  RunCheck,
} from "../../src-shared/session/runtime-state.js";
import type {
  MessageArtifact,
  Session,
} from "../../src-shared/session/session-state.js";
import type { SessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import {
  reasoningEffortLabel,
  type ModelCatalogProvider,
  type ResolvedModelSelection,
} from "../../src-shared/settings/model-catalog.js";

/** 差分の種別と対象パスからアクティビティで使う一行の要約を組み立てる。 */
export function summarizeChangedFile(
  kind: ChangedFile["kind"],
  filePath: string,
): string {
  switch (kind) {
    case "add":
      return `${filePath} created`;
    case "delete":
      return `${filePath} deleted`;
    default:
      return `${filePath} updated`;
  }
}

/** メッセージと不明な操作を除いて先頭最大 6 件を要約する。 */
function buildActivitySummary(operations: MessageOperation[]): string[] {
  const summary = operations
    .filter(
      (operation) =>
        operation.type !== "agent_message" && operation.type !== "unknown",
    )
    .map((operation) =>
      operation.type === "command_execution"
        ? `command: ${operation.summary}`
        : operation.summary,
    );

  return summary.slice(0, 6);
}

/** 選択済み実行設定と、取得できたスレッド・トークン使用量を記録する。 */
function buildRunChecks(
  executionOptions: SessionExecutionOptions,
  usage: ProviderUsage | null,
  threadId: string | null,
  providerCatalog: ModelCatalogProvider,
  selection: ResolvedModelSelection,
): RunCheck[] {
  const checks: RunCheck[] = [
    { label: "provider", value: providerCatalog.label },
    { label: "approval", value: executionOptions.approvalMode },
    { label: "model", value: selection.resolvedModel },
    {
      label: "reasoning",
      value: reasoningEffortLabel(selection.resolvedReasoningEffort),
    },
  ];

  if (threadId) {
    checks.push({ label: "thread", value: threadId });
  }

  if (usage) {
    checks.push({
      label: "tokens",
      value: `${usage.inputTokens}/${usage.outputTokens}`,
    });
  }

  return checks;
}

/** 操作の時系列と実行条件の記録を Session 名付きのメッセージ成果物にまとめる。 */
export function buildArtifactFromOperations(input: {
  session: Session;
  executionOptions: SessionExecutionOptions;
  operations: MessageOperation[];
  usage: ProviderUsage | null;
  threadId: string | null;
  providerCatalog: ModelCatalogProvider;
  selection: ResolvedModelSelection;
}): MessageArtifact | undefined {
  const operationTimeline = input.operations;
  const runChecks = buildRunChecks(
    input.executionOptions,
    input.usage,
    input.threadId,
    input.providerCatalog,
    input.selection,
  );
  const activitySummary = buildActivitySummary(operationTimeline);

  if (operationTimeline.length === 0 && runChecks.length === 0) {
    return undefined;
  }

  return {
    title: input.session.taskTitle,
    activitySummary,
    operationTimeline,
    changedFiles: [],
    runChecks,
  };
}
