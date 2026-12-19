import { z } from "zod";
import { formatWithMateMarkdownLink } from "../window/withmate-open-link.js";
import {
  localPrAgentData,
  localPrAgentInput,
  type LocalPrAgentOperation,
} from "./local-pr-contract.js";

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
  "pr_repository_conditions_list",
  "pr_conditions_list",
  "pr_ci_status",
  "pr_ci_log",
] as const satisfies readonly LocalPrAgentOperation[];

/** Agent 共通の手順。認証、対象解決、PR 本文と差分確認の方針を説明する。 */
export const LOCAL_PR_AGENT_WORKFLOW =
  'Use the existing WithMate authentication for Local PRs. pr_list defaults to all repositories and accepts an optional repositoryId filter. Existing PR operations resolve the saved repository by PR ID. Use repositoryPath in pr_branches and pr_create to select a local Git repository, including from a non-Git Workspace. Keep PR descriptions as a summary and evidence of the full diff from the target merge base to the latest submitted head; use pr_comment instead of replacing the description with per-version deltas or review-response notes. Review and accept PRs using pr_diff with mode:"full", treating "previous" only as a supplement to trace changes since the prior version. Submission alone does not notify the user. When ready for the user to review, call pr_request_approval for the latest version. Only the WithMate GUI user can allow host CI or approve or revoke approval. CI runs a submitted version with the user\'s OS permissions; it is not the provider shell. Use normal Session send for discussion outside the PR. Wait for GUI approval before merging through the Local PR. Do not substitute direct Git merge.';

const markdownLinkExample = formatWithMateMarkdownLink("Review Changes", {
  kind: "local-pr",
  prId: "2fe8c774-7651-4f31-9bb7-f3db8bd0e65e",
});

/** CLI のヘルプ・スキーマと MCP のツール一覧は、同じ公開操作を記述する。 */
export const LOCAL_PR_AGENT_DESCRIPTIONS = {
  pr_repository_conditions_list:
    "List the common conditions of a registered repository by repositoryId. Search with query (condition text or tag), or filter by all supplied tags, case-insensitively.",
  pr_repository_condition_update:
    'Manage common conditions by repositoryId. change.action:"put" adds a condition with text and optional tags. To replace it with "put" or remove it with "remove", supply id and expectedText from the condition you reviewed. CONDITION_CHANGED means reread it before retrying. Existing PRs and version history are not changed.',
  pr_conditions_list:
    "Read both PR-specific and copied repository conditions by prId and exact version, with their origins and judgments (null means unjudged). Use query or tags to search or filter.",
  pr_condition_update:
    'Change conditions on the exact latest version of an open PR. change.action:"put" adds a PR-specific condition. Use "include" with repositoryConditionId and expectedText to explicitly copy a reviewed common condition. Replacing with "put", removing with "remove", and judging with "judge" require id and expectedText from the condition you reviewed; reread it on CONDITION_CHANGED. Editing text clears its judgment; editing only tags does not. A judgment requires evidence for OK or NG, and reason for OutOfScope. The authenticated caller is recorded as judge. Submission inherits conditions, not judgments; there is no approval or merge gate.',
  pr_list:
    "Page through Local PRs from all repositories, or filter by repositoryId, saved state (open, closed, merged), or both before paging. Open entries include approvalRequest and the current Git review state, which is separate from the saved state filter. Reading does not send notifications.",
  pr_branches:
    "List branches and HEAD from an explicit absolute local repositoryPath. Omit it to use the Session worktree. The repositoryId is null when the repository has not been registered; this read does not register it.",
  pr_get: `Read a PR by ID, including its fixed repositoryId, current repositoryPath, submitted versions, published comments, approvalRequest and current review state. The effective approvalTarget may follow an advancing target without creating a new submission. review.approved indicates effective GUI approval regardless of approvalRequest. Set includeMergeAvailability: true to also observe the target checkout for an open PR. mergeAvailability.state is a read-only snapshot, not approval or a mergeability guarantee; check review separately for commit comparison, approval and parent PR status. Paste the full markdownLink (for example, ${markdownLinkExample}) into Markdown in WithMate so a user can click it to view the latest PR submission without requesting approval.`,
  pr_create:
    "Create a local PR from an exact committed head against a local target branch. Write description as a summary and evidence of the full diff from the target merge base to the submitted head. Pass its absolute repositoryPath to select a repo independently of the Session worktree. Set notifyOnCiCompletion to receive a short CI result as a new Turn in the creating Session (default: false).",
  pr_submit:
    'Submit a new version of an open PR from an exact committed head at its expectedVersion. Pass any existing local branch ref (refs/heads/...) as targetBranch to retarget the same PR (when pr_get reports review.state "parent-merged", review.parent.targetBranch is the merged parent\'s target); keep the latest submitted headCommit to retarget without advancing the head, and pass expectedTargetCommit to guard against target movement. Review the new version via pr_diff mode:"full"; merging it requires a new GUI approval. Set description to replace the PR description with a summary and evidence of the full diff from the target merge base to the latest submitted head—use pr_comment for per-version deltas or review-response notes instead—or omit it to keep the existing description.',
  pr_request_approval:
    "After technical acceptance, request user approval for the latest submitted version of an open PR. Pass expectedTargetCommit to reject movement from the target you reviewed. Only an explicit request can notify the user, subject to their settings, at most once for each submitted head and current target commit pair. This does not grant approval or change Git, CI permissions, or merge requirements.",
  pr_set_review_contact:
    "Set the single Session that receives future actionable review notices for a saved PR. Only the Crew of the PR's creating Session (or the first Session submitter for a GUI-created PR) may set or clear it. Set contact to a current normal Session in that Crew, or null to restore default delivery. Read the override as reviewContact in pr_get. This does not replay notices or grant PR, approval, merge, or CI permissions.",
  pr_update_description:
    "Replace the description of an open PR at its expectedVersion without changing the submitted commits or approval. Keep it as a summary and evidence of the full diff from the target merge base to the latest submitted head; use pr_comment for per-version deltas or review-response notes instead.",
  pr_close: "Close an open PR at its expected version without merging it.",
  pr_reopen:
    "Reopen a closed, unmerged PR at its expected latest version. Keep its ID, submissions, and comments, without restoring an approval or requesting approval.",
  pr_diff:
    'Read a version\'s fixed diff by PR ID and version. Use mode:"full" (target merge base to head) as the primary basis for review and acceptance, and mode:"previous" only as a supplement to trace changes since the prior version. The result identifies the repository. Specify a path to read that file\'s patch.',
  pr_comment:
    "Publish a comment or reply on an exact submitted version. Omit the anchor for the whole PR, use null line values for a whole file, or use positive line numbers. replyTo identifies the PR thread. An optional UUID requestId returns the same saved comment for the same request and author; reusing it for another comment is rejected. Without a key each call posts a new comment.",
  pr_merge:
    "Merge the saved Pull Request by prId and its expected version. WithMate rechecks the effective commits and requires GUI approval of those exact commits. Pass expectedTargetCommit to reject a change from the target you reviewed.",
  pr_ci_status:
    "Read the submitted version's CI definition, whether the user allowed that exact definition, and its run history (newest first, 20 per page). With runId, selectedRun returns that run independently of the page, or null if it does not belong to this PR version or does not exist. A valid definition with allowed:false is waiting for the user to allow it in the Local PR window.",
  pr_ci_run:
    "Start a new host CI run only if the user allowed the submitted version's exact CI definition. CI_NOT_ALLOWED means wait for that user action in the Local PR window; do not automatically retry. Returns the accepted run without waiting for completion. Running again creates a new run.\n\nMinimal .withmate/ci.yml at the submitted head:\ncommands:\n  - npm test",
  pr_ci_cancel:
    "Request a stop by PR ID, submitted version, and run ID. Stopping is not a confirmed stop.",
  pr_ci_log:
    "Read a bounded UTF-8 log range by PR ID, version, and run ID. Specify a byte offset to read forward; continue at nextOffset while hasMore is true. Use beforeOffset:null for the tail or beforeOffset:<byte offset> for the range ending before that position. beforeOffset takes precedence over offset. For earlier pages, pass the returned startOffset as beforeOffset until it is 0. hasMore only indicates later bytes.",
} satisfies Record<LocalPrAgentOperation, string>;
