import { randomUUID } from "node:crypto";
import type { LocalPrCiCompletion } from "../../src-shared/local-pr/local-pr-ci-contract.js";
import type { LocalPrReviewNotice } from "../../src-shared/local-pr/local-pr-review-notice.js";
import { isDeepStrictEqual } from "node:util";
import {
  applyLocalPrReviews,
  localPrAgentInput,
  localPrActorSchema,
  localPrGuiInput,
  type LocalPrActor,
  type LocalPrComment,
  type LocalPrData,
  type LocalPrDetail,
  type LocalPrInput,
  type LocalPrOperation,
  type LocalPrResult,
  type LocalPrReviewEntry,
  type LocalPrVersion,
} from "../../src-shared/local-pr/local-pr-contract.js";
import type { LocalPrChatAction } from "../../src-shared/local-pr/local-pr-chat.js";
import { filterLocalPrConditions } from "../../src-shared/local-pr/local-pr-conditions.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import {
  assertRuntimeTurnAdmission,
  runWithoutRuntimeTurnAdmission,
  RuntimeTurnInactiveError,
} from "../platform/agent-runtime/runtime-turn-admission.js";
import {
  StorageWorkerGenerationError,
  StorageWorkerRemoteError,
} from "../storage/storage-worker-client.js";
import {
  resolveGitRepository,
  resolveSavedGitDirectory,
  type GitRepository,
} from "../repository/git-repository.js";
import { repositoryPathKey } from "../repository/repository-path.js";
import type { RepositoryOperationQueue } from "../repository/repository-operation-queue.js";
import type { SessionManagementApplicationDeps } from "../session/session-management-application.js";
import { matchesRelatedSession } from "../session/session-relationship-resolver.js";
import type {
  RegisteredRepository,
  RepositoryStore,
} from "../repository/repository-storage.js";
import {
  createLocalPrDiffReader,
  localPrVersion,
  validateLocalPrAnchor,
} from "./local-pr-diff.js";
import {
  LocalPrCiService,
  type LocalPrCiRequest,
} from "./local-pr-ci-service.js";
import {
  newLocalPrConditionContents,
  requireCurrentCondition,
  snapshotLocalPrCondition,
} from "./local-pr-conditions.js";
import {
  gitLine,
  gitObjectId,
  gitUtf8,
  LocalPrError,
  localPrGit,
  readLocalPrBranch,
  readLocalPrBranches,
  runLocalPrGit,
  validateLocalPrBranch,
  verifyLocalPrCommit,
} from "./local-pr-git.js";
import {
  createLocalPrMergePredictor,
  mergeLocalPr,
  readLocalPrMergeAvailability,
} from "./local-pr-merge.js";
import {
  createLocalPrStackIndex,
  localPrStackParent,
  observeLocalPr,
  readReviewBranches,
  requireLocalPrReviewRefs,
  sameLocalPrApproval,
  type LocalPrObservation,
} from "./local-pr-review.js";
import {
  projectLocalPrApprovalRequest,
  projectLocalPrSummary,
  type LocalPrChange,
  type LocalPrChatSource,
  type LocalPrRecord,
  type LocalPrRecordedObservation,
  type LocalPrStackEntry,
  type LocalPrStore,
  type LocalPrSummary,
} from "./local-pr-store.js";

export type { LocalPrStore } from "./local-pr-store.js";

/** PR の中核が担う操作。Session への振り分けは含まない。 */
export type LocalPrCoreOperation = Exclude<
  LocalPrOperation,
  | "open_comment_session"
  | "open_participant_session"
  | `${"open" | "get" | "close"}_comment_editor`
>;
/** 共通入力スキーマで検証した操作名と、その操作固有の入力の組。 */
type CoreRequest = {
  [K in LocalPrCoreOperation]: { operation: K; input: LocalPrInput<K> };
}[LocalPrCoreOperation];
/** 一覧・ID 閲覧を処理した後に、実際の Git 操作へ渡す要求。 */
type GitCoreRequest = Exclude<
  CoreRequest,
  {
    operation:
      | "pr_list"
      | "pr_get"
      | "pr_diff"
      | "pr_request_approval"
      | "pr_set_review_contact"
      | "pr_reopen"
      | "review_prs"
      | "pr_repository_conditions_list"
      | "pr_repository_condition_update"
      | "pr_conditions_list"
      | "pr_condition_update"
      | LocalPrCiRequest["operation"];
  }
>;
/** 下書きや承認などの GUI 限定操作を区別するための要求元。 */
type Origin = "agent" | "gui";
/** 開いている PR の版・元コミット・先コミットをまとめて確認する承認入力。 */
type ApprovalTuple = LocalPrInput<"approve">;
/** 保存するコメントまたは返信の本文と、対象位置を指定する入力。 */
type CommentInput = LocalPrInput<"pr_comment">;
/** 通知を伴う観測だけを、読み取りの結果から永続化へ進める。 */
type ReconcileReview = {
  /** Git の確認中にストアが切り替わった場合、観測を別世代に保存しない。 */
  assertOwner(): void;
  initial?: boolean;
  submitted?: boolean;
  actor?: LocalPrActor;
  /** 観測した PR と別の PR に対する操作で生じた変化。 */
  sourcePrId?: string;
  changes?: LocalPrReviewNotice["changes"];
  approvedTargetCommit?: string;
  batch?: LocalPrReviewEntry[];
  /** 依頼と同時に確定し、一覧の再取得も通知済みの観測。既存のレビュー通知だけ判定する。 */
  savedObservation?: LocalPrRecordedObservation;
};
/** リポジトリ単位で直列化された要求に使う、捕捉済みの保存先・主体と再検証の手続き。 */
type Execution<Repository = GitRepository & RegisteredRepository> = {
  store: LocalPrStore;
  repository: Repository;
  actor: LocalPrActor;
  origin: Origin;
  chatSource?: LocalPrChatSource;
  /** 保存効果を記録する Worker の世代が、操作開始時から変わっていないか確認する。 */
  assertOwner(): void;
  /** ストア世代に加え、Agent の操作なら開始した Turn が現在も有効か確認する。 */
  guard(): void;
  assertCaller?: () => Promise<void> | void;
};

/** 確定した変更と再取得だけが必要な場合を区別する、Main 内部のイベント。 */
export type LocalPrChangeEvent =
  | { kind: "created" | "submitted"; pr: LocalPrSummary }
  | { kind: "approval-requested"; pr: LocalPrSummary; notifyUser: boolean }
  | { kind: "state"; pr: LocalPrSummary }
  | { kind: "updated" | "invalidated" }
  | { kind: "reviewed"; entries: LocalPrReviewEntry[] };
/** 現在有効な SQLite Worker と、リポジトリ単位の UI 更新通知を提供する。 */
export type LocalPrServiceDeps = {
  /** 新しくマージ先をチェックアウトする場合に使う作業領域。 */
  mergeWorktreeDirectory: string;
  /** 使い捨てのチェックアウトと実行ログを置くアプリ管理領域。 */
  ciDirectory: string;
  /** CI の更新では Home 一覧や PR のレビュー本文は変わらない。 */
  onCiChanged?(): void;
  /** 保存が完了した実行の結果を、記録済みの作成元だけに通知する。 */
  notifyCiCompletion?(
    target: SessionTarget,
    completion: LocalPrCiCompletion,
  ): Promise<void>;
  /** 確定したレビュー状態を、指定の窓口または既定の提出担当へ届ける。 */
  notifyReview?(
    target: SessionTarget,
    notice: LocalPrReviewNotice,
    actor?: LocalPrActor,
    contactOnly?: boolean,
  ): Promise<void>;
  /** 現在のストレージ Worker の Local PR 操作を取得する。利用できなければ null。 */
  getStore(): LocalPrStore | null;
  /** 窓口設定は PR に記録された担当と、保存済みの Crew を照合して許可する。 */
  readSessionScope: SessionManagementApplicationDeps["readSessionScope"];
  /** 保存済みの Git 共通ディレクトリと、固定IDの対応を扱う。 */
  getRepositoryStore(): RepositoryStore | null;
  repositoryOperations: RepositoryOperationQueue;
  /** 遅延処理中に Worker が置き換わったか照合するため、現在の所有者を取得する。 */
  getActiveOwner(): object | null;
  /** 記録された正確な投稿者の Session 名を取得する。 */
  readCommentAuthorTitle?(author: SessionTarget): Promise<string | null>;
  /** 指定のリポジトリに関する PR の変更を、ウィンドウが再取得できるよう知らせる。 */
  onChanged(
    repositoryId: string | undefined,
    event: LocalPrChangeEvent,
    prId?: string,
    repositoryPath?: string,
  ): void;
  /** 保存済みの実行元にリンクの追加を知らせる。 */
  onChatLinkSaved?(actor: SessionTarget): void;
};

const chatActions: Partial<Record<LocalPrCoreOperation, LocalPrChatAction>> = {
  pr_create: "created",
  pr_submit: "resubmitted",
  pr_update_description: "description_updated",
  pr_comment: "commented",
  pr_merge: "merged",
  pr_close: "closed",
};

const operations = new Set<LocalPrCoreOperation>([
  "pr_repository_conditions_list",
  "pr_repository_condition_update",
  "pr_conditions_list",
  "pr_condition_update",
  "pr_list",
  "review_prs",
  "pr_branches",
  "pr_get",
  "pr_create",
  "pr_submit",
  "pr_request_approval",
  "pr_set_review_contact",
  "pr_update_description",
  "pr_close",
  "pr_reopen",
  "pr_diff",
  "pr_comment",
  "post_comment",
  "pr_merge",
  "pr_ci_status",
  "pr_ci_run",
  "pr_ci_cancel",
  "pr_ci_log",
  "pr_ci_set_permission",
  "pr_ci_permission_review",
  "approve",
  "revoke",
  "save_draft",
  "discard_draft",
  "publish_drafts",
]);
const guiOnly = new Set<LocalPrCoreOperation>([
  "review_prs",
  "pr_ci_set_permission",
  "pr_ci_permission_review",
  "post_comment",
  "approve",
  "revoke",
  "save_draft",
  "discard_draft",
  "publish_drafts",
]);
const readOnly = new Set<LocalPrCoreOperation>([
  "pr_list",
  "pr_branches",
  "pr_get",
  "pr_diff",
]);

/** 確定済みの SQLite の状態に、現時点のマージ先の先端コミットを明示的に加えて公開用の詳細を返す。 */
function detail(
  record: LocalPrRecord,
  currentTargetCommit: string | null,
  origin: Origin,
  review?: LocalPrObservation["review"],
): LocalPrDetail {
  return {
    ...projectLocalPrSummary(record.summary),
    repositoryId: record.repositoryId,
    repositoryPath: record.repositoryPath,
    approval: record.approval,
    versions: record.versions,
    comments:
      origin === "gui"
        ? record.comments
        : record.comments.map(
            ({
              recipient: _recipient,
              senderTitle: _senderTitle,
              ...comment
            }) => comment,
          ),
    currentTargetCommit,
    ...(review ? { review } : {}),
  };
}

/** PR の不在と、保存済み PR の版や登録先が利用できない場合を区別する。 */
function requireLocalPr<T>(record: T | null): T {
  if (record === null)
    throw new LocalPrError("PR_NOT_FOUND", "The Local PR does not exist.");
  return record;
}

/** Open が必要な操作では、状態と対象版を操作前に確認する。 */
function requireOpenVersion(
  record: LocalPrRecord,
  requested: number,
): LocalPrVersion {
  if (record.summary.state !== "open")
    throw new LocalPrError("PR_NOT_OPEN", "The PR is no longer open.");
  return requireLatestVersion(record, requested);
}

/** 状態を変更しても、操作対象の提出版は最新版に固定する。 */
function requireLatestVersion(
  record: LocalPrRecord,
  requested: number,
): LocalPrVersion {
  if (record.summary.latestVersion !== requested) {
    throw new LocalPrError(
      "VERSION_CHANGED",
      "A newer version exists. Review the latest submission.",
    );
  }
  return localPrVersion(record.versions, requested);
}

/** 読み取り画面と同じ状態を、操作を拒否する理由に使う。 */
function reviewBlocked(observation: LocalPrObservation): LocalPrError {
  switch (observation.review.state) {
    case "merge-conflict":
      return new LocalPrError(
        "MERGE_CONFLICT",
        "The submitted and target commits conflict.",
      );
    case "already-included":
      return new LocalPrError(
        "ALREADY_UP_TO_DATE",
        "The target already contains the submitted commit.",
      );
    case "source-missing":
      return new LocalPrError(
        "BRANCH_NOT_FOUND",
        "The source branch no longer exists.",
      );
    case "source-changed":
      return new LocalPrError(
        "SOURCE_CHANGED",
        "The source branch changed. Submit the changes to review.",
      );
    case "target-missing":
      return new LocalPrError(
        "BRANCH_NOT_FOUND",
        "The target branch no longer exists.",
      );
    case "history-changed":
    case "review-required":
    case "target-advanced":
      return new LocalPrError(
        "TARGET_CHANGED",
        "Review the current comparison before approving or merging.",
      );
    case "parent-pending":
    case "parent-merged":
    case "parent-ambiguous":
      return new LocalPrError(
        "STACK_TARGET_REQUIRED",
        "Check the parent PR and target branch.",
      );
    default:
      return new LocalPrError(
        "REVIEW_UNAVAILABLE",
        "Git could not verify the current comparison.",
      );
  }
}

/** 未確認の表示を、次の通知の比較元には使わない。 */
function lastAvailableObservation(observation?: LocalPrRecordedObservation) {
  return observation?.review.state === "unavailable"
    ? observation.lastAvailable
    : observation;
}

/** Git を照合できないときは、最後に比較できた状態を通知判定のために残す。 */
function recordableObservation(
  observed: LocalPrObservation,
  version: number,
  previous?: LocalPrRecordedObservation,
): LocalPrRecordedObservation {
  const lastAvailable = lastAvailableObservation(previous);
  return {
    ...observed,
    version,
    ...(observed.review.state === "unavailable" && lastAvailable
      ? { lastAvailable }
      : {}),
  };
}

/** 比較に使った版と対象を一覧に返し、あとから別の保存行へ合成させない。 */
function projectReviewEntry(
  repositoryId: string,
  subject: Pick<LocalPrStackEntry, "id" | "targetBranch" | "latest">,
  observed: LocalPrObservation,
): LocalPrReviewEntry {
  return {
    repositoryId,
    prId: subject.id,
    latestVersion: subject.latest.version,
    targetBranch: subject.targetBranch,
    review: observed.review,
  };
}

/** 下書きの編集や返信アンカーの指定には、アンカーの完全一致が必要。 */
function sameAnchor(
  left: LocalPrComment["anchor"],
  right: LocalPrComment["anchor"],
): boolean {
  if (!left || !right) return left === right;
  return (
    left.mode === right.mode &&
    left.path === right.path &&
    left.side === right.side &&
    left.startLine === right.startLine &&
    left.endLine === right.endLine
  );
}

/** 保存済みの投稿と一致しないキーの再利用は、副作用なしで拒否する。 */
function commentRequestConflict(): LocalPrError {
  return new LocalPrError(
    "COMMENT_REQUEST_CONFLICT",
    "This post ID belongs to a different comment.",
  );
}

/** Worker の応答を受信できなかった書き込みは、コマンド自体が拒否された場合と区別する。 */
function storeWriteError(error: unknown): LocalPrError {
  if (
    error instanceof RuntimeTurnInactiveError ||
    (error instanceof StorageWorkerRemoteError &&
      error.code === "RUNTIME_TURN_INACTIVE")
  ) {
    return new LocalPrError(
      "RUNTIME_TURN_INACTIVE",
      "The initiating turn is no longer active.",
    );
  }
  if (
    error instanceof StorageWorkerGenerationError ||
    (error instanceof StorageWorkerRemoteError && error.outcome !== "unknown")
  ) {
    return new LocalPrError(
      "STORAGE_FAILED",
      "The review change was rejected by the storage worker.",
    );
  }
  return new LocalPrError(
    "STORAGE_EFFECT_UNKNOWN",
    "The review store did not confirm the write. Refresh the PR before retrying.",
    "unknown",
  );
}

/** Main が管理するリポジトリレビューと、全呼び出し元で共通の GUI 承認条件。 */
export class LocalPrService {
  private readonly readDiff = createLocalPrDiffReader();
  private readonly ci: LocalPrCiService;

  /** 要求ごとにストアの所有者を捕捉し、キューでの待機中に暗黙に切り替えない。 */
  constructor(private readonly deps: LocalPrServiceDeps) {
    this.ci = new LocalPrCiService(
      deps.ciDirectory,
      () => deps.onCiChanged?.(),
      deps.notifyCiCompletion,
    );
  }

  /** アプリ終了時に、Main が受け付けた CI を停止してから保存先を閉じる。 */
  stopCiForQuit(): Promise<void> {
    return this.ci.shutdown();
  }

  /** 同じリポジトリの CI が確保した場所をまだ使っているか。 */
  usesRepositoryForCi(repositoryId: string): boolean {
    return this.ci.usesRepository(repositoryId);
  }

  /** 信頼できない入力を検証し、信頼された呼び出し元が解決したリポジトリと実行主体だけを使う。 */
  async execute<T extends LocalPrCoreOperation>(
    repository: GitRepository | null,
    actor: LocalPrActor,
    origin: Origin,
    operation: T,
    input: unknown,
    sessionTurnId?: string,
    assertCaller?: () => Promise<void> | void,
  ): Promise<LocalPrResult<T>> {
    try {
      if (!operations.has(operation))
        throw new LocalPrError(
          "INVALID_OPERATION",
          "Unknown Local PR core operation.",
        );
      if (origin !== "gui" && (origin !== "agent" || guiOnly.has(operation))) {
        throw new LocalPrError(
          "GUI_REQUIRED",
          "This operation is available only in the Local PR window.",
        );
      }
      const schema =
        origin === "gui"
          ? localPrGuiInput[operation]
          : localPrAgentInput[operation as keyof typeof localPrAgentInput];
      const parsed = schema.safeParse(input);
      const identity = localPrActorSchema.safeParse(actor);
      if (
        !parsed.success ||
        !identity.success ||
        (origin === "agent" && identity.data.kind === "user") ||
        (origin === "gui" && operation === "pr_set_review_contact")
      )
        throw new LocalPrError(
          "INVALID_REQUEST",
          "The Local PR request is invalid.",
        );
      const store = this.deps.getStore();
      const registry = this.deps.getRepositoryStore();
      const owner = this.deps.getActiveOwner();
      if (!store || !registry || !owner)
        throw new LocalPrError(
          "STORAGE_UNAVAILABLE",
          "The Local PR store is unavailable.",
        );
      /** 操作の受付時に捕捉した所有者と、現在のストレージ所有者を比較する。 */
      const assertOwner = () => {
        if (this.deps.getActiveOwner() !== owner)
          throw new LocalPrError(
            "STALE_STORAGE",
            "The Local PR store was replaced.",
          );
      };
      /** 保存先の置き換えを拒否し、Agent の要求では Turn の権限も再確認する。 */
      const guard = () => {
        assertOwner();
        if (!this.deps.getStore())
          throw new LocalPrError(
            "STORAGE_UNAVAILABLE",
            "The Local PR store is unavailable.",
          );
        if (origin === "agent") assertRuntimeTurnAdmission();
      };
      const request = { operation, input: parsed.data } as CoreRequest;
      guard();
      if (
        request.operation === "pr_get" &&
        origin === "gui" &&
        request.input.reviewMode === "history"
      ) {
        const record = requireLocalPr(
          await store.readLocalPr(undefined, request.input.prId, true),
        );
        guard();
        return {
          ok: true,
          data: detail(record, null, origin) as LocalPrData<T>,
        };
      }
      let savedRepositoryId: string | undefined;
      if ("prId" in request.input) {
        savedRepositoryId =
          (await store.readLocalPrRepositoryId(request.input.prId)) ??
          undefined;
        guard();
        if (!savedRepositoryId)
          throw new LocalPrError(
            "PR_NOT_FOUND",
            "The Local PR does not exist.",
          );
      }
      switch (request.operation) {
        case "pr_repository_conditions_list":
        case "pr_repository_condition_update": {
          const { repositoryId } = request.input;
          const data = await this.deps.repositoryOperations.runForId(
            repositoryId,
            async () => {
              guard();
              if (!(await registry.readRepository(repositoryId)))
                throw new LocalPrError(
                  "PR_REPOSITORY_UNAVAILABLE",
                  "The saved repository is unavailable.",
                );
              const entries =
                await store.readRepositoryConditions(repositoryId);
              await assertCaller?.();
              guard();
              if (request.operation === "pr_repository_conditions_list")
                return {
                  repositoryId,
                  entries: filterLocalPrConditions(entries, request.input),
                };
              const { change } = request.input;
              if (change.action === "remove")
                entries.splice(
                  entries.indexOf(requireCurrentCondition(entries, change)),
                  1,
                );
              else {
                const item = newLocalPrConditionContents(change);
                if ("id" in change)
                  entries[
                    entries.indexOf(requireCurrentCondition(entries, change))
                  ] = item;
                else entries.push(item);
              }
              try {
                await store.saveRepositoryConditions(repositoryId, entries);
              } catch (error) {
                throw storeWriteError(error);
              }
              return { repositoryId, entries };
            },
          );
          return { ok: true, data: data as LocalPrData<T> };
        }
        case "pr_conditions_list":
        case "pr_condition_update": {
          const { prId, version } = request.input;
          const repositoryId = savedRepositoryId!;
          const data = await this.deps.repositoryOperations.runForId(
            repositoryId,
            async () => {
              guard();
              const record = requireLocalPr(
                await store.readLocalPr(repositoryId, prId, false),
              );
              localPrVersion(record.versions, version);
              const entries = await store.readVersionConditions(
                repositoryId,
                prId,
                version,
              );
              if (request.operation === "pr_conditions_list") {
                await assertCaller?.();
                guard();
                return {
                  prId,
                  version,
                  editable:
                    record.summary.state === "open" &&
                    version === record.summary.latestVersion,
                  entries: filterLocalPrConditions(entries, request.input),
                };
              }
              await this.updateCondition(
                {
                  actor: identity.data,
                  origin,
                  store,
                  repository: record,
                  guard,
                  assertOwner,
                  assertCaller,
                },
                record,
                entries,
                request.input,
              );
              return { prId, version, editable: true, entries };
            },
          );
          return { ok: true, data: data as LocalPrData<T> };
        }
        case "pr_ci_status":
        case "pr_ci_run":
        case "pr_ci_cancel":
        case "pr_ci_log":
        case "pr_ci_permission_review":
        case "pr_ci_set_permission": {
          /** 同じリポジトリの許可変更と実行受付を別の呼び出しで追い越させない。 */
          const data = await this.deps.repositoryOperations.runForId(
            savedRepositoryId!,
            async () => {
              guard();
              const current = await store.readLocalPr(
                savedRepositoryId,
                request.input.prId,
                false,
              );
              if (!current)
                throw new LocalPrError(
                  "PR_NOT_FOUND",
                  "The Local PR does not exist.",
                );
              /** IPC と Turn の有効性を、実行の受付前と読み取り確定前に照合する。 */
              const check = async () => {
                await assertCaller?.();
                guard();
              };
              await check();
              return this.ci.execute(
                request,
                store,
                current,
                check,
                assertOwner,
                origin === "gui",
              );
            },
          );
          return { ok: true, data: data as LocalPrData<T> };
        }
      }
      if (request.operation === "pr_list") {
        const limit = request.input.limit ?? 50;
        const entries = await store.listLocalPrs(
          request.input.repositoryId,
          request.input.offset ?? 0,
          limit + 1,
          request.input.state,
        );
        let page = entries.slice(0, limit);
        if (origin === "agent") {
          const observed = await this.readReviews(
            store,
            registry,
            page
              .filter((row) => row.state === "open")
              .map(({ id, repositoryId }) => ({ prId: id, repositoryId })),
            guard,
          );
          page = applyLocalPrReviews(page, observed.entries);
        }
        guard();
        return {
          ok: true,
          data: {
            entries: page,
            hasMore: entries.length > limit,
          } as LocalPrData<T>,
        };
      }
      if (request.operation === "review_prs") {
        await assertCaller?.();
        const data = await this.readReviews(
          store,
          registry,
          request.input.entries,
          guard,
          true,
        );
        await assertCaller?.();
        guard();
        return { ok: true, data: data as LocalPrData<T> };
      }
      if (request.operation === "pr_get" || request.operation === "pr_diff") {
        const { prId } = request.input;
        const repositoryId = savedRepositoryId!;
        const data = await this.deps.repositoryOperations.runForId(
          repositoryId,
          async () => {
            await assertCaller?.();
            guard();
            if (request.operation === "pr_diff") {
              const { input } = request;
              const comparison = requireLocalPr(
                await store.readLocalPrDiffVersions(
                  repositoryId,
                  prId,
                  input.version,
                  input.mode === "previous" && input.version > 1
                    ? input.version - 1
                    : null,
                ),
              );
              const repository = await this.resolveSavedRepository(
                comparison.repositoryPath,
              ).catch(() => null);
              if (!repository)
                throw new LocalPrError(
                  "PR_REPOSITORY_UNAVAILABLE",
                  "The saved Git repository is unavailable.",
                );
              return {
                ...(await this.readDiff(
                  repository.root,
                  comparison.versions,
                  input,
                )),
                repositoryId,
              };
            }
            const current = requireLocalPr(
              await store.readLocalPr(repositoryId, prId, origin === "gui"),
            );
            const repository = await this.resolveSavedRepository(
              current.repositoryPath,
            ).catch(() => null);
            const reconcile =
              origin === "gui" && request.input.reviewMode === "display"
                ? { assertOwner: guard }
                : undefined;
            return this.readDetail(
              store,
              repository,
              current,
              origin,
              reconcile,
              request.input.includeMergeAvailability,
            );
          },
        );
        guard();
        return { ok: true, data: data as LocalPrData<T> };
      }
      // 作成・ブランチ選択はローカル Git 入力を選べる。既存 PR の変更ではこの指定を受け取らない。
      const explicit =
        "repositoryPath" in request.input
          ? request.input.repositoryPath
          : undefined;
      const selected = savedRepositoryId
        ? null
        : explicit
          ? await resolveGitRepository(explicit, true).catch(
              (error: unknown) => {
                throw new LocalPrError(
                  "PR_REPOSITORY_UNAVAILABLE",
                  error instanceof Error
                    ? error.message
                    : "The selected Git repository is unavailable.",
                );
              },
            )
          : repository;
      if (!selected && !savedRepositoryId)
        throw new LocalPrError(
          "PR_REPOSITORY_UNAVAILABLE",
          "Select a local Git repository.",
        );
      const action =
        request.operation === "pr_comment" && request.input.replyTo
          ? "replied"
          : chatActions[request.operation];
      const context = {
        store,
        actor: identity.data,
        origin,
        chatSource:
          origin === "agent" &&
          identity.data.kind !== "user" &&
          sessionTurnId &&
          action
            ? { actor: identity.data, turnId: sessionTurnId, action }
            : undefined,
        assertOwner,
        guard,
        assertCaller,
      };
      /** キューを待った後も、明示・既定のどちらの Workspace も同じ実体を指す必要がある。 */
      const checkCheckout = async (
        checkout: GitRepository,
        repositoryPath: string,
      ) => {
        const live = await resolveGitRepository(
          checkout.requestedWorkspacePath,
          explicit !== undefined,
        ).catch(() => null);
        if (
          !live ||
          repositoryPathKey(live.repositoryPath) !==
            repositoryPathKey(repositoryPath) ||
          live.root !== checkout.root
        )
          throw new LocalPrError(
            "REPOSITORY_CHANGED",
            "The workspace no longer belongs to this Local PR repository.",
          );
        return live;
      };
      /** 初回の保存を待ってから、既存PRと同じIDの操作へ合流する。 */
      const resolveAndPerform = async () => {
        guard();
        const id =
          savedRepositoryId ??
          (selected
            ? (await registry.findRepository(selected.repositoryPath))
                ?.repositoryId
            : undefined);
        if (!id && selected) {
          const live = await checkCheckout(selected, selected.repositoryPath);
          guard();
          if (request.operation === "pr_branches") {
            const data = await this.branches(live.root);
            guard();
            return {
              ...data,
              repositoryId: null,
              repositoryPath: live.repositoryPath,
            };
          }
          if (request.operation === "pr_create") {
            await assertCaller?.();
            guard();
            return this.create({ ...context, repository: live }, request.input);
          }
        }
        if (!id)
          throw new LocalPrError(
            "PR_REPOSITORY_UNAVAILABLE",
            "No repository was selected.",
          );
        return this.deps.repositoryOperations.runForId(id, async () => {
          guard();
          const registration = await registry.readRepository(id);
          if (!registration)
            throw new LocalPrError(
              "PR_REPOSITORY_UNAVAILABLE",
              "The saved repository is unavailable.",
            );
          const { repositoryPath } = registration;
          if (
            request.operation === "pr_request_approval" ||
            request.operation === "pr_set_review_contact" ||
            request.operation === "pr_reopen"
          ) {
            const record = requireLocalPr(
              await store.readLocalPr(
                id,
                request.input.prId,
                request.operation === "pr_reopen" && origin === "gui",
              ),
            );
            await assertCaller?.();
            const registeredContext = { ...context, repository: registration };
            if (request.operation === "pr_set_review_contact")
              return this.setReviewContact(
                registeredContext,
                record,
                request.input,
              );
            return request.operation === "pr_reopen"
              ? this.reopen(registeredContext, record, request.input.version)
              : this.requestApproval(registeredContext, record, request.input);
          }
          const live = selected
            ? await checkCheckout(selected, repositoryPath)
            : await this.resolveSavedRepository(repositoryPath);
          if (request.operation === "pr_create") await assertCaller?.();
          guard();
          const result = await this.perform(
            {
              ...context,
              repository: { ...live, ...registration },
            },
            request,
          );
          // 完了した変更には副作用があるが、失効した読み取り結果を呼び出し元に返してはならない。
          if (readOnly.has(operation)) guard();
          return result;
        });
      };
      const data = await (selected
        ? this.deps.repositoryOperations.runForPath(
            selected.repositoryPath,
            resolveAndPerform,
          )
        : resolveAndPerform());
      // 上で共通入力スキーマを適用し、振り分ける共用体の各要素を対応する操作に結び付けている。
      return { ok: true, data: data as LocalPrData<T> };
    } catch (error) {
      // 公開結果では、想定内の拒否と、書き込み結果が不明な場合を区別する。
      if (error instanceof LocalPrError)
        return {
          ok: false,
          code: error.code,
          message: error.message,
          effect: error.effect,
        };
      if (error instanceof RuntimeTurnInactiveError)
        return {
          ok: false,
          code: "RUNTIME_TURN_INACTIVE",
          message: error.message,
          effect: "none",
        };
      console.warn("Local PR operation failed", operation, error);
      return {
        ok: false,
        code: "LOCAL_PR_FAILED",
        message: "The Local PR operation could not be completed.",
        effect: "none",
      };
    }
  }

  /** 保存された場所を使い、別の Git ディレクトリへ暗黙には追従しない。 */
  private async resolveSavedRepository(
    repositoryPath: string,
  ): Promise<GitRepository> {
    return {
      root: await resolveSavedGitDirectory(repositoryPath),
      repositoryPath,
      workspacePath: repositoryPath,
      requestedWorkspacePath: repositoryPath,
    };
  }

  /** 保存済みの最新版だけを変更し、過去版・承認・差分の比較端点は変更しない。 */
  private async updateCondition(
    ctx: Execution<RegisteredRepository>,
    record: LocalPrRecord,
    entries: LocalPrData<"pr_conditions_list">["entries"],
    { version, change }: LocalPrInput<"pr_condition_update">,
  ): Promise<void> {
    requireOpenVersion(record, version);
    switch (change.action) {
      case "include": {
        const source = requireCurrentCondition(
          await ctx.store.readRepositoryConditions(record.repositoryId),
          {
            id: change.repositoryConditionId,
            expectedText: change.expectedText,
          },
        );
        if (entries.some((entry) => entry.id === source.id))
          throw new LocalPrError(
            "CONDITION_ALREADY_INCLUDED",
            "The repository condition is already included.",
          );
        entries.push(snapshotLocalPrCondition(source));
        break;
      }
      case "put": {
        const contents = newLocalPrConditionContents(change);
        if (!("id" in change)) {
          entries.push({ ...contents, origin: { kind: "pr" }, judgment: null });
          break;
        }
        const entry = requireCurrentCondition(entries, change);
        entries[entries.indexOf(entry)] = {
          ...entry,
          ...contents,
          judgment: entry.text === contents.text ? entry.judgment : null,
        };
        break;
      }
      case "remove":
        entries.splice(
          entries.indexOf(requireCurrentCondition(entries, change)),
          1,
        );
        break;
      case "judge": {
        const entry = requireCurrentCondition(entries, change);
        entry.judgment = {
          ...change.judgment,
          actor: ctx.actor,
          actorTitle: (await this.commentAuthorTitle(ctx.actor)) ?? null,
          judgedAt: new Date().toISOString(),
        };
        break;
      }
    }
    await ctx.assertCaller?.();
    await this.save(ctx, record, {
      summary: record.summary,
      approval: record.approval,
      conditions: entries,
    });
  }

  /** 版とコメントが取得できていれば、現在の Git が読めなくても履歴を返す。 */
  private async readDetail(
    store: LocalPrStore,
    repository: GitRepository | null,
    record: LocalPrRecord,
    origin: Origin,
    reconcile?: ReconcileReview,
    includeMergeAvailability = false,
  ): Promise<LocalPrDetail> {
    if (record.summary.state !== "open") {
      const current = repository
        ? await readLocalPrBranch(
            repository.root,
            record.summary.targetBranch,
          ).catch(() => null)
        : null;
      return detail(record, current, origin);
    }
    const latest = localPrVersion(
      record.versions,
      record.summary.latestVersion,
    );
    const observed = await this.observe(store, repository, record, latest);
    if (reconcile)
      await this.recordObservation(
        store,
        record.repositoryId,
        {
          ...record.summary,
          latest,
          revision: record.revision,
          observation: record.observation,
        },
        observed,
        reconcile,
      );
    const result = detail(
      record,
      observed.currentTargetCommit,
      origin,
      observed.review,
    );
    if (origin === "gui" || includeMergeAvailability) {
      const availability =
        repository && observed.currentTargetCommit
          ? await readLocalPrMergeAvailability(
              repository,
              record.summary.targetBranch,
              {
                ...latest,
                targetCommit: observed.currentTargetCommit,
              },
            )
          : { state: "unavailable" as const };
      result.mergeAvailability =
        origin === "gui" ? availability : { state: availability.state };
    }
    return result;
  }

  /** 表示対象の Open PR だけを照合し、repo の ref と親情報を一回の操作で共有する。 */
  private async readReviews(
    store: LocalPrStore,
    registry: RepositoryStore,
    selection: LocalPrInput<"review_prs">["entries"],
    assertOwner: () => void,
    reconcile = false,
  ): Promise<LocalPrData<"review_prs">> {
    const groups = new Map<string, Set<string>>();
    for (const { repositoryId, prId } of selection) {
      let ids = groups.get(repositoryId);
      if (!ids) groups.set(repositoryId, (ids = new Set()));
      ids.add(prId);
    }
    const entries: LocalPrData<"review_prs">["entries"] = [];
    let observationSaveFailed = false;
    for (const [repositoryId, ids] of groups) {
      /** 台帳と PR の組を待機後に読み、Git 確認には登録パスだけを使う。 */
      const read = async () => {
        assertOwner();
        const [rows, saved] = await Promise.all([
          store.listLocalPrStack(repositoryId),
          registry.readRepository(repositoryId),
        ]);
        const repository = saved
          ? await this.resolveSavedRepository(saved.repositoryPath).catch(
              () => null,
            )
          : null;
        const subjects = rows.filter(
          (row) => row.state === "open" && ids.has(row.id),
        );
        const batch: LocalPrReviewEntry[] = [];
        for (const { subject, observed } of await this.observeEntries(
          repository,
          rows,
          subjects,
        )) {
          entries.push(projectReviewEntry(repositoryId, subject, observed));
          if (
            reconcile &&
            !(await this.recordObservation(
              store,
              repositoryId,
              subject,
              observed,
              { assertOwner, batch },
            ))
          )
            observationSaveFailed = true;
        }
        if (reconcile) this.publishReviews(repositoryId, batch, assertOwner);
      };
      await this.deps.repositoryOperations.runForId(repositoryId, read);
    }
    if (observationSaveFailed)
      throw new LocalPrError(
        "REVIEW_REFRESH_FAILED",
        "The updated review status could not be saved. Retry the refresh.",
      );
    return { entries };
  }

  /** Git が欠けた行があっても、同じ repo の他の行と保存履歴を巻き込まない。 */
  private async observeEntries(
    repository: GitRepository | null,
    entries: LocalPrStackEntry[],
    subjects: LocalPrStackEntry[],
  ) {
    if (!subjects.length) return [];
    const findParent = createLocalPrStackIndex(entries);
    const parents = subjects.map(findParent);
    const refs = subjects.flatMap((subject, index) => {
      const parent = parents[index];
      return [
        subject.sourceBranch,
        subject.targetBranch,
        parent &&
        parent !== "ambiguous" &&
        !parent.requiresResubmit &&
        parent.state === "merged"
          ? parent.targetBranch
          : null,
      ].filter((ref) => ref !== null);
    });
    const root = repository?.root;
    const branchHeads = root
      ? await readLocalPrBranches(root, refs).catch(() => null)
      : null;
    const predict = repository
      ? createLocalPrMergePredictor(repository)
      : undefined;
    const results = [];
    for (const [index, subject] of subjects.entries()) {
      const observed = await observeLocalPr(
        repository,
        subject,
        subject.latest,
        subject.approval,
        parents[index],
        branchHeads ? async () => branchHeads : undefined,
        predict,
      );
      results.push({ subject, observed });
    }
    return results;
  }

  /** 過去の初回照会、同じ観測の繰り返し、通知の失敗を PR の変更から切り離す。 */
  private async recordObservation(
    store: LocalPrStore,
    repositoryId: string,
    subject: Pick<
      LocalPrStackEntry,
      | "id"
      | "title"
      | "targetBranch"
      | "latest"
      | "revision"
      | "observation"
      | "reviewContact"
    >,
    observed: LocalPrObservation,
    options: ReconcileReview,
  ) {
    let approvedTargetCommit = options.approvedTargetCommit;
    /** 配送の例外を照合・保存の失敗と区別する。 */
    const deliver = (
      target: string | null,
      changes: LocalPrReviewNotice["changes"],
    ) =>
      this.deliverReviewNotice(
        store,
        repositoryId,
        subject,
        target,
        changes,
        options,
      ).catch((error) =>
        console.warn("Local PR review delivery failed", error),
      );
    try {
      options.assertOwner();
      const before = lastAvailableObservation(subject.observation);
      const available = observed.review.state !== "unavailable";
      const next =
        options.savedObservation ??
        recordableObservation(
          observed,
          subject.latest.version,
          subject.observation,
        );
      if (
        !options.savedObservation &&
        !isDeepStrictEqual(next, subject.observation)
      ) {
        if (
          !(await store.saveLocalPrObservation(
            repositoryId,
            subject.id,
            subject.revision,
            next,
          ))
        )
          return false;
        options.assertOwner();
        const entry = projectReviewEntry(repositoryId, subject, observed);
        if (options.batch) options.batch.push(entry);
        else this.publishReviews(repositoryId, [entry], options.assertOwner);
      }

      const changes = new Set(options.changes);
      if (
        approvedTargetCommit &&
        approvedTargetCommit === observed.currentTargetCommit
      ) {
        changes.add("approved");
        approvedTargetCommit = undefined;
      }
      // 新版の明示提出で選んだ比較対象は、新版が出た後の先端移動ではない。
      const previousTarget =
        before?.version === next.version
          ? before.currentTargetCommit
          : before || options.submitted
            ? subject.latest.targetCommit
            : undefined;
      if (
        available &&
        previousTarget !== undefined &&
        previousTarget !== observed.currentTargetCommit
      )
        changes.add("target-changed");
      if (
        observed.review.state === "parent-merged" &&
        (before || options.initial) &&
        (before?.review.state !== "parent-merged" ||
          before.review.parent?.prId !== observed.review.parent?.prId)
      )
        changes.add("parent-merged");
      if (
        observed.review.state === "merge-conflict" &&
        (before || options.initial) &&
        (before?.review.state !== "merge-conflict" ||
          before.currentTargetCommit !== observed.currentTargetCommit ||
          before.version !== next.version)
      )
        changes.add("merge-conflict");
      if (changes.size)
        await deliver(observed.currentTargetCommit, [...changes]);
      return true;
    } catch (error) {
      console.warn("Local PR review observation failed", error);
      return false;
    } finally {
      // 表示の再照合・保存に失敗しても、確定した承認は保存した組で通知する。
      if (approvedTargetCommit)
        await deliver(approvedTargetCommit, ["approved"]);
    }
  }

  /** Git がなくても、保存済みの親子関係から影響する Open の子孫だけを更新する。 */
  private async reconcileStackChildren(
    ctx: Execution<RegisteredRepository>,
    parentId: string,
    repository: GitRepository | null,
  ) {
    await runWithoutRuntimeTurnAdmission(async () => {
      try {
        ctx.assertOwner();
        const { store } = ctx;
        const { repositoryId } = ctx.repository;
        const entries = await store.listLocalPrStack(repositoryId);
        const parent = entries.find(({ id }) => id === parentId);
        if (!parent?.sourceBranch) return;
        const visited = new Set([parentId]);
        const queue: LocalPrStackEntry[] = [parent];
        const children: LocalPrStackEntry[] = [];
        while (queue.length) {
          const current = queue.shift()!;
          if (!current.sourceBranch) continue;
          for (const entry of entries) {
            if (
              visited.has(entry.id) ||
              entry.state === "closed" ||
              entry.targetBranch !== current.sourceBranch ||
              (entry.latest.parentPrId !== current.id &&
                !current.submittedHeads.includes(entry.latest.targetCommit))
            )
              continue;
            visited.add(entry.id);
            if (entry.state === "open") children.push(entry);
            queue.push(entry);
          }
        }
        const batch: LocalPrReviewEntry[] = [];
        for (const { subject, observed } of await this.observeEntries(
          repository,
          entries,
          children,
        ))
          await this.recordObservation(store, repositoryId, subject, observed, {
            assertOwner: ctx.assertOwner,
            actor: ctx.actor,
            sourcePrId: parentId,
            batch,
          });
        this.publishReviews(repositoryId, batch, ctx.assertOwner);
      } catch (error) {
        console.warn("Local PR stack review update failed", error);
      }
    });
  }

  /** 先端の再照合では一覧の並びを変えず、影響した行を一つのイベントで更新する。 */
  private publishReviews(
    repositoryId: string,
    entries: LocalPrReviewEntry[],
    assertOwner: () => void,
  ): void {
    if (!entries.length) return;
    try {
      assertOwner();
      this.deps.onChanged(repositoryId, { kind: "reviewed", entries });
    } catch (error) {
      console.warn("Local PR review publication failed", error);
    }
  }

  /** GUI 再提出では、履歴にある最後の提出 Session を担当として使う。 */
  private async deliverReviewNotice(
    store: LocalPrStore,
    repositoryId: string,
    subject: Pick<
      LocalPrStackEntry,
      "id" | "title" | "targetBranch" | "latest" | "reviewContact"
    >,
    targetCommit: string | null,
    changes: LocalPrReviewNotice["changes"],
    { assertOwner, actor, sourcePrId }: ReconcileReview,
  ) {
    // 統合先の先端移動や宛先変更だけでは Agent Turn を起こさず、他の通知理由と重なった時だけ合わせて届ける。
    if (
      !this.deps.notifyReview ||
      !changes.some((change) => change !== "target-changed")
    )
      return;
    assertOwner();
    const submitter = subject.latest.submittedBy;
    const recipient =
      subject.reviewContact ??
      (submitter.kind === "user"
        ? await store.readLocalPrSubmitter(repositoryId, subject.id)
        : submitter);
    assertOwner();
    if (!recipient) return;
    await this.deps.notifyReview(
      recipient,
      {
        id: randomUUID(),
        prId: subject.id,
        title: subject.title,
        version: subject.latest.version,
        headCommit: subject.latest.headCommit,
        targetBranch: subject.targetBranch,
        targetCommit,
        changes,
      },
      subject.reviewContact && sourcePrId && sourcePrId !== subject.id
        ? undefined
        : actor,
      subject.reviewContact !== undefined,
    );
  }

  /** 既存の承認を含め、同じ保存スナップショットから比較対象を照合する。 */
  private async observe(
    store: LocalPrStore,
    repository: GitRepository | null,
    record: LocalPrRecord,
    latest: LocalPrVersion,
  ): Promise<LocalPrObservation> {
    const stack = repository
      ? await store.listLocalPrStack(record.repositoryId).catch(() => null)
      : null;
    return observeLocalPr(
      stack ? repository : null,
      record.summary,
      latest,
      record.approval,
      localPrStackParent({ ...record.summary, latest }, stack ?? []),
    );
  }

  /** 実行を止めた照合でも、初回の閲覧ではなく利用者の明示操作で見つかった変化を残す。 */
  private async reconcileBlocked(
    ctx: Execution,
    record: LocalPrRecord,
    latest: LocalPrVersion,
    observed: LocalPrObservation,
  ) {
    await this.recordObservation(
      ctx.store,
      record.repositoryId,
      {
        ...record.summary,
        latest,
        revision: record.revision,
        observation: record.observation,
      },
      observed,
      {
        assertOwner: ctx.assertOwner,
        actor: ctx.actor,
        initial: true,
      },
    );
  }

  /** 対象リポジトリについて捕捉した一つのストレージに、読み取りと変更を振り分ける。 */
  private async perform(
    ctx: Execution,
    request: GitCoreRequest,
  ): Promise<LocalPrData<LocalPrCoreOperation>> {
    const { root, repositoryId, repositoryPath } = ctx.repository;
    const { operation, input } = request;
    if (operation === "pr_branches")
      return { ...(await this.branches(root)), repositoryId, repositoryPath };
    if (operation === "pr_create") return this.create(ctx, input);

    // Agent の操作には、公開された返信を介しても下書きを返さない。
    const record = await ctx.store.readLocalPr(
      repositoryId,
      input.prId,
      ctx.origin === "gui",
    );
    ctx.guard();
    if (!record)
      throw new LocalPrError(
        "PR_NOT_FOUND",
        "The Local PR does not exist in this repository.",
      );
    switch (operation) {
      case "pr_submit":
        return this.submit(ctx, record, input);
      case "pr_update_description": {
        requireOpenVersion(record, input.expectedVersion);
        const current = await readLocalPrBranch(
          root,
          record.summary.targetBranch,
        );
        const summary = {
          ...this.touched(record),
          description: input.description,
        };
        await this.save(ctx, record, { summary, approval: record.approval });
        return detail({ ...record, summary }, current, ctx.origin);
      }
      case "pr_close": {
        requireOpenVersion(record, input.version);
        const current = await readLocalPrBranch(
          root,
          record.summary.targetBranch,
        );
        const summary = {
          ...record.summary,
          state: "closed",
          updatedAt: new Date().toISOString(),
          ...(record.summary.lastApprovalRequest && {
            lastApprovalRequest: {
              ...record.summary.lastApprovalRequest,
              active: false,
            },
          }),
        } as const;
        await this.save(ctx, record, { summary, approval: null });
        if (summary.sourceBranch)
          await this.reconcileStackChildren(ctx, summary.id, ctx.repository);
        return detail(
          { ...record, summary, approval: null },
          current,
          ctx.origin,
        );
      }
      case "approve": {
        const { expectedRepositoryPath, ...target } = input;
        if (
          expectedRepositoryPath !== undefined &&
          repositoryPathKey(expectedRepositoryPath) !==
            repositoryPathKey(record.repositoryPath)
        )
          throw new LocalPrError(
            "PR_APPROVAL_STALE",
            "The repository location changed. Review the current diff before approving.",
          );
        return this.approval(ctx, record, target, operation);
      }
      case "revoke":
        return this.approval(ctx, record, input, operation);
      case "pr_merge":
        return this.merge(ctx, record, input);
      case "post_comment":
        return this.postComment(
          ctx,
          record,
          input,
          input.requestId,
          input.draftId,
        );
      case "pr_comment": {
        const { senderTitle: _senderTitle, ...comment } =
          await this.postComment(ctx, record, input, input.requestId);
        return comment;
      }
      case "save_draft":
        return this.comment(
          ctx,
          record,
          input,
          true,
          "commentId" in input ? input.commentId : undefined,
        );
      case "discard_draft":
        this.requireDraft(record, input.commentId);
        await this.save(ctx, record, {
          summary: record.summary,
          approval: record.approval,
          deleteDraft: input.commentId,
        });
        return { commentId: input.commentId };
      case "publish_drafts": {
        if (new Set(input.commentIds).size !== input.commentIds.length) {
          throw new LocalPrError(
            "INVALID_REQUEST",
            "Select each draft only once.",
          );
        }
        const summary = this.touched(record);
        const comments = input.commentIds.map((id) => ({
          ...this.requireDraft(record, id),
          draft: false,
          updatedAt: summary.updatedAt,
        }));
        await this.save(ctx, record, {
          summary,
          approval: record.approval,
          comments,
        });
        return { comments };
      }
    }
  }

  /** ローカルコミットだけを列挙し、まだコミットがないブランチも含めて、所有ワークスペースの HEAD を特定する。 */
  private async branches(
    root: string,
  ): Promise<
    Omit<LocalPrData<"pr_branches">, "repositoryId" | "repositoryPath">
  > {
    const [refs, head, headBranch] = await Promise.all([
      localPrGit(root, [
        "for-each-ref",
        "--format=%(refname)%00%(objectname)%00%(objecttype)%00%(symref)",
        "refs/heads",
      ]),
      runLocalPrGit(root, [
        "rev-parse",
        "--verify",
        "--quiet",
        "HEAD^{commit}",
      ]),
      runLocalPrGit(root, ["symbolic-ref", "--quiet", "HEAD"]),
    ]);
    if (head.code > 1 || headBranch.code > 1)
      throw new LocalPrError(
        "GIT_FAILED",
        head.stderr || headBranch.stderr || "Git could not read HEAD.",
      );
    const branches = gitUtf8(refs)
      .split(/\r?\n/u)
      .map((line) => line.split("\0"))
      .filter(
        ([ref, , type, symref]) =>
          ref.startsWith("refs/heads/") && type === "commit" && !symref,
      )
      .map(([ref, oid]) => ({ ref, commit: gitObjectId(oid) }));
    const symbolic = headBranch.code === 0 ? gitLine(headBranch.stdout) : null;
    return {
      branches,
      head: head.code === 0 ? gitObjectId(gitLine(head.stdout)) : null,
      headBranch: symbolic?.startsWith("refs/heads/") ? symbolic : null,
    };
  }

  /** ローカルの編集をコミットも stash もせず、不変の初版を作る。 */
  private async create(
    ctx: Execution<GitRepository & { repositoryId?: string }>,
    input: LocalPrInput<"pr_create">,
  ): Promise<LocalPrDetail> {
    const { root, repositoryId, repositoryPath } = ctx.repository;
    await validateLocalPrBranch(root, input.targetBranch);
    if (input.sourceBranch)
      await validateLocalPrBranch(root, input.sourceBranch);
    const version = await this.capture(
      ctx,
      input.targetBranch,
      input.sourceBranch ?? null,
      1,
      input,
    );
    const summary: LocalPrSummary = {
      id: randomUUID(),
      sourceBranch: input.sourceBranch ?? null,
      targetBranch: input.targetBranch,
      title: input.title,
      description: input.description ?? "",
      createdBy: ctx.actor,
      createdAt: version.submittedAt,
      updatedAt: version.submittedAt,
      state: "open",
      latestVersion: 1,
      mergedCommit: null,
    };
    const parent = repositoryId
      ? localPrStackParent(
          { ...summary, latest: version },
          await ctx.store.listLocalPrStack(repositoryId),
        )
      : null;
    if (parent && parent !== "ambiguous") version.parentPrId = parent.id;
    await this.pin(ctx, summary.id, version);
    ctx.guard();
    let registration: RegisteredRepository;
    try {
      registration = await ctx.store.createLocalPr(
        { repositoryId, repositoryPath },
        summary,
        version,
        ctx.chatSource,
        input.notifyOnCiCompletion,
      );
    } catch (error) {
      // 保存前にコミットを固定し、書き込み結果が不明でもそのコミットオブジェクトが孤立しないようにする。
      const failure = storeWriteError(error);
      if (failure.effect === "unknown") this.changed(ctx, summary.id);
      throw failure;
    }
    const registeredContext: Execution = {
      ...ctx,
      repository: { ...ctx.repository, ...registration },
    };
    /** 初回保存後の照合から、既存 PR と同じ固定 ID の順番に入る。 */
    const publish = async () => {
      this.changed(registeredContext, summary.id, {
        kind: "created",
        pr: summary,
      });
      if (summary.sourceBranch)
        await this.reconcileStackChildren(
          registeredContext,
          summary.id,
          registeredContext.repository,
        );
      return this.readDetail(
        ctx.store,
        registeredContext.repository,
        {
          ...registration,
          revision: 1,
          notifyOnCiCompletion: input.notifyOnCiCompletion === true,
          summary,
          approval: null,
          versions: [version],
          comments: [],
        },
        ctx.origin,
        {
          assertOwner: ctx.assertOwner,
          initial: true,
          submitted: true,
          actor: ctx.actor,
        },
      );
    };
    return repositoryId
      ? publish()
      : this.deps.repositoryOperations.runForId(
          registration.repositoryId,
          publish,
        );
  }

  /** 再提出と明示的な retarget は、過去の版・コメントや PR ID を動かさずに新版を作る。 */
  private async submit(
    ctx: Execution,
    record: LocalPrRecord,
    input: LocalPrInput<"pr_submit">,
  ): Promise<LocalPrDetail> {
    const latest = requireOpenVersion(record, input.expectedVersion);
    const targetBranch = input.targetBranch ?? record.summary.targetBranch;
    const retargeting = targetBranch !== record.summary.targetBranch;
    const stack = await ctx.store.listLocalPrStack(record.repositoryId);
    if (retargeting) {
      await validateLocalPrBranch(ctx.repository.root, targetBranch);
    }
    const version = await this.capture(
      ctx,
      targetBranch,
      record.summary.sourceBranch,
      latest.version + 1,
      input,
    );
    const closedParent =
      !retargeting &&
      latest.parentPrId &&
      stack.some(
        (entry) => entry.id === latest.parentPrId && entry.state === "closed",
      );
    if (!retargeting && latest.parentPrId && !closedParent)
      version.parentPrId = latest.parentPrId;
    const parent = localPrStackParent(
      { ...record.summary, targetBranch, latest: version },
      stack,
    );
    if (closedParent && parent === "ambiguous")
      throw new LocalPrError(
        "STACK_TARGET_REQUIRED",
        "Check the parent PR and target branch.",
      );
    if (parent && parent !== "ambiguous") version.parentPrId = parent.id;
    if (
      !retargeting &&
      version.headCommit === latest.headCommit &&
      version.targetCommit === latest.targetCommit &&
      version.parentPrId === latest.parentPrId &&
      (!record.approval ||
        record.approval.targetCommit === latest.targetCommit) &&
      (version.sourceCommit ?? null) ===
        (latest.sourceCommit ??
          (record.summary.sourceBranch ? latest.headCommit : null))
    ) {
      throw new LocalPrError(
        "VERSION_UNCHANGED",
        "The submitted and target commits have not changed.",
      );
    }
    const summary = {
      ...record.summary,
      targetBranch,
      description: input.description ?? record.summary.description,
      latestVersion: version.version,
      updatedAt: version.submittedAt,
    };
    await this.pin(ctx, record.summary.id, version);
    await this.save(ctx, record, {
      summary,
      approval: null,
      version,
      ...(retargeting
        ? { previousTargetBranch: record.summary.targetBranch }
        : {}),
    });
    if (retargeting && summary.sourceBranch)
      await this.reconcileStackChildren(ctx, summary.id, ctx.repository);
    return this.readDetail(
      ctx.store,
      ctx.repository,
      {
        ...record,
        revision: record.revision + 1,
        summary,
        approval: null,
        versions: [...record.versions, version],
      },
      ctx.origin,
      {
        assertOwner: ctx.assertOwner,
        initial: true,
        submitted: true,
        actor: ctx.actor,
        changes: retargeting ? ["target-changed"] : [],
      },
    );
  }

  /** 選択された head をブランチの先端で置き換えずに、現在のマージ先とマージベースを読む。 */
  private async capture(
    ctx: Execution<GitRepository>,
    branch: string,
    sourceBranch: string | null,
    version: number,
    input: {
      headCommit: string;
      expectedTargetCommit?: string;
      expectedSourceCommit?: string;
    },
  ): Promise<LocalPrVersion> {
    const { root } = ctx.repository;
    const { targetCommit, sourceCommit } = await readReviewBranches(root, {
      targetBranch: branch,
      sourceBranch,
    });
    if (!targetCommit)
      throw new LocalPrError(
        "BRANCH_NOT_FOUND",
        "The target branch no longer exists.",
      );
    if (sourceBranch && !sourceCommit)
      throw new LocalPrError(
        "BRANCH_NOT_FOUND",
        "The source branch no longer exists.",
      );
    if (
      input.expectedTargetCommit &&
      input.expectedTargetCommit !== targetCommit
    ) {
      throw new LocalPrError(
        "TARGET_CHANGED",
        "The target branch moved. Refresh the target and resubmit.",
      );
    }
    if (
      input.expectedSourceCommit &&
      input.expectedSourceCommit !== sourceCommit
    )
      throw new LocalPrError(
        "SOURCE_CHANGED",
        "The source branch moved. Refresh and select the changes again.",
      );
    await verifyLocalPrCommit(root, input.headCommit);
    const base = await runLocalPrGit(root, [
      "merge-base",
      targetCommit,
      input.headCommit,
    ]);
    if (base.code === 1)
      throw new LocalPrError(
        "NO_MERGE_BASE",
        "The submitted and target commits have no common Git ancestor.",
      );
    if (base.code !== 0)
      throw new LocalPrError(
        "GIT_FAILED",
        base.stderr || "Git could not determine the merge base.",
      );
    return {
      version,
      targetCommit,
      headCommit: input.headCommit,
      mergeBaseCommit: gitObjectId(gitLine(base.stdout)),
      targetBranch: branch,
      ...(sourceCommit ? { sourceCommit } : {}),
      submittedAt: new Date().toISOString(),
      submittedBy: ctx.actor,
    };
  }

  /** 通常の Git ref を使い、ブランチ削除やオブジェクトの刈り込み後も過去の提出版を保持する。 */
  private async pin(
    ctx: Execution<GitRepository>,
    prId: string,
    version: LocalPrVersion,
  ): Promise<void> {
    const commits = new Set(
      [version.headCommit, version.targetCommit, version.mergeBaseCommit].map(
        gitObjectId,
      ),
    );
    const refUpdates = [...commits].map(
      (commit) => `update refs/withmate/local-pr/${prId}/${commit} ${commit}`,
    );
    ctx.guard();
    await localPrGit(
      ctx.repository.root,
      ["update-ref", "--stdin"],
      refUpdates.join("\n") + "\n",
    );
  }

  /** 提出版と依頼履歴は残し、前回 Open 時の承認や観測は持ち越さない。 */
  private async reopen(
    ctx: Execution<RegisteredRepository>,
    record: LocalPrRecord,
    version: number,
  ): Promise<LocalPrDetail> {
    ctx.guard();
    if (record.summary.state !== "closed")
      throw new LocalPrError(
        "PR_NOT_CLOSED",
        "Only a closed, unmerged PR can be reopened.",
      );
    const latest = requireLatestVersion(record, version);
    const summary = { ...this.touched(record), state: "open" } as const;
    const reopened = { ...record, summary, approval: null };
    const repository = await this.resolveSavedRepository(
      record.repositoryPath,
    ).catch(() => null);
    const observed = await this.observe(
      ctx.store,
      repository,
      reopened,
      latest,
    );
    await ctx.assertCaller?.();
    await this.save(ctx, record, {
      summary,
      approval: null,
      observation: recordableObservation(observed, version),
    });
    if (summary.sourceBranch)
      await this.reconcileStackChildren(ctx, summary.id, repository);
    return detail(
      reopened,
      observed.currentTargetCommit,
      ctx.origin,
      observed.review,
    );
  }

  /** 窓口だけを保存し、レビューの観測履歴や承認には触れない。 */
  private async setReviewContact(
    ctx: Execution<RegisteredRepository>,
    record: LocalPrRecord,
    input: LocalPrInput<"pr_set_review_contact">,
  ): Promise<LocalPrData<"pr_set_review_contact">> {
    const { actor } = ctx;
    const creator = record.summary.createdBy;
    // GUI 起票では最初の Session 提出を担当の起点にし、窓口や後続の提出で変更権限を移さない。
    const responsible =
      creator.kind === "user"
        ? record.versions
            .map(({ submittedBy }) => submittedBy)
            .find((submittedBy) => submittedBy.kind !== "user")
        : creator;
    if (actor.kind === "user" || !responsible)
      throw new LocalPrError(
        "PR_FORBIDDEN",
        "This PR has no Session responsible for its review contact.",
      );
    const { actor: editor, target: owner } = await this.deps.readSessionScope(
      actor,
      { target: responsible },
    );
    if (
      !editor ||
      !matchesRelatedSession(editor, actor) ||
      !owner ||
      !matchesRelatedSession(owner, responsible) ||
      owner.rootSessionId !== editor.rootSessionId
    )
      throw new LocalPrError(
        "PR_FORBIDDEN",
        "Only the PR's responsible Crew can change its review contact.",
      );
    if (input.contact) {
      const { actor: current, target: contact } =
        await this.deps.readSessionScope(actor, { target: input.contact });
      if (
        !current ||
        !matchesRelatedSession(current, actor) ||
        current.rootSessionId !== owner.rootSessionId ||
        !contact ||
        !matchesRelatedSession(contact, input.contact) ||
        contact.rootSessionId !== owner.rootSessionId ||
        contact.managedCaller
      )
        throw new LocalPrError(
          "SESSION_NOT_FOUND",
          "Select a current normal Session in the PR's responsible Crew.",
        );
    }
    ctx.assertOwner();
    await ctx.assertCaller?.();
    const { reviewContact, ...summary } = record.summary;
    if (!isDeepStrictEqual(reviewContact ?? null, input.contact))
      await this.save(ctx, record, {
        summary: input.contact
          ? { ...summary, reviewContact: input.contact }
          : summary,
        approval: record.approval,
      });
    return input;
  }

  /** 依頼状態は版に、OS 通知は明示依頼時に確認できたコミットの組に結び付ける。 */
  private async requestApproval(
    ctx: Execution<RegisteredRepository>,
    record: LocalPrRecord,
    input: LocalPrInput<"pr_request_approval">,
  ): Promise<LocalPrData<"pr_request_approval">> {
    ctx.guard();
    const latest = requireOpenVersion(record, input.version);
    const alreadyRequested =
      projectLocalPrApprovalRequest(record.summary) === "awaiting-approval";
    const repository = await this.resolveSavedRepository(
      record.repositoryPath,
    ).catch(() => null);
    const observed = await this.observe(ctx.store, repository, record, latest);
    await ctx.assertCaller?.();
    const targetCommit = observed.currentTargetCommit;
    if (
      input.expectedTargetCommit &&
      input.expectedTargetCommit !== targetCommit
    )
      throw new LocalPrError(
        "TARGET_CHANGED",
        "Review the current target commit before requesting approval.",
      );
    const notifiedPairs = record.summary.notifiedApprovalPairs ?? [];
    const notificationPair =
      targetCommit &&
      !observed.review.approved &&
      !notifiedPairs.some(
        (pair) =>
          pair.headCommit === latest.headCommit &&
          pair.targetCommit === targetCommit,
      )
        ? { headCommit: latest.headCommit, targetCommit }
        : null;
    const savedObservation =
      !alreadyRequested || notificationPair
        ? recordableObservation(observed, latest.version, record.observation)
        : undefined;
    const subject = {
      ...record.summary,
      latest,
      revision: record.revision,
      observation: record.observation,
    };
    if (savedObservation) {
      await this.save(ctx, record, {
        summary: {
          ...(alreadyRequested ? record.summary : this.touched(record)),
          lastApprovalRequest: { version: input.version, active: true },
          notifiedApprovalPairs: notificationPair
            ? [...notifiedPairs, notificationPair]
            : notifiedPairs,
        },
        approval: record.approval,
        observation: savedObservation,
        notifyApprovalRequest: notificationPair !== null,
      });
      // 再依頼と一緒に観測を保存した場合も、従来の一覧向け通知を維持する。
      if (
        alreadyRequested &&
        !isDeepStrictEqual(savedObservation, record.observation)
      )
        this.publishReviews(
          record.repositoryId,
          [projectReviewEntry(record.repositoryId, subject, observed)],
          ctx.assertOwner,
        );
    }
    await this.recordObservation(
      ctx.store,
      record.repositoryId,
      subject,
      observed,
      {
        assertOwner: ctx.assertOwner,
        actor: ctx.actor,
        savedObservation,
      },
    );
    return { prId: input.prId, version: input.version };
  }

  /** 古くなった GUI 承認の組は取り消せるが、変更されたマージ先の承認には使えない。 */
  private async approval(
    ctx: Execution,
    record: LocalPrRecord,
    input: ApprovalTuple,
    operation: "approve" | "revoke",
  ): Promise<LocalPrDetail> {
    const version = requireOpenVersion(record, input.version);
    if (operation === "approve") {
      const observed = await this.observe(
        ctx.store,
        ctx.repository,
        record,
        version,
      );
      if (!sameLocalPrApproval(observed.review.approvalTarget, input)) {
        await this.reconcileBlocked(ctx, record, version, observed);
        throw !observed.review.approvalTarget
          ? reviewBlocked(observed)
          : new LocalPrError(
              version.headCommit !== input.headCommit
                ? "VERSION_CHANGED"
                : "TARGET_CHANGED",
              "Review the current comparison before approving.",
            );
      }
      await ctx.assertCaller?.();
      await requireLocalPrReviewRefs(
        ctx.repository.root,
        record.summary,
        observed,
      );
    } else if (
      !sameLocalPrApproval(
        record.approval ?? { ...version, prId: input.prId },
        input,
      )
    ) {
      throw new LocalPrError(
        "VERSION_CHANGED",
        "The requested commits do not match the recorded approval.",
      );
    } else {
      await ctx.assertCaller?.();
    }
    const summary = this.touched(record);
    const approval =
      operation === "approve"
        ? { ...input, approvedAt: summary.updatedAt }
        : null;
    await this.save(ctx, record, { summary, approval });
    return this.readDetail(
      ctx.store,
      ctx.repository,
      { ...record, revision: record.revision + 1, summary, approval },
      ctx.origin,
      {
        assertOwner: ctx.assertOwner,
        ...(approval && !sameLocalPrApproval(record.approval, approval)
          ? { approvedTargetCommit: approval.targetCommit }
          : {}),
        changes:
          operation === "revoke" && record.approval ? ["approval-revoked"] : [],
      },
    );
  }

  /** GUI 承認の組と Git のマージ先を、アプリケーションの同じ直列化の範囲内で検証する。 */
  private async merge(
    ctx: Execution,
    record: LocalPrRecord,
    input: LocalPrInput<"pr_merge">,
  ): Promise<LocalPrDetail> {
    const version = requireOpenVersion(record, input.version);
    const branch = record.summary.targetBranch;
    const approval = record.approval;
    const observed = await this.observe(
      ctx.store,
      ctx.repository,
      record,
      version,
    );
    const effective = observed.review.approvalTarget;
    if (
      !effective ||
      !approval ||
      !observed.review.approved ||
      (input.expectedTargetCommit &&
        input.expectedTargetCommit !== effective.targetCommit)
    ) {
      await this.reconcileBlocked(ctx, record, version, observed);
      if (!effective) throw reviewBlocked(observed);
      if (!approval)
        throw new LocalPrError(
          "APPROVAL_REQUIRED",
          "The current version needs approval from the Local PR window.",
        );
      throw new LocalPrError(
        "TARGET_CHANGED",
        "The current comparison needs its own approval from the Local PR window.",
      );
    }
    let mergedCommit: string;
    try {
      mergedCommit = await mergeLocalPr(
        ctx.repository,
        branch,
        { ...version, targetCommit: effective.targetCommit },
        this.deps.mergeWorktreeDirectory,
        ctx.guard,
        async () => {
          await ctx.assertCaller?.();
          await requireLocalPrReviewRefs(
            ctx.repository.root,
            record.summary,
            observed,
          );
        },
      );
    } catch (error) {
      // Git の実行結果が不明でも、他のウィンドウから見える worktree やマージ先の先端が変わっている可能性がある。
      if (error instanceof LocalPrError && error.effect === "unknown") {
        this.changed(ctx, record.summary.id);
        // 予測不能だった組でも、今回 Git が実際に残した競合は一度だけ通知する。
        if (error.code === "MERGE_CONFLICT")
          await runWithoutRuntimeTurnAdmission(() =>
            this.deliverReviewNotice(
              ctx.store,
              record.repositoryId,
              {
                ...record.summary,
                latest: version,
              },
              effective.targetCommit,
              ["merge-conflict"],
              {
                assertOwner: ctx.assertOwner,
                actor: ctx.actor,
              },
            ),
          ).catch((failure) =>
            console.warn("Local PR conflict delivery failed", failure),
          );
      }
      throw error;
    }
    const summary = {
      ...this.touched(record),
      state: "merged",
      mergedCommit,
    } as const;
    try {
      // Git の変更は確定済み。開始した Agent の Turn がここで終わっても結果を記録する。
      await runWithoutRuntimeTurnAdmission(() =>
        this.save(ctx, record, { summary, approval }, true),
      );
    } catch {
      // SQLite と Git はトランザクションを共有できない。ref の更新が確認できた後は、副作用のない拒否として扱わない。
      this.changed(ctx, summary.id);
      throw new LocalPrError(
        "MERGE_EFFECT_UNKNOWN",
        `Git updated ${branch} to ${mergedCommit}, but the PR store did not confirm the merge. Refresh and inspect the branch before retrying.`,
        "unknown",
      );
    }
    await runWithoutRuntimeTurnAdmission(async () => {
      try {
        ctx.assertOwner();
        const entries = await ctx.store.listLocalPrStack(
          ctx.repository.repositoryId,
        );
        const parent = entries.find((item) => item.id === summary.id);
        const findParent = createLocalPrStackIndex(entries);
        const subjects = entries.filter(
          (entry) =>
            entry.state === "open" &&
            (entry.targetBranch === branch ||
              (parent && findParent(entry) === parent)),
        );
        const batch: LocalPrReviewEntry[] = [];
        for (const { subject, observed: next } of await this.observeEntries(
          ctx.repository,
          entries,
          subjects,
        )) {
          const before = lastAvailableObservation(subject.observation);
          const changes: LocalPrReviewNotice["changes"] = [];
          if (
            subject.targetBranch === branch &&
            next.currentTargetCommit === mergedCommit &&
            !before
          )
            changes.push("target-changed");
          if (
            next.review.state === "parent-merged" &&
            next.review.parent?.prId === summary.id &&
            before?.review.state !== "parent-merged"
          )
            changes.push("parent-merged");
          await this.recordObservation(
            ctx.store,
            ctx.repository.repositoryId,
            subject,
            next,
            {
              assertOwner: ctx.assertOwner,
              initial: true,
              actor: ctx.actor,
              sourcePrId: summary.id,
              changes,
              batch,
            },
          );
        }
        this.publishReviews(
          ctx.repository.repositoryId,
          batch,
          ctx.assertOwner,
        );
      } catch (error) {
        console.warn("Local PR merge follow-up failed", error);
      }
    });
    return detail({ ...record, summary }, mergedCommit, ctx.origin);
  }

  /** 同じ投稿 ID では同じ公開コメントを返し、本文や対象を変えた再利用を拒否する。 */
  private async postComment(
    ctx: Execution,
    record: LocalPrRecord,
    input: CommentInput,
    requestId?: string,
    draftId?: string,
  ): Promise<LocalPrComment> {
    if (requestId === undefined) return this.comment(ctx, record, input, false);
    const previous = record.comments.find(
      (comment) => comment.id === requestId,
    );
    if (previous && !(draftId && previous.draft)) {
      // requestId はコメントそのものの ID でもある。公開済み行を再書き込みしない。
      if (
        !isDeepStrictEqual(
          previous.author,
          ctx.origin === "gui" ? { kind: "user" } : ctx.actor,
        ) ||
        previous.draft ||
        previous.body !== input.body ||
        previous.version !== input.version ||
        previous.replyTo !== (input.replyTo ?? null) ||
        (input.anchor !== undefined &&
          !sameAnchor(previous.anchor, input.anchor)) ||
        (!input.replyTo &&
          input.anchor === undefined &&
          previous.anchor !== null)
      )
        throw commentRequestConflict();
      await ctx.assertCaller?.();
      ctx.guard();
      const {
        recipient: _recipient,
        senderTitle: _senderTitle,
        ...published
      } = previous;
      return published;
    }
    return this.comment(ctx, record, input, false, draftId, requestId);
  }

  /** コメントを保存する前に、公開された返信先と、後から変わらない下書きの位置を解決する。 */
  private async comment(
    ctx: Execution,
    record: LocalPrRecord,
    input: CommentInput,
    draft: boolean,
    commentId?: string,
    postId?: string,
  ): Promise<LocalPrComment> {
    const prior = commentId ? this.requireDraft(record, commentId) : null;
    localPrVersion(record.versions, input.version);
    if (
      prior &&
      (prior.version !== input.version ||
        (input.anchor && !sameAnchor(prior.anchor, input.anchor)) ||
        (input.replyTo && input.replyTo !== prior.replyTo))
    ) {
      throw new LocalPrError(
        "INVALID_ANCHOR",
        "An existing draft keeps its original version and location.",
      );
    }
    const replyTo = prior?.replyTo ?? input.replyTo ?? null;
    let anchor = prior?.anchor ?? input.anchor ?? null;
    if (replyTo) {
      const parent = record.comments.find(
        (comment) => comment.id === replyTo && !comment.draft,
      );
      if (!parent || parent.version !== input.version) {
        throw new LocalPrError(
          "REPLY_NOT_FOUND",
          "Reply to a published comment in the selected version.",
        );
      }
      if (anchor && !sameAnchor(parent.anchor, anchor)) {
        throw new LocalPrError(
          "INVALID_ANCHOR",
          "A reply has the same location as its parent comment.",
        );
      }
      anchor = parent.anchor;
    } else if (anchor && !prior) {
      // 返信や編集の位置は、元のコメントを作成したときに検証済み。
      await validateLocalPrAnchor(
        this.readDiff,
        ctx.repository.root,
        record.versions,
        record.summary.id,
        input.version,
        anchor,
      );
    }
    // 非公開の下書きを編集しても、公開概要の最終活動日時は変更しない。
    const stamp = new Date().toISOString();
    const summary = draft
      ? record.summary
      : { ...record.summary, updatedAt: stamp };
    const senderTitle =
      ctx.origin === "agent"
        ? await this.commentAuthorTitle(ctx.actor)
        : undefined;
    const comment: LocalPrComment = {
      id: postId ?? prior?.id ?? randomUUID(),
      version: input.version,
      anchor,
      replyTo,
      body: input.body,
      author: ctx.origin === "gui" ? { kind: "user" } : ctx.actor,
      draft,
      createdAt: prior?.createdAt ?? stamp,
      updatedAt: stamp,
      ...(senderTitle ? { senderTitle } : {}),
    };
    await this.save(ctx, record, {
      summary,
      approval: record.approval,
      comments: [comment],
      ...(ctx.origin === "agent" && postId
        ? { newCommentRequestId: postId }
        : {}),
    });
    return comment;
  }

  /** 名前を取得できなくてもコメント本文の保存は妨げない。 */
  private async commentAuthorTitle(
    author: LocalPrActor,
  ): Promise<string | undefined> {
    if (author.kind === "user") return undefined;
    const title = await this.deps
      .readCommentAuthorTitle?.(author)
      .catch(() => null);
    return title?.trim() || undefined;
  }

  /** この PR に属する GUI の下書きだけが、編集・公開・破棄の対象になることを確認する。 */
  private requireDraft(record: LocalPrRecord, id: string): LocalPrComment {
    const comment = record.comments.find(
      (item) => item.draft && item.id === id,
    );
    if (!comment)
      throw new LocalPrError(
        "DRAFT_NOT_FOUND",
        "The selected Local PR draft does not exist.",
      );
    return comment;
  }

  /** 保存された PR の識別情報は変えず、時系列のレビュー索引を更新する。 */
  private touched(record: LocalPrRecord): LocalPrSummary {
    return { ...record.summary, updatedAt: new Date().toISOString() };
  }

  /** SQLite の比較・交換で保存し、変更があった場合か、結果の受信が不確かな場合だけリポジトリのリスナーに通知する。 */
  private async save(
    ctx: Execution<RegisteredRepository>,
    record: LocalPrRecord,
    change: LocalPrChange,
    finishingMerge = false,
  ): Promise<void> {
    if (finishingMerge) ctx.assertOwner();
    else ctx.guard();
    let saved: Awaited<ReturnType<LocalPrStore["saveLocalPr"]>>;
    try {
      saved = await ctx.store.saveLocalPr(
        ctx.repository.repositoryId,
        record.revision,
        ctx.chatSource ? { ...change, chatSource: ctx.chatSource } : change,
        finishingMerge,
      );
    } catch (error) {
      // 接続が中断されても、トランザクションがロールバックされたとは限らない。
      const failure = storeWriteError(error);
      if (failure.effect === "unknown" && !finishingMerge)
        this.changed(ctx, change.summary.id);
      throw failure;
    }
    if (saved === "comment-request-conflict") throw commentRequestConflict();
    if (!saved)
      throw new LocalPrError(
        "PR_CHANGED",
        "The PR changed while this operation was running. Refresh it and try again.",
      );
    this.changed(
      ctx,
      change.summary.id,
      change.version
        ? { kind: "submitted", pr: change.summary }
        : change.summary.state !== record.summary.state
          ? { kind: "state", pr: change.summary }
          : change.notifyApprovalRequest ||
              (projectLocalPrApprovalRequest(change.summary) ===
                "awaiting-approval" &&
                projectLocalPrApprovalRequest(record.summary) !==
                  "awaiting-approval")
            ? {
                kind: "approval-requested",
                pr: change.summary,
                notifyUser: change.notifyApprovalRequest === true,
              }
            : { kind: "updated" },
    );
  }

  /** ウィンドウ通知の失敗を理由に、確定済みの書き込みを拒否として扱わない。 */
  private changed(
    ctx: Execution<Partial<RegisteredRepository>>,
    prId: string,
    event: LocalPrChangeEvent = { kind: "invalidated" },
  ): void {
    try {
      ctx.assertOwner();
      this.deps.onChanged(
        ctx.repository.repositoryId,
        event,
        prId,
        ctx.repository.repositoryPath,
      );
      if (event.kind !== "invalidated" && ctx.chatSource)
        this.deps.onChatLinkSaved?.(ctx.chatSource.actor);
    } catch (error) {
      // 開き直すか再読み込みすれば、Git と SQLite の正本の状態を取得できる。
      console.warn("Local PR change notification failed", error);
    }
  }
}
