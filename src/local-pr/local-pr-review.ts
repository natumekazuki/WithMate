import type {
  LocalPrActor,
  LocalPrComment,
  LocalPrDetail,
  LocalPrReview,
} from "../../src-shared/local-pr/local-pr-contract.js";
import {
  parseUnifiedDiff,
  type UnifiedDiffDisplayRow,
} from "../../src-shared/file-explorer/unified-diff.js";

/** ローカル参照を短いブランチ名として表示する。 */
export function branchName(ref: string | null): string {
  return ref?.replace(/^refs\/heads\//, "") ?? "Detached Head";
}

/** Local PR の作成者・コメント・判定で、本人と名前がない実行元を同じ表記にする。 */
export function localPrParticipantTitle(
  actor: LocalPrActor,
  title?: string | null,
): string {
  return actor.kind === "user" ? "You" : title || "Agent";
}

const reviewLabels: Record<LocalPrReview["state"], string> = {
  reviewable: "Ready for Review",
  "target-advanced": "Target Updated",
  "source-changed": "Resubmit Required",
  "source-missing": "Source Missing",
  "target-missing": "Target Missing",
  "history-changed": "Check History",
  "review-required": "Review Required",
  "merge-conflict": "Merge Conflict",
  "prediction-unavailable": "Prediction Unavailable",
  "already-included": "Already Included",
  "parent-pending": "Waiting for Parent",
  "parent-merged": "Parent Merged",
  "parent-ambiguous": "Check Parent",
  unavailable: "Git Unavailable",
};

/** Git の照合結果と承認の効力を詳細の状態アイコンで伝える。 */
export function localPrReviewLabel(review: LocalPrReview): string {
  return review.approved ? "Approved" : reviewLabels[review.state];
}

/** GUI の実効承認を優先し、承認依頼の進行を Git の比較結果と分けて表示する。 */
export function localPrApprovalLabel(
  request: LocalPrDetail["approvalRequest"],
  approved: boolean | undefined,
): string | null {
  if (!request) return null;
  if (approved) return "Approved";
  return request === "awaiting-approval" ? "Awaiting Approval" : "Preparing";
}

/** 一覧では、依頼の進行と判断に必要な Git 状態を同じ行に並べる。 */
export function localPrOpenRowStatusLabel(
  item: Pick<LocalPrDetail, "approvalRequest" | "review">,
): string | null {
  const phase = localPrApprovalLabel(
    item.approvalRequest,
    item.review?.approved,
  );
  if (!phase) return null;
  const review = item.review;
  return review && review.state !== "reviewable"
    ? `${phase} · ${reviewLabels[review.state]}`
    : phase;
}

/** ファイル全体か、比較の片側にある単一行・行範囲かを表示する。 */
export function formatAnchor(
  anchor: NonNullable<LocalPrComment["anchor"]>,
  showPath = true,
): string {
  const prefix = showPath ? `${anchor.path} · ` : "";
  if (anchor.startLine === null) return `${prefix}Whole File`;
  const side = anchor.side === "before" ? "Before" : "After";
  const lines =
    anchor.startLine === anchor.endLine
      ? `Line ${anchor.startLine}`
      : `Lines ${anchor.startLine}–${anchor.endLine}`;
  return `${prefix}${side} · ${lines}`;
}

/** 対応行の組は左右分割差分に役立つが、unified diff では各変更行を Git の元の順番に保つ。 */
export function unifiedReviewRows(patch: string): UnifiedDiffDisplayRow[] {
  const rows = parseUnifiedDiff(patch).rows.flatMap(
    (row): UnifiedDiffDisplayRow[] =>
      row.kind === "modify"
        ? [
            {
              kind: "delete",
              leftNumber: row.leftNumber,
              leftText: row.leftText,
              leftPatchLineIndex: row.leftPatchLineIndex,
            },
            {
              kind: "add",
              rightNumber: row.rightNumber,
              rightText: row.rightText,
              rightPatchLineIndex: row.rightPatchLineIndex,
            },
          ]
        : [row],
  );
  /** 表示行の種別に応じ、Git パッチ上の元の行位置を取得する。 */
  const position = (row: UnifiedDiffDisplayRow) =>
    "text" in row
      ? row.patchLineIndex
      : (row.leftPatchLineIndex ?? row.rightPatchLineIndex ?? 0);
  return rows.sort((left, right) => position(left) - position(right));
}

/** 返信を辿れる最上位コメントごとにまとめ、参照欠落や循環では追跡を止める。 */
export function commentThreads(comments: readonly LocalPrComment[]) {
  const byId = new Map(comments.map((comment) => [comment.id, comment]));
  const nodes = new Map<
    string,
    { comment: LocalPrComment; replies: LocalPrComment[] }
  >();
  for (const comment of comments) {
    let root = comment;
    const seen = new Set([comment.id]);
    while (root.replyTo) {
      const parent = byId.get(root.replyTo);
      if (!parent || seen.has(parent.id)) break;
      seen.add(parent.id);
      root = parent;
    }
    const thread = nodes.get(root.id) ?? { comment: root, replies: [] };
    if (root.id !== comment.id) thread.replies.push(comment);
    nodes.set(root.id, thread);
  }
  return Array.from(nodes.values());
}
