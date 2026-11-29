import { z } from "zod";
import {
  localPrAgentData,
  localPrAgentInput,
  type LocalPrAgentOperation,
} from "./local-pr-contract.js";

/** 対象の Git repo を認可に使わない共通 PR 操作。 */
export type GlobalLocalPrOperation =
  | "pr_list"
  | "pr_branches"
  | "pr_create"
  | "pr_get"
  | "pr_diff"
  | "pr_ci_validate"
  | "pr_ci_list"
  | "pr_ci_log";

/** Checks で提出済みの情報を読むだけの操作。 */
export function isLocalPrCiRead(
  operation: string,
): operation is "pr_ci_validate" | "pr_ci_list" | "pr_ci_log" {
  return (
    operation === "pr_ci_validate" ||
    operation === "pr_ci_list" ||
    operation === "pr_ci_log"
  );
}

/** 既存の認証・来歴を維持したまま、Session repo を要求しない操作を識別する。 */
export function isGlobalLocalPrOperation(
  operation: string,
): operation is GlobalLocalPrOperation {
  return (
    operation === "pr_list" ||
    operation === "pr_branches" ||
    operation === "pr_create" ||
    operation === "pr_get" ||
    operation === "pr_diff" ||
    isLocalPrCiRead(operation)
  );
}

/** Agent 操作だけを認識する。継承されたキーや GUI 操作は対象外。 */
export function isLocalPrAgentOperation(
  operation: string,
): operation is LocalPrAgentOperation {
  return Object.hasOwn(localPrAgentInput, operation);
}

/** Session MCP と CLI で、PR 操作の成功レスポンスの外枠とデータ構造を共有する。 */
export const localPrAgentSuccessSchemas = Object.fromEntries(
  Object.entries(localPrAgentData).map(([operation, data]) => [
    operation,
    z.strictObject({ ok: z.literal(true), data }),
  ]),
) as {
  [K in LocalPrAgentOperation]: z.ZodObject<{
    ok: z.ZodLiteral<true>;
    data: (typeof localPrAgentData)[K];
  }>;
};

/** 読み取り操作の分類は、通信上の操作効果の報告と MCP ツールのアノテーションに使う。 */
export const LOCAL_PR_AGENT_READS = [
  "pr_list",
  "pr_branches",
  "pr_get",
  "pr_diff",
  "pr_ci_validate",
  "pr_ci_list",
  "pr_ci_log",
] as const satisfies readonly LocalPrAgentOperation[];

/** CI は Provider のコマンド実行境界の外側にある WithMate 側で実行する。 */
export const LOCAL_PR_CI_EXECUTION_NOTICE =
  "Local PR CI commands run with the WithMate application's OS permissions, not in the Provider sandbox.";

/** Agent 共通の手順。紐付け先のリポジトリでのマージにだけ適用する。 */
export const LOCAL_PR_AGENT_WORKFLOW =
  "Use the existing WithMate authentication for Local PRs. pr_list defaults to all repositories and accepts an optional repositoryId filter. pr_get and pr_diff use the PR ID. Use repositoryPath in pr_branches and pr_create to select a local Git repository, including from a non-Git Workspace. A repository is a Git input or search filter, not a permission for creation or reading. Checks definitions, runs, and logs are read-only by PR ID and version across repositories. Session delivery, CI execution, and approval/merge retain their separate permissions. To merge work from a WithMate Session, submit a WithMate local PR, wait for GUI approval, and merge through that PR. Do not substitute direct Git merge.";

/** CLI のヘルプ・スキーマと MCP のツール一覧は、同じ公開操作を記述する。 */
export const LOCAL_PR_AGENT_DESCRIPTIONS = {
  pr_list:
    "Page through Local PRs from all repositories, or filter by the exact repositoryId returned on each result.",
  pr_branches:
    "List branches and HEAD from an explicit absolute local repositoryPath. Omit it to use the Session worktree, when Git is available there.",
  pr_get:
    "Read a PR by ID, including its repositoryId, submitted versions, published comments and recorded GUI approval.",
  pr_create:
    "Create a local PR from an exact committed head against a local target branch. Pass its absolute repositoryPath to select a repo independently of the Session worktree.",
  pr_submit:
    "Submit a new version of a PR from an exact committed head. Compare and review the new version separately.",
  pr_close: "Close an open PR at its expected version without merging it.",
  pr_diff:
    "Read the fixed full or previous-version diff by PR ID and version. The result identifies the repository. Specify a path to read that file's patch.",
  pr_comment:
    'Publish a comment or reply on an exact submitted version. Omit the anchor for the whole PR, use null line values for a whole file, or use positive line numbers. replyTo only identifies the PR thread. An omitted recipient or {kind:"user"} stays in the PR. An explicit {kind:"session",target,model?,reasoningEffort?} uses normal direct parent-child Session delivery within the PR repository. Include a UUID requestId with an explicit recipient and reuse the same request on retry. Parent-to-child delivery requires model and reasoningEffort.',
  pr_merge:
    "Merge the exact version and commit pair only if it has a current user approval recorded in the WithMate GUI.",
  pr_ci_validate:
    "Read and validate .withmate/ci.yml by PR ID and submitted version across repositories, without running commands.",
  pr_ci_list:
    "List saved CI runs by PR ID and exact submitted version across repositories.",
  pr_ci_start: `Start CI using .withmate/ci.yml from the submitted head. ${LOCAL_PR_CI_EXECUTION_NOTICE}`,
  pr_ci_cancel: "Cancel an active CI run for the specified PR and version.",
  pr_ci_rerun: `Run CI again for the specified run's submitted version. ${LOCAL_PR_CI_EXECUTION_NOTICE}`,
  pr_ci_log:
    "Read a page of saved log output by PR ID, run ID, and submitted version across repositories.",
} satisfies Record<LocalPrAgentOperation, string>;
