import { CopilotOutputProjection } from "./copilot-output.js";
import { existsSync } from "node:fs";
import { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import {
  CopilotClient,
  createAttributedPermissionResult,
  RuntimeConnection,
  type CopilotSession,
  type JsonValue,
  type PermissionHandler,
  type PermissionPromptRequest,
  type MessageOptions,
  type PermissionRequest,
  type SessionConfig,
  type SessionEvent,
} from "@github/copilot-sdk";

import type {
  MessageOperation,
  ProviderDiagnosticMetadata,
  ProviderUsage,
  LiveApprovalRequest,
  LiveBackgroundTask,
  LiveElicitationResponse,
  LiveRunStep,
  ProviderQuotaTelemetry,
} from "../../../src-shared/session/runtime-state.js";
import type { Session } from "../../../src-shared/session/session-state.js";
import type { SessionExecutionOptions } from "../../../src-shared/session/session-execution-options.js";
import { getProviderAppSettings } from "../../../src-shared/settings/provider-settings-state.js";
import { normalizeApprovalMode } from "../../../src-shared/settings/approval-mode.js";
import {
  resolveModelSelection,
  type ModelReasoningEffort,
  type ResolvedModelSelection,
} from "../../../src-shared/settings/model-catalog.js";
import { buildArtifactFromOperations } from "../provider-artifact.js";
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
  type ApprovalDecisionSource,
  type ProviderPromptComposition,
  type ProviderTurnAdapter,
  type RunSessionTurnInput,
  type RunSessionTurnProgressHandler,
  type RunSessionTurnResult,
} from "../provider-runtime.js";
import {
  captureWorkspaceSnapshot,
  type SnapshotCaptureStats,
  type WorkspaceSnapshot,
} from "../../platform/snapshot-ignore.js";
import { normalizeAllowedAdditionalDirectories } from "../../files/additional-directories.js";
import { resolveSessionCustomAgentConfigs } from "../../skills/custom-agent-discovery.js";
import { normalizeCopilotTokenUsage } from "../provider-token-usage.js";
import {
  resolveDevelopmentProviderBinaryPath,
  resolvePackagedProviderBinaryPath,
  resolveProviderBinarySpec,
} from "../provider-binary-paths.js";
import {
  boundProviderRawItem,
  toProviderTextPreview,
  type BoundedProviderRawItem,
} from "../../session/provider-payload-limits.js";
import { toProviderMetadataLogData } from "../provider-metadata-log.js";
import {
  buildProviderAgentRuntimeBindingCacheKey,
  buildProviderAgentRuntimeBindingEnv,
  createProviderAgentRuntimeBindingRedactor,
  mergeDefinedProviderEnv,
  type ProviderAgentRuntimeBindingRedactor,
} from "../provider-agent-runtime-binding.js";
import type { ProviderAgentRuntimeBindingProjection } from "../agent-runtime-binding.js";
import { buildManagedHttpMcpServers } from "../managed-http-mcp.js";
import {
  buildCopilotProviderQuotaTelemetry as buildProviderQuotaTelemetryProjection,
  buildCopilotSessionContextTelemetry as buildSessionContextTelemetryProjection,
  readCopilotQuotaSnapshots,
} from "./copilot-quota-telemetry.js";
import {
  buildLiveElicitationRequestFromCopilotEvent as buildElicitationRequestProjection,
  buildLiveElicitationRequestFromCopilotUserInput,
} from "./copilot-elicitation.js";
import type { ListProviderModelsInput } from "../provider-runtime.js";
import type { ModelCatalogProvider } from "../../../src-shared/settings/model-catalog.js";
import {
  ProviderProgressDelivery,
  ProviderProgressMap,
} from "../provider-progress.js";

/** 省略を含まない、Copilot SDK のセッション設定に渡せる推論深度。 */
type CopilotReasoningEffort = NonNullable<SessionConfig["reasoningEffort"]>;

/** 未指定は設定から省き、SDK 非対応の推論深度は別の値に置き換えず拒否する。 */
export function toCopilotReasoningEffort(
  reasoningEffort: ModelReasoningEffort,
): CopilotReasoningEffort | undefined {
  if (!reasoningEffort) return undefined;
  if (
    reasoningEffort === "low" ||
    reasoningEffort === "medium" ||
    reasoningEffort === "high" ||
    reasoningEffort === "xhigh" ||
    reasoningEffort === "max"
  )
    return reasoningEffort;
  throw new Error(
    `GitHub Copilot SDK does not support reasoning effort ${reasoningEffort}.`,
  );
}

/** 設定キーで再利用する SDK セッション。承認の委譲先は毎ターン差し替え、バックグラウンド監視は接続とともに保持する。 */
type CachedCopilotSession = {
  session: CopilotSession;
  settingsKey: string;
  permissionHandler: { current: PermissionHandler };
  backgroundTasks: Map<string, LiveBackgroundTask>;
  unsubscribeBackgroundObserver?: () => void;
};

/** ツール呼び出しや承認イベントを操作履歴に反映するための更新内容。表示しない操作も履歴には残す。 */
type CopilotCommandStepState = {
  stepId: string;
  summary: string;
  details?: string;
  status: LiveRunStep["status"];
  exitCode?: number;
  error?: MessageOperation["error"];
  type?: string;
  visible?: boolean;
};

/** サイズを制限した、未対応イベントの診断に渡せる項目。 */
type CopilotStableRawItem = BoundedProviderRawItem;

/** Copilot の診断をアプリのログ記録先へ渡す形式。 */
type CopilotAdapterLogInput = {
  level: "debug" | "info" | "warn" | "error";
  kind: string;
  message: string;
  data?: unknown;
  error?: { name?: string; message: string; stack?: string };
};

/** SDK イベントからターン中の表示と保存用の結果を別々に組み立てるための状態。 */
type CopilotTurnStreamState = {
  outputProjection: CopilotOutputProjection;
  liveSteps: ProviderProgressMap<LiveRunStep>;
  operationSteps: Map<string, LiveRunStep>;
  backgroundTasks: ProviderProgressMap<LiveBackgroundTask>;
  permissionToStepId: Map<string, string>;
  toolNamesByCallId: Map<string, string>;
  reasoningDraftsById: Map<string, string>;
  reasoningText: string;
  providerMetadata: ProviderDiagnosticMetadata[];
  redactor: ProviderAgentRuntimeBindingRedactor;
  assistantText: string;
  lastNonEmptyAssistantMessageText: string;
  usage: ProviderUsage | null;
  streamErrorMessage: string;
};

/** SDK へ渡す接続設定、解決済みモデル指定、接続の再利用判定に使うキー。 */
export type CopilotSessionSettings = {
  config: SessionConfig & { onPermissionRequest: PermissionHandler };
  selection: ResolvedModelSelection;
  settingsKey: string;
};

/** セッションの新規作成と保存済みスレッドの再開に必要な SDK の窓口。 */
type CopilotSessionConnector = Pick<
  CopilotClient,
  "createSession" | "resumeSession"
>;

const COPILOT_SHELL_TOOL_NAMES = new Set([
  "shell",
  "powershell",
  "bash",
  "terminal",
]);
const COPILOT_MUTATING_TOOL_NAMES = new Set([
  "create",
  "write",
  "edit",
  "replace",
  "insert",
  "move",
  "rename",
  "delete",
  "remove",
]);
const COPILOT_DROPPED_RAW_EVENT_TYPES = new Set([
  "pending_messages.modified",
  "function",
  "hook.start",
  "hook.end",
  "session.tools_updated",
  "session.usage_info",
  "assistant.intent",
  "assistant.reasoning",
  "assistant.turn_start",
  "assistant.turn_end",
  "session.info",
]);

const require = createRequire(import.meta.url);

/** SDK が起動する CLI の環境へ実行主体の設定を重ね、警告の標準エラー出力による起動失敗を防ぐ。 */
export function buildCopilotClientEnv(
  baseEnv: NodeJS.ProcessEnv,
  agentRuntimeBinding?: ProviderAgentRuntimeBindingProjection | null,
): NodeJS.ProcessEnv {
  // Copilot SDK は子プロセスの CLI が stderr に出力すると起動失敗と扱うため、
  // Node.js の ExperimentalWarning だけで誤って失敗と判定しないよう、その警告を抑止する。
  return {
    ...mergeDefinedProviderEnv(
      baseEnv,
      buildProviderAgentRuntimeBindingEnv(agentRuntimeBinding),
    ),
    NODE_NO_WARNINGS: "1",
  };
}

/** OS とアーキテクチャに対応するネイティブ CLI パッケージ名を返す。対応がなければ null を返す。 */
export function resolveNativeCopilotPackageName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  return (
    resolveProviderBinarySpec("copilot", platform, arch)?.packageSpecifier ??
    null
  );
}

/** SDK と対になった実行物を優先する。Sandbox の明示指定には外部 CLI を使わない。 */
export function resolveCopilotCliPath({
  resolvePackagePath = require.resolve,
  fileExists = existsSync,
  platform = process.platform,
  arch = process.arch,
  resourcesPath = process.resourcesPath,
  requireSdkRuntime = false,
}: {
  resolvePackagePath?: (specifier: string) => string;
  fileExists?: (candidate: string) => boolean;
  platform?: NodeJS.Platform;
  arch?: string;
  resourcesPath?: string;
  requireSdkRuntime?: boolean;
} = {}): string {
  const packagedBinary = resolvePackagedProviderBinaryPath(
    "copilot",
    resourcesPath,
    fileExists,
    platform,
    arch,
  );
  if (packagedBinary) {
    return packagedBinary;
  }

  const nativeBinary = resolveDevelopmentProviderBinaryPath(
    "copilot",
    resolvePackagePath,
    fileExists,
    platform,
    arch,
  );
  if (nativeBinary) {
    return nativeBinary;
  }
  if (requireSdkRuntime) {
    throw new Error(
      "Copilot Sandbox requires the runtime shipped with the app or the Copilot SDK.",
    );
  }

  const commandFileName = platform === "win32" ? "copilot.cmd" : "copilot";
  const localNodeModulesCommand = path.resolve(
    process.cwd(),
    "node_modules",
    ".bin",
    commandFileName,
  );
  if (fileExists(localNodeModulesCommand)) {
    return localNodeModulesCommand;
  }

  return commandFileName;
}

/** プロバイダー、認証設定、実行主体の組が変わると SDK クライアントを共有しないようにする。 */
function buildCopilotClientKeyFromAppSettings(
  providerId: string,
  appSettings: RunSessionTurnInput["appSettings"],
  agentRuntimeBinding?: ProviderAgentRuntimeBindingProjection | null,
): string {
  const codingApiKey = getProviderAppSettings(
    appSettings,
    providerId,
  ).apiKey.trim();
  return JSON.stringify([
    providerId,
    codingApiKey || null,
    buildProviderAgentRuntimeBindingCacheKey(agentRuntimeBinding),
  ]);
}

/** ターンの実行主体を含め、設定だけで接続するクライアントと区別する。 */
function buildCopilotClientKey(
  providerId: string,
  input: RunSessionTurnInput,
): string {
  const key = buildCopilotClientKeyFromAppSettings(
    providerId,
    input.appSettings,
    input.agentRuntimeBinding,
  );
  return input.executionOptions.providerSandboxMode === undefined
    ? key
    : `sandbox:${key}`;
}

/** 接続切断と終了コード 0 の CLI 停止だけを、接続準備のやり直し候補にする。 */
export function isRecoverableCopilotConnectionErrorMessage(
  message: string,
): boolean {
  const normalized = message.toLowerCase();
  return (
    normalized.includes("connection is closed.") ||
    normalized.includes("cli server exited unexpectedly with code 0") ||
    normalized.includes("cli server exited with code 0")
  );
}

/** SDK がセッションまたはスレッドの不在を報告した場合を、他の再開失敗と区別する。 */
function isRecoverableCopilotMissingSessionErrorMessage(
  message: string,
): boolean {
  const normalized = message.toLowerCase();
  return (
    normalized.includes("sessionnotfound") ||
    normalized.includes("session_not_found") ||
    normalized.includes("thread_not_found") ||
    normalized.includes("session not found") ||
    normalized.includes("thread not found")
  );
}

/** 未指定は省き、文字列はそのまま、他の値は整形した JSON または文字列表現にする。 */
function stringifyUnknown(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value === "string") {
    return value;
  }

  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** 出力の組み立て、進捗差分、操作履歴の蓄積を空の状態から始める。 */
function createCopilotTurnStreamState(
  redactor = createProviderAgentRuntimeBindingRedactor(null),
): CopilotTurnStreamState {
  return {
    liveSteps: new ProviderProgressMap<LiveRunStep>(),
    operationSteps: new Map<string, LiveRunStep>(),
    backgroundTasks: new ProviderProgressMap<LiveBackgroundTask>(),
    permissionToStepId: new Map<string, string>(),
    toolNamesByCallId: new Map<string, string>(),
    reasoningDraftsById: new Map<string, string>(),
    reasoningText: "",
    providerMetadata: [],
    redactor,
    assistantText: "",
    lastNonEmptyAssistantMessageText: "",
    outputProjection: new CopilotOutputProjection(),
    usage: null,
    streamErrorMessage: "",
  };
}

/** 操作の詳細をプレビューに収めて履歴を更新し、表示対象だけを進捗にも反映する。 */
function updateCopilotCommandStep(
  state: CopilotTurnStreamState,
  nextState: CopilotCommandStepState,
): void {
  const details = toProviderTextPreview(nextState.details);
  const step: LiveRunStep = {
    id: nextState.stepId,
    type: nextState.type ?? "command_execution",
    summary: nextState.summary,
    details,
    ...(nextState.exitCode !== undefined
      ? { exitCode: nextState.exitCode }
      : {}),
    ...(nextState.error ? { error: nextState.error } : {}),
    ...(nextState.details !== undefined
      ? {
          truncated:
            state.operationSteps.get(nextState.stepId)?.truncated === true ||
            details !== nextState.details,
        }
      : {}),
    status: nextState.status,
  };
  state.operationSteps.set(nextState.stepId, step);
  if (nextState.visible !== false) state.liveSteps.set(nextState.stepId, step);
}

/** 推論 ID ごとの断片から空白だけの項目を除き、段落として表示する。 */
function refreshCopilotReasoningText(state: CopilotTurnStreamState): void {
  state.reasoningText = Array.from(state.reasoningDraftsById.values())
    .map((content) => content.trim())
    .filter((content) => content.length > 0)
    .join("\n\n");
}

const COPILOT_APPROVED_PERMISSION_COMPLETED_KINDS = new Set([
  "approved",
  "approve-once",
  "approve-for-session",
  "approve-for-location",
  "approved-for-session",
  "approved-for-location",
]);

/** 承認済みの操作は実行中に進め、未承認の操作は失敗として表示する。 */
export function getCopilotPermissionCompletedLiveStatus(
  resultKind: string,
): LiveRunStep["status"] {
  return COPILOT_APPROVED_PERMISSION_COMPLETED_KINDS.has(resultKind)
    ? "in_progress"
    : "failed";
}

/** SDK イベントをターンの出力、進捗、利用状況へ反映し、未対応の安定イベントは種別と時刻だけを診断に残す。 */
function applyCopilotTurnEvent(args: {
  event: SessionEvent;
  state: CopilotTurnStreamState;
  providerId: string;
  sessionId: string;
  workspacePath: string;
  onProviderQuotaTelemetry?: RunSessionTurnInput["onProviderQuotaTelemetry"];
  onSessionContextTelemetry?: RunSessionTurnInput["onSessionContextTelemetry"];
}): void {
  const { event, state, providerId, sessionId, workspacePath } = args;

  switch (event.type) {
    case "assistant.message_start":
    case "assistant.message_delta":
    case "assistant.message": {
      state.outputProjection.apply(event);
      state.assistantText = state.outputProjection.project().assistantText;
      state.lastNonEmptyAssistantMessageText =
        state.outputProjection.lastNonEmptyText;
      break;
    }
    case "assistant.usage":
      state.usage = normalizeCopilotTokenUsage(event.data);
      if (args.onProviderQuotaTelemetry) {
        const quotaSnapshots = readCopilotQuotaSnapshots(event.data);
        const telemetry = buildProviderQuotaTelemetryProjection(
          providerId,
          quotaSnapshots,
          event.timestamp,
        );
        if (telemetry) {
          void args.onProviderQuotaTelemetry(telemetry);
        }
      }
      break;
    case "assistant.reasoning_delta": {
      const currentDraft =
        state.reasoningDraftsById.get(event.data.reasoningId) ?? "";
      const nextDraft = currentDraft + event.data.deltaContent;
      state.reasoningDraftsById.set(event.data.reasoningId, nextDraft);
      refreshCopilotReasoningText(state);
      break;
    }
    case "assistant.reasoning":
      state.reasoningDraftsById.set(event.data.reasoningId, event.data.content);
      refreshCopilotReasoningText(state);
      break;
    case "session.usage_info":
      if (args.onSessionContextTelemetry) {
        void args.onSessionContextTelemetry(
          buildSessionContextTelemetryProjection(
            providerId,
            sessionId,
            event.data,
            event.timestamp,
          ),
        );
      }
      break;
    case "session.error":
      state.streamErrorMessage = event.data.message;
      break;
    case "session.auto_tier_switch_failed": {
      const { requestedAutoTier, effectiveAutoTier, reason } = event.data;
      const requested =
        requestedAutoTier === null ? "Provider Default" : requestedAutoTier;
      const effective = effectiveAutoTier
        ? `Still active: ${effectiveAutoTier}.`
        : "The previous routing remains active; Copilot did not report its tier.";
      // A routing failure does not fail the prompt. Preserve the native outcome in
      // the operation timeline because the SDK does not replay this event on resume.
      updateCopilotCommandStep(state, {
        stepId: `copilot-auto-tier:${event.id}`,
        type: "provider_status",
        summary: `Copilot Auto speed could not switch to ${requested}. ${effective}`,
        status: "failed",
        details: `Copilot reported: ${reason}.`,
      });
      break;
    }
    case "permission.requested": {
      const request = event.data.permissionRequest;
      const summary = buildCopilotPermissionSummary(request, workspacePath);
      if (summary) {
        const stepId = request.toolCallId ?? event.data.requestId;
        state.permissionToStepId.set(event.data.requestId, stepId);
        if (request.kind === "shell") {
          state.toolNamesByCallId.set(stepId, "shell");
        }
        updateCopilotCommandStep(state, {
          stepId,
          summary,
          details: request.kind === "shell" ? request.warning : undefined,
          status: "pending",
        });
      }
      break;
    }
    case "permission.completed": {
      const stepId = state.permissionToStepId.get(event.data.requestId);
      if (!stepId) {
        break;
      }

      const current = state.liveSteps.get(stepId);
      if (!current) {
        break;
      }

      updateCopilotCommandStep(state, {
        stepId,
        summary: current.summary,
        details: appendDetail(
          current.details,
          `permission: ${event.data.result.kind}`,
        ),
        status: getCopilotPermissionCompletedLiveStatus(event.data.result.kind),
      });
      break;
    }
    case "tool.execution_start":
      state.toolNamesByCallId.set(event.data.toolCallId, event.data.toolName);
      {
        const visible = isCopilotVisibleToolName(event.data.toolName);
        const current = state.operationSteps.get(event.data.toolCallId);
        updateCopilotCommandStep(state, {
          stepId: event.data.toolCallId,
          summary:
            current?.summary ??
            (visible
              ? buildCopilotToolSummary(
                  event.data.toolName,
                  event.data.arguments,
                  workspacePath,
                )
              : event.data.toolName),
          details: current?.details,
          status: "in_progress",
          type: visible ? "command_execution" : "tool_call",
          visible,
        });
      }
      break;
    case "tool.execution_partial_result": {
      const current = state.operationSteps.get(event.data.toolCallId);
      if (!event.data.partialOutput.trim()) {
        break;
      }

      updateCopilotCommandStep(state, {
        stepId: event.data.toolCallId,
        summary:
          current?.summary ??
          state.toolNamesByCallId.get(event.data.toolCallId) ??
          "tool",
        details: appendDetail(
          current?.details,
          state.redactor.sanitizeText(event.data.partialOutput),
        ),
        status: "in_progress",
        type: current?.type ?? "tool_call",
        visible: state.liveSteps.has(event.data.toolCallId),
      });
      break;
    }
    case "tool.execution_complete":
      {
        const current = state.operationSteps.get(event.data.toolCallId);
        const toolName =
          state.toolNamesByCallId.get(event.data.toolCallId) ?? "tool";
        const visible =
          state.liveSteps.has(event.data.toolCallId) ||
          isCopilotVisibleToolName(toolName);
        updateCopilotCommandStep(state, {
          stepId: event.data.toolCallId,
          summary:
            current?.summary ??
            (visible
              ? buildCopilotToolSummary(toolName, undefined, workspacePath)
              : toolName),
          details: appendDetail(
            current?.details,
            state.redactor.sanitize(extractToolExecutionDetails(event)),
          ),
          status: event.data.success ? "completed" : "failed",
          type: visible ? "command_execution" : "tool_call",
          visible,
          exitCode: event.data.result?.contents?.find(
            (content) => content.type === "terminal",
          )?.exitCode,
          error: event.data.error
            ? {
                message:
                  toProviderTextPreview(
                    state.redactor.sanitizeText(event.data.error.message),
                  ) ?? "",
                ...(typeof event.data.error.code === "string"
                  ? {
                      code: toProviderTextPreview(
                        state.redactor.sanitizeText(event.data.error.code),
                      ),
                    }
                  : {}),
              }
            : undefined,
        });
      }
      break;
    case "session.idle":
    case "system.notification":
      applyCopilotBackgroundTaskEvent(state.backgroundTasks, event);
      break;
    default:
      break;
  }

  if (
    !shouldDropCopilotRawEvent(event) &&
    !SUPPORTED_COPILOT_EVENT_TYPES.has(event.type)
  ) {
    const sanitized = boundProviderRawItem(
      state.redactor.sanitize({ type: event.type, timestamp: event.timestamp }),
    );
    state.providerMetadata.push(...buildCopilotProviderMetadata([sanitized]));
  }
}

/** テストのイベント列を実際の投影処理へ通し、進捗に表示された操作を返す。 */
export function collectCopilotLiveStepsFromEventsForTesting(
  events: SessionEvent[],
  workspacePath = "C:/workspace",
): LiveRunStep[] {
  const state = createCopilotTurnStreamState();
  for (const event of events) {
    applyCopilotTurnEvent({
      event,
      state,
      providerId: "copilot",
      sessionId: "session-1",
      workspacePath,
    });
  }

  return Array.from(state.liveSteps.values());
}

/** テストのイベント列から、進捗に出ないツール呼び出しも含めた保存用操作を得る。 */
export function collectCopilotMessageOperationsFromEventsForTesting(
  events: SessionEvent[],
  workspacePath = "C:/workspace",
): MessageOperation[] {
  const state = createCopilotTurnStreamState();
  for (const event of events) {
    applyCopilotTurnEvent({
      event,
      state,
      providerId: "copilot",
      sessionId: "session-1",
      workspacePath,
    });
  }
  return toMessageOperations(state.operationSteps);
}

/** テストのイベント列を適用し、差分と確定イベントを統合した推論の表示文を返す。 */
export function collectCopilotReasoningTextFromEventsForTesting(
  events: SessionEvent[],
  workspacePath = "C:/workspace",
): string {
  const state = createCopilotTurnStreamState();
  for (const event of events) {
    applyCopilotTurnEvent({
      event,
      state,
      providerId: "copilot",
      sessionId: "session-1",
      workspacePath,
    });
  }

  return state.reasoningText;
}

/** 空白だけの詳細や既存の文面に含まれる追記を除いて、操作の詳細を改行で連結する。 */
function appendDetail(
  current: string | undefined,
  next: string | undefined,
): string | undefined {
  if (!next?.trim()) {
    return current;
  }

  if (!current?.trim()) {
    return next;
  }

  if (current.includes(next)) {
    return current;
  }

  return `${current}\n${next}`;
}

/** SDK のツール名を前後の空白と大文字小文字に依存せず比較できる形にする。 */
function normalizeCopilotToolName(toolName: string): string {
  return toolName.trim().toLowerCase();
}

/** 候補キーを優先順に調べ、最初の空白でない文字列引数を返す。 */
function getStringArgument(
  argumentsValue: Record<string, unknown> | undefined,
  keys: string[],
): string | null {
  if (!argumentsValue) {
    return null;
  }

  for (const key of keys) {
    const candidate = argumentsValue[key];
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }

  return null;
}

/** 区切りをスラッシュにそろえ、ワークスペース配下のパスだけを表示用に相対化する。 */
function compactCopilotTargetPath(
  targetPath: string,
  workspacePath: string,
): string {
  const normalizedTarget = targetPath.replace(/\\/g, "/");
  const normalizedWorkspace = workspacePath
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
  const relativePath = path.posix.relative(
    normalizedWorkspace,
    normalizedTarget,
  );

  if (
    relativePath &&
    !relativePath.startsWith("../") &&
    !path.posix.isAbsolute(relativePath)
  ) {
    return relativePath;
  }

  return normalizedTarget;
}

/** 書き込みの意図から表示用の操作名を推定し、該当しなければ write とする。 */
function inferCopilotWriteAction(intention: string | undefined): string {
  const normalized = intention?.trim().toLowerCase() ?? "";
  if (normalized.includes("create")) {
    return "create";
  }

  if (normalized.includes("delete") || normalized.includes("remove")) {
    return "delete";
  }

  if (normalized.includes("rename") || normalized.includes("move")) {
    return "move";
  }

  if (
    normalized.includes("replace") ||
    normalized.includes("edit") ||
    normalized.includes("modify") ||
    normalized.includes("update")
  ) {
    return "edit";
  }

  return "write";
}

/** シェルまたは変更系のツールを実行中の操作欄へ表示する対象とする。 */
export function isCopilotVisibleToolName(toolName: string): boolean {
  const normalized = normalizeCopilotToolName(toolName);
  return (
    COPILOT_SHELL_TOOL_NAMES.has(normalized) ||
    COPILOT_MUTATING_TOOL_NAMES.has(normalized)
  );
}

/** シェルではコマンド、変更系では対象パスを表示し、移動と改名では移動元と移動先を示す。 */
export function buildCopilotToolSummary(
  toolName: string,
  argumentsValue: JsonValue | undefined,
  workspacePath: string,
): string {
  const normalizedToolName = normalizeCopilotToolName(toolName);
  const argumentRecord = isRecord(argumentsValue) ? argumentsValue : undefined;
  if (COPILOT_SHELL_TOOL_NAMES.has(normalizedToolName)) {
    return (
      extractShellCommandFromArguments(argumentRecord) ?? normalizedToolName
    );
  }

  const targetPath = getStringArgument(argumentRecord, [
    "path",
    "filePath",
    "fileName",
    "target",
    "targetPath",
    "destination",
    "destinationPath",
  ]);
  if (normalizedToolName === "move" || normalizedToolName === "rename") {
    const sourcePath = getStringArgument(argumentRecord, [
      "source",
      "sourcePath",
      "from",
      "oldPath",
    ]);
    const destinationPath = getStringArgument(argumentRecord, [
      "destination",
      "destinationPath",
      "to",
      "newPath",
      "path",
    ]);
    const formattedSource = sourcePath
      ? compactCopilotTargetPath(sourcePath, workspacePath)
      : null;
    const formattedDestination = destinationPath
      ? compactCopilotTargetPath(destinationPath, workspacePath)
      : null;
    if (formattedSource && formattedDestination) {
      return `${normalizedToolName} ${formattedSource} -> ${formattedDestination}`;
    }

    if (formattedDestination) {
      return `${normalizedToolName} ${formattedDestination}`;
    }
  }

  if (targetPath) {
    return `${normalizedToolName} ${compactCopilotTargetPath(targetPath, workspacePath)}`;
  }

  return normalizedToolName;
}

/** 一時イベント、差分、既知の内部通知は未対応イベントの診断対象から除く。 */
function shouldDropCopilotRawEvent(event: SessionEvent): boolean {
  if ("ephemeral" in event && event.ephemeral === true) {
    return true;
  }

  const eventType = String(event.type);
  return (
    eventType.endsWith("_delta") ||
    COPILOT_DROPPED_RAW_EVENT_TYPES.has(eventType)
  );
}

/** 権限の開始イベントと SDK の承認要求から、表示に使う共通項目だけを受け取る形式。 */
type CopilotPermissionRequestLike = {
  kind: string;
  toolCallId?: string;
  warning?: string;
  fullCommandText?: unknown;
  fileName?: unknown;
  intention?: unknown;
};

/** シェルのコマンドまたは書き込みの操作名と対象を要約し、どちらも得られなければ null を返す。 */
function buildCopilotPermissionSummary(
  request: CopilotPermissionRequestLike,
  workspacePath: string,
): string | null {
  if (
    request.kind === "shell" &&
    typeof request.fullCommandText === "string" &&
    request.fullCommandText.trim()
  ) {
    return request.fullCommandText.trim();
  }

  if (
    request.kind === "write" &&
    typeof request.fileName === "string" &&
    request.fileName.trim()
  ) {
    const action = inferCopilotWriteAction(
      typeof request.intention === "string" ? request.intention : undefined,
    );
    return `${action} ${compactCopilotTargetPath(request.fileName, workspacePath)}`;
  }

  return null;
}

/** 権限の種類に対応する承認用の見出しを選び、未知の種類には共通の見出しを使う。 */
function buildCopilotApprovalTitle(kind: string): string {
  switch (kind) {
    case "shell":
      return "Approval required for shell commands";
    case "write":
      return "Approval required for file changes";
    case "mcp":
      return "Approval required for MCP tools";
    case "custom-tool":
      return "Approval required for custom tools";
    case "url":
      return "Approval required for URL fetches";
    case "read":
      return "Approval required for file access";
    default:
      return "Approval required for this action";
  }
}

/** 書き込みの意図と対象、または非シェル要求のコマンドを承認の補足としてまとめる。 */
function buildCopilotApprovalDetails(
  request: CopilotPermissionRequestLike,
  workspacePath: string,
): string | undefined {
  const detailParts: string[] = [];

  if (
    request.kind === "write" &&
    typeof request.intention === "string" &&
    request.intention.trim()
  ) {
    detailParts.push(`intent: ${request.intention.trim()}`);
  }

  if (
    request.kind === "write" &&
    typeof request.fileName === "string" &&
    request.fileName.trim()
  ) {
    detailParts.push(
      `target: ${compactCopilotTargetPath(request.fileName, workspacePath)}`,
    );
  }

  if (
    request.kind !== "shell" &&
    typeof request.fullCommandText === "string" &&
    request.fullCommandText.trim()
  ) {
    detailParts.push(request.fullCommandText.trim());
  }

  return detailParts.length > 0 ? detailParts.join("\n") : undefined;
}

/** SDK の権限要求を、要求 ID と警告を保持したアプリの直接承認要求に変換する。 */
function buildCopilotApprovalRequest(
  request: PermissionRequest,
  requestId: string,
  providerId: string,
  workspacePath: string,
): LiveApprovalRequest {
  const requestLike = request as PermissionRequest &
    CopilotPermissionRequestLike;
  const summary =
    buildCopilotPermissionSummary(requestLike, workspacePath) ?? request.kind;
  const warning =
    typeof requestLike.warning === "string" && requestLike.warning.trim()
      ? requestLike.warning.trim()
      : undefined;

  return {
    requestId,
    provider: providerId,
    kind: request.kind,
    title: buildCopilotApprovalTitle(request.kind),
    summary,
    details: buildCopilotApprovalDetails(requestLike, workspacePath),
    warning,
    decisionMode: "direct-decision",
  };
}

/** フォルダーはディレクトリ、画像を含むその他の添付はファイルとして SDK に渡す。 */
export function buildCopilotMessageAttachments(
  attachments: RunSessionTurnInput["attachments"],
): NonNullable<MessageOptions["attachments"]> {
  return attachments.map((attachment) => ({
    type: attachment.kind === "folder" ? "directory" : "file",
    path: attachment.absolutePath,
    displayName: attachment.displayPath,
  }));
}

/** 固定指示などの合成済み本文を SDK の既定指示へ追記し、空白だけなら設定しない。 */
export function buildCopilotSystemMessage(
  prompt: ProviderPromptComposition,
): SessionConfig["systemMessage"] | undefined {
  if (!prompt.systemBodyText.trim()) {
    return undefined;
  }

  return {
    mode: "append",
    content: prompt.systemBodyText,
  };
}

const SUPPORTED_COPILOT_EVENT_TYPES = new Set<string>([
  "user.message",
  "assistant.message",
  "assistant.message_start",
  "assistant.usage",
  "session.error",
  "session.auto_tier_switch_failed",
  "session.idle",
  "permission.requested",
  "permission.completed",
  "user_input.requested",
  "elicitation.requested",
  "tool.execution_start",
  "tool.execution_complete",
]);

/** 対応済み種別と切り詰め通知を除き、残った項目を未対応イベントの診断へ変換する。 */
export function buildCopilotProviderMetadata(
  rawItems: readonly CopilotStableRawItem[],
): ProviderDiagnosticMetadata[] {
  return rawItems
    .filter(
      (item) =>
        item.type !== "withmate.raw_items_truncated" &&
        !SUPPORTED_COPILOT_EVENT_TYPES.has(item.type),
    )
    .map((item) => ({
      provider: "copilot",
      kind: "unsupported_event",
      source: "copilot.session_event",
      eventType: item.type,
      summary: `Unsupported Copilot event: ${item.type}`,
      payload: item,
    }));
}

/** 優先順でシェルの文字列引数を探し、該当するコマンドがなければ引数の内容自体を表示用に返す。 */
function extractShellCommandFromArguments(
  argumentsValue: Record<string, unknown> | undefined,
): string | null {
  if (!argumentsValue) {
    return null;
  }

  const directCommand =
    (typeof argumentsValue.command === "string"
      ? argumentsValue.command
      : null) ??
    (typeof argumentsValue.commandText === "string"
      ? argumentsValue.commandText
      : null) ??
    (typeof argumentsValue.fullCommandText === "string"
      ? argumentsValue.fullCommandText
      : null) ??
    (typeof argumentsValue.input === "string" ? argumentsValue.input : null);

  if (directCommand?.trim()) {
    return directCommand.trim();
  }

  return stringifyUnknown(argumentsValue) ?? null;
}

/** 完了イベントから本文、端末出力と終了情報、エラーを拾い、空でない詳細だけをまとめる。 */
function extractToolExecutionDetails(
  event: Extract<SessionEvent, { type: "tool.execution_complete" }>,
): string | undefined {
  const detailParts: string[] = [];
  const result = event.data.result;

  if (
    typeof result?.detailedContent === "string" &&
    result.detailedContent.trim()
  ) {
    detailParts.push(result.detailedContent);
  } else if (typeof result?.content === "string" && result.content.trim()) {
    detailParts.push(result.content);
  }

  for (const content of result?.contents ?? []) {
    if (content.type === "text" && content.text.trim()) {
      detailParts.push(content.text);
      continue;
    }

    if (content.type === "terminal" && content.text.trim()) {
      const header =
        typeof content.cwd === "string" && content.cwd.trim()
          ? `cwd: ${content.cwd}`
          : null;
      const exitCode =
        typeof content.exitCode === "number"
          ? `exit code: ${content.exitCode}`
          : null;
      detailParts.push(
        [header, content.text, exitCode]
          .filter((part) => part && part.trim())
          .join("\n"),
      );
    }
  }

  if (event.data.error?.message?.trim()) {
    detailParts.push(event.data.error.message);
  }

  const normalized = detailParts
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return normalized.length > 0 ? normalized.join("\n\n") : undefined;
}

/** 操作マップの順序を保ったまま各項目を複製し、メッセージ保存用に切り出す。 */
function toMessageOperations(
  steps: Map<string, LiveRunStep>,
): MessageOperation[] {
  return Array.from(steps.values()).map((step) => ({ ...step }));
}

/** 確認が成立しない権限要求を、ユーザーの明示的な拒否とは別の結果として SDK へ返す。 */
function blockedCopilotPermission() {
  return createAttributedPermissionResult(
    { kind: "user-not-available" },
    {
      source: "unattended_fallback",
      surface: "sdk",
      outcome: "autopilot_denied",
    },
  );
}

/** SDK の読み取り要求と、読み取り専用の印が明示された MCP 要求を識別する。 */
function isReadOnlyPermissionRequest(request: PermissionRequest): boolean {
  switch (request.kind) {
    case "read":
      return true;
    case "mcp":
      return isRecord(request) && request.readOnly === true;
    default:
      return false;
  }
}

/** 権限の対象や操作根拠が、空白だけではない文字列かを確かめる。 */
function hasCopilotPermissionTarget(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** サンドボックスの迂回・緩和・パス許可の要求を、通常の操作承認から区別する。 */
function isCopilotSandboxEscalation(
  request: PermissionRequest | PermissionPromptRequest,
): boolean {
  return (
    ("requestSandboxBypass" in request &&
      request.requestSandboxBypass === true) ||
    ("requestSandboxPermissive" in request &&
      request.requestSandboxPermissive === true) ||
    ("sandboxPathGrant" in request && request.sandboxPathGrant !== undefined)
  );
}

/** 操作種別ごとに対象や内容が特定でき、添付された確認プロンプトと矛盾しない場合だけレビューの根拠とする。 */
function hasCopilotReviewEvidence(
  request: PermissionRequest,
  prompt: PermissionPromptRequest | undefined,
): boolean {
  if (prompt !== undefined && !isRecord(prompt)) return false;
  if (
    prompt?.toolCallId &&
    request.toolCallId &&
    prompt.toolCallId !== request.toolCallId
  )
    return false;
  if (prompt?.kind === "path") {
    if (
      prompt.accessKind !== request.kind ||
      !Array.isArray(prompt.paths) ||
      !prompt.paths.length ||
      !prompt.paths.every(hasCopilotPermissionTarget)
    )
      return false;
  }
  const operationPrompt = prompt?.kind === "path" ? undefined : prompt;
  switch (request.kind) {
    case "read":
      return (
        prompt !== undefined &&
        hasCopilotPermissionTarget(request.path) &&
        (!operationPrompt ||
          (operationPrompt.kind === "read" &&
            operationPrompt.path === request.path))
      );
    case "shell":
      return (
        hasCopilotPermissionTarget(request.fullCommandText) &&
        (!operationPrompt ||
          (operationPrompt.kind === "commands" &&
            operationPrompt.fullCommandText === request.fullCommandText))
      );
    case "write":
      return (
        hasCopilotPermissionTarget(request.fileName) &&
        (hasCopilotPermissionTarget(request.diff) ||
          typeof request.newFileContents === "string" ||
          (Array.isArray(request.fileEdits) &&
            request.fileEdits.length > 0 &&
            request.fileEdits.every(
              (edit) =>
                isRecord(edit) &&
                (edit.before !== undefined || edit.after !== undefined) &&
                [edit.before, edit.after].every(
                  (side) =>
                    side === undefined ||
                    (isRecord(side) &&
                      hasCopilotPermissionTarget(side.path) &&
                      typeof side.content === "string"),
                ),
            ))) &&
        (!operationPrompt ||
          (operationPrompt.kind === "write" &&
            operationPrompt.fileName === request.fileName))
      );
    case "url":
      return (
        hasCopilotPermissionTarget(request.url) &&
        (!operationPrompt ||
          (operationPrompt.kind === "url" &&
            operationPrompt.url === request.url))
      );
    case "mcp":
      return (
        hasCopilotPermissionTarget(request.serverName) &&
        hasCopilotPermissionTarget(request.toolName) &&
        (!operationPrompt ||
          (operationPrompt.kind === "mcp" &&
            operationPrompt.serverName === request.serverName &&
            operationPrompt.toolName === request.toolName))
      );
    case "custom-tool":
      return (
        hasCopilotPermissionTarget(request.toolName) &&
        hasCopilotPermissionTarget(request.toolDescription) &&
        (!operationPrompt ||
          (operationPrompt.kind === "custom-tool" &&
            operationPrompt.toolName === request.toolName))
      );
    default:
      // 専用の同意プロンプトや未知の操作があるだけでは、
      // ホストにユーザーの代わりに承認するだけの根拠や権限があるとはいえない。
      return false;
  }
}

/** ターンの承認モードと SDK の確認要件を適用し、対話による決着とホスト側の判断を区別して返す。 */
function buildPermissionHandler(input: RunSessionTurnInput): PermissionHandler {
  const redactor = createProviderAgentRuntimeBindingRedactor(
    input.agentRuntimeBinding,
  );
  const requestIds = new WeakMap<PermissionRequest, string>();
  const approvalMode = normalizeApprovalMode(
    input.executionOptions.approvalMode,
  );
  return async (request, invocation) => {
    if (input.signal?.aborted) return blockedCopilotPermission();
    const promptRequest = invocation?.promptRequest;
    const assessment = invocation?.assistedApprovalAssessment;
    const promptAssessment = promptRequest?.assistedApproval;
    const providerRequiresHuman =
      request.managedApprovalRequired ||
      (promptRequest &&
        "managedApprovalRequired" in promptRequest &&
        promptRequest.managedApprovalRequired) ||
      isCopilotSandboxEscalation(request) ||
      (promptRequest && isCopilotSandboxEscalation(promptRequest)) ||
      (assessment?.status === "excluded" &&
        (assessment.reason === "managed-approval-required" ||
          assessment.reason === "sandbox-bypass"));
    const requiresExplicitDecision =
      assessment?.status === "completed" &&
      assessment.recommendation === "requireApproval";
    const unassessed =
      assessment === undefined ||
      assessment?.status === "not-run" ||
      assessment?.status === "unavailable";
    const classified =
      promptRequest === undefined &&
      (unassessed ||
        (assessment?.status === "completed" &&
          assessment.recommendation === "approve"));
    const readOnly = isReadOnlyPermissionRequest(request);
    if (approvalMode === "safety-focused") {
      // 読み取りと分類され、ユーザーへの確認待ちがない場合が、SDK の通常経路に当たる。
      // 管理ポリシーによる確認要求や MCP の readOnly ヒントは、その根拠にはならない。
      return {
        kind:
          request.kind === "read" && classified && !providerRequiresHuman
            ? "approve-once"
            : "reject",
      };
    }
    if (approvalMode === "untrusted") {
      return {
        kind: readOnly && !providerRequiresHuman ? "approve-once" : "reject",
      };
    }
    if (
      !providerRequiresHuman &&
      !requiresExplicitDecision &&
      promptAssessment?.recommendation !== "requireApproval" &&
      (approvalMode === "never" || (readOnly && classified))
    ) {
      return { kind: "approve-once" };
    }
    if (!input.onApprovalRequest) {
      return { kind: "user-not-available" };
    }

    let requestId = requestIds.get(request);
    if (!requestId) {
      requestId = randomUUID();
      requestIds.set(request, requestId);
    }
    const workspacePath = resolveRunWorkspacePath(input);
    const review =
      !providerRequiresHuman &&
      (unassessed ||
        (requiresExplicitDecision && promptRequest !== undefined)) &&
      (!promptAssessment ||
        promptAssessment.recommendation === "requireApproval") &&
      hasCopilotPermissionTarget(workspacePath) &&
      hasCopilotReviewEvidence(request, promptRequest)
        ? {
            operation: redactor.sanitize({
              request,
              workspacePath,
              ...(promptRequest ? { promptRequest } : {}),
              ...(assessment ? { assistedApprovalAssessment: assessment } : {}),
              ...(invocation?.programToolCallId
                ? { programToolCallId: invocation.programToolCallId }
                : {}),
            }),
          }
        : undefined;
    let source: ApprovalDecisionSource | undefined;
    const decision = await input.onApprovalRequest(
      redactor.sanitize(
        buildCopilotApprovalRequest(
          request,
          requestId,
          input.providerCatalog.id,
          workspacePath,
        ),
      ),
      input.signal,
      review,
      (settledBy) => {
        source = settledBy;
      },
    );
    if (input.signal?.aborted) return blockedCopilotPermission();
    if (source === "manual") {
      return createAttributedPermissionResult(
        { kind: decision === "approve" ? "approve-once" : "reject" },
        {
          source: "human_response",
          responseCapability: "interactive",
          surface: "sdk",
          outcome: "prompted_user",
        },
      );
    }
    if (source === "reviewer" && review) {
      // 従来の CLI プロトコルの判定値を維持する。この経路で `reject` はユーザーによる拒否を表す。
      // ユーザーの回答がない場合は、対話なしの拒否を返す。
      // WithMate は SDK のホストであり、Copilot 自身の Assisted Permissions の判定主体ではない。
      return createAttributedPermissionResult(
        {
          kind: decision === "approve" ? "approve-once" : "user-not-available",
        },
        {
          source: "host_policy",
          surface: "sdk",
          outcome:
            decision === "approve" ? "auto_approved" : "autopilot_denied",
        },
      );
    }
    return blockedCopilotPermission();
  };
}

/** セッション初期化失敗の診断を組み立て、認証情報は API キーの有無だけを記録する。 */
function buildCopilotBootstrapDebugItems(
  input: RunSessionTurnInput,
  cliPath: string,
  phase: string,
  message: string,
): string {
  return JSON.stringify(
    [
      {
        type: "copilot_bootstrap_debug",
        phase,
        message,
        cliPath,
        provider: input.providerCatalog.id,
        model: input.executionOptions.model,
        reasoningEffort: input.executionOptions.reasoningEffort,
        approvalMode: input.executionOptions.approvalMode,
        workspacePath: resolveRunWorkspacePath(input),
        threadId: input.session.threadId,
        hasApiKey:
          getProviderAppSettings(
            input.appSettings,
            input.providerCatalog.id,
          ).apiKey.trim().length > 0,
        useLoggedInUser:
          getProviderAppSettings(
            input.appSettings,
            input.providerCatalog.id,
          ).apiKey.trim().length === 0,
      },
    ],
    null,
    2,
  );
}

/** 接続やターン失敗の情報を Copilot の警告としてコンソールへ出力する。秘匿処理は呼び出し側で行う。 */
function logCopilotRuntime(
  message: string,
  details: Record<string, unknown>,
): void {
  console.warn(`[copilot] ${message} ${JSON.stringify(details)}`);
}

/** 表示用本文を短縮・秘匿し、現在の操作とバックグラウンドタスクを差分とともに進捗受け手へ渡す。 */
async function emitLiveState(
  handler: RunSessionTurnProgressHandler | undefined,
  sessionId: string,
  threadId: string | null,
  steps: ProviderProgressMap<LiveRunStep>,
  backgroundTasks: ProviderProgressMap<LiveBackgroundTask>,
  assistantText: string,
  reasoningText: string,
  usage: ProviderUsage | null,
  errorMessage: string,
  redactor = createProviderAgentRuntimeBindingRedactor(null),
): Promise<void> {
  if (!handler) {
    return;
  }
  const stepProgress = steps.takeProgress(redactor);
  const taskProgress = backgroundTasks.takeProgress(redactor);
  await handler(
    {
      sessionId,
      threadId: threadId ?? "",
      assistantText: redactor.sanitizeText(
        toProviderTextPreview(assistantText) ?? "",
      ),
      reasoningText: redactor.sanitizeText(
        toProviderTextPreview(reasoningText) ?? "",
      ),
      steps: stepProgress.snapshot,
      backgroundTasks: sortLiveBackgroundTasks(taskProgress.snapshot),
      usage,
      errorMessage: redactor.sanitizeText(errorMessage),
      approvalRequest: null,
      elicitationRequest: null,
    },
    { steps: stepProgress.changes, backgroundTasks: taskProgress.changes },
  );
}

/** 最初の待機入りまたはエラーで実行結果を確定する。エラー後も取消処理は別の待機入り通知を待てる。 */
function waitForCopilotSessionCompletion(session: CopilotSession): {
  wait: Promise<void>;
  idle: Promise<void>;
  dispose: () => void;
} {
  let settled = false;
  let resolveWait!: () => void;
  let rejectWait!: (error: Error) => void;

  const wait = new Promise<void>((resolve, reject) => {
    resolveWait = resolve;
    rejectWait = reject;
  });
  let resolveIdle!: () => void;
  const idle = new Promise<void>((resolve) => {
    resolveIdle = resolve;
  });

  /** 待機入りとエラーが競合しても、実行結果を決めるコールバックは一度だけ呼ぶ。 */
  const settle = (handler: () => void) => {
    if (settled) {
      return;
    }

    settled = true;
    handler();
  };

  const unsubscribe = session.on((event) => {
    if (event.type === "session.idle") {
      resolveIdle();
      settle(() => resolveWait());
      return;
    }

    if (event.type === "session.error") {
      const error = new Error(event.data.message);
      error.stack = event.data.stack;
      settle(() => rejectWait(error));
    }
  });

  return {
    wait,
    idle,
    /** 完了または後片付け時に SDK イベントの購読を解除する。 */
    dispose: () => {
      unsubscribe();
    },
  };
}

/** 今回のターンから SDK の設定とモデル選択を組み立て、再利用を許す設定の組をキーにする。 */
export function buildCopilotSessionSettings(
  input: RunSessionTurnInput,
  prompt: ProviderPromptComposition,
  clientKey: string,
  resolveCustomAgents: typeof resolveSessionCustomAgentConfigs = resolveSessionCustomAgentConfigs,
): CopilotSessionSettings {
  const selection = resolveModelSelection(
    input.providerCatalog,
    input.executionOptions.model,
    input.executionOptions.reasoningEffort,
  );
  const workspacePath = resolveRunWorkspacePath(input);
  const resolvedCustomAgents = resolveCustomAgents(
    workspacePath,
    input.executionOptions.customAgentName,
  );
  const systemMessage = buildCopilotSystemMessage(prompt);
  const mode = input.executionOptions.providerSandboxMode;
  const sandboxConfig: SessionConfig["sandboxConfig"] =
    mode === undefined
      ? undefined
      : mode === "danger-full-access"
        ? { enabled: false }
        : {
            enabled: true,
            addCurrentWorkingDirectory: mode !== "read-only",
            ...(mode === "read-only" ? { allowDevToolAccess: false } : {}),
            userPolicy: {
              filesystem:
                mode === "read-only"
                  ? {
                      readonlyPaths: [
                        workspacePath,
                        ...prompt.additionalDirectories,
                      ],
                    }
                  : { readwritePaths: prompt.additionalDirectories },
              network: {
                allowOutbound: mode === "workspace-write-network",
                allowLocalNetwork: mode === "workspace-write-network",
              },
            },
          };
  const config: CopilotSessionSettings["config"] = {
    model: selection.resolvedModel,
    ...(selection.resolvedReasoningEffort
      ? {
          reasoningEffort: toCopilotReasoningEffort(
            selection.resolvedReasoningEffort,
          ),
        }
      : {}),
    workingDirectory: workspacePath,
    additionalDirectories: prompt.additionalDirectories,
    ...(sandboxConfig ? { sandboxConfig } : {}),
    streaming: true,
    onPermissionRequest: buildPermissionHandler(input),
    ...(input.agentRuntimeBinding?.managedMcp
      ? { mcpServers: buildManagedHttpMcpServers(input.agentRuntimeBinding) }
      : {}),
    ...(systemMessage ? { systemMessage } : {}),
    ...(resolvedCustomAgents.customAgents.length > 0
      ? { customAgents: resolvedCustomAgents.customAgents }
      : {}),
    ...(resolvedCustomAgents.selectedAgentName
      ? { agent: resolvedCustomAgents.selectedAgentName }
      : {}),
  };

  return {
    config,
    selection,
    settingsKey: JSON.stringify([
      clientKey,
      config.model,
      config.reasoningEffort,
      config.workingDirectory,
      config.additionalDirectories,
      input.executionOptions.approvalMode,
      mode,
      systemMessage?.mode ?? "",
      systemMessage?.content ?? "",
      input.executionOptions.customAgentName,
      resolvedCustomAgents.customAgents
        .map((agent) =>
          JSON.stringify({
            name: agent.name,
            displayName: agent.displayName ?? "",
            description: agent.description ?? "",
            prompt: agent.prompt,
            tools: agent.tools ?? null,
          }),
        )
        .join("\u001f"),
    ]),
  };
}

/** 保存済みスレッドがあれば再開し、不在が確認でき、既存必須でないときだけ新規作成へ切り替える。 */
async function createOrResumeCopilotSession(
  client: CopilotSessionConnector,
  threadId: string | null,
  config: SessionConfig,
  requireExistingThread = false,
): Promise<CopilotSession> {
  if (!threadId?.trim()) {
    return client.createSession(config);
  }

  try {
    return await client.resumeSession(threadId, config);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      requireExistingThread ||
      !isRecoverableCopilotMissingSessionErrorMessage(message)
    ) {
      throw error;
    }

    return client.createSession(config);
  }
}

/** SDK が公開した Auto のルーティングだけを変える。別モデル・別 Depth へ代用しない。 */
export async function applyCopilotAutoSpeedPreference(
  session: Pick<CopilotSession, "setAutoTier"> & {
    rpc?: { model: Pick<CopilotSession["rpc"]["model"], "getCurrent"> };
  },
  input: RunSessionTurnInput,
): Promise<void> {
  if (input.executionOptions.model !== "auto") return;
  input.signal?.throwIfAborted();
  const fast = input.executionOptions.codexSpeed === "fast";
  const advertised = input.providerCatalog.models.find(
    (model) => model.id === "auto",
  )?.supportsFastMode;
  if (fast && advertised !== true)
    throw new Error(
      advertised === false
        ? "Copilot Auto Fast is not available for this account. Select Standard."
        : "Copilot Auto Fast could not be verified. Refresh Models or select Standard.",
    );
  // 広告が消えていても、再開された会話に以前の有効値や保留値が残っていれば既定へ戻す。
  if (advertised !== true) {
    if (!input.session.threadId) return;
    const current = await session.rpc?.model.getCurrent();
    input.signal?.throwIfAborted();
    if (!current)
      throw new Error("Could not verify the current Copilot Auto speed.");
    if (!(
      current.autoTier ||
      current.pendingAutoTier ||
      current.activatingAutoTier
    ))
      return;
  }
  // Standard は保存済み Fast の継承ではなく、native の既定ルーティングへ明示的に戻す。
  const requested = fast ? "fast" : null;
  const status = await session.setAutoTier(requested);
  input.signal?.throwIfAborted();
  if (
    status.status === "pending"
      ? status.pendingAutoTier !== requested
      : status.status !== "unchanged" ||
        (status.effectiveAutoTier ?? null) !== requested
  ) {
    throw new Error(
      "Copilot did not accept the selected Auto speed preference.",
    );
  }
}

/** SDK の未確定値を、キーで参照できる配列以外の非 null オブジェクトに絞る。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** エージェントとシェルで同じ ID が使われても、別のタスクとして追跡できるキーを作る。 */
function buildCopilotBackgroundTaskKey(
  kind: "agent" | "shell",
  id: string,
): string {
  return `${kind}:${id}`;
}

/** SDK の説明をタスク名に使い、空白しかなければ種別を示す既定名にする。 */
function buildCopilotBackgroundTaskTitle(
  description: string | undefined,
  fallback: string,
): string {
  const trimmed = description?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : fallback;
}

/** タスクを実行中、失敗、完了の順に並べ、同じ状態の中では新しい更新を先にする。 */
export function sortLiveBackgroundTasks(
  tasks: Iterable<LiveBackgroundTask>,
): LiveBackgroundTask[] {
  return Array.from(tasks).sort((left, right) => {
    /** 更新時刻に先立って比較する、状態ごとの表示優先度を返す。 */
    const statusOrder = (status: LiveBackgroundTask["status"]): number => {
      switch (status) {
        case "running":
          return 0;
        case "failed":
          return 1;
        case "completed":
        default:
          return 2;
      }
    };

    const byStatus = statusOrder(left.status) - statusOrder(right.status);
    if (byStatus !== 0) {
      return byStatus;
    }

    return right.updatedAt.localeCompare(left.updatedAt);
  });
}

/** 実行中のタスクを残し、終了済みの項目だけを表示順の上限までに絞る。 */
function trimTerminalBackgroundTasks(
  tasks: Map<string, LiveBackgroundTask>,
  maxTerminal = 6,
): void {
  const terminalTasks = sortLiveBackgroundTasks(tasks.values()).filter(
    (task) => task.status !== "running",
  );
  if (terminalTasks.length <= maxTerminal) {
    return;
  }

  for (const task of terminalTasks.slice(maxTerminal)) {
    tasks.delete(task.id);
  }
}

/** SDK のエージェント・シェル通知をタスクに反映し、セッション待機入りでは実行中の表示を取り除く。 */
export function applyCopilotBackgroundTaskEvent(
  tasks: Map<string, LiveBackgroundTask>,
  event: SessionEvent,
): boolean {
  switch (event.type) {
    case "session.idle": {
      let changed = false;
      for (const [key, task] of tasks.entries()) {
        if (task.status !== "running") {
          continue;
        }

        tasks.delete(key);
        changed = true;
      }

      return changed;
    }
    case "system.notification": {
      const kind = event.data.kind;
      switch (kind.type) {
        case "agent_idle": {
          const key = buildCopilotBackgroundTaskKey("agent", kind.agentId);
          tasks.set(key, {
            id: key,
            kind: "agent",
            status: "running",
            title: buildCopilotBackgroundTaskTitle(
              kind.description,
              `${kind.agentType} agent`,
            ),
            details: kind.agentType,
            updatedAt: event.timestamp,
          });
          return true;
        }
        case "agent_completed": {
          const key = buildCopilotBackgroundTaskKey("agent", kind.agentId);
          tasks.set(key, {
            id: key,
            kind: "agent",
            status: kind.status === "failed" ? "failed" : "completed",
            title: buildCopilotBackgroundTaskTitle(
              kind.description,
              `${kind.agentType} agent`,
            ),
            details: kind.prompt?.trim() ? kind.prompt : kind.agentType,
            updatedAt: event.timestamp,
          });
          trimTerminalBackgroundTasks(tasks);
          return true;
        }
        case "shell_completed":
        case "shell_detached_completed": {
          const key = buildCopilotBackgroundTaskKey("shell", kind.shellId);
          const detailParts: string[] = [];
          const exitCode =
            "exitCode" in kind && typeof kind.exitCode === "number"
              ? kind.exitCode
              : null;
          if (exitCode !== null) {
            detailParts.push(`exitCode: ${exitCode}`);
          }
          tasks.set(key, {
            id: key,
            kind: "shell",
            status:
              exitCode !== null && exitCode !== 0 ? "failed" : "completed",
            title: buildCopilotBackgroundTaskTitle(
              kind.description,
              "background shell",
            ),
            details:
              detailParts.length > 0 ? detailParts.join("\n") : undefined,
            updatedAt: event.timestamp,
          });
          trimTerminalBackgroundTasks(tasks);
          return true;
        }
        default:
          return false;
      }
    }
    default:
      return false;
  }
}

/** 設定キーが一致する間は接続を再利用し、変更されたら旧接続を切り離して現設定で再開または作成する。 */
export async function resolveCopilotSessionForSettings(args: {
  cached: { session: CopilotSession; settingsKey: string } | undefined;
  nextSettingsKey: string;
  threadId: string | null;
  config: SessionConfig;
  client: CopilotSessionConnector;
  requireExistingThread?: boolean;
}): Promise<{ session: CopilotSession; reusedCached: boolean }> {
  const { cached, nextSettingsKey, threadId, config, client } = args;

  if (cached && cached.settingsKey === nextSettingsKey) {
    return {
      session: cached.session,
      reusedCached: true,
    };
  }

  if (cached) {
    void cached.session.disconnect().catch(() => undefined);
  }

  return {
    session: await createOrResumeCopilotSession(
      client,
      threadId,
      config,
      args.requireExistingThread,
    ),
    reusedCached: false,
  };
}

/** SDK クライアントの差し替え、診断・タスク通知、停止処理の期限を調整するアダプター設定。 */
type CopilotAdapterOptions = {
  createClient?: (
    options: ConstructorParameters<typeof CopilotClient>[0],
  ) => CopilotClient;
  onBackgroundTasksChanged?: (
    sessionId: string,
    tasks: LiveBackgroundTask[],
  ) => void;
  log?: (input: CopilotAdapterLogInput) => void;
  clientStopTimeoutMs?: number;
  sessionDisconnectTimeoutMs?: number;
  turnCancelGraceMs?: number;
};

const COPILOT_CLIENT_STOP_TIMEOUT_MS = 5_000;
const COPILOT_SESSION_DISCONNECT_TIMEOUT_MS = 5_000;
const COPILOT_TURN_CANCEL_GRACE_MS = 5_000;

/** SDK が管理する子プロセスと、停止要求の応答とは別に実終了を確認する手段。 */
type CopilotProcessLifetime = { child: ChildProcess; exited: Promise<void> };

/** SDK が停止時に保持をやめる前に CLI の子プロセスを取得し、見つからなければ終了確認を作らない。 */
function captureCopilotProcessLifetime(
  client: CopilotClient,
): CopilotProcessLifetime | null {
  // stdio SDK は終了を通知する公開フックを持たない。stop() がハンドルを消す前に、
  // 管理下の子プロセスを取得する。forceStop() だけではプロセスの終了を確認できない。
  const child: unknown = Reflect.get(client, "cliProcess");
  if (!(child instanceof ChildProcess)) {
    return null;
  }
  const exited = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
    } else {
      child.once("exit", () => resolve());
    }
  });
  return { child, exited };
}

/** セッションの切断を待つが、拒否や無応答でクライアントの解放が止まらないようにする。 */
async function disconnectCopilotSession(
  session: Pick<CopilotSession, "disconnect">,
  timeoutMs: number = COPILOT_SESSION_DISCONNECT_TIMEOUT_MS,
): Promise<void> {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  const disconnect = session.disconnect().catch(() => undefined);
  const timeout = new Promise<void>((resolve) => {
    timeoutId = setTimeout(resolve, timeoutMs);
  });
  await Promise.race([disconnect, timeout]);
  if (timeoutId) {
    clearTimeout(timeoutId);
  }
}

/** SDK の通常停止が期限内に成功しなければ強制停止を試し、その待ち時間にも上限を設ける。 */
async function stopCopilotClient(
  client: CopilotClient,
  timeoutMs: number = COPILOT_CLIENT_STOP_TIMEOUT_MS,
): Promise<void> {
  const gracefulStop = await settleCopilotCleanupWithin(
    () => client.stop(),
    timeoutMs,
  );
  if (gracefulStop.status !== "settled" || gracefulStop.value.length > 0) {
    await settleCopilotCleanupWithin(() => client.forceStop(), timeoutMs);
  }
}

/** 後片付けの正常応答、失敗、待機期限超過を混同しないための結果。 */
type CopilotCleanupSettlement<T> =
  | { status: "settled"; value: T }
  | { status: "rejected"; error: unknown }
  | { status: "timed_out" };

/** 後片付けを指定時間だけ待ち、同期例外や Promise の拒否も失敗として返す。期限超過は処理を中断しない。 */
async function settleCopilotCleanupWithin<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
): Promise<CopilotCleanupSettlement<T>> {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  const operationSettlement: Promise<CopilotCleanupSettlement<T>> =
    Promise.resolve()
      .then(operation)
      .then(
        (value) => ({ status: "settled", value }),
        (error: unknown) => ({ status: "rejected", error }),
      );
  const timeoutSettlement = new Promise<CopilotCleanupSettlement<T>>(
    (resolve) => {
      timeoutId = setTimeout(
        () => resolve({ status: "timed_out" }),
        Math.max(0, timeoutMs),
      );
    },
  );
  const settlement = await Promise.race([
    operationSettlement,
    timeoutSettlement,
  ]);
  if (timeoutId !== null) {
    clearTimeout(timeoutId);
  }
  return settlement;
}

/** WithMate のターンを Copilot SDK へ接続し、実行主体別のクライアント、進捗、取消処理を管理する。 */
export class CopilotAdapter implements ProviderTurnAdapter {
  private readonly clients = new Map<string, CopilotClient>();
  private readonly sessions = new Map<string, CachedCopilotSession>();
  private readonly clientKeysBySession = new Map<string, string>();

  /** 接続、通知、停止時間の設定を受け取り、SDK の接続は必要になった時点まで作らない。 */
  constructor(private options: CopilotAdapterOptions = {}) {}

  /** アダプターで指定された上限を使って、キャッシュから外した CLI クライアントを停止する。 */
  private async stopClient(client: CopilotClient): Promise<void> {
    await stopCopilotClient(client, this.options.clientStopTimeoutMs);
  }

  /** SDK セッションの切断待ちに、アダプターで指定された上限を適用する。 */
  private async disconnectSession(
    session: Pick<CopilotSession, "disconnect">,
  ): Promise<void> {
    await disconnectCopilotSession(
      session,
      this.options.sessionDisconnectTimeoutMs,
    );
  }

  /** 設定されたログ記録先へ診断を知らせる。記録の失敗はターンへ伝えない。 */
  private writeLog(input: CopilotAdapterLogInput): void {
    try {
      this.options.log?.(input);
    } catch {
      // ログ記録はプロバイダーの実行に影響させない。
    }
  }

  /** 共通のプロンプト合成を使い、SDK のシステム指示と送信本文に渡す内容を分けて得る。 */
  composePrompt(input: RunSessionTurnInput): ProviderPromptComposition {
    return composeProviderPrompt(input);
  }

  /** 専用の一時接続から利用可能なモデルと推論深度を取得し、成功と失敗のどちらでも接続を後片付けする。 */
  async listModels(
    input: ListProviderModelsInput,
  ): Promise<ModelCatalogProvider> {
    const signal = input.signal
      ? AbortSignal.any([input.signal, AbortSignal.timeout(30_000)])
      : AbortSignal.timeout(30_000);
    signal.throwIfAborted();
    let client: CopilotClient | undefined;
    let abort: (() => void) | undefined;
    try {
      const apiKey = getProviderAppSettings(
        input.appSettings,
        "copilot",
      ).apiKey.trim();
      const options = {
        connection: RuntimeConnection.forStdio({
          path: resolveCopilotCliPath(),
        }),
        workingDirectory: input.workspacePath,
        env: buildCopilotClientEnv(process.env),
        ...(apiKey ? { gitHubToken: apiKey, useLoggedInUser: false } : {}),
      };
      client =
        this.options.createClient?.(options) ?? new CopilotClient(options);
      const ownedClient = client;
      const metadata = await Promise.race([
        (async () => {
          await ownedClient.start();
          signal.throwIfAborted();
          const models = await ownedClient.listModels();
          // 全モデル共通の速度設定ではない。Auto に速度の選択権がある場合だけ見せる。
          const tierList = models.some((model) => model.id === "auto")
            ? await ownedClient.rpc.models
                .list({ ...(apiKey ? { gitHubToken: apiKey } : {}) })
                .catch(() => null)
            : null;
          const auto = tierList?.auto;
          const fast = tierList
            ? !!auto &&
              auto.defaultTier !== "fast" &&
              auto.tiers.some(
                (tier) =>
                  tier.id === "fast" &&
                  tier.status.enabled &&
                  tier.status.pickerVisible !== false,
              )
            : undefined;
          return { models, fast };
        })(),
        new Promise<never>((_, reject) => {
          abort = () => reject(new Error("Canceled"));
          signal.addEventListener("abort", abort, { once: true });
          if (signal.aborted) abort();
        }),
      ]);
      const models = metadata.models
        .filter((model) => !model.policy || model.policy.state === "enabled")
        .map((model) => ({
          id: model.id,
          label: model.name,
          reasoningEfforts: model.capabilities.supports.reasoningEffort
            ? (model.supportedReasoningEfforts ?? [])
            : [],
          defaultReasoningEffort: model.capabilities.supports.reasoningEffort
            ? (model.defaultReasoningEffort ?? "")
            : "",
          ...(model.id === "auto" && metadata.fast !== undefined
            ? { supportsFastMode: metadata.fast }
            : {}),
        }));
      return {
        id: "copilot",
        label: "GitHub Copilot",
        models,
        defaultModelId: models[0]?.id ?? "",
        defaultReasoningEffort: models[0]?.defaultReasoningEffort ?? "",
      };
    } catch {
      throw new Error(
        signal.aborted
          ? "Copilot model discovery canceled"
          : "Copilot models could not be retrieved",
      );
    } finally {
      if (abort) signal.removeEventListener("abort", abort);
      if (client) {
        const lifetime = captureCopilotProcessLifetime(client);
        const timeout =
          this.options.clientStopTimeoutMs ?? COPILOT_CLIENT_STOP_TIMEOUT_MS;
        const stopped = await settleCopilotCleanupWithin(
          () => client!.stop(),
          timeout,
        );
        if (stopped.status !== "settled" || stopped.value.length > 0) {
          const forced = await settleCopilotCleanupWithin(
            () => client!.forceStop(),
            timeout,
          );
          if (forced.status !== "settled")
            throw new Error("Copilot model discovery process cleanup failed");
        }
        if (lifetime) {
          const exited = await settleCopilotCleanupWithin(
            () => lifetime.exited,
            timeout,
          );
          if (exited.status !== "settled")
            throw new Error("Copilot model discovery process cleanup failed");
        }
      }
    }
  }

  /** 指定した WithMate セッションの SDK 接続と、それに関連付けたクライアントを破棄する。 */
  async invalidateSessionThread(sessionId: string): Promise<void> {
    await this.disposeSessionAndClientCache(sessionId);
  }

  /** 全キャッシュを先に切り離し、取得済みのセッションとクライアントを並行して解放する。 */
  async invalidateAllSessionThreads(): Promise<void> {
    const sessions = [...this.sessions.entries()];
    const clients = [...this.clients.values()];
    this.sessions.clear();
    this.clients.clear();
    this.clientKeysBySession.clear();
    const disconnects = sessions.map(async ([sessionId, cached]) => {
      cached.unsubscribeBackgroundObserver?.();
      this.options.onBackgroundTasksChanged?.(sessionId, []);
      await this.disconnectSession(cached.session);
    });
    await Promise.all([
      ...disconnects,
      ...clients.map((client) => this.stopClient(client)),
    ]);
  }

  /** 特定のターンの実行主体に結び付かない接続で、利用枠を取得する。 */
  async getProviderQuotaTelemetry({
    providerId,
    appSettings,
  }: {
    providerId: string;
    appSettings: RunSessionTurnInput["appSettings"];
  }): Promise<ProviderQuotaTelemetry | null> {
    return this.fetchProviderQuotaTelemetry(providerId, appSettings);
  }

  /** 実行主体の環境バインディングを先に検証し、同じ認証設定と主体を持つクライアントだけを再利用する。 */
  private getClient(
    providerId: string,
    input: RunSessionTurnInput,
  ): { client: CopilotClient; clientKey: string } {
    const binding = input.agentRuntimeBinding;
    if (binding?.transport !== "env" || !binding.bindingReference.trim()) {
      throw new Error(
        "Copilot Session provider execution requires an Agent runtime binding.",
      );
    }
    const codingApiKey = getProviderAppSettings(
      input.appSettings,
      providerId,
    ).apiKey.trim();
    const clientKey = buildCopilotClientKey(providerId, input);
    const cached = this.clients.get(clientKey);
    if (cached) {
      return { client: cached, clientKey };
    }

    const cliPath = resolveCopilotCliPath({
      requireSdkRuntime:
        input.executionOptions.providerSandboxMode !== undefined,
    });
    const client = (
      this.options.createClient ?? ((options) => new CopilotClient(options))
    )({
      connection: RuntimeConnection.forStdio({ path: cliPath }),
      env: buildCopilotClientEnv(process.env, input.agentRuntimeBinding),
      ...(codingApiKey
        ? { gitHubToken: codingApiKey, useLoggedInUser: false }
        : {}),
    });
    this.clients.set(clientKey, client);
    return { client, clientKey };
  }

  /** アプリ設定だけで認証する照会用クライアントを、ターン用の接続とは別のキーで管理する。 */
  private getOrCreateClientByAppSettings(
    providerId: string,
    appSettings: RunSessionTurnInput["appSettings"],
  ): CopilotClient {
    const clientKey = buildCopilotClientKeyFromAppSettings(
      providerId,
      appSettings,
    );
    const cached = this.clients.get(clientKey);
    if (cached) {
      return cached;
    }

    const apiKey = getProviderAppSettings(
      appSettings,
      providerId,
    ).apiKey.trim();
    const client = (
      this.options.createClient ?? ((options) => new CopilotClient(options))
    )({
      connection: RuntimeConnection.forStdio({ path: resolveCopilotCliPath() }),
      env: buildCopilotClientEnv(process.env),
      ...(apiKey ? { gitHubToken: apiKey, useLoggedInUser: false } : {}),
    });
    this.clients.set(clientKey, client);
    return client;
  }

  /** セッションの登録を外してバックグラウンド表示を消し、保持していた SDK 接続を切断する。 */
  private async disposeSessionCache(sessionId: string): Promise<void> {
    const cached = this.sessions.get(sessionId);
    this.sessions.delete(sessionId);
    if (cached) {
      cached.unsubscribeBackgroundObserver?.();
      this.options.onBackgroundTasksChanged?.(sessionId, []);
      await this.disconnectSession(cached.session);
    }
  }

  /** キーの登録を停止待ちより先に外し、取り出したクライアントだけを停止する。 */
  private async disposeClientCache(clientKey: string): Promise<void> {
    const client = this.clients.get(clientKey);
    this.clients.delete(clientKey);
    if (client) {
      await this.stopClient(client);
    }
  }

  /** セッションとクライアントの所属を先に外し、待機中の再接続を巻き込まず旧接続だけを解放する。 */
  private async disposeSessionAndClientCache(sessionId: string): Promise<void> {
    const clientKey = this.clientKeysBySession.get(sessionId);
    const cached = this.sessions.get(sessionId);
    const client = clientKey ? this.clients.get(clientKey) : undefined;
    this.clientKeysBySession.delete(sessionId);
    this.sessions.delete(sessionId);
    if (clientKey) {
      this.clients.delete(clientKey);
    }
    if (cached) {
      try {
        cached.unsubscribeBackgroundObserver?.();
      } catch {
        // キャッシュの所有関係はすでに切り離されている。監視の解除に失敗しても処理は続ける。
      }
      try {
        this.options.onBackgroundTasksChanged?.(sessionId, []);
      } catch {
        // UI への反映に失敗しても、古いプロバイダーの所有関係を残さない。
      }
    }

    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (cached) {
      await this.disconnectSession(cached.session);
    }
    if (client) {
      await this.stopClient(client);
    }
  }

  /** 通知先を差し替え、新しい通知先へキャッシュ済みの全セッションの現在のタスクを送る。 */
  setBackgroundTasksObserver(
    observer: CopilotAdapterOptions["onBackgroundTasksChanged"],
  ): void {
    this.options.onBackgroundTasksChanged = observer;
    for (const [sessionId, cached] of this.sessions.entries()) {
      this.options.onBackgroundTasksChanged?.(
        sessionId,
        sortLiveBackgroundTasks(cached.backgroundTasks.values()),
      );
    }
  }

  /** 現行の SDK 接続にだけ監視を結び付け、タスクの文面を秘匿してから通知する。 */
  private attachBackgroundTaskObserver(
    sessionId: string,
    cached: CachedCopilotSession,
    redactor: ProviderAgentRuntimeBindingRedactor,
  ): void {
    cached.unsubscribeBackgroundObserver?.();
    cached.unsubscribeBackgroundObserver = cached.session.on((event) => {
      if (this.sessions.get(sessionId) !== cached) {
        return;
      }
      if (!applyCopilotBackgroundTaskEvent(cached.backgroundTasks, event)) {
        return;
      }

      for (const [taskId, task] of cached.backgroundTasks.entries()) {
        cached.backgroundTasks.set(taskId, {
          ...task,
          title: redactor.sanitizeText(task.title),
          details:
            task.details === undefined
              ? undefined
              : redactor.sanitizeText(task.details),
        });
      }

      this.options.onBackgroundTasksChanged?.(
        sessionId,
        sortLiveBackgroundTasks(cached.backgroundTasks.values()),
      );
    });
  }

  /** 再試行前にセッションを解放し、記録済みと現設定のクライアントキーを重複なく破棄する。 */
  private async resetRecoverableConnection(
    input: RunSessionTurnInput,
  ): Promise<void> {
    const mappedClientKey = this.clientKeysBySession.get(input.session.id);
    const currentClientKey = buildCopilotClientKey(
      input.providerCatalog.id,
      input,
    );
    this.clientKeysBySession.delete(input.session.id);
    await this.disposeSessionCache(input.session.id);
    await Promise.all(
      [
        ...new Set(
          [mappedClientKey, currentClientKey].filter((key): key is string =>
            Boolean(key),
          ),
        ),
      ].map((clientKey) => this.disposeClientCache(clientKey)),
    );
  }

  /** 接続準備の失敗時にも解放できるよう所属を先に記録し、設定に応じて SDK セッションを選ぶ。 */
  private async getSession(
    input: RunSessionTurnInput,
    prompt: ProviderPromptComposition,
  ): Promise<{
    session: CopilotSession;
    selection: ResolvedModelSelection;
    client: CopilotClient;
    clientKey: string;
  }> {
    const { client, clientKey } = this.getClient(
      input.providerCatalog.id,
      input,
    );
    const previousClientKey = this.clientKeysBySession.get(input.session.id);
    this.clientKeysBySession.set(input.session.id, clientKey);
    const nextSettings = buildCopilotSessionSettings(input, prompt, clientKey);
    const cached = this.sessions.get(input.session.id);
    const permissionHandler = {
      current: nextSettings.config.onPermissionRequest,
    };
    const resolved = await resolveCopilotSessionForSettings({
      cached,
      nextSettingsKey: nextSettings.settingsKey,
      threadId: input.session.threadId,
      config: {
        ...nextSettings.config,
        /** 承認を待つ間に担当ターンが変わった場合、旧担当の応答を採用しない。 */
        onPermissionRequest: async (request, invocation) => {
          const owner = permissionHandler.current;
          const result = await owner(request, invocation);
          return owner === permissionHandler.current
            ? result
            : blockedCopilotPermission();
        },
      },
      client,
    });
    if (resolved.reusedCached && cached) {
      // SDK セッションは Turn 終了後も残ることがある。コールバックは今回の Turn のブリッジを使う。
      cached.permissionHandler.current = permissionHandler.current;
      this.clientKeysBySession.set(input.session.id, clientKey);
      return {
        session: resolved.session,
        selection: nextSettings.selection,
        client,
        clientKey,
      };
    }

    if (previousClientKey && previousClientKey !== clientKey) {
      await this.disposeClientCache(previousClientKey);
    }

    this.sessions.set(input.session.id, {
      session: resolved.session,
      settingsKey: nextSettings.settingsKey,
      permissionHandler,
      backgroundTasks: new Map<string, LiveBackgroundTask>(),
    });
    this.clientKeysBySession.set(input.session.id, clientKey);
    const nextCached = this.sessions.get(input.session.id);
    if (nextCached) {
      this.attachBackgroundTaskObserver(
        input.session.id,
        nextCached,
        createProviderAgentRuntimeBindingRedactor(input.agentRuntimeBinding),
      );
    }

    return {
      session: resolved.session,
      selection: nextSettings.selection,
      client,
      clientKey,
    };
  }

  /** 取消対象と実体が一致する登録だけを同期的に外し、同じキーの後継接続を保護する。 */
  private detachCanceledTurn(
    sessionId: string,
    session: CopilotSession,
    client: CopilotClient,
    clientKey: string,
  ): void {
    const cached = this.sessions.get(sessionId);
    if (cached?.session === session) {
      this.sessions.delete(sessionId);
      try {
        cached.unsubscribeBackgroundObserver?.();
        this.options.onBackgroundTasksChanged?.(sessionId, []);
      } catch {
        // 表示反映の後片付けに失敗しても、取得済みの所有元の停止は妨げない。
      }
      if (this.clientKeysBySession.get(sessionId) === clientKey) {
        this.clientKeysBySession.delete(sessionId);
      }
    }
    if (this.clients.get(clientKey) === client) {
      this.clients.delete(clientKey);
    }
  }

  /** 取消対象の CLI 終了、または子プロセスが不明なら元の待機入りと、送信・中断 RPC の決着を待つ。 */
  private async stopCanceledTurn(
    session: CopilotSession,
    client: CopilotClient,
    requestsSettled: Promise<PromiseSettledResult<unknown>[]>,
    idle: Promise<void>,
    redactor: ProviderAgentRuntimeBindingRedactor,
    processLifetime: CopilotProcessLifetime | null,
  ): Promise<string[]> {
    const failures: string[] = [];
    /** 各停止手順の拒否または期限超過を、必要に応じて秘匿して診断へ加える。 */
    const describe = (
      name: string,
      result: CopilotCleanupSettlement<unknown>,
    ) => {
      if (result.status === "rejected") {
        failures.push(
          redactor.sanitizeText(
            `${name} failed: ${result.error instanceof Error ? result.error.message : String(result.error)}`,
          ),
        );
      } else if (result.status === "timed_out") {
        failures.push(`${name} timed out`);
      }
    };
    const graceful = await settleCopilotCleanupWithin(
      () => Promise.all([requestsSettled, idle]),
      this.options.turnCancelGraceMs ?? COPILOT_TURN_CANCEL_GRACE_MS,
    );
    describe("abort/idle confirmation", graceful);
    const disconnected = await settleCopilotCleanupWithin(
      () => session.disconnect(),
      this.options.sessionDisconnectTimeoutMs ??
        COPILOT_SESSION_DISCONNECT_TIMEOUT_MS,
    );
    describe("session disconnect", disconnected);
    const stopped = await settleCopilotCleanupWithin(
      () => client.stop(),
      this.options.clientStopTimeoutMs ?? COPILOT_CLIENT_STOP_TIMEOUT_MS,
    );
    describe("client stop", stopped);
    if (stopped.status !== "settled" || stopped.value.length > 0) {
      if (stopped.status === "settled") {
        failures.push(
          redactor.sanitizeText(
            `client stop failed: ${stopped.value.map((error) => error.message).join("; ")}`,
          ),
        );
      }
      try {
        // 期限を過ぎても、管理下のトランスポートが停止した証拠にはならない。
        await client.forceStop();
      } catch (error) {
        const message = redactor.sanitizeText(
          error instanceof Error ? error.message : String(error),
        );
        failures.push(`client force stop failed: ${message}`);
        this.writeLog({
          level: "error",
          kind: "provider.cancel-stop-failed",
          message,
          data: null,
        });
      }
      const child = processLifetime?.child;
      if (child && child.exitCode === null && child.signalCode === null) {
        try {
          if (!child.kill("SIGKILL")) {
            throw new Error("Copilot CLI kill request was not accepted");
          }
        } catch (error) {
          const message = redactor.sanitizeText(
            error instanceof Error ? error.message : String(error),
          );
          failures.push(`CLI process stop failed: ${message}`);
          this.writeLog({
            level: "error",
            kind: "provider.cancel-stop-failed",
            message,
            data: null,
          });
        }
      }
    }
    if (processLifetime) {
      await processLifetime.exited;
    } else {
      // SDK の所有関係を確認できない場合、トランスポートの破棄だけでは停止の根拠にならない。
      // 安全に引き継げると判断できるのは、元の Turn の idle を確認したときだけ。
      const message =
        "Copilot CLI process handle unavailable; waiting for original turn idle";
      failures.push(message);
      this.writeLog({
        level: "error",
        kind: "provider.cancel-stop-failed",
        message,
        data: null,
      });
      await idle;
    }
    // SDK 接続を閉じると、保留中の send と abort の RPC は拒否される。
    // どちらも結果が確定してから、次の Turn に会話の利用を許可する。
    const results = await requestsSettled;
    for (const [index, result] of results.entries()) {
      if (result.status === "rejected") {
        const error = result.reason as unknown;
        failures.push(
          redactor.sanitizeText(
            `${index === 0 ? "send" : "abort"} failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      }
    }
    return failures;
  }

  /** 取得済み本文・全操作を共通の結果にまとめ、秘匿を施して正常終了と途中失敗の両方に使う。 */
  private async buildTurnResult(
    agentRuntimeBinding:
      ProviderAgentRuntimeBindingProjection | null | undefined,
    threadId: string | null,
    assistantText: string,
    lastNonEmptyAssistantMessageText: string,
    steps: Map<string, LiveRunStep>,
    usage: ProviderUsage | null,
    providerMetadata: ProviderDiagnosticMetadata[],
    workspacePath: string,
    session: Session,
    executionOptions: SessionExecutionOptions,
    providerCatalog: RunSessionTurnInput["providerCatalog"],
    selection: ResolvedModelSelection,
    beforeSnapshot: WorkspaceSnapshot,
    beforeSnapshotStats: SnapshotCaptureStats,
    providerQuotaTelemetry: ProviderQuotaTelemetry | null,
    outputProjection?: CopilotOutputProjection,
  ): Promise<RunSessionTurnResult> {
    const redactor =
      createProviderAgentRuntimeBindingRedactor(agentRuntimeBinding);
    const { snapshot: afterSnapshot, stats: afterSnapshotStats } =
      WORKSPACE_DIFF_CAPTURE_ENABLED
        ? await captureWorkspaceSnapshot([
            workspacePath,
            ...normalizeAllowedAdditionalDirectories(
              workspacePath,
              session.allowedAdditionalDirectories,
            ),
          ])
        : createDisabledWorkspaceSnapshotCapture();
    const operations = redactor.sanitize(toMessageOperations(steps));
    for (const metadata of providerMetadata) {
      this.writeLog({
        level: "warn",
        kind: "provider.unsupported-event",
        message: redactor.sanitizeText(metadata.summary),
        data: redactor.sanitize(toProviderMetadataLogData(metadata)),
      });
    }
    const artifact = buildArtifactFromOperations({
      session,
      executionOptions,
      operations,
      usage,
      threadId,
      beforeSnapshot,
      afterSnapshot,
      beforeSnapshotStats,
      afterSnapshotStats,
      providerCatalog,
      selection,
    });

    return {
      threadId,
      assistantText: redactor.sanitizeText(assistantText),
      output: outputProjection?.project(redactor.sanitizeText).output,
      lastNonEmptyAssistantMessageText: redactor.sanitizeText(
        lastNonEmptyAssistantMessageText,
      ),
      artifact: redactor.sanitize(artifact),
      providerMetadata,
      usage,
      providerQuotaTelemetry,
    };
  }

  /** 一回の送信を進捗、質問の応答、取消と調停し、失敗してもその時点までに得た結果を返せるようにする。 */
  private async runSessionTurnOnce(
    input: RunSessionTurnInput,
    prompt: ProviderPromptComposition,
    onProgress?: RunSessionTurnProgressHandler,
    onSendInvoked?: () => void,
  ): Promise<RunSessionTurnResult> {
    const messageAttachments = buildCopilotMessageAttachments(
      input.attachments,
    );
    const redactor = createProviderAgentRuntimeBindingRedactor(
      input.agentRuntimeBinding,
    );
    const workspacePath = resolveRunWorkspacePath(input);

    const cliPath = resolveCopilotCliPath();
    const { snapshot: beforeSnapshot, stats: beforeSnapshotStats } =
      WORKSPACE_DIFF_CAPTURE_ENABLED
        ? await captureWorkspaceSnapshot([
            workspacePath,
            ...normalizeAllowedAdditionalDirectories(
              workspacePath,
              input.session.allowedAdditionalDirectories,
            ),
          ])
        : createDisabledWorkspaceSnapshotCapture();
    let session: CopilotSession;
    let selection: ResolvedModelSelection;
    let client: CopilotClient;
    let clientKey: string;
    try {
      ({ session, selection, client, clientKey } = await this.getSession(
        input,
        prompt,
      ));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logCopilotRuntime("session bootstrap failed", {
        cliPath,
        provider: input.providerCatalog.id,
        model: input.executionOptions.model,
        workspacePath,
        threadId: input.session.threadId,
        message: redactor.sanitizeText(message),
      });
      throw new ProviderTurnError(
        redactor.sanitizeText(message),
        {
          threadId: input.session.threadId || null,
          assistantText: "",
          providerMetadata: [
            {
              provider: "copilot",
              kind: "bootstrap_failure",
              summary: redactor.sanitizeText(message),
              payload: redactor.sanitizeText(
                buildCopilotBootstrapDebugItems(
                  input,
                  cliPath,
                  "session-bootstrap",
                  message,
                ),
              ),
            },
          ],
          usage: null,
          providerQuotaTelemetry: null,
        },
        Boolean(input.signal?.aborted) || isCanceledProviderMessage(message),
      );
    }
    const streamState = createCopilotTurnStreamState(redactor);
    let observingTurn = true;
    let progressFailure: unknown;
    let interactionFailure: unknown;
    const interestHandles: string[] = [];
    const interactionTasks: Promise<void>[] = [];
    /** 購読の準備後に取消処理へ接続する。差し替え前に起きた進捗失敗は準備後に処理する。 */
    let stopForProgressFailure = () => {};
    const progressDelivery = new ProviderProgressDelivery(
      onProgress,
      (error) => {
        progressFailure ??= error;
        stopForProgressFailure();
      },
    );
    /** 進捗の受け手があり失敗していなければ、最新の状態を順序付きの配信へ渡す。 */
    const scheduleLiveState = () => {
      if (!onProgress || progressFailure) return Promise.resolve();
      return emitLiveState(
        (state, changes) => progressDelivery.deliver(state, changes),
        input.session.id,
        session.sessionId,
        streamState.liveSteps,
        streamState.backgroundTasks,
        streamState.assistantText,
        streamState.reasoningText,
        streamState.usage,
        streamState.streamErrorMessage,
        redactor,
      );
    };

    await emitLiveState(
      onProgress,
      input.session.id,
      session.sessionId,
      streamState.liveSteps,
      streamState.backgroundTasks,
      streamState.assistantText,
      streamState.reasoningText,
      streamState.usage,
      streamState.streamErrorMessage,
      redactor,
    );

    const unsubscribe = session.on((event) => {
      if (!observingTurn || progressFailure) {
        return;
      }
      applyCopilotTurnEvent({
        event,
        state: streamState,
        providerId: input.providerCatalog.id,
        sessionId: input.session.id,
        workspacePath,
        onProviderQuotaTelemetry: input.onProviderQuotaTelemetry,
        onSessionContextTelemetry: input.onSessionContextTelemetry,
      });
      if (
        event.type === "elicitation.requested" ||
        event.type === "user_input.requested"
      ) {
        const request =
          event.type === "user_input.requested"
            ? buildLiveElicitationRequestFromCopilotUserInput(
                input.providerCatalog.id,
                event,
              )
            : buildElicitationRequestProjection(
                input.providerCatalog.id,
                event,
              );
        if (!request) {
          this.writeLog({
            level: "warn",
            kind: "provider.unsupported-interaction",
            message:
              "Unsupported Copilot elicitation schema; declining the entire request.",
          });
        }
        const redactedRequest = request
          ? {
              ...redactor.sanitize(request),
              requestId: request.requestId,
              textPosition: redactor.sanitizeText(streamState.assistantText)
                .length,
            }
          : null;
        interactionTasks.push(
          scheduleLiveState()
            .then(() =>
              observingTurn && redactedRequest && input.onElicitationRequest
                ? input.onElicitationRequest(redactedRequest, input.signal)
                : ({
                    action: request ? "cancel" : "decline",
                  } as LiveElicitationResponse),
            )
            .then(async (response) => {
              if (!observingTurn || cancellationCleanup) return;
              const answer =
                response.action === "accept" ? response.content?.answer : "";
              const result =
                event.type === "user_input.requested"
                  ? await session.rpc.ui.handlePendingUserInput({
                      requestId: event.data.requestId,
                      response: {
                        answer: typeof answer === "string" ? answer : "",
                        wasFreeform: !event.data.choices?.includes(
                          typeof answer === "string" ? answer : "",
                        ),
                      },
                    })
                  : await session.rpc.ui.handlePendingElicitation({
                      requestId: event.data.requestId,
                      result: response,
                    });
              if (!result.success)
                throw new Error("Copilot input request is no longer pending.");
              if (
                event.type === "user_input.requested" &&
                response.action === "accept"
              )
                input.onElicitationDelivered?.(event.data.requestId);
            })
            .catch((error: unknown) => {
              logCopilotRuntime("elicitation handling failed", {
                provider: input.providerCatalog.id,
                model: input.executionOptions.model,
                workspacePath,
                threadId: session.sessionId,
                requestId: event.data.requestId,
                message: redactor.sanitizeText(
                  error instanceof Error ? error.message : String(error),
                ),
              });
              if (observingTurn && !cancellationCleanup) {
                interactionFailure ??= error;
                handleAbort();
              }
            }),
        );
      }
      void scheduleLiveState().catch(() => undefined);
    });

    const completion = waitForCopilotSessionCompletion(session);
    const send = Promise.resolve().then(async () => {
      for (const eventType of [
        "user_input.requested",
        "elicitation.requested",
      ]) {
        const { handle } = await session.rpc.eventLog.registerInterest({
          eventType,
        });
        interestHandles.push(handle);
      }
      if (!observingTurn || input.signal?.aborted) return;
      if (input.executionOptions.model === "auto")
        await applyCopilotAutoSpeedPreference(session, input);
      if (!observingTurn || input.signal?.aborted) return;
      // 確認応答が拒否されたり失われたりしても、SDK が入力を実行しなかったとは断定できない。
      onSendInvoked?.();
      return session.send({
        prompt: prompt.inputBodyText,
        ...(messageAttachments.length > 0
          ? { attachments: messageAttachments }
          : {}),
      });
    });
    const execution = Promise.all([send, completion.wait]).then(
      async ([requestMessageId]) => {
        await Promise.all(interactionTasks);
        await progressDelivery.drain();
        if (typeof requestMessageId === "string")
          streamState.outputProjection.completeRequest(requestMessageId);
      },
    );
    let cancellationCleanup: Promise<never> | undefined;
    let cancellationFailures: string[] = [];
    let rejectCancellation!: (error: unknown) => void;
    const cancellation = new Promise<never>((_resolve, reject) => {
      rejectCancellation = reject;
    });
    /** 取消を一度だけ開始し、元の接続を直ちに登録から外して停止完了までの処理を保持する。 */
    const handleAbort = () => {
      if (cancellationCleanup || !observingTurn) {
        return;
      }
      // ランタイムがキャンセル確定に伴う無効化を行う前に、同期的に切り離す。
      const processLifetime = captureCopilotProcessLifetime(client);
      this.detachCanceledTurn(input.session.id, session, client, clientKey);
      const abort = Promise.resolve().then(() => session.abort());
      const requestsSettled = Promise.allSettled([send, abort]);
      cancellationCleanup = (async () => {
        const failures = await this.stopCanceledTurn(
          session,
          client,
          requestsSettled,
          completion.idle,
          redactor,
          processLifetime,
        );
        cancellationFailures = failures;
        if (failures.length > 0) {
          this.writeLog({
            level: "warn",
            kind: "provider.cancel-cleanup",
            message: failures.join("; "),
            data: null,
          });
        }
        throw new Error(["Abort requested", ...failures].join("; "));
      })();
      void cancellationCleanup.catch(rejectCancellation);
    };
    stopForProgressFailure = handleAbort;
    if (progressFailure) handleAbort();
    input.signal?.addEventListener("abort", handleAbort, { once: true });
    if (input.signal?.aborted) handleAbort();

    try {
      try {
        await Promise.race([execution, cancellation]);
      } finally {
        if (cancellationCleanup) {
          await cancellationCleanup;
        }
      }
      observingTurn = false;
      completion.dispose();
      if (progressFailure) throw progressFailure;
      if (interactionFailure) throw interactionFailure;

      if (streamState.streamErrorMessage) {
        const partialResult = await this.buildTurnResult(
          input.agentRuntimeBinding,
          session.sessionId,
          streamState.assistantText,
          streamState.lastNonEmptyAssistantMessageText,
          streamState.operationSteps,
          streamState.usage,
          streamState.providerMetadata,
          workspacePath,
          input.session,
          input.executionOptions,
          input.providerCatalog,
          selection,
          beforeSnapshot,
          beforeSnapshotStats,
          null,
          streamState.outputProjection,
        );
        throw new ProviderTurnError(
          redactor.sanitizeText(streamState.streamErrorMessage),
          partialResult,
          Boolean(input.signal?.aborted) ||
            isCanceledProviderMessage(streamState.streamErrorMessage),
        );
      }

      return this.buildTurnResult(
        input.agentRuntimeBinding,
        session.sessionId,
        streamState.assistantText,
        streamState.lastNonEmptyAssistantMessageText,
        streamState.operationSteps,
        streamState.usage,
        streamState.providerMetadata,
        workspacePath,
        input.session,
        input.executionOptions,
        input.providerCatalog,
        selection,
        beforeSnapshot,
        beforeSnapshotStats,
        null,
        streamState.outputProjection,
      );
    } catch (error) {
      observingTurn = false;
      completion.dispose();
      if (error instanceof ProviderTurnError) {
        throw error;
      }

      const failure = progressFailure ?? interactionFailure ?? error;
      const message =
        failure instanceof Error ? failure.message : String(failure);
      const partialResult = await this.buildTurnResult(
        input.agentRuntimeBinding,
        session.sessionId,
        streamState.assistantText,
        streamState.lastNonEmptyAssistantMessageText,
        streamState.operationSteps,
        streamState.usage,
        streamState.providerMetadata,
        workspacePath,
        input.session,
        input.executionOptions,
        input.providerCatalog,
        selection,
        beforeSnapshot,
        beforeSnapshotStats,
        null,
        streamState.outputProjection,
      );
      if (cancellationFailures.length > 0) {
        partialResult.providerMetadata = [
          ...(partialResult.providerMetadata ?? []),
          {
            provider: input.providerCatalog.id,
            kind: "cancellation_cleanup",
            source: "CopilotAdapter",
            summary:
              "Copilot cancellation cleanup encountered incomplete or failed stop requests",
            payload: { failures: cancellationFailures },
          },
        ];
      }
      logCopilotRuntime("turn execution failed", {
        cliPath,
        provider: input.providerCatalog.id,
        model: input.executionOptions.model,
        workspacePath,
        threadId: session.sessionId,
        message: redactor.sanitizeText(message),
      });
      throw new ProviderTurnError(
        redactor.sanitizeText(message),
        partialResult,
        !progressFailure &&
          !interactionFailure &&
          (Boolean(input.signal?.aborted) ||
            isCanceledProviderMessage(message)),
      );
    } finally {
      observingTurn = false;
      completion.dispose();
      unsubscribe();
      input.signal?.removeEventListener("abort", handleAbort);
      if (!cancellationCleanup) {
        for (const handle of interestHandles) {
          await session.rpc.eventLog
            .releaseInterest({ handle })
            .catch((error: unknown) => {
              this.writeLog({
                level: "warn",
                kind: "provider.interaction-interest-release-failed",
                message: redactor.sanitizeText(
                  error instanceof Error ? error.message : String(error),
                ),
              });
            });
        }
      }
    }
  }

  /** 回復可能な接続失敗は送信呼び出し前に限り一度やり直す。送信後は結果が不明でも自動再送しない。 */
  async runSessionTurn(
    input: RunSessionTurnInput,
    onProgress?: RunSessionTurnProgressHandler,
  ): Promise<RunSessionTurnResult> {
    const prompt = this.composePrompt(input);
    const redactor = createProviderAgentRuntimeBindingRedactor(
      input.agentRuntimeBinding,
    );
    let sendInvoked = false;

    try {
      return await this.runSessionTurnOnce(input, prompt, onProgress, () => {
        sendInvoked = true;
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        sendInvoked ||
        input.signal?.aborted ||
        (error instanceof ProviderTurnError && error.canceled) ||
        (!isRecoverableCopilotConnectionErrorMessage(message) &&
          !isRecoverableCopilotMissingSessionErrorMessage(message))
      ) {
        throw error;
      }

      logCopilotRuntime("retrying connection preparation before send", {
        provider: input.providerCatalog.id,
        model: input.executionOptions.model,
        workspacePath: resolveRunWorkspacePath(input),
        threadId: input.session.threadId,
        message: redactor.sanitizeText(message),
      });
      await this.resetRecoverableConnection(input);
      return this.runSessionTurnOnce(input, prompt, onProgress);
    }
  }

  /** 照会用クライアントを起動し、SDK のアカウント利用枠を取得時刻付きの共通形式に投影する。 */
  private async fetchProviderQuotaTelemetry(
    providerId: string,
    appSettings: RunSessionTurnInput["appSettings"],
  ): Promise<ProviderQuotaTelemetry | null> {
    const client = this.getOrCreateClientByAppSettings(providerId, appSettings);
    await client.start();
    const quota = await client.rpc.account.getQuota({});
    return buildProviderQuotaTelemetryProjection(
      providerId,
      quota.quotaSnapshots,
      new Date().toISOString(),
    );
  }
}
