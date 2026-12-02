import type { ApprovalMode } from "../settings/approval-mode.js";
import type { CodexSandboxMode } from "../settings/codex-sandbox-mode.js";
import type { CodexReviewer } from "../settings/codex-reviewer.js";
import type { CodexSpeed } from "../settings/codex-speed.js";
import type { ModelReasoningEffort } from "../settings/model-catalog.js";

/** 通常子の作成に指定する受付ID、担当、実行先と作業領域。権限値は入力しない。 */
export type CreateChildSessionRequest = {
  requestId: string;
  role: "task-coordinator" | "executor";
  provider: string;
  model: string;
  reasoningEffort: ModelReasoningEffort;
  codexSpeed?: CodexSpeed;
  workspacePath: string;
  title?: string;
  description?: string;
};

/** 受付済みのライフサイクル入力。永続化前に解決した権限を含む。 */
export type ResolvedChildSessionCreation = CreateChildSessionRequest & {
  approvalMode: ApprovalMode;
  codexSandboxMode?: CodexSandboxMode;
  providerSandboxMode?: CodexSandboxMode;
  codexReviewer?: CodexReviewer;
  withMateReviewerExplicit?: true;
};
