import type {
  LocalPrDetail,
  LocalPrInput,
  LocalPrReview,
  LocalPrVersion,
} from "../../src-shared/local-pr/local-pr-contract.js";
import {
  gitLine,
  gitObjectId,
  localPrGit,
  LocalPrError,
  readLocalPrBranches,
  runLocalPrGit,
  type LocalPrRepository,
} from "./local-pr-git.js";
import { predictLocalPrMerge } from "./local-pr-merge.js";
import type { LocalPrStackEntry, LocalPrSummary } from "./local-pr-store.js";

/** PR の版と競合予測を読む間に捕捉した、作業ブランチの先端。 */
export type LocalPrObservation = {
  currentTargetCommit: string | null;
  sourceCommit: string | null;
  review: LocalPrReview;
};

/** 親を探す間も、子が提出時に向いていたブランチとコミットだけを使う。 */
type StackSubject = Pick<LocalPrSummary, "id" | "targetBranch"> & {
  latest: LocalPrVersion;
};

/** ブランチ名だけでは親にしない。子がレビュー対象にしたコミットを提出した PR に絞る。 */
export function localPrStackParent(
  child: StackSubject,
  entries: LocalPrStackEntry[],
): LocalPrStackEntry | null | "ambiguous" {
  /** 記録済みの親が見つからなくても、別の PR に付け替えない。 */
  const directParent = (subject: StackSubject) => {
    const id = subject.latest.parentPrId;
    const candidates = entries.filter((entry) =>
      id !== undefined
        ? entry.id === id && entry.sourceBranch === subject.targetBranch
        : entry.id !== subject.id &&
          entry.sourceBranch === subject.targetBranch &&
          entry.submittedHeads.includes(subject.latest.targetCommit),
    );
    if (candidates.length === 1) return candidates[0];
    return id !== undefined || candidates.length > 1
      ? ("ambiguous" as const)
      : null;
  };
  const parent = directParent(child);
  const seen = new Set([child.id]);
  for (let cursor = parent; cursor; cursor = directParent(cursor)) {
    if (cursor === "ambiguous" || seen.has(cursor.id)) return "ambiguous";
    seen.add(cursor.id);
  }
  return parent;
}

/** Git の非ゼロ終了を、祖先でない場合と判断できなかった場合に分ける。 */
export async function isLocalPrAncestor(
  root: string,
  base: string,
  head: string,
): Promise<boolean> {
  const result = await runLocalPrGit(root, [
    "merge-base",
    "--is-ancestor",
    gitObjectId(base),
    gitObjectId(head),
  ]);
  if (result.code < 2) return result.code === 0;
  throw new LocalPrError("GIT_FAILED", "Git could not check commit ancestry.");
}

/** 承認の対象は版番号だけでなく、固定 head とその時点の比較対象を含む。 */
export function sameLocalPrApproval(
  expected: LocalPrInput<"approve"> | null | undefined,
  submitted: LocalPrInput<"approve">,
): boolean {
  return (
    expected?.prId === submitted.prId &&
    expected.version === submitted.version &&
    expected.headCommit === submitted.headCommit &&
    expected.targetCommit === submitted.targetCommit
  );
}

/** 最新の提出履歴を変えず、いまレビュー可能な比較対象を返す。 */
export async function observeLocalPr(
  repository: LocalPrRepository | null,
  summary: LocalPrSummary,
  latest: LocalPrVersion,
  approval: LocalPrDetail["approval"],
  parent: ReturnType<typeof localPrStackParent>,
): Promise<LocalPrObservation> {
  let currentTargetCommit: string | null = null;
  let sourceCommit: string | null = null;
  const parentContext =
    parent && parent !== "ambiguous" && parent.state !== "closed"
      ? { prId: parent.id, targetBranch: parent.targetBranch }
      : undefined;
  /** 過去の承認が保存されていても、今の比較対象との一致とは区別する。 */
  const answer = (
    state: LocalPrReview["state"],
    approvalTarget: LocalPrReview["approvalTarget"] = null,
  ): LocalPrObservation => ({
    currentTargetCommit,
    sourceCommit,
    review: {
      state,
      approvalTarget,
      approved:
        !!approvalTarget && sameLocalPrApproval(approval, approvalTarget),
      ...(parentContext ? { parent: parentContext } : {}),
    },
  });
  if (!repository) return answer("unavailable");
  const { root } = repository;
  try {
    const refs = await readReviewBranches(root, summary);
    currentTargetCommit = refs.targetCommit;
    sourceCommit = refs.sourceCommit;
    if (parent === "ambiguous") return answer("parent-ambiguous");
    if (parent?.state === "merged") return answer("parent-merged");
    if (!currentTargetCommit) return answer("target-missing");
    const target = currentTargetCommit;
    const head = latest.headCommit;
    if (await isLocalPrAncestor(root, head, target))
      return answer("already-included");
    if (summary.sourceBranch) {
      if (!sourceCommit) return answer("source-missing");
      // v9 の版にはブランチ先端が保存されていない。固定 head と異なる場合は追従させない。
      const submittedSource = latest.sourceCommit ?? latest.headCommit;
      if (sourceCommit !== submittedSource)
        return answer(
          (await isLocalPrAncestor(root, submittedSource, sourceCommit))
            ? "source-changed"
            : "history-changed",
        );
    }
    if (
      approval &&
      approval.version === latest.version &&
      approval.targetCommit !== target &&
      !(await isLocalPrAncestor(root, approval.targetCommit, target))
    )
      return answer("history-changed");
    const advanced = target !== latest.targetCommit;
    if (advanced) {
      if (!(await isLocalPrAncestor(root, latest.targetCommit, target)))
        return answer("history-changed");
      const base = gitLine(
        await localPrGit(root, ["merge-base", "--all", target, head]),
      );
      if (base !== latest.mergeBaseCommit) return answer("review-required");
    }
    if (parent?.state === "open") return answer("parent-pending");

    const prediction = await predictLocalPrMerge(
      repository,
      summary.targetBranch,
      target,
      head,
    );
    if (prediction === "conflict") return answer("merge-conflict");
    const approvalTarget = {
      prId: summary.id,
      version: latest.version,
      headCommit: head,
      targetCommit: target,
    };
    if (prediction === "unavailable")
      // 予測できない組への自動追従はしない。明示的に提出済みの組なら、従来どおり GUI で承認できる。
      return answer("prediction-unavailable", advanced ? null : approvalTarget);
    return answer(advanced ? "target-advanced" : "reviewable", approvalTarget);
  } catch {
    return answer("unavailable");
  }
}

/** GUI の確定直前とネイティブマージの起動直前は、キャッシュせず実 ref を読む。 */
export async function requireLocalPrReviewRefs(
  root: string,
  summary: LocalPrSummary,
  observation: LocalPrObservation,
): Promise<void> {
  const { targetCommit, sourceCommit } = await readReviewBranches(
    root,
    summary,
  );
  if (sourceCommit !== observation.sourceCommit)
    throw new LocalPrError(
      "SOURCE_CHANGED",
      "The source branch changed. Review the current pull request.",
    );
  if (targetCommit !== observation.currentTargetCommit)
    throw new LocalPrError(
      "TARGET_CHANGED",
      "The target branch changed. Review the current pull request.",
    );
}

/** 提出元の枝を指定しない PR では、確認に使うのは固定 head とマージ先だけ。 */
export async function readReviewBranches(
  root: string,
  {
    targetBranch,
    sourceBranch,
  }: Pick<LocalPrSummary, "targetBranch" | "sourceBranch">,
) {
  const refs = await readLocalPrBranches(
    root,
    sourceBranch ? [targetBranch, sourceBranch] : [targetBranch],
  );
  return {
    targetCommit: refs.get(targetBranch) ?? null,
    sourceCommit: sourceBranch ? (refs.get(sourceBranch) ?? null) : null,
  };
}
