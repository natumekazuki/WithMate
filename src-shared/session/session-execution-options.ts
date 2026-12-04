import {
  APPROVAL_MODE_VALUES,
  type ApprovalMode,
} from "../settings/approval-mode.js";
import {
  getApprovalOptionsForProvider,
  getApprovalReviewerOptionsForProvider,
  getSandboxOptionsForProvider,
  validateProviderSandboxMode,
} from "../settings/provider-runtime-options.js";
import {
  CODEX_REVIEWER_VALUES,
  type CodexReviewer,
} from "../settings/codex-reviewer.js";
import {
  supportsWithMateAutoReview,
  type WithMateAutoReviewSettings,
} from "../settings/withmate-auto-review.js";
import {
  CODEX_SANDBOX_MODE_VALUES,
  type CodexSandboxMode,
} from "../settings/codex-sandbox-mode.js";
import {
  CODEX_SPEED_VALUES,
  type CodexSpeed,
} from "../settings/codex-speed.js";
import {
  isModelReasoningEffort,
  type ModelCatalogProvider,
  type ModelReasoningEffort,
} from "../settings/model-catalog.js";
import type { Session } from "./session-state.js";

/** Turn開始時に使用するモデル・推論と、承認からCustom Agentまでの確定済み設定。 */
export type SessionExecutionOptions = Readonly<{
  model: string;
  reasoningEffort: ModelReasoningEffort;
  approvalMode: ApprovalMode;
  codexSandboxMode: CodexSandboxMode;
  providerSandboxMode?: CodexSandboxMode;
  codexSpeed: CodexSpeed;
  codexReviewer: CodexReviewer;
  withMateReviewerExplicit?: true;
  customAgentName: string;
}>;

/** 保存済みの選択を変更せず、Composer の表示と Turn 開始時に使う権限を固定する。 */
export function applyTurnPermissionOverride(
  options: SessionExecutionOptions,
  provider: string,
  enabled: boolean,
): SessionExecutionOptions {
  if (!enabled) return options;
  return {
    ...options,
    approvalMode: "never",
    ...(getSandboxOptionsForProvider(provider).length === 0
      ? {}
      : provider === "codex"
        ? { codexSandboxMode: "danger-full-access" }
        : { providerSandboxMode: "danger-full-access" }),
  };
}

/** Turn の承認を WithMate の審査に回すかを、アダプターと承認仲介で同じように判定する。 */
export function usesWithMateAutoReview(
  providerId: string,
  options: SessionExecutionOptions,
  selection: WithMateAutoReviewSettings | null,
): boolean {
  return (
    options.approvalMode === "on-request" &&
    supportsWithMateAutoReview(providerId) &&
    (options.withMateReviewerExplicit
      ? options.codexReviewer === "auto-review"
      : selection !== null)
  );
}

/** メッセージごとに公開指定できる項目。保存済みの権限は宛先側から取得する。 */
export type SessionMessageExecutionOptions = Partial<
  Pick<SessionExecutionOptions, "model" | "reasoningEffort" | "codexSpeed">
>;

/** 保存済みSessionから実行に必要な値だけを取り出し、受付後の書き換えを防ぐ。 */
export function captureSessionExecutionOptions(
  source: Pick<Session, keyof SessionExecutionOptions>,
): SessionExecutionOptions {
  return Object.freeze({
    model: source.model,
    reasoningEffort: source.reasoningEffort,
    approvalMode: source.approvalMode,
    codexSandboxMode: source.codexSandboxMode,
    ...(source.providerSandboxMode
      ? { providerSandboxMode: source.providerSandboxMode }
      : {}),
    codexSpeed: source.codexSpeed,
    codexReviewer: source.codexReviewer,
    ...(source.withMateReviewerExplicit
      ? { withMateReviewerExplicit: true }
      : {}),
    customAgentName: source.customAgentName,
  });
}

/** 実行設定の型とProviderごとの承認・判断役の組み合わせを検証し、確定した値を凍結する。 */
export function validateSessionExecutionOptions(
  value: unknown,
  providerCatalog: Pick<ModelCatalogProvider, "id">,
): SessionExecutionOptions {
  if (!value || typeof value !== "object") {
    throw new Error("Turn execution options are required.");
  }
  const candidate = value as Partial<SessionExecutionOptions>;
  if (typeof candidate.model !== "string" || !candidate.model.trim()) {
    throw new Error("The selected model is invalid.");
  }
  if (!isModelReasoningEffort(candidate.reasoningEffort)) {
    throw new Error("The selected reasoning effort is invalid.");
  }
  if (!APPROVAL_MODE_VALUES.includes(candidate.approvalMode as ApprovalMode)) {
    throw new Error("The selected approval mode is invalid.");
  }
  if (
    !getApprovalOptionsForProvider(providerCatalog.id).some(
      (option) => option.value === candidate.approvalMode,
    )
  ) {
    throw new Error(
      "The selected approval mode is not supported by this provider.",
    );
  }
  if (
    !CODEX_SANDBOX_MODE_VALUES.includes(
      candidate.codexSandboxMode as CodexSandboxMode,
    )
  ) {
    throw new Error("The selected sandbox mode is invalid.");
  }
  const providerSandboxMode = validateProviderSandboxMode(
    providerCatalog.id,
    candidate.providerSandboxMode,
  );
  if (!CODEX_SPEED_VALUES.includes(candidate.codexSpeed as CodexSpeed)) {
    throw new Error("The selected speed is invalid.");
  }
  if (candidate.codexSpeed === "ultrafast" && providerCatalog.id !== "codex") {
    throw new Error("UltraFast is not available for the selected provider.");
  }
  if (
    !CODEX_REVIEWER_VALUES.includes(candidate.codexReviewer as CodexReviewer)
  ) {
    throw new Error("The selected reviewer is invalid.");
  }
  if (
    candidate.withMateReviewerExplicit !== undefined &&
    (candidate.withMateReviewerExplicit !== true ||
      !supportsWithMateAutoReview(providerCatalog.id))
  ) {
    throw new Error(
      "The explicit WithMate reviewer setting is invalid for this provider.",
    );
  }
  if (
    getApprovalReviewerOptionsForProvider(
      providerCatalog.id,
      candidate.approvalMode as ApprovalMode,
    ).some(
      (option) => option.value === candidate.codexReviewer && option.disabled,
    )
  ) {
    throw new Error(
      "The selected reviewer is not supported with this approval mode.",
    );
  }
  if (typeof candidate.customAgentName !== "string") {
    throw new Error("The selected custom agent is invalid.");
  }
  return Object.freeze({
    model: candidate.model,
    reasoningEffort: candidate.reasoningEffort,
    approvalMode: candidate.approvalMode as ApprovalMode,
    codexSandboxMode: candidate.codexSandboxMode as CodexSandboxMode,
    ...(providerSandboxMode ? { providerSandboxMode } : {}),
    codexSpeed: candidate.codexSpeed as CodexSpeed,
    codexReviewer: candidate.codexReviewer as CodexReviewer,
    ...(candidate.withMateReviewerExplicit
      ? { withMateReviewerExplicit: true }
      : {}),
    customAgentName: candidate.customAgentName,
  });
}
