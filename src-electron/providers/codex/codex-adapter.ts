import path from "node:path";
import { createRequire } from "node:module";
import {
  CODEX_APP_SERVER_ARGUMENTS,
  CodexAppServerRpcError,
  CodexAppServerTransport,
  type CodexProtocolEvent,
} from "./app-server-transport.js";
import {
  buildCodexAsyncQuestionRequest,
  CodexTurnInteractions,
} from "./codex-app-server-interactions.js";
import { CodexProjectionClient } from "./codex-projection-client.js";
import { projectCodexQuotaTelemetry } from "./codex-quota-telemetry.js";
import { parseCodexModelPage } from "./codex-model-catalog.js";
import { z } from "zod";
import {
  APPROVAL_REVIEW_INSTRUCTIONS,
  approvalReviewDecisionSchema,
  type OpenApprovalReviewer,
} from "../approval-reviewer.js";
import type { ListProviderModelsInput } from "../provider-runtime.js";
import {
  CODEX_LIVE_PROGRESS_INTERVAL_MS,
  type CodexProjectionFinal,
  type CodexProjectionProgress,
  type CodexProjectionEvent,
} from "./codex-projection-protocol.js";

import type { AppSettings } from "../../../src-shared/settings/provider-settings-state.js";
import type {
  ProviderUsage,
  ProviderQuotaTelemetry,
  ChangedFile,
  DiffRow,
  RunCheck,
} from "../../../src-shared/session/runtime-state.js";
import type {
  MessageArtifact,
  Session,
} from "../../../src-shared/session/session-state.js";
import type { SessionExecutionOptions } from "../../../src-shared/session/session-execution-options.js";
import { getProviderAppSettings } from "../../../src-shared/settings/provider-settings-state.js";
import {
  mapApprovalModeToCodexPolicy,
  type CodexApprovalPolicy,
} from "../../../src-shared/settings/approval-mode.js";
import {
  resolveCodexSandboxThreadOptions,
  type CodexSandboxBaseMode,
} from "../../../src-shared/settings/codex-sandbox-mode.js";
import {
  mapCodexSpeedToServiceTier,
  type CodexServiceTier,
} from "../../../src-shared/settings/codex-speed.js";
import {
  mapCodexReviewerToApprovalsReviewer,
  type CodexApprovalsReviewer,
} from "../../../src-shared/settings/codex-reviewer.js";
import {
  reasoningEffortLabel,
  resolveModelSelection,
  type ModelCatalogProvider,
  type ModelReasoningEffort,
  type ResolvedModelSelection,
} from "../../../src-shared/settings/model-catalog.js";
import {
  createWorkspaceSnapshotIndex,
  refreshWorkspaceSnapshotIndex,
  type SnapshotCaptureStats,
  type WorkspaceSnapshotIndex,
  type WorkspaceSnapshot,
} from "../../platform/snapshot-ignore.js";
import { normalizeAllowedAdditionalDirectories } from "../../files/additional-directories.js";
import {
  createDisabledWorkspaceSnapshotCapture,
  WORKSPACE_DIFF_CAPTURE_ENABLED,
} from "../../files/workspace-diff-policy.js";
import {
  composeProviderPrompt,
  isCanceledProviderMessage,
} from "../provider-prompt.js";
import {
  ProviderTurnError,
  resolveRunWorkspacePath,
  type GetProviderQuotaTelemetryInput,
  type ProviderErrorReason,
  type ProviderPromptComposition,
  type ProviderTurnAdapter,
  type RunSessionTurnInput,
  type RunSessionTurnProgressHandler,
  type RunSessionTurnResult,
} from "../provider-runtime.js";
import {
  resolveDevelopmentProviderBinaryPath,
  resolvePackagedProviderBinaryPath,
} from "../provider-binary-paths.js";
import {
  boundProviderRawItem,
  type BoundedProviderRawItem,
  stringifyBoundedProviderRawItems,
  toProviderTextPreview,
} from "../../session/provider-payload-limits.js";
import { toProviderMetadataLogData } from "../provider-metadata-log.js";
import {
  buildProviderAgentRuntimeBindingEnv,
  createProviderAgentRuntimeBindingRedactor,
  mergeDefinedProviderEnv,
  type ProviderAgentRuntimeBindingRedactor,
} from "../provider-agent-runtime-binding.js";
import type { ProviderAgentRuntimeBindingProjection } from "../agent-runtime-binding.js";
import {
  buildCodexManagedHttpMcpArguments,
  buildCodexManagedHttpMcpConfig,
  buildCodexManagedMcpDisableConfig,
} from "../managed-http-mcp.js";
import {
  buildChangedFilesFromSources as buildChangedFilesProjection,
  buildCodexProviderMetadata as buildProviderMetadataProjection,
  toMessageOperations as toMessageOperationsProjection,
} from "./codex-event-projection.js";
import {
  createCodexTurnStreamState,
  collectCodexAssistantResponseFromItems,
  type CodexTurnStreamState,
  type CodexTurnItem,
} from "./codex-turn-events.js";
const MAX_DIFF_MATRIX_CELLS = 2_000_000;

/** ファイル操作の種別とパスから、成果物に載せる一行の説明を作る。 */
function summarizeChangedFile(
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

/** ワークスペース内として扱えるパスは相対表示にし、それ以外は元のパスの区切りだけを揃える。 */
function normalizeWorkspaceRelativePath(
  workspacePath: string,
  filePath: string,
): string {
  const resolvedPath = path.isAbsolute(filePath)
    ? filePath
    : path.resolve(workspacePath, filePath);
  const relativePath = path.relative(workspacePath, resolvedPath);

  if (
    relativePath &&
    !relativePath.startsWith("..") &&
    !path.isAbsolute(relativePath)
  ) {
    return relativePath.replace(/\\/g, "/");
  }

  return filePath.replace(/\\/g, "/");
}

/** テキストの内容を LF または CRLF で分割し、空または未取得なら行を返さない。 */
function toLines(content: string | null): string[] {
  if (!content) {
    return [];
  }

  return content.split(/\r?\n/);
}

/** 対応付け前の差分操作。共通行は両側、追加・削除は該当側の行番号と内容を持つ。 */
type RawDiffOp =
  | {
      kind: "context";
      leftNumber: number;
      rightNumber: number;
      leftText: string;
      rightText: string;
    }
  | { kind: "delete"; leftNumber: number; leftText: string }
  | { kind: "add"; rightNumber: number; rightText: string };

/** Codex 実行から診断先へ渡す重要度・種別・説明と、任意のデータやエラー情報。 */
type CodexAdapterLogInput = {
  level: "debug" | "info" | "warn" | "error";
  kind: string;
  message: string;
  data?: unknown;
  error?: { name?: string; message: string; stack?: string };
};
/** アダプターの診断をアプリのログへ引き渡す処理。 */
type CodexAdapterLogger = (input: CodexAdapterLogInput) => void;
/** アダプターに必要な App Server の初期化・RPC・通知と、停止試行・実終了確認の接続境界。 */
type CodexTransport = Pick<
  CodexAppServerTransport,
  "start" | "request" | "nextEvent" | "close" | "whenClosed"
>;
const approvalReviewOutputSchema = z.toJSONSchema(approvalReviewDecisionSchema);

/** 管理 MCP があるときだけ有効設定を読み、旧エントリーの無効化と新しい HTTP 接続の設定を組み合わせる。 */
async function codexManagedMcpConfig(
  transport: CodexTransport,
  workspace: string,
  binding: ProviderAgentRuntimeBindingProjection | null | undefined,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
  if (!binding?.managedMcp) return undefined;
  const response = await transport.request<{ config: Record<string, unknown> }>(
    "config/read",
    { cwd: workspace, includeLayers: false },
    { signal },
  );
  if (
    !response.config ||
    typeof response.config !== "object" ||
    Array.isArray(response.config)
  ) {
    throw new Error("Codex effective MCP configuration could not be resolved");
  }
  return {
    ...buildCodexManagedMcpDisableConfig(response.config),
    ...buildCodexManagedHttpMcpConfig(binding),
  };
}
/** クライアントの表示バージョンと差分処理の待機上限、テスト等で置き換える接続ファクトリー。 */
export type CodexAdapterOptions = {
  appVersion?: string;
  snapshotDeadlineMs?: number;
  createTransport?: (
    options: ConstructorParameters<typeof CodexAppServerTransport>[0],
  ) => CodexTransport;
};
const DEFAULT_CODEX_SNAPSHOT_DEADLINE_MS = 5_000;
const CODEX_SNAPSHOT_TIMEOUT = Symbol("codex-snapshot-timeout");
const require = createRequire(import.meta.url);
/** API キーでの認証失敗を、Turn 本体や接続の失敗と区別する。 */
class CodexAuthenticationError extends Error {}

/** 認証情報が表示用エラーへ残らないよう、メッセージ・スタック・データや原因を秘匿化する。循環する原因は再帰しない。 */
function sanitizeCodexError(
  error: unknown,
  redactor: ProviderAgentRuntimeBindingRedactor,
  seen = new WeakSet<Error>(),
): unknown {
  if (error instanceof Error) {
    if (seen.has(error)) return error;
    seen.add(error);
  }
  if (error instanceof CodexAppServerRpcError) {
    const sanitized = new CodexAppServerRpcError(
      error.code,
      redactor.sanitizeText(error.message),
      redactor.sanitize(error.data),
    );
    if (error.stack) sanitized.stack = redactor.sanitizeText(error.stack);
    return sanitized;
  }
  if (error instanceof Error) {
    const message = redactor.sanitizeText(error.message);
    if (message !== error.message)
      Object.defineProperty(error, "message", {
        value: message,
        writable: true,
        configurable: true,
      });
    if (error.stack) error.stack = redactor.sanitizeText(error.stack);
    if ("cause" in error) {
      Object.defineProperty(error, "cause", {
        value: sanitizeCodexError(error.cause, redactor, seen),
        writable: true,
        configurable: true,
      });
    }
    return error;
  }
  return redactor.sanitize(error);
}

/** プロバイダー設定を先に使い、空の場合だけ現在の環境の API キーを参照する。 */
function resolveCodexApiKey(
  providerId: string,
  appSettings: AppSettings,
): string {
  return (
    getProviderAppSettings(appSettings, providerId).apiKey.trim() ||
    process.env.CODEX_API_KEY?.trim() ||
    ""
  );
}

/** 指定された期限までは元の処理を待ち、先に期限が来た場合は呼び出し側の代替値を返す。 */
async function raceWithDeadline<T, TTimeout>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutValue: TTimeout,
): Promise<T | TTimeout> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<TTimeout>((resolve) => {
        timeout = setTimeout(() => resolve(timeoutValue), timeoutMs);
        timeout.unref?.();
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}
/** 残高購入と再開時刻を伴う既知の Codex 利用上限メッセージだけを判別する。 */
export function isCodexUsageLimitMessage(message: string): boolean {
  return (
    /you['’]ve hit your usage limit\./i.test(message) &&
    /purchase more credits/i.test(message) &&
    /try again at/i.test(message)
  );
}
/** 中断は最優先とし、既知の利用上限に該当しない文言からは原因を断定しない。 */
function resolveCodexProviderErrorReason(
  message: string,
  canceled: boolean,
): ProviderErrorReason {
  return canceled
    ? "canceled"
    : isCodexUsageLimitMessage(message)
      ? "usage_limit"
      : "unknown";
}
/** 操作が完了したファイル変更項目だけを差分の確定根拠にする。 */
function collectCompletedFileChangeItems(
  items: CodexTurnItem[],
): Array<Extract<CodexTurnItem, { type: "fileChange" }>> {
  return items.filter(
    (item): item is Extract<CodexTurnItem, { type: "fileChange" }> =>
      item.type === "fileChange" && item.status === "completed",
  );
}
/** 完了通知のファイルパスをワークスペース基準に揃え、重複なしの比較候補として返す。 */
function collectCompletedFileChangePaths(
  workspacePath: string,
  items: CodexTurnItem[],
): string[] {
  return [
    ...new Set(
      collectCompletedFileChangeItems(items).flatMap((item) =>
        item.changes.map((change) =>
          normalizeWorkspaceRelativePath(workspacePath, change.path),
        ),
      ),
    ),
  ].sort();
}
/** コマンド・MCP・協同エージェントなど、通知されたファイル以外も変更し得る操作があったかを判定する。 */
function hasBroadFilesystemChangeSource(items: CodexTurnItem[]): boolean {
  return items.some(
    (item) =>
      item.type === "commandExecution" ||
      item.type === "mcpToolCall" ||
      item.type === "collabAgentToolCall",
  );
}
/** アシスタント本文を除いた操作の先頭最大 6 件を、短い成果要約にする。 */
function toActivitySummary(items: CodexTurnItem[]): string[] {
  return toMessageOperationsProjection(items)
    .filter((item) => item.type !== "agent_message")
    .map((item) => item.summary)
    .slice(0, 6);
}
/** RPC ペイロードの属性を読むオブジェクトを返す。配列やプリミティブは空として扱う。 */
function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
/** ネイティブスレッド・Turn を設定する作業場所、承認・隔離、モデルと追加ディレクトリ。 */
export type CodexThreadOptions = {
  workingDirectory: string;
  sandboxMode: CodexSandboxBaseMode;
  approvalPolicy: CodexApprovalPolicy;
  model: string;
  modelReasoningEffort: ModelReasoningEffort;
  networkAccessEnabled?: boolean;
  additionalDirectories?: string[];
};
/** カタログでモデルと推論設定を確定し、保存された承認・隔離や作業領域を Codex に渡す条件に変換する。 */
function buildCodexThreadSettings(
  session: Session,
  providerCatalog: ModelCatalogProvider,
  executionOptions: SessionExecutionOptions,
  executionWorkspacePath?: string,
) {
  const selection = resolveModelSelection(
    providerCatalog,
    executionOptions.model,
    executionOptions.reasoningEffort,
  );
  const workingDirectory =
    executionWorkspacePath?.trim() || session.workspacePath;
  const sandbox = resolveCodexSandboxThreadOptions(
    executionOptions.codexSandboxMode,
  );
  const options: CodexThreadOptions = {
    workingDirectory,
    sandboxMode: sandbox.sandboxMode,
    approvalPolicy: mapApprovalModeToCodexPolicy(executionOptions.approvalMode),
    model: selection.resolvedModel,
    modelReasoningEffort: selection.resolvedReasoningEffort,
    networkAccessEnabled: sandbox.networkAccessEnabled,
    additionalDirectories: normalizeAllowedAdditionalDirectories(
      workingDirectory,
      session.allowedAdditionalDirectories,
    ),
  };
  return { options, selection };
}
/** Turn に適用するネイティブ隔離設定を作る。ワークスペース書き込みでは許可された追加パスも含める。 */
function sandboxPolicy(options: CodexThreadOptions): unknown {
  if (options.sandboxMode === "danger-full-access")
    return { type: "dangerFullAccess" };
  if (options.sandboxMode === "read-only")
    return {
      type: "readOnly",
      networkAccess: options.networkAccessEnabled ?? false,
    };
  return {
    type: "workspaceWrite",
    writableRoots: [
      options.workingDirectory,
      ...(options.additionalDirectories ?? []),
    ],
    networkAccess: options.networkAccessEnabled ?? false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  };
}
/** 入力本文とローカル画像の参照を、ネイティブ RPC が受け取る項目列にする。 */
function userInput(text: string, imagePaths: string[]): unknown[] {
  return [
    { type: "text", text, text_elements: [] },
    ...imagePaths.map((imagePath) => ({ type: "localImage", path: imagePath })),
  ];
}
/** 追加入力を受け付けている Codex 実行の接続・識別子と、未確定入力および診断状態。 */
type ActiveCodexTurn = {
  transport: CodexTransport;
  threadId: string;
  turnId: string;
  inputAvailable: boolean;
  pendingInputs: Set<Promise<{ turnId: string }>>;
  diagnostics: CodexTurnDiagnostics;
  redactor: ProviderAgentRuntimeBindingRedactor;
};
/** Turn 終了時まで保持する容量制限付きの診断と、後片付けの失敗・最終投影結果。 */
type CodexTurnDiagnostics = {
  rawItems: BoundedProviderRawItem[];
  cleanupError?: string;
  projection?: CodexProjectionFinal;
};
/** 診断項目を追加し、元の一覧ごと容量上限内へ戻す。 */
function appendDiagnostic(
  diagnostics: CodexTurnDiagnostics,
  item: BoundedProviderRawItem,
): void {
  diagnostics.rawItems = JSON.parse(
    stringifyBoundedProviderRawItems([...diagnostics.rawItems, item]),
  ) as BoundedProviderRawItem[];
}
/** 終了待ちの比較に使う作業場所を絶対パスにし、Windows では大文字小文字を揃える。 */
function workspaceKey(workspacePath: string): string {
  const resolved = path.resolve(workspacePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
/** 差分行列の上限を超えたとき、同じ位置の行だけを比較して表示する。 */
function buildFallbackDiffRows(
  beforeLines: string[],
  afterLines: string[],
): DiffRow[] {
  const rows: DiffRow[] = [];
  const maxLength = Math.max(beforeLines.length, afterLines.length);

  for (let index = 0; index < maxLength; index += 1) {
    const beforeLine = beforeLines[index];
    const afterLine = afterLines[index];

    if (beforeLine === afterLine && beforeLine !== undefined) {
      rows.push({
        kind: "context",
        leftNumber: index + 1,
        rightNumber: index + 1,
        leftText: beforeLine,
        rightText: afterLine,
      });
      continue;
    }

    if (beforeLine !== undefined && afterLine !== undefined) {
      rows.push({
        kind: "modify",
        leftNumber: index + 1,
        rightNumber: index + 1,
        leftText: beforeLine,
        rightText: afterLine,
      });
      continue;
    }

    if (beforeLine !== undefined) {
      rows.push({
        kind: "delete",
        leftNumber: index + 1,
        leftText: beforeLine,
      });
      continue;
    }

    rows.push({
      kind: "add",
      rightNumber: index + 1,
      rightText: afterLine ?? "",
    });
  }

  return rows;
}

/** 最長共通部分列を基にファイルの差分を並べる。行列が大きすぎるときは位置比較を使う。 */
function buildDiffRows(
  beforeContent: string | null,
  afterContent: string | null,
): DiffRow[] {
  const beforeLines = toLines(beforeContent);
  const afterLines = toLines(afterContent);

  if (beforeLines.length === 0 && afterLines.length === 0) {
    return [];
  }

  const cellCount = (beforeLines.length + 1) * (afterLines.length + 1);
  if (cellCount > MAX_DIFF_MATRIX_CELLS) {
    return buildFallbackDiffRows(beforeLines, afterLines);
  }

  const lcs: number[][] = Array.from({ length: beforeLines.length + 1 }, () =>
    Array.from({ length: afterLines.length + 1 }, () => 0),
  );

  for (let left = beforeLines.length - 1; left >= 0; left -= 1) {
    for (let right = afterLines.length - 1; right >= 0; right -= 1) {
      lcs[left][right] =
        beforeLines[left] === afterLines[right]
          ? lcs[left + 1][right + 1] + 1
          : Math.max(lcs[left + 1][right], lcs[left][right + 1]);
    }
  }

  const operations: RawDiffOp[] = [];
  let leftIndex = 0;
  let rightIndex = 0;

  while (leftIndex < beforeLines.length && rightIndex < afterLines.length) {
    if (beforeLines[leftIndex] === afterLines[rightIndex]) {
      operations.push({
        kind: "context",
        leftNumber: leftIndex + 1,
        rightNumber: rightIndex + 1,
        leftText: beforeLines[leftIndex],
        rightText: afterLines[rightIndex],
      });
      leftIndex += 1;
      rightIndex += 1;
      continue;
    }

    if (lcs[leftIndex][rightIndex + 1] >= lcs[leftIndex + 1][rightIndex]) {
      operations.push({
        kind: "add",
        rightNumber: rightIndex + 1,
        rightText: afterLines[rightIndex],
      });
      rightIndex += 1;
      continue;
    }

    operations.push({
      kind: "delete",
      leftNumber: leftIndex + 1,
      leftText: beforeLines[leftIndex],
    });
    leftIndex += 1;
  }

  while (leftIndex < beforeLines.length) {
    operations.push({
      kind: "delete",
      leftNumber: leftIndex + 1,
      leftText: beforeLines[leftIndex],
    });
    leftIndex += 1;
  }

  while (rightIndex < afterLines.length) {
    operations.push({
      kind: "add",
      rightNumber: rightIndex + 1,
      rightText: afterLines[rightIndex],
    });
    rightIndex += 1;
  }

  const rows: DiffRow[] = [];

  for (let index = 0; index < operations.length; index += 1) {
    const operation = operations[index];
    if (operation.kind === "context") {
      rows.push({
        kind: "context",
        leftNumber: operation.leftNumber,
        rightNumber: operation.rightNumber,
        leftText: operation.leftText,
        rightText: operation.rightText,
      });
      continue;
    }

    const block: RawDiffOp[] = [];
    let cursor = index;
    while (
      cursor < operations.length &&
      operations[cursor].kind !== "context"
    ) {
      block.push(operations[cursor]);
      cursor += 1;
    }

    const deletes = block.filter(
      (entry): entry is Extract<RawDiffOp, { kind: "delete" }> =>
        entry.kind === "delete",
    );
    const adds = block.filter(
      (entry): entry is Extract<RawDiffOp, { kind: "add" }> =>
        entry.kind === "add",
    );
    const pairedCount = Math.min(deletes.length, adds.length);

    for (let pairIndex = 0; pairIndex < pairedCount; pairIndex += 1) {
      rows.push({
        kind: "modify",
        leftNumber: deletes[pairIndex].leftNumber,
        rightNumber: adds[pairIndex].rightNumber,
        leftText: deletes[pairIndex].leftText,
        rightText: adds[pairIndex].rightText,
      });
    }

    for (
      let deleteIndex = pairedCount;
      deleteIndex < deletes.length;
      deleteIndex += 1
    ) {
      rows.push({
        kind: "delete",
        leftNumber: deletes[deleteIndex].leftNumber,
        leftText: deletes[deleteIndex].leftText,
      });
    }

    for (let addIndex = pairedCount; addIndex < adds.length; addIndex += 1) {
      rows.push({
        kind: "add",
        rightNumber: adds[addIndex].rightNumber,
        rightText: adds[addIndex].rightText,
      });
    }

    index = cursor - 1;
  }

  return rows;
}

/** 変更前後の内容の有無・一致から追加、削除、編集を区別する。変更がなければ null。 */
function inferChangedFileKind(
  beforeContent: string | null,
  afterContent: string | null,
): ChangedFile["kind"] | null {
  if (beforeContent === null && afterContent !== null) {
    return "add";
  }

  if (beforeContent !== null && afterContent === null) {
    return "delete";
  }

  if (
    beforeContent !== null &&
    afterContent !== null &&
    beforeContent !== afterContent
  ) {
    return "edit";
  }

  return null;
}

/** どちらかのスナップショットに存在する全パスで変更を判定し、パス順に返す。 */
function compareSnapshotChanges(
  beforeSnapshot: WorkspaceSnapshot,
  afterSnapshot: WorkspaceSnapshot,
): Array<{
  path: string;
  kind: ChangedFile["kind"];
}> {
  const paths = new Set<string>([
    ...beforeSnapshot.keys(),
    ...afterSnapshot.keys(),
  ]);
  const changes: Array<{ path: string; kind: ChangedFile["kind"] }> = [];

  for (const filePath of paths) {
    const kind = inferChangedFileKind(
      beforeSnapshot.get(filePath) ?? null,
      afterSnapshot.get(filePath) ?? null,
    );
    if (!kind) {
      continue;
    }

    changes.push({ path: filePath, kind });
  }

  return changes.sort((left, right) => left.path.localeCompare(right.path));
}

/** モデル・承認・速度等の実行条件に、観測できた使用量とスナップショット警告を加える。 */
function toRunChecks(
  executionOptions: SessionExecutionOptions,
  usage: ProviderUsage | null,
  threadId: string | null,
  providerCatalog: ModelCatalogProvider,
  selection: ResolvedModelSelection,
  beforeSnapshotStats: SnapshotCaptureStats,
  afterSnapshotStats: SnapshotCaptureStats,
): RunCheck[] {
  const checks: RunCheck[] = [
    { label: "provider", value: providerCatalog.label },
    { label: "approval", value: executionOptions.approvalMode },
    { label: "reviewer", value: executionOptions.codexReviewer },
    buildCodexSpeedRunCheck(executionOptions.codexSpeed),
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

  const beforeSnapshotWarning = summarizeSnapshotWarning(beforeSnapshotStats);
  if (beforeSnapshotWarning) {
    checks.push({ label: "snapshot before", value: beforeSnapshotWarning });
  }

  const afterSnapshotWarning = summarizeSnapshotWarning(afterSnapshotStats);
  if (afterSnapshotWarning) {
    checks.push({ label: "snapshot after", value: afterSnapshotWarning });
  }

  return checks;
}

/** 実行で選択された Codex の速度を、成果物の確認項目にする。 */
export function buildCodexSpeedRunCheck(
  speed: Session["codexSpeed"],
): RunCheck {
  return { label: "speed", value: speed };
}

/** 除外されたファイルの件数と達した取得上限を警告にし、該当しなければ空にする。 */
function summarizeSnapshotWarning(stats: SnapshotCaptureStats): string {
  const warnings: string[] = [];
  if (stats.skippedBinaryOrOversizeFiles > 0) {
    warnings.push(`binary/oversize ${stats.skippedBinaryOrOversizeFiles}`);
  }
  if (stats.skippedByLimitFiles > 0) {
    warnings.push(`limit skipped ${stats.skippedByLimitFiles}`);
  }
  if (stats.hitFileCountLimit) {
    warnings.push("file limit hit");
  }
  if (stats.hitTotalBytesLimit) {
    warnings.push("size limit hit");
  }

  return warnings.join(", ");
}

/** Codex の確定操作・スナップショットを使い、変更ファイルと時系列・実行条件を成果物へまとめる。 */
async function buildArtifact(
  session: Session,
  executionOptions: SessionExecutionOptions,
  workspacePath: string,
  items: CodexTurnItem[],
  usage: ProviderUsage | null,
  threadId: string | null,
  beforeSnapshot: WorkspaceSnapshot,
  afterSnapshot: WorkspaceSnapshot,
  beforeSnapshotStats: SnapshotCaptureStats,
  afterSnapshotStats: SnapshotCaptureStats,
  useSnapshotFallback: boolean,
  providerCatalog: ModelCatalogProvider,
  selection: ResolvedModelSelection,
): Promise<MessageArtifact | undefined> {
  const changedFiles = buildChangedFilesProjection(
    workspacePath,
    items,
    beforeSnapshot,
    afterSnapshot,
    useSnapshotFallback,
    {
      normalizeWorkspaceRelativePath,
      collectCompletedFileChanges: collectCompletedFileChangeItems,
      compareSnapshotChanges,
      summarizeChangedFile,
      buildDiffRows,
    },
  );
  const activitySummary = toActivitySummary(items);
  const operationTimeline = toMessageOperationsProjection(items);
  const runChecks = toRunChecks(
    executionOptions,
    usage,
    threadId,
    providerCatalog,
    selection,
    beforeSnapshotStats,
    afterSnapshotStats,
  );

  if (
    changedFiles.length === 0 &&
    operationTimeline.length === 0 &&
    runChecks.length === 0
  ) {
    return undefined;
  }

  return {
    title: session.taskTitle,
    activitySummary,
    operationTimeline,
    changedFiles,
    runChecks,
  };
}

/** App Server を通じて Codex のモデル・利用枠・Turn・レビューを提供し、並行 Turn の投影を共有 Worker に任せる。 */
export class CodexAdapter implements ProviderTurnAdapter {
  private readonly projection = new CodexProjectionClient();
  private readonly activeTurns = new Map<string, ActiveCodexTurn>();
  private readonly pendingCleanups = new Map<
    CodexTransport,
    { sessionId?: string; workspace: string; threadId: string | null }
  >();
  private readonly workspaceSnapshotIndexes = new Map<
    string,
    WorkspaceSnapshotIndex
  >();
  /** 診断先と接続の構築条件を保持する。接続は操作の開始時に作る。 */
  constructor(
    private readonly logger?: CodexAdapterLogger,
    private readonly options: CodexAdapterOptions = {},
  ) {}
  /** 診断を登録されたログ先に送る。通知の失敗をプロバイダー側の結果へ反映しない。 */
  private writeLog(input: CodexAdapterLogInput): void {
    try {
      this.logger?.(input);
    } catch {
      /* ログ記録は実行を左右しない。 */
    }
  }
  /** Codex に渡すシステム指示と入力の構成を、接続を開始せずに組み立てる。 */
  composePrompt(input: RunSessionTurnInput): ProviderPromptComposition {
    return composeProviderPrompt(input);
  }

  /** 指定したモデル・推論設定のネイティブ Auto Review を、永続化しない読み取り専用の会話として開始・確認する。 */
  async openApprovalReviewer({
    selection,
    workspacePath,
    appSettings,
    binding,
    signal,
  }: Parameters<OpenApprovalReviewer>[0]) {
    signal.throwIfAborted();
    this.assertCleanupComplete(workspacePath);
    const { transport, apiKey } = this.createTransport(
      "codex",
      appSettings,
      workspacePath,
      binding,
    );
    let closing: Promise<void> | undefined;
    let threadId: string | null = null;
    /** レビュー接続の停止を一度だけ始める。通常の停止試行が失敗しても実際の終了まで使用領域を保持する。 */
    const close = () => {
      signal.removeEventListener("abort", onAbort);
      return (closing ??= transport.close().catch(async () => {
        this.pendingCleanups.set(transport, {
          workspace: workspaceKey(workspacePath),
          threadId,
        });
        await transport.whenClosed();
        this.pendingCleanups.delete(transport);
      }));
    };
    /** 起点のシグナルが中断されたらレビュー接続を閉じる。 */
    const onAbort = () => {
      void close();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    const approvalsReviewer =
      mapCodexReviewerToApprovalsReviewer("auto-review");
    const approvalPolicy = "on-request";
    const { model, reasoningEffort, codexSpeed } = selection;
    const serviceTier = codexSpeed && mapCodexSpeedToServiceTier(codexSpeed);
    const threadTier =
      serviceTier && serviceTier !== "ultrafast" ? serviceTier : undefined;
    try {
      await transport.start(signal);
      if (apiKey) {
        const login = await transport.request<{ type: string }>(
          "account/login/start",
          { type: "apiKey", apiKey },
          { signal },
        );
        if (login.type !== "apiKey")
          throw new Error("Codex authentication failed");
      }
      const mcpServers = await codexManagedMcpConfig(
        transport,
        workspacePath,
        binding,
        signal,
      );
      const thread = await transport.request<{
        thread: { id: string };
        model: string;
        approvalPolicy: string;
        approvalsReviewer: string;
        reasoningEffort: string | null;
      }>(
        "thread/start",
        {
          cwd: workspacePath,
          model,
          approvalPolicy,
          approvalsReviewer,
          sandbox: "read-only",
          ephemeral: true,
          ...(threadTier ? { serviceTier: threadTier } : {}),
          allowProviderModelFallback: false,
          developerInstructions: APPROVAL_REVIEW_INSTRUCTIONS,
          config: {
            mcp_servers: mcpServers,
            approvals_reviewer: approvalsReviewer,
            ...(threadTier ? { service_tier: threadTier } : {}),
            ...(reasoningEffort
              ? { model_reasoning_effort: reasoningEffort }
              : {}),
          },
        },
        { signal },
      );
      if (
        typeof thread.thread?.id !== "string" ||
        !thread.thread.id ||
        thread.model !== model ||
        thread.approvalPolicy !== approvalPolicy ||
        thread.approvalsReviewer !== approvalsReviewer ||
        (reasoningEffort && thread.reasoningEffort !== reasoningEffort)
      ) {
        throw new Error(
          "Codex did not start the selected native Auto Review conversation.",
        );
      }
      signal.throwIfAborted();
      threadId = thread.thread.id;
      return {
        close,
        /** 対象レビュースレッドと Turn で一件の最終項目を確認し、正常終了後に構造化判定を読み出す。 */
        review: async (prompt: string) => {
          signal.throwIfAborted();
          const { turn } = await transport.request<{ turn: { id: string } }>(
            "turn/start",
            {
              threadId,
              model,
              approvalPolicy,
              approvalsReviewer,
              input: userInput(prompt, []),
              ...(reasoningEffort ? { effort: reasoningEffort } : {}),
              ...(serviceTier === "ultrafast"
                ? { serviceTierForTurn: serviceTier }
                : threadTier
                  ? { serviceTier: threadTier }
                  : {}),
              outputSchema: approvalReviewOutputSchema,
            },
            { signal },
          );
          if (typeof turn?.id !== "string" || !turn.id)
            throw new Error("Codex reviewer has no active turn.");
          let final: string | undefined;
          let burst = 0;
          for (;;) {
            if (++burst >= 32) {
              burst = 0;
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
            const event = await transport.nextEvent();
            signal.throwIfAborted();
            // クライアントに対応が委ねられたリクエストは、ネイティブの承認結果ではない。
            if (event.kind === "serverRequest")
              throw new Error("Codex reviewer requires user interaction.");
            const params = asRecord(event.params);
            if (params.threadId !== threadId) continue;
            if (
              event.method === "model/rerouted" &&
              params.turnId === turn.id
            ) {
              throw new Error("Codex reviewer model changed.");
            }
            if (
              event.method === "item/completed" &&
              params.turnId === turn.id
            ) {
              const item = asRecord(params.item);
              if (
                item.type === "agentMessage" &&
                item.phase === "final_answer" &&
                typeof item.text === "string"
              ) {
                if (final !== undefined)
                  throw new Error(
                    "Codex reviewer returned multiple final items.",
                  );
                final = item.text;
              }
            } else if (event.method === "turn/completed") {
              const completed = asRecord(params.turn);
              if (completed.id !== turn.id) continue;
              if (completed.status !== "completed" || final === undefined)
                throw new Error("Codex reviewer did not complete.");
              return JSON.parse(final) as unknown;
            }
          }
        },
      };
    } catch (error) {
      await close();
      throw error;
    }
  }
  /** 非表示を除いたモデルを全ページ取得する。既定モデルが一覧になければ先頭を選び、接続の後片付け失敗を別に伝える。 */
  async listModels(
    input: ListProviderModelsInput,
  ): Promise<ModelCatalogProvider> {
    const signal = input.signal
      ? AbortSignal.any([input.signal, AbortSignal.timeout(30_000)])
      : AbortSignal.timeout(30_000);
    signal.throwIfAborted();
    this.assertCleanupComplete(input.workspacePath);
    const { transport, apiKey } = this.createTransport(
      "codex",
      input.appSettings,
      input.workspacePath,
    );
    try {
      await transport.start(signal);
      if (apiKey) {
        const login = await transport.request<{ type: string }>(
          "account/login/start",
          { type: "apiKey", apiKey },
          { signal },
        );
        if (login.type !== "apiKey")
          throw new Error("Codex authentication failed");
      }
      const models: ModelCatalogProvider["models"] = [];
      const cursors = new Set<string>();
      let cursor: string | null = null;
      let defaultModelId: string | undefined;
      do {
        const page = parseCodexModelPage(
          await transport.request<unknown>(
            "model/list",
            { cursor, limit: 100, includeHidden: false },
            { signal },
          ),
        );
        models.push(...page.models);
        defaultModelId = page.defaultModelId ?? defaultModelId;
        cursor = page.nextCursor;
        if (cursor && cursors.has(cursor))
          throw new Error("Codex model cursor did not advance");
        if (cursor) cursors.add(cursor);
      } while (cursor);
      const preferred =
        models.find((model) => model.id === defaultModelId) ?? models[0];
      return {
        id: "codex",
        label: "Codex",
        models,
        defaultModelId: preferred?.id ?? "",
        defaultReasoningEffort: preferred?.defaultReasoningEffort ?? "",
      };
    } catch {
      throw new Error(
        signal.aborted
          ? "Codex model discovery canceled"
          : "Codex models could not be retrieved",
      );
    } finally {
      try {
        await transport.close();
      } catch {
        this.pendingCleanups.set(transport, {
          workspace: workspaceKey(input.workspacePath),
          threadId: null,
        });
        void transport.whenClosed().then(() => {
          this.pendingCleanups.delete(transport);
        });
        throw new Error("Codex model discovery process cleanup failed");
      }
    }
  }
  /** API キー利用時は別認証に切り替えず null とし、アカウント利用時に限って利用枠を照会する。 */
  async getProviderQuotaTelemetry(
    input: GetProviderQuotaTelemetryInput,
  ): Promise<ProviderQuotaTelemetry | null> {
    if (resolveCodexApiKey(input.providerId, input.appSettings)) return null;
    const workspace = process.cwd();
    this.assertCleanupComplete(workspace);
    const signal = input.signal
      ? AbortSignal.any([input.signal, AbortSignal.timeout(30_000)])
      : AbortSignal.timeout(30_000);
    signal.throwIfAborted();
    const { transport } = this.createTransport(
      input.providerId,
      input.appSettings,
      workspace,
    );
    try {
      await transport.start(signal);
      const response = await transport.request<unknown>(
        "account/rateLimits/read",
        undefined,
        { signal, timeoutMs: 30_000 },
      );
      return projectCodexQuotaTelemetry(response, input.providerId);
    } catch {
      throw new Error("Codex quota could not be retrieved");
    } finally {
      try {
        await transport.close();
      } catch {
        this.pendingCleanups.set(transport, {
          workspace: workspaceKey(workspace),
          threadId: null,
        });
        void transport.whenClosed().then(() => {
          this.pendingCleanups.delete(transport);
        });
        throw new Error("Codex quota process cleanup failed");
      }
    }
  }
  /** 指定 Session の追加入力を閉じ、管理下の接続と該当する終了待ちを片付ける。 */
  async invalidateSessionThread(sessionId: string): Promise<void> {
    const active = this.activeTurns.get(sessionId);
    if (active) {
      active.inputAvailable = false;
      this.activeTurns.delete(sessionId);
      await active.transport.close();
    }
    await Promise.all(
      [...this.pendingCleanups]
        .filter(([, cleanup]) => cleanup.sessionId === sessionId)
        .map(([transport]) => transport.close()),
    );
  }
  /** 全実行の追加入力を閉じて接続を止め、ワークスペース差分のキャッシュも破棄する。 */
  async invalidateAllSessionThreads(): Promise<void> {
    const active = [...this.activeTurns.values()];
    this.activeTurns.clear();
    this.workspaceSnapshotIndexes.clear();
    await Promise.all([
      ...active.map((turn) => {
        turn.inputAvailable = false;
        return turn.transport.close();
      }),
      ...[...this.pendingCleanups.keys()].map((transport) => transport.close()),
    ]);
  }
  /** 同じ作業領域・Session・スレッドの停止確認が残っている場合は再実行を拒否する。 */
  private assertCleanupComplete(
    workspacePath: string,
    sessionId?: string,
    threadId?: string | null,
  ): void {
    const workspace = workspaceKey(workspacePath);
    if (
      [...this.pendingCleanups.values()].some(
        (cleanup) =>
          cleanup.workspace === workspace ||
          (sessionId !== undefined && cleanup.sessionId === sessionId) ||
          (threadId && cleanup.threadId === threadId),
      )
    ) {
      throw new Error(
        "Codex process cleanup is still pending; execution cannot restart yet",
      );
    }
  }
  /** 同梱または開発依存からバイナリを解決し、今回の接続に必要な認証・MCP・対話機能を設定する。 */
  private createTransport(
    providerId: string,
    appSettings: AppSettings,
    workspacePath: string,
    binding?: ProviderAgentRuntimeBindingProjection | null,
    interactive = false,
  ): { transport: CodexTransport; apiKey: string } {
    const executable =
      resolvePackagedProviderBinaryPath("codex") ??
      resolveDevelopmentProviderBinaryPath("codex", (specifier) =>
        require.resolve(specifier),
      );
    if (!executable) throw new Error("Codex App Server binary was not found");
    const env = mergeDefinedProviderEnv(
      process.env,
      buildProviderAgentRuntimeBindingEnv(binding, providerId),
    );
    const apiKey = resolveCodexApiKey(providerId, appSettings);
    if (apiKey) env.CODEX_API_KEY = apiKey;
    const options = {
      executable,
      cwd: workspacePath,
      env,
      arguments: [
        ...CODEX_APP_SERVER_ARGUMENTS,
        ...buildCodexManagedHttpMcpArguments(binding),
        "-c",
        `features.default_mode_request_user_input=${interactive}`,
        "-c",
        `features.request_permissions_tool=${interactive}`,
        ...(apiKey ? ["-c", 'cli_auth_credentials_store="ephemeral"'] : []),
      ],
      clientInfo: {
        name: "withmate",
        title: "WithMate",
        version: this.options.appVersion ?? "development",
      },
    };
    return {
      transport:
        this.options.createTransport?.(options) ??
        new CodexAppServerTransport(options),
      apiKey,
    };
  }
  /** 想定したネイティブ Turn の追加入力を送る。別 Turn の応答を拒否し、受理された場合だけ秘匿化済み診断を残す。 */
  async steerSessionTurn(input: {
    sessionId: string;
    expectedTurnId: string;
    userMessage: string;
    attachments: import("../../../src-shared/session/runtime-state.js").ComposerAttachment[];
  }): Promise<{ turnId: string }> {
    const active = this.activeTurns.get(input.sessionId);
    if (!active?.inputAvailable || active.turnId !== input.expectedTurnId)
      throw new Error("Codex turn is no longer accepting input");
    const attachmentText = input.attachments
      .filter((attachment) => attachment.kind !== "image")
      .map((attachment) => attachment.absolutePath)
      .join("\n");
    const steerInput = userInput(
      [input.userMessage, attachmentText].filter(Boolean).join("\n\n"),
      input.attachments
        .filter((attachment) => attachment.kind === "image")
        .map((attachment) => attachment.absolutePath),
    );
    const acceptedInput = boundProviderRawItem(
      active.redactor.sanitize({
        type: "withmate.accepted_steer",
        data: {
          threadId: active.threadId,
          turnId: active.turnId,
          input: steerInput,
        },
      }),
    );
    const request = active.transport.request<{ turnId: string }>(
      "turn/steer",
      {
        threadId: active.threadId,
        expectedTurnId: input.expectedTurnId,
        input: steerInput,
      },
      { timeoutMs: 10_000 },
    );
    active.pendingInputs.add(request);
    try {
      const response = await request;
      if (response.turnId !== input.expectedTurnId)
        throw new Error("Codex accepted input for an unexpected turn");
      appendDiagnostic(active.diagnostics, acceptedInput);
      return { turnId: response.turnId };
    } finally {
      active.pendingInputs.delete(request);
    }
  }
  /** Codex を起動して対象スレッドと Turn を確定し、対話への応答と投影を進めながら終了を監視する。 */
  private async executeTurn(args: {
    transport: CodexTransport;
    apiKey: string;
    state: CodexTurnStreamState;
    diagnostics: CodexTurnDiagnostics;
    options: CodexThreadOptions;
    serviceTier: CodexServiceTier;
    reviewer: CodexApprovalsReviewer;
    input: unknown[];
    signal?: AbortSignal;
    sessionInput: RunSessionTurnInput;
    onProgress?: RunSessionTurnProgressHandler;
  }): Promise<void> {
    const { transport, state, options, signal, sessionInput } = args;
    const redactor = createProviderAgentRuntimeBindingRedactor(
      sessionInput?.agentRuntimeBinding,
      [args.apiKey],
    );
    let interactionError: unknown;
    const asyncQuestions = new AbortController();
    const asyncQuestionSignal = signal
      ? AbortSignal.any([signal, asyncQuestions.signal])
      : asyncQuestions.signal;
    const seenAsyncQuestions = new Set<string>();
    const interactions = new CodexTurnInteractions(
      sessionInput,
      redactor.sanitizeText,
      (error) => {
        interactionError = error;
        void transport.close().catch(() => undefined);
      },
    );
    let active: ActiveCodexTurn | null = null;
    let projectionId: string | null = null;
    let projectionError: unknown;
    let projectionFailed = false;
    const pendingEvents = new Set<Promise<void>>();
    const pendingControls = new Set<Promise<void>>();
    let eventBatch: { method: string; params: unknown }[] = [];
    let batchImmediate: NodeJS.Immediate | undefined;
    let liveTimer: NodeJS.Timeout | undefined;
    let liveRequest: Promise<void> | null = null;
    let liveDirty = false;
    let lastLiveAt = 0;
    let lastLive: CodexProjectionProgress["state"] | null = null;
    let turnFailed = false;
    let turnCanceled = false;
    /** 最初の投影失敗を記録し、接続待ちを終えるためトランスポートを閉じる。 */
    const failProjection = (error: unknown) => {
      if (!projectionFailed) projectionError = error;
      projectionFailed = true;
      void transport.close().catch(() => undefined);
    };
    /** 進捗に未配信の変更があることを記録し、直前の配信との間隔を守って一件だけ取得を予約する。 */
    const scheduleLive = () => {
      liveDirty = true;
      if (liveTimer || liveRequest || !sessionInput || !args.onProgress) return;
      liveTimer = setTimeout(
        () => {
          liveTimer = undefined;
          void progress().catch(failProjection);
        },
        Math.max(
          0,
          CODEX_LIVE_PROGRESS_INTERVAL_MS - (Date.now() - lastLiveAt),
        ),
      );
    };
    /** Worker からライブの差分を取得して配信し、配信中に更新された場合は後続の取得を手配する。 */
    const progress = async (force = false, initial = false): Promise<void> => {
      if (!projectionId || !sessionInput || !args.onProgress) return;
      if (liveTimer) {
        clearTimeout(liveTimer);
        liveTimer = undefined;
      }
      if (liveRequest) {
        await liveRequest;
        if (!force) return;
      }
      liveDirty = false;
      const runId = projectionId;
      const request = this.projection
        .call<CodexProjectionProgress | null>(runId, {
          type: "live",
          inputAvailable: active?.inputAvailable ?? false,
          force,
        })
        .then(async (result) => {
          if (!result) return;
          lastLive = {
            ...result.state,
            inputAvailable: active?.inputAvailable ?? false,
          };
          lastLiveAt = Date.now();
          await args.onProgress!(lastLive, result.changes);
        });
      liveRequest = request;
      try {
        await request;
      } finally {
        if (liveRequest === request) liveRequest = null;
        if (liveDirty && !state.turnCompleted && !signal?.aborted)
          scheduleLive();
      }
    };
    /** 現在表示中のスカラー値だけを更新し、コレクション差分を送らず完了と失敗を追跡する。 */
    const publishControl = (
      patch: Partial<CodexProjectionProgress["state"]> = {
        inputAvailable: false,
      },
    ) => {
      if (!lastLive || !args.onProgress) return;
      lastLive = { ...lastLive, ...patch };
      try {
        const completion = Promise.resolve(
          args.onProgress(lastLive, {
            snapshot: false,
            steps: { upserts: [], removes: [] },
            backgroundTasks: { upserts: [], removes: [] },
          }),
        )
          .catch(failProjection)
          .finally(() => {
            pendingControls.delete(completion);
          });
        pendingControls.add(completion);
      } catch (error) {
        failProjection(error);
      }
    };
    /** 受信済み通知をまとめて Worker へ渡し、未対応通知や進捗変更を返された順に処理する。 */
    const flushEvents = () => {
      if (batchImmediate) {
        clearImmediate(batchImmediate);
        batchImmediate = undefined;
      }
      if (!projectionId || !eventBatch.length) return;
      const events = eventBatch;
      eventBatch = [];
      const completion = this.projection
        .call<(CodexProjectionEvent | null)[]>(projectionId, {
          type: "events",
          events,
        })
        .then(async (results) => {
          for (const result of results) {
            if (!result) continue;
            if (result.unhandledNotification)
              this.writeLog({
                level: "info",
                kind: "codex.run.unhandled-notification",
                message:
                  "Codex notification has no dedicated projection handler",
                data: result.unhandledNotification,
              });
            if (!sessionInput || !args.onProgress) continue;
            if (result.errorMessage !== undefined)
              publishControl({ errorMessage: result.errorMessage });
            if (result.changed) scheduleLive();
          }
        })
        .catch(failProjection)
        .finally(() => {
          pendingEvents.delete(completion);
        });
      pendingEvents.add(completion);
    };
    /** 追加入力を閉じ、起動済みなら対象 Turn の中断を要求し、対話と接続の後片付けを始める。 */
    const abort = () => {
      if (active) {
        active.inputAvailable = false;
        void transport
          .request(
            "turn/interrupt",
            { threadId: active.threadId, turnId: active.turnId },
            { timeoutMs: 2_000 },
          )
          .catch(() => undefined);
      }
      interactions?.close();
      if (liveTimer) {
        clearTimeout(liveTimer);
        liveTimer = undefined;
      }
      publishControl();
      void transport.close().catch(() => undefined);
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      signal?.throwIfAborted();
      await transport.start(signal);
      if (args.apiKey) {
        try {
          const login = await transport.request<{ type: string }>(
            "account/login/start",
            { type: "apiKey", apiKey: args.apiKey },
            { signal },
          );
          if (login.type !== "apiKey")
            throw new Error(
              "Codex App Server API key login response is invalid",
            );
        } catch (error) {
          throw new CodexAuthenticationError(
            redactor.sanitizeText(
              error instanceof Error ? error.message : String(error),
            ),
          );
        }
      }
      const managedMcpConfig = await codexManagedMcpConfig(
        transport,
        options.workingDirectory,
        sessionInput?.agentRuntimeBinding,
        signal,
      );
      const threadTier =
        args.serviceTier === "ultrafast"
          ? {}
          : {
              serviceTier: args.serviceTier,
            };
      const threadParams = {
        model: options.model,
        cwd: options.workingDirectory,
        approvalPolicy: options.approvalPolicy,
        approvalsReviewer: args.reviewer,
        sandbox: options.sandboxMode,
        ...threadTier,
        config: {
          ...(managedMcpConfig ? { mcp_servers: managedMcpConfig } : {}),
          ...(options.modelReasoningEffort
            ? { model_reasoning_effort: options.modelReasoningEffort }
            : {}),
          ...(threadTier.serviceTier
            ? { service_tier: threadTier.serviceTier }
            : {}),
          approvals_reviewer: args.reviewer,
          ...(options.additionalDirectories?.length
            ? {
                sandbox_workspace_write: {
                  writable_roots: options.additionalDirectories,
                  network_access: options.networkAccessEnabled ?? false,
                },
              }
            : {}),
        },
      };
      const threadResponse = await transport.request<{
        thread: { id: string };
      }>(
        state.threadId ? "thread/resume" : "thread/start",
        {
          ...threadParams,
          ...(state.threadId
            ? { threadId: state.threadId, excludeTurns: true }
            : {}),
        },
        { signal },
      );
      if (
        typeof threadResponse.thread?.id !== "string" ||
        (state.threadId && state.threadId !== threadResponse.thread.id)
      )
        throw new Error("Invalid Codex App Server thread response");
      state.threadId = threadResponse.thread.id;
      const turnResponse = await transport.request<{ turn: { id: string } }>(
        "turn/start",
        {
          threadId: state.threadId,
          input: args.input,
          cwd: options.workingDirectory,
          approvalPolicy: options.approvalPolicy,
          approvalsReviewer: args.reviewer,
          sandboxPolicy: sandboxPolicy(options),
          model: options.model,
          ...(options.modelReasoningEffort
            ? { effort: options.modelReasoningEffort }
            : {}),
          ...(args.serviceTier === "ultrafast"
            ? { serviceTierForTurn: args.serviceTier }
            : threadTier),
        },
        { signal },
      );
      if (typeof turnResponse.turn?.id !== "string")
        throw new Error("Invalid Codex App Server turn response");
      state.turnId = turnResponse.turn.id;
      if (sessionInput) {
        active = {
          transport,
          threadId: state.threadId,
          turnId: state.turnId,
          inputAvailable: true,
          pendingInputs: new Set(),
          diagnostics: args.diagnostics,
          redactor,
        };
        this.activeTurns.set(sessionInput.session.id, active);
      }
      projectionId = await this.projection.begin({
        sessionId: (sessionInput ? sessionInput.session.id : undefined) ?? "",
        threadId: state.threadId,
        turnId: state.turnId,
        binding: sessionInput?.agentRuntimeBinding,
        apiKey: args.apiKey,
        progress: Boolean(sessionInput && args.onProgress),
        diagnosticTrace: false,
      });
      await progress(true, true);
      let burst = 0;
      while (!state.turnCompleted) {
        signal?.throwIfAborted();
        if (projectionFailed) throw projectionError;
        // nextEvent が解決済みのキュー項目を返し続けても、連続処理に上限を設ける。
        if (++burst >= 32) {
          burst = 0;
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        let event: CodexProtocolEvent;
        try {
          // close() はトランスポートの待機を拒否し、消費済みのイベントを保持しない。
          event = await transport.nextEvent();
        } catch (error) {
          signal?.throwIfAborted();
          if (projectionFailed) throw projectionError;
          if (interactionError) throw interactionError;
          throw error;
        }
        signal?.throwIfAborted();
        if (projectionFailed) throw projectionError;
        const params = asRecord(event.params);
        if (event.kind === "serverRequest") {
          if (
            params.threadId !== state.threadId ||
            (params.turnId !== undefined &&
              params.turnId !== null &&
              params.turnId !== state.turnId)
          ) {
            await event.reject({
              code: -32602,
              message: "Request is outside the current turn",
            });
            continue;
          }
          if (
            event.method === "item/tool/requestUserInput" ||
            event.method === "mcpServer/elicitation/request"
          ) {
            flushEvents();
            await Promise.all(pendingEvents);
            await progress(true);
            const textPosition = await this.projection.call<number>(
              projectionId,
              { type: "question-position" },
            );
            interactions.accept({ ...event, textPosition });
          } else {
            interactions.accept(event);
          }
          continue;
        }
        if (event.method === "serverRequest/resolved") {
          if (
            params.threadId === state.threadId &&
            (typeof params.requestId === "string" ||
              typeof params.requestId === "number")
          )
            interactions?.resolve(params.requestId);
          continue;
        }
        const turn = asRecord(params.turn);
        const incomingTurnId =
          typeof params.turnId === "string" ? params.turnId : turn.id;
        const inScope =
          (typeof params.threadId !== "string" ||
            params.threadId === state.threadId) &&
          (typeof incomingTurnId !== "string" ||
            incomingTurnId === state.turnId);
        // 以前の Turn のトークン使用量は基準値に使うが、対象外の Turn のその他のデータは表示反映に使わない。
        if (
          (typeof params.threadId === "string" &&
            params.threadId !== state.threadId) ||
          (!inScope && event.method !== "thread/tokenUsage/updated")
        )
          continue;
        eventBatch.push({ method: event.method, params: event.params });
        if (
          (event.method === "item/started" ||
            event.method === "item/completed") &&
          inScope &&
          state.turnId &&
          sessionInput?.onElicitationRequest &&
          !asyncQuestionSignal.aborted
        ) {
          const request = buildCodexAsyncQuestionRequest(
            params.item,
            state.turnId,
            redactor.sanitizeText,
          );
          if (request && !seenAsyncQuestions.has(request.requestId)) {
            seenAsyncQuestions.add(request.requestId);
            flushEvents();
            await Promise.all(pendingEvents);
            await progress(true);
            /** まだ有効な質問の配信失敗を Turn の対話エラーとして記録し、接続を閉じる。 */
            const failQuestion = (error: unknown) => {
              if (asyncQuestionSignal.aborted) return;
              interactionError =
                error instanceof Error ? error : new Error(String(error));
              void transport.close().catch(() => undefined);
            };
            try {
              // 非同期配信の回答は通常のユーザーメッセージとして Session サービスから送信する。
              void Promise.resolve(
                sessionInput.onElicitationRequest(request, asyncQuestionSignal),
              ).catch(failQuestion);
            } catch (error) {
              failQuestion(error);
            }
          }
        }
        if (
          event.method === "turn/completed" &&
          inScope &&
          typeof turn.id === "string" &&
          typeof turn.status === "string"
        ) {
          state.turnCompleted = true;
          state.terminalStatus = turn.status;
          state.streamErrorMessage =
            turn.status === "completed"
              ? ""
              : redactor.sanitizeText(
                  typeof asRecord(turn.error).message === "string"
                    ? (asRecord(turn.error).message as string)
                    : `Codex turn ${turn.status}`,
                );
        }
        if (state.turnCompleted) {
          asyncQuestions.abort();
          if (active) active.inputAvailable = false;
          interactions?.close();
          if (sessionInput) this.activeTurns.delete(sessionInput.session.id);
          publishControl();
        }
        while (pendingEvents.size >= 8) {
          await Promise.race(pendingEvents);
          if (projectionFailed) throw projectionError;
          signal?.throwIfAborted();
        }
        if (eventBatch.length >= 32 || state.turnCompleted) flushEvents();
        else batchImmediate ??= setImmediate(flushEvents);
      }
      await Promise.all(pendingEvents);
      await Promise.all(pendingControls);
      if (projectionFailed) throw projectionError;
      if (interactionError) throw interactionError;
      if (state.terminalStatus !== "completed")
        throw new Error(
          state.streamErrorMessage || "Codex turn did not complete",
        );
    } catch (error) {
      turnFailed = true;
      turnCanceled = signal?.aborted === true && error === signal.reason;
      throw error;
    } finally {
      asyncQuestions.abort();
      signal?.removeEventListener("abort", abort);
      interactions?.close();
      flushEvents();
      if (liveTimer) {
        clearTimeout(liveTimer);
        liveTimer = undefined;
      }
      if (active) active.inputAvailable = false;
      if (
        sessionInput &&
        this.activeTurns.get(sessionInput.session.id) === active
      )
        this.activeTurns.delete(sessionInput.session.id);
      await Promise.all(pendingEvents);
      await progress(true).catch((error) => {
        failProjection(error);
        this.writeLog({
          level: "warn",
          kind: "codex.run.final-progress-failed",
          message: redactor.sanitizeText(
            error instanceof Error ? error.message : String(error),
          ),
        });
      });
      await Promise.all(pendingControls);
      if (state.turnCompleted && active) {
        await Promise.allSettled([...active.pendingInputs]);
      }
      try {
        await transport.close();
      } catch (error) {
        const message =
          toProviderTextPreview(
            redactor.sanitizeText(
              error instanceof Error ? error.message : String(error),
            ),
          ) ?? "Codex process cleanup failed";
        args.diagnostics.cleanupError = message;
        appendDiagnostic(args.diagnostics, {
          type: "withmate.process_cleanup_failed",
          data: { message },
        });
        this.writeLog({
          level: "error",
          kind: "codex.run.cleanup-failed",
          message,
        });
        this.pendingCleanups.set(transport, {
          sessionId: sessionInput ? sessionInput.session.id : undefined,
          workspace: workspaceKey(options.workingDirectory),
          threadId: state.threadId,
        });
        const completion = transport.whenClosed().then(() => {
          this.pendingCleanups.delete(transport);
        });
        try {
          sessionInput?.onCleanupPending?.(completion);
        } catch (callbackError) {
          this.writeLog({
            level: "error",
            kind: "codex.run.cleanup-tracking-failed",
            message: redactor.sanitizeText(String(callbackError)),
          });
        }
      }
      if (projectionId) {
        try {
          const final = await this.projection.call<CodexProjectionFinal>(
            projectionId,
            { type: "finish", diagnostics: args.diagnostics.rawItems },
          );
          args.diagnostics.projection = final;
          state.items = new Map(final.items.map((item) => [item.id, item]));
          state.usage = final.usage;
          state.streamErrorMessage = final.errorMessage;
          state.terminalStatus = final.terminalStatus;
        } catch (error) {
          if (!turnFailed && !projectionFailed) throw error;
          this.writeLog({
            level: "warn",
            kind: "codex.run.projection-cleanup-failed",
            message: redactor.sanitizeText(String(error)),
          });
        } finally {
          await this.projection.release(projectionId).catch((error) => {
            if (!turnFailed && !projectionFailed) throw error;
            this.writeLog({
              level: "warn",
              kind: "codex.run.projection-cleanup-failed",
              message: redactor.sanitizeText(String(error)),
            });
          });
        }
      }
      if ((!turnFailed || turnCanceled) && projectionFailed)
        throw projectionError;
    }
  }
  /** 差分の取得対象に、実行ワークスペースと正規化済みの追加ディレクトリを含める。 */
  private buildSnapshotRoots(input: RunSessionTurnInput): string[] {
    const workspacePath = resolveRunWorkspacePath(input);
    return [
      workspacePath,
      ...normalizeAllowedAdditionalDirectories(
        workspacePath,
        input.session.allowedAdditionalDirectories,
      ),
    ];
  }

  /** 同じ取得ルートの組で差分インデックスを共有できるよう、絶対パスでキーを作る。 */
  private buildSnapshotIndexKey(roots: readonly string[]): string {
    return JSON.stringify(
      roots.map((root) => {
        const resolved = path.resolve(root);
        return process.platform === "win32" ? resolved.toLowerCase() : resolved;
      }),
    );
  }

  /** 取得が有効な場合、実行前の状態を新規取得するかキャッシュから更新する。無効なら空の取得結果を使う。 */
  private async prepareBeforeWorkspaceSnapshot(
    input: RunSessionTurnInput,
  ): Promise<{
    beforeSnapshot: WorkspaceSnapshot;
    beforeSnapshotStats: SnapshotCaptureStats;
  }> {
    if (!WORKSPACE_DIFF_CAPTURE_ENABLED) {
      const { snapshot, stats } = createDisabledWorkspaceSnapshotCapture();
      return {
        beforeSnapshot: snapshot,
        beforeSnapshotStats: stats,
      };
    }

    const snapshotRoots = this.buildSnapshotRoots(input);
    const indexKey = this.buildSnapshotIndexKey(snapshotRoots);
    const cachedIndex = this.workspaceSnapshotIndexes.get(indexKey);

    if (!cachedIndex) {
      const index = await createWorkspaceSnapshotIndex(snapshotRoots);
      this.workspaceSnapshotIndexes.set(indexKey, index);
      return {
        beforeSnapshot: new Map(index.snapshot),
        beforeSnapshotStats: { ...index.stats },
      };
    }

    const refreshed = await refreshWorkspaceSnapshotIndex(cachedIndex);
    this.workspaceSnapshotIndexes.set(indexKey, refreshed.index);
    return {
      beforeSnapshot: refreshed.snapshot,
      beforeSnapshotStats: refreshed.stats,
    };
  }

  /** 実行後の状態を更新する。完了通知から変更範囲を限定できる場合だけ対象パスに絞る。 */
  private async captureAfterWorkspaceSnapshot(
    input: RunSessionTurnInput,
    finalItems: CodexTurnItem[],
  ): Promise<{
    afterSnapshot: WorkspaceSnapshot;
    afterSnapshotStats: SnapshotCaptureStats;
    useSnapshotFallback: boolean;
  }> {
    if (!WORKSPACE_DIFF_CAPTURE_ENABLED) {
      const { snapshot, stats } = createDisabledWorkspaceSnapshotCapture();
      return {
        afterSnapshot: snapshot,
        afterSnapshotStats: stats,
        useSnapshotFallback: false,
      };
    }

    const snapshotRoots = this.buildSnapshotRoots(input);
    const indexKey = this.buildSnapshotIndexKey(snapshotRoots);
    const cachedIndex =
      this.workspaceSnapshotIndexes.get(indexKey) ??
      (await createWorkspaceSnapshotIndex(snapshotRoots));
    const candidatePaths = collectCompletedFileChangePaths(
      resolveRunWorkspacePath(input),
      finalItems,
    );
    const canUseTargetedSnapshot =
      candidatePaths.length > 0 && !hasBroadFilesystemChangeSource(finalItems);
    const refreshed = await refreshWorkspaceSnapshotIndex(cachedIndex, {
      candidatePaths: canUseTargetedSnapshot ? candidatePaths : undefined,
      trustCandidatePaths: canUseTargetedSnapshot,
    });
    this.workspaceSnapshotIndexes.set(indexKey, refreshed.index);

    return {
      afterSnapshot: refreshed.snapshot,
      afterSnapshotStats: refreshed.stats,
      useSnapshotFallback: !canUseTargetedSnapshot,
    };
  }

  /** 最終投影から本文・使用量・成果物を組み立てる。差分取得が期限切れなら実行結果を残して診断を添える。 */
  private async buildTurnResult(
    input: RunSessionTurnInput,
    items: Map<string, CodexTurnItem>,
    usage: ProviderUsage | null,
    threadId: string | null,
    streamedAssistantText: string,
    selection: ResolvedModelSelection,
    beforeSnapshot: WorkspaceSnapshot,
    beforeSnapshotStats: SnapshotCaptureStats,
    diagnostics: CodexTurnDiagnostics,
  ): Promise<RunSessionTurnResult> {
    const redactor = createProviderAgentRuntimeBindingRedactor(
      input.agentRuntimeBinding,
      [resolveCodexApiKey(input.providerCatalog.id, input.appSettings)],
    );
    const finalItems = Array.from(items.values());
    const providerMetadata =
      diagnostics.projection?.providerMetadata ??
      buildProviderMetadataProjection(finalItems);
    providerMetadata.push(
      ...redactor
        .sanitize(diagnostics.rawItems)
        .filter((item) => item.type !== "withmate.process_cleanup_failed")
        .map((item) => ({
          provider: "codex",
          kind: item.type,
          summary: item.type,
          payload: item,
        })),
    );
    if (diagnostics.cleanupError)
      providerMetadata.push({
        provider: "codex",
        kind: "postprocess_degraded",
        source: "codex-adapter.process-cleanup",
        summary:
          "Codex process cleanup failed; the native turn outcome is preserved",
        payload: { message: diagnostics.cleanupError },
      });
    for (const metadata of providerMetadata) {
      const unsupported =
        metadata.kind === "unsupported_response" ||
        metadata.kind === "unsupported_event";
      this.writeLog({
        level: metadata.kind === "withmate.accepted_steer" ? "info" : "warn",
        kind: unsupported
          ? "provider.unsupported-response"
          : "provider.diagnostic",
        message: redactor.sanitizeText(metadata.summary),
        data: redactor.sanitize(toProviderMetadataLogData(metadata)),
      });
    }
    const {
      assistantText: itemAssistantText,
      lastNonEmptyAssistantMessageText: itemLastNonEmptyAssistantMessageText,
      assistantQuestionRanges,
    } = diagnostics.projection ??
    collectCodexAssistantResponseFromItems(finalItems);
    const finalAssistantText =
      itemAssistantText.trim().length > 0
        ? itemAssistantText
        : streamedAssistantText;
    const lastNonEmptyAssistantMessageText =
      itemLastNonEmptyAssistantMessageText.trim().length > 0
        ? itemLastNonEmptyAssistantMessageText
        : streamedAssistantText;
    const snapshotResult = await raceWithDeadline(
      this.captureAfterWorkspaceSnapshot(input, finalItems),
      this.options.snapshotDeadlineMs ?? DEFAULT_CODEX_SNAPSHOT_DEADLINE_MS,
      CODEX_SNAPSHOT_TIMEOUT,
    );
    const snapshotTimedOut = snapshotResult === CODEX_SNAPSHOT_TIMEOUT;
    if (snapshotTimedOut) {
      const summary =
        "Workspace snapshot timed out after the provider turn; diff may be incomplete";
      providerMetadata.push({
        provider: "codex",
        kind: "postprocess_degraded",
        source: "codex-adapter.workspace-snapshot",
        summary,
        payload: {
          timeoutMs:
            this.options.snapshotDeadlineMs ??
            DEFAULT_CODEX_SNAPSHOT_DEADLINE_MS,
        },
      });
      this.writeLog({
        level: "warn",
        kind: "codex.run.snapshot-timeout",
        message: summary,
        data: {
          sessionId: input.session.id,
          timeoutMs:
            this.options.snapshotDeadlineMs ??
            DEFAULT_CODEX_SNAPSHOT_DEADLINE_MS,
        },
      });
    }
    const { afterSnapshot, afterSnapshotStats, useSnapshotFallback } =
      snapshotTimedOut
        ? {
            afterSnapshot: beforeSnapshot,
            afterSnapshotStats: beforeSnapshotStats,
            useSnapshotFallback: false,
          }
        : snapshotResult;
    const artifact = await buildArtifact(
      input.session,
      input.executionOptions,
      resolveRunWorkspacePath(input),
      finalItems,
      usage,
      threadId,
      beforeSnapshot,
      afterSnapshot,
      beforeSnapshotStats,
      afterSnapshotStats,
      useSnapshotFallback,
      input.providerCatalog,
      selection,
    );

    return {
      threadId,
      assistantText: redactor.sanitizeText(finalAssistantText),
      output: itemAssistantText.trim()
        ? (diagnostics.projection?.output ??
          collectCodexAssistantResponseFromItems(redactor.sanitize(finalItems))
            .output)
        : finalAssistantText
          ? {
              finality: "unknown",
              units: [
                {
                  id: "unclassified-stream",
                  start: 0,
                  end: redactor.sanitizeText(finalAssistantText).length,
                  role: "unclassified",
                  phase: null,
                  completion: "partial",
                  final: false,
                  evidence: null,
                },
              ],
            }
          : { finality: "none", units: [] },
      assistantQuestionRanges,
      lastNonEmptyAssistantMessageText: redactor.sanitizeText(
        lastNonEmptyAssistantMessageText,
      ),
      artifact: redactor.sanitize(artifact),
      providerMetadata: redactor.sanitize(providerMetadata),
      usage,
      providerQuotaTelemetry: null,
    };
  }

  /** 実行条件とスナップショットを準備して Codex Turn を実行し、実行中の失敗は取得済みの部分結果とともに返す。 */
  async runSessionTurn(
    input: RunSessionTurnInput,
    onProgress?: RunSessionTurnProgressHandler,
  ): Promise<RunSessionTurnResult> {
    this.assertCleanupComplete(
      resolveRunWorkspacePath(input),
      input.session.id,
      input.session.threadId,
    );
    const prompt = this.composePrompt(input);
    const state = createCodexTurnStreamState(input.session.threadId || null);
    const diagnostics: CodexTurnDiagnostics = { rawItems: [] };
    const { options, selection } = buildCodexThreadSettings(
      input.session,
      input.providerCatalog,
      input.executionOptions,
      resolveRunWorkspacePath(input),
    );
    const { beforeSnapshot, beforeSnapshotStats } =
      await this.prepareBeforeWorkspaceSnapshot(input);
    try {
      const { transport, apiKey } = this.createTransport(
        input.providerCatalog.id,
        input.appSettings,
        options.workingDirectory,
        input.agentRuntimeBinding,
        true,
      );
      await this.executeTurn({
        transport,
        apiKey,
        state,
        diagnostics,
        options,
        serviceTier: mapCodexSpeedToServiceTier(
          input.executionOptions.codexSpeed,
        ),
        reviewer: mapCodexReviewerToApprovalsReviewer(
          input.executionOptions.approvalMode === "safety-focused"
            ? "user"
            : input.executionOptions.codexReviewer,
        ),
        input: userInput(prompt.logicalPrompt.composedText, prompt.imagePaths),
        signal: input.signal,
        sessionInput: input,
        onProgress,
      });
      return await this.buildTurnResult(
        input,
        state.items,
        state.usage,
        state.threadId,
        diagnostics.projection?.assistantText ?? "",
        selection,
        beforeSnapshot,
        beforeSnapshotStats,
        diagnostics,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const canceled =
        Boolean(input.signal?.aborted) ||
        state.terminalStatus === "interrupted" ||
        isCanceledProviderMessage(message);
      const partial = await this.buildTurnResult(
        input,
        state.items,
        state.usage,
        state.threadId,
        diagnostics.projection?.assistantText ?? "",
        selection,
        beforeSnapshot,
        beforeSnapshotStats,
        diagnostics,
      );
      throw new ProviderTurnError(
        createProviderAgentRuntimeBindingRedactor(input.agentRuntimeBinding, [
          resolveCodexApiKey(input.providerCatalog.id, input.appSettings),
        ]).sanitizeText(message),
        partial,
        canceled,
        canceled
          ? "canceled"
          : error instanceof CodexAuthenticationError
            ? "auth"
            : resolveCodexProviderErrorReason(message, canceled),
      );
    }
  }
}
