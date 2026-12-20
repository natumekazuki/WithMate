import type {
  LocalPrActor,
  LocalPrDetail,
  LocalPrInput,
  LocalPrReview,
  LocalPrVersion,
} from "../../src-shared/local-pr/local-pr-contract.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import type { GitRepository } from "../repository/git-repository.js";
import {
  gitLine,
  gitObjectId,
  localPrGit,
  LocalPrError,
  readLocalPrBranches,
  runLocalPrGit,
} from "./local-pr-git.js";
import { createLocalPrMergePredictor } from "./local-pr-merge.js";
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

/** 後継は承認対象の親ではなく、子の再提出で選べる候補。 */
type StackParent = LocalPrStackEntry & { requiresResubmit?: true };

/** ブランチ名だけでは親にしない。子がレビュー対象にしたコミットを提出した PR に絞る。 */
export function localPrStackParent(
  child: StackSubject,
  entries: LocalPrStackEntry[],
): StackParent | null | "ambiguous" {
  return createLocalPrStackIndex(entries)(child);
}

/** 一覧で親を引き直すたびに、repo の全提出履歴を走査しない。 */
export function createLocalPrStackIndex(entries: LocalPrStackEntry[]) {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const byBranch = new Map<string, Map<string, LocalPrStackEntry[]>>();
  for (const entry of entries) {
    if (!entry.sourceBranch || entry.state === "closed") continue;
    let heads = byBranch.get(entry.sourceBranch);
    if (!heads) byBranch.set(entry.sourceBranch, (heads = new Map()));
    for (const commit of new Set(entry.submittedHeads)) {
      let candidates = heads.get(commit);
      if (!candidates) heads.set(commit, (candidates = []));
      candidates.push(entry);
    }
  }
  /** 閉じた親の後継候補は明示的な再提出で選び直すまで、承認対象にしない。 */
  const directParent = (
    subject: StackSubject,
  ): StackParent | null | "ambiguous" => {
    const id = subject.latest.parentPrId;
    if (id !== undefined) {
      const bound = byId.get(id);
      if (!bound || bound.sourceBranch !== subject.targetBranch)
        return "ambiguous";
      if (bound.state !== "closed") return bound;
    }
    const candidates =
      byBranch
        .get(subject.targetBranch)
        ?.get(subject.latest.targetCommit)
        ?.filter((entry) => entry.id !== subject.id) ?? [];
    if (candidates.length === 1) {
      const [candidate] = candidates;
      return id === undefined
        ? candidate
        : { ...candidate, requiresResubmit: true };
    }
    return candidates.length > 1 ? "ambiguous" : null;
  };
  return (child: StackSubject) => {
    const parent = directParent(child);
    const seen = new Set([child.id]);
    for (let cursor = parent; cursor; cursor = directParent(cursor)) {
      if (cursor === "ambiguous" || seen.has(cursor.id))
        return "ambiguous" as const;
      seen.add(cursor.id);
    }
    return parent;
  };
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

/** 操作元自身は、自分の操作で生じたレビュー状態通知の宛先から外す。 */
export function excludeLocalPrReviewActor(
  recipients: readonly SessionTarget[],
  actor: LocalPrActor | undefined,
): SessionTarget[] {
  if (!actor || actor.kind === "user") return [...recipients];
  return recipients.filter(
    (target) =>
      !(
        actor.kind === target.kind &&
        actor.sessionId === target.sessionId &&
        actor.incarnationId === target.incarnationId &&
        (actor.kind === "main" ||
          (target.kind === "auxiliary" &&
            actor.mainSessionId === target.mainSessionId &&
            actor.mainIncarnationId === target.mainIncarnationId))
      ),
  );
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
  repository: GitRepository | null,
  summary: Pick<LocalPrSummary, "id" | "targetBranch" | "sourceBranch">,
  latest: LocalPrVersion,
  approval: LocalPrDetail["approval"],
  parent: ReturnType<typeof localPrStackParent>,
  readBranches?: (refs: string[]) => Promise<Map<string, string>>,
  predict?: ReturnType<typeof createLocalPrMergePredictor>,
): Promise<LocalPrObservation> {
  let currentTargetCommit: string | null = null;
  let sourceCommit: string | null = null;
  let parentContext: LocalPrReview["parent"] =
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
      ...(sourceCommit ? { sourceCommit } : {}),
      ...(parentContext ? { parent: parentContext } : {}),
    },
  });
  if (!repository) return answer("unavailable");
  const { root } = repository;
  try {
    const branches = [summary.targetBranch];
    if (summary.sourceBranch) branches.push(summary.sourceBranch);
    if (
      parent &&
      parent !== "ambiguous" &&
      !parent.requiresResubmit &&
      parent.state === "merged"
    )
      branches.push(parent.targetBranch);
    const refs = await (readBranches?.(branches) ??
      readLocalPrBranches(root, branches));
    currentTargetCommit = refs.get(summary.targetBranch) ?? null;
    sourceCommit = summary.sourceBranch
      ? (refs.get(summary.sourceBranch) ?? null)
      : null;
    if (parent === "ambiguous" || parent?.requiresResubmit)
      return answer("parent-ambiguous");
    if (parent?.state === "merged") {
      const targetCommit = refs.get(parent.targetBranch);
      if (
        parentContext &&
        targetCommit &&
        parent.mergedCommit &&
        (await isLocalPrAncestor(root, parent.mergedCommit, targetCommit))
      )
        parentContext = { ...parentContext, targetCommit };
      return answer("parent-merged");
    }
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

    const prediction = await (
      predict ?? createLocalPrMergePredictor(repository)
    )(summary.targetBranch, target, head);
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
