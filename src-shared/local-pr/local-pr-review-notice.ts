import { z } from "zod";
import { localPrCommitSchema } from "./local-pr-contract.js";

const reviewChange = z.enum([
  "approved",
  "approval-revoked",
  "merge-conflict",
  "target-changed",
  "parent-merged",
]);
const changeLabels: Record<z.infer<typeof reviewChange>, string> = {
  approved: "Approved",
  "approval-revoked": "Approval Revoked",
  "merge-conflict": "Merge Conflict",
  "target-changed": "Target Changed",
  "parent-merged": "Parent Merged",
};

/** 表示本文に含めない対象情報を、起点の来歴に保存する。 */
export const localPrReviewNoticeSchema = z.strictObject({
  id: z.uuid(),
  prId: z.uuid(),
  title: z.string(),
  version: z.number().int().positive(),
  // 既存の受信済み Turn には提出コミットが保存されていない。
  headCommit: localPrCommitSchema.optional(),
  targetBranch: z.string(),
  targetCommit: z.string().nullable(),
  changes: z.array(reviewChange).min(1),
});

/** 同じ観測で生じた変化は、受信側の通常 Turn で一緒に扱う。 */
export type LocalPrReviewNotice = z.infer<typeof localPrReviewNoticeSchema>;

/** キューの表示には通知名と状態だけを使い、Agent には別に保存した対象を渡す。 */
export function formatLocalPrReviewNotice(notice: LocalPrReviewNotice): string {
  return `WithMate Local PR · ${notice.title.replace(/\s+/gu, " ")} · v${notice.version}\n${notice.changes.map((change) => changeLabels[change]).join(" · ")}`;
}
