import { z } from "zod";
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

/** 提出版の確認から承認、統合までの共通手順。 */
export const LOCAL_PR_AGENT_WORKFLOW =
  'Local PR: describe the full diff (merge base to latest submitted head) with evidence; use pr_comment for deltas/replies. Review via pr_diff mode:"full"; "previous" is supplementary. Submission does not notify; after acceptance call pr_request_approval. Only GUI users authorize host CI or grant/revoke approval. Merge only via pr_merge, never direct Git.';

/** CLI のヘルプ・スキーマと MCP のツール一覧は、同じ公開操作を記述する。 */
export const LOCAL_PR_AGENT_DESCRIPTIONS = {
  pr_repository_conditions_list:
    "Search common conditions by text/tag or require all tags (case-insensitive).",
  pr_repository_condition_update:
    "Edit repository defaults, not existing PRs. put adds; replace/remove need id and expectedText. Reread on CONDITION_CHANGED.",
  pr_conditions_list:
    "List version conditions, origins and judgments (null if unjudged). Filter by query or tags.",
  pr_condition_update:
    "Latest open version: put adds, include copies by repositoryConditionId + expectedText. Replace/remove/judge require id + expectedText; reread on CONDITION_CHANGED. Text edits reset judgment; tag edits don't. Judge as yourself with evidence (OK/NG) or reason (OutOfScope). Submissions inherit conditions, not judgments; neither gates merge.",
  pr_list:
    "Page all repos or filter by repositoryId and saved state, distinct from live Git review and approvalRequest.",
  pr_branches:
    "List HEAD and branches at absolute repositoryPath (default: Session worktree). No registration; unregistered ID is null.",
  pr_get:
    "Read versions, comments and review. approvalTarget can advance; check review.approved, not approvalRequest. includeMergeAvailability adds a checkout snapshot, not a guarantee. Paste the full markdownLink from pr_get into Markdown in WithMate so a user can click it to view the latest PR submission without requesting approval.",
  pr_create:
    "Create from committed head and refs/heads/... branches. Optional absolute repositoryPath overrides Session worktree. Describe full diff from merge base to submitted head. notifyOnCiCompletion opts into a new Turn.",
  pr_submit:
    'Submit committed head at expectedVersion. Retarget via targetBranch (refs/heads/...; use review.parent.targetBranch after parent-merged); reuse headCommit for retarget only. Guard with expectedTargetCommit. Review via pr_diff mode:"full"; merge needs new GUI approval. Describe full diff from merge base to latest submitted head; use pr_comment for deltas. Omit description to keep existing description.',
  pr_request_approval:
    "After acceptance request GUI approval for latest open version. Guard with expectedTargetCommit. May notify once per head/target pair; grants no approval.",
  pr_set_review_contact:
    "Route future review notices only; no permission change. Creator's Crew (first Session submitter's for GUI PR) sets a normal Session in that Crew or null to reset. See pr_get.reviewContact.",
  pr_update_description:
    "Replace open PR text at expectedVersion without changing the submitted commits or approval. Cover full diff from merge base to latest submitted head; use pr_comment for deltas.",
  pr_close: "Close without merging.",
  pr_reopen:
    "Reopen an unmerged PR with history, without restoring or requesting approval.",
  pr_diff:
    'Review fixed mode:"full" (merge base to head) as primary; mode:"previous" only as supplement. Pass path for file patch.',
  pr_comment:
    "Post on a version; replyTo for replies. Omit anchor for PR, null lines for file, positive lines otherwise. Reuse UUID requestId only for identical retries by same author; no key posts anew.",
  pr_merge:
    "Merge only the exact GUI-approved commits. Pass expectedTargetCommit to reject target changes.",
  pr_ci_status:
    "Read definition, GUI permission and runs (newest first, 20/page). runId selects across pages; null if absent on this version.",
  pr_ci_run:
    "Start host CI as OS user, only for GUI-allowed definition. CI_NOT_ALLOWED: wait, don't retry. Acceptance isn't completion; each call starts a new run. Check pr_ci_status first.\n.withmate/ci.yml example:\ncommands:\n  - npm test",
  pr_ci_cancel: "Request stop; confirm via pr_ci_status.",
  pr_ci_log:
    "Read UTF-8 by byte offset; continue at nextOffset while hasMore. beforeOffset overrides offset: null for tail, then pass startOffset until 0. hasMore only indicates later bytes.",
} satisfies Record<LocalPrAgentOperation, string>;
