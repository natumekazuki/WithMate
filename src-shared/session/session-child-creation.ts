import type { ApprovalMode } from "../settings/approval-mode.js";
import type { CodexSandboxMode } from "../settings/codex-sandbox-mode.js";
import type { CodexReviewer } from "../settings/codex-reviewer.js";
import type { CodexSpeed } from "../settings/codex-speed.js";
import type { ModelReasoningEffort } from "../settings/model-catalog.js";

/** 通常子の作成に指定する受付ID、担当、実行設定と作業領域。 */
export type CreateChildSessionRequest = {
  requestId: string;
  role: "task-coordinator" | "executor";
  provider: string;
  model: string;
  reasoningEffort: ModelReasoningEffort;
  codexSpeed?: CodexSpeed;
  approvalMode: ApprovalMode;
  codexSandboxMode?: CodexSandboxMode;
  codexReviewer?: CodexReviewer;
  workspacePath: string;
  title?: string;
  description?: string;
};

/** 復旧時に読み取る受付済みのライフサイクル入力。 */
export type ResolvedChildSessionCreation = CreateChildSessionRequest & {
  providerSandboxMode?: CodexSandboxMode;
  withMateReviewerExplicit?: true;
};
