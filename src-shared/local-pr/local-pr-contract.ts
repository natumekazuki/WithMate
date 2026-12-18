import { z } from "zod";
import type {
  SessionFileChunkResult,
  SessionFileDescriptor,
  SessionImageChunkRequest,
} from "../file-explorer/file-explorer-contract.js";
import { sessionTargetSchema } from "../session/session-target.js";
import {
  localPrCiDefinitionSchema,
  localPrCiLogLimit,
  localPrCiRunSchema,
} from "./local-pr-ci-contract.js";
import {
  localPrConditionContents,
  localPrConditionFilter,
  localPrConditionJudgment,
  localPrConditionOrigin,
  localPrConditionOutcome,
  localPrConditionOutOfScope,
  localPrConditionText,
} from "./local-pr-conditions.js";

const id = z.uuid();
/** PRの名前や本文に許容長を設定し、空白だけの入力を拒否する。 */
const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => !!value.trim());
const stamp = z.string();
const version = z.number().int().positive();
const path = z
  .string()
  .min(1)
  .max(32768)
  .refine((value) => !value.includes("\0"));
const branch = z
  .string()
  .regex(/^refs\/heads\/.+$/u)
  .max(1024);
/** 省略形やブランチ名を受け付けず、完全なGitコミットIDだけを検証する。 */
export const localPrCommitSchema = z
  .string()
  .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);
const prId = { prId: id };
/** 対象を指定して共通の PR Window を開くときに使う識別子。 */
export const localPrWindowTargetSchema = z.strictObject(prId);
/** Home と通知から同じ画面を開くときの任意の選択対象。 */
export type LocalPrWindowTarget = z.infer<typeof localPrWindowTargetSchema>;
const prVersion = { ...prId, version };
const ciRun = { ...prVersion, runId: id };
/** Session を起動しない GUI 作成も含む、保存時の来歴。 */
export const localPrActorSchema = z.union([
  sessionTargetSchema,
  z.strictObject({ kind: z.literal("user") }),
]);
/** PR の書き込み元。認可済みの境界で決定し、要求の本文からは取得しない。 */
export type LocalPrActor = z.infer<typeof localPrActorSchema>;

/** 版には、レビュー対象の差分に使った両側の先端コミットとマージベースを固定する。 */
export const localPrVersionSchema = z.strictObject({
  version,
  headCommit: localPrCommitSchema,
  targetCommit: localPrCommitSchema,
  mergeBaseCommit: localPrCommitSchema,
  targetBranch: branch.optional(),
  sourceCommit: localPrCommitSchema.optional(),
  parentPrId: id.optional(),
  submittedAt: stamp,
  submittedBy: localPrActorSchema,
});

/** アンカーは、固定された比較の片側にあるファイル、またはその行範囲を指す。 */
export const localPrAnchorSchema = z
  .strictObject({
    mode: z.enum(["full", "previous"]),
    path,
    side: z.enum(["before", "after"]),
    startLine: z
      .number()
      .int()
      .positive()
      .max(Number.MAX_SAFE_INTEGER)
      .nullable(),
    endLine: z
      .number()
      .int()
      .positive()
      .max(Number.MAX_SAFE_INTEGER)
      .nullable(),
  })
  .refine(
    (input) =>
      input.startLine === null
        ? input.endLine === null
        : input.endLine !== null && input.startLine <= input.endLine,
    "Use two null line values for a file comment or an ordered pair of line numbers.",
  );

/** 公開コメントと GUI 専用の下書きは、元の版とアンカーを保持する。 */
export const localPrCommentSchema = z.strictObject({
  id,
  version,
  anchor: localPrAnchorSchema.nullable(),
  replyTo: id.nullable(),
  body: z.string(),
  author: z.union([
    z.strictObject({ kind: z.literal("user") }),
    sessionTargetSchema,
  ]),
  draft: z.boolean(),
  createdAt: stamp,
  updatedAt: stamp,
});

const prSummary = z.strictObject({
  id,
  repositoryId: path,
  repositoryPath: path,
  targetBranch: branch,
  sourceBranch: branch.nullable(),
  title: z.string(),
  markdownLink: z.string(),
  description: z.string(),
  createdBy: localPrActorSchema,
  reviewContact: sessionTargetSchema.optional(),
  createdAt: stamp,
  updatedAt: stamp,
  state: z.enum(["open", "closed", "merged"]),
  latestVersion: version,
  mergedCommit: localPrCommitSchema.nullable(),
});

/** 承認の組には、GUI でレビューした正確な先端コミットを含める。 */
export const localPrApprovalTargetSchema = z.strictObject({
  ...prVersion,
  headCommit: localPrCommitSchema,
  targetCommit: localPrCommitSchema,
});

/** 提出版を変更せずに、現在レビューできる組と次の操作を共有する。 */
export const localPrReviewSchema = z.strictObject({
  state: z.enum([
    "reviewable",
    "target-advanced",
    "source-changed",
    "source-missing",
    "target-missing",
    "history-changed",
    "review-required",
    "merge-conflict",
    "prediction-unavailable",
    "already-included",
    "parent-pending",
    "parent-merged",
    "parent-ambiguous",
    "unavailable",
  ]),
  approvalTarget: localPrApprovalTargetSchema.nullable(),
  approved: z.boolean(),
  sourceCommit: localPrCommitSchema.optional(),
  parent: z
    .strictObject({
      prId: id,
      targetBranch: branch,
      targetCommit: localPrCommitSchema.optional(),
    })
    .optional(),
});

/** Local PR 操作で観測した、提出履歴とは独立したレビュー状態。 */
export type LocalPrReview = z.infer<typeof localPrReviewSchema>;

const localPrReviewEntrySchema = z.strictObject({
  ...prId,
  repositoryId: path,
  latestVersion: version,
  targetBranch: branch,
  review: localPrReviewSchema,
});

/** 一覧の保存行と照合結果を同じ提出・統合先に結び付ける。 */
export type LocalPrReviewEntry = z.infer<typeof localPrReviewEntrySchema>;

/** 異なる提出の承認や Git 状態を、古い一覧の行に載せない。 */
function matchesLocalPrReview(
  row: Pick<LocalPrDetail, "id" | "state" | "latestVersion" | "targetBranch">,
  entry: LocalPrReviewEntry,
): boolean {
  return (
    row.state === "open" &&
    row.id === entry.prId &&
    row.latestVersion === entry.latestVersion &&
    row.targetBranch === entry.targetBranch
  );
}

/** 既存の一覧の順序を保ち、同じ版と統合先の行だけを更新する。 */
export function applyLocalPrReviews<
  Row extends Pick<
    LocalPrDetail,
    "id" | "state" | "latestVersion" | "targetBranch" | "review"
  > & { repositoryId?: string },
>(rows: Row[], entries: LocalPrReviewEntry[], repositoryId?: string): Row[] {
  if (!entries.length) return rows;
  const reviews = new Map(
    entries.map((entry) => [
      JSON.stringify([entry.repositoryId, entry.prId]),
      entry,
    ]),
  );
  return rows.map((row) => {
    const entry = reviews.get(
      JSON.stringify([row.repositoryId ?? repositoryId, row.id]),
    );
    return entry && matchesLocalPrReview(row, entry)
      ? { ...row, review: entry.review }
      : row;
  });
}

const approvalRequest = z.enum(["preparing", "awaiting-approval"]).nullable();

const localPrListEntrySchema = prSummary.extend({
  approvalRequest,
  review: localPrReviewSchema.optional(),
});

/** GUI の一覧が現在表示している、保存済みの repo と PR の組。 */
export const localPrReviewSelectionSchema = z.strictObject({
  entries: z.array(z.strictObject({ ...prId, repositoryId: path })),
});

/** PRの概要に、提出版・コメント・記録された承認と現在のマージ先を加える。 */
export const localPrDetailSchema = prSummary.extend({
  approvalRequest,
  versions: z.array(localPrVersionSchema),
  comments: z.array(localPrCommentSchema),
  approval: localPrApprovalTargetSchema
    .extend({ approvedAt: stamp })
    .nullable(),
  currentTargetCommit: localPrCommitSchema.nullable(),
  review: localPrReviewSchema.optional(),
});

/** 保存時と同じ Session が現在も開ける場合に使う、GUI 専用の表示情報。 */
const localPrParticipantSchema = z.strictObject({
  title: z.string(),
  name: z.string(),
  iconPath: z.string(),
});

/** 保存時の投稿名と、現在の Session の表示・遷移に使う情報。 */
export type LocalPrParticipant = z.infer<typeof localPrParticipantSchema>;

/** 保存した配送先は投稿者とは別で、GUI の表示だけに使う。 */
const routedCommentSchema = localPrCommentSchema.extend({
  senderTitle: z.string().optional(),
  participant: localPrParticipantSchema.optional(),
  recipient: z
    .union([
      z.strictObject({ kind: z.literal("user") }),
      z.strictObject({ target: sessionTargetSchema, title: z.string() }),
    ])
    .optional(),
});
/** マージの開始前に確認できる Git の状態。承認とは独立している。 */
const localPrMergeAvailabilitySchema = z.strictObject({
  state: z.enum([
    "ready",
    "conflict",
    "merge-in-progress",
    "operation-in-progress",
    "dirty",
    "unsupported-index",
    "worktree-unavailable",
    "target-changed",
    "already-included",
    "unavailable",
  ]),
  worktreePath: path.optional(),
});
/** レビュー欄で表示するマージ可否の結果。 */
export type LocalPrMergeAvailability = z.infer<
  typeof localPrMergeAvailabilitySchema
>;

const guiLocalPrDetailSchema = localPrDetailSchema.extend({
  creator: localPrParticipantSchema.optional(),
  comments: z.array(routedCommentSchema),
  mergeAvailability: localPrMergeAvailabilitySchema.optional(),
});

const changedFile = z.strictObject({
  path,
  previousPath: path.nullable(),
  kind: z.enum([
    "added",
    "modified",
    "deleted",
    "renamed",
    "copied",
    "type-changed",
  ]),
});

/** 記録済みの比較両端と、変更一覧または単一ファイルのパッチ。 */
export const localPrDiffSchema = z.strictObject({
  beforeCommit: localPrCommitSchema,
  afterCommit: localPrCommitSchema,
  files: z.array(changedFile),
  patch: z.string().nullable(),
});

const commentInput = z.strictObject({
  ...prId,
  version,
  body: text(20000),
  anchor: localPrAnchorSchema.optional(),
  replyTo: id.optional(),
});
/** コメント Window に固定する投稿位置。 */
const commentEditorTarget = commentInput.omit({ body: true }).extend({
  draftId: id.optional(),
});
const submitInput = {
  headCommit: localPrCommitSchema,
  expectedTargetCommit: localPrCommitSchema.optional(),
};

const repositoryCondition = localPrConditionContents.extend({
  id,
  tags: localPrConditionContents.shape.tags.unwrap(),
});
const judgmentAuthor = {
  actor: localPrActorSchema,
  actorTitle: z.string().nullable(),
  judgedAt: stamp,
};
const prCondition = repositoryCondition.extend({
  origin: localPrConditionOrigin,
  judgment: z
    .discriminatedUnion("status", [
      localPrConditionOutcome.extend(judgmentAuthor),
      localPrConditionOutOfScope.extend(judgmentAuthor),
    ])
    .nullable(),
});
const repositoryConditions = { repositoryId: path };
const conditionTarget = { id, expectedText: localPrConditionText };
const removeCondition = z.strictObject({
  action: z.literal("remove"),
  ...conditionTarget,
});
const addCondition = localPrConditionContents.extend({
  action: z.literal("put"),
});
const editCondition = addCondition.extend(conditionTarget);
const repositoryConditionsData = z.strictObject({
  ...repositoryConditions,
  entries: z.array(repositoryCondition),
});
const prConditionsData = z.strictObject({
  ...prVersion,
  editable: z.boolean(),
  entries: z.array(prCondition),
});

/** 新規 PR にコピーするリポジトリ共通観点。 */
export type LocalPrRepositoryCondition = z.infer<typeof repositoryCondition>;
/** 一つの提出版で扱う条件と、その版の判定。 */
export type LocalPrCondition = z.infer<typeof prCondition>;

/** Agent 向けの全操作。GUI 専用の操作には、意図的にここで公開スキーマを定義しない。 */
export const localPrAgentInput = {
  pr_repository_conditions_list: z.strictObject({
    ...repositoryConditions,
    ...localPrConditionFilter.shape,
  }),
  pr_repository_condition_update: z.strictObject({
    ...repositoryConditions,
    change: z.union([addCondition, editCondition, removeCondition]),
  }),
  pr_conditions_list: z.strictObject({
    ...prVersion,
    ...localPrConditionFilter.shape,
  }),
  pr_condition_update: z.strictObject({
    ...prVersion,
    change: z.union([
      addCondition,
      editCondition,
      removeCondition,
      z.strictObject({
        action: z.literal("include"),
        repositoryConditionId: id,
        expectedText: localPrConditionText,
      }),
      z.strictObject({
        action: z.literal("judge"),
        ...conditionTarget,
        judgment: localPrConditionJudgment,
      }),
    ]),
  }),
  pr_list: z.strictObject({
    repositoryId: path.optional(),
    state: prSummary.shape.state.optional(),
    offset: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  pr_branches: z.strictObject({ repositoryPath: path.optional() }),
  pr_get: localPrWindowTargetSchema.extend({
    includeMergeAvailability: z.boolean().optional(),
  }),
  pr_create: z.strictObject({
    ...submitInput,
    repositoryPath: path.optional(),
    targetBranch: branch,
    sourceBranch: branch.optional(),
    title: text(200),
    description: z.string().max(20000).optional(),
    notifyOnCiCompletion: z.boolean().optional(),
  }),
  pr_submit: z.strictObject({
    ...prId,
    ...submitInput,
    expectedVersion: version,
    targetBranch: branch.optional(),
    description: z.string().max(20000).optional(),
  }),
  pr_request_approval: z.strictObject({
    ...prVersion,
    expectedTargetCommit: localPrCommitSchema.optional(),
  }),
  pr_set_review_contact: z.strictObject({
    ...prId,
    contact: sessionTargetSchema.nullable(),
  }),
  pr_update_description: z.strictObject({
    ...prId,
    expectedVersion: version,
    description: z.string().max(20000),
  }),
  pr_close: z.strictObject({ ...prVersion }),
  pr_reopen: z.strictObject(prVersion),
  pr_diff: z.strictObject({
    ...prVersion,
    mode: z.enum(["full", "previous"]),
    path: path.optional(),
  }),
  pr_comment: commentInput.extend({ requestId: id.optional() }),
  pr_merge: z.strictObject({
    ...prVersion,
    expectedTargetCommit: localPrCommitSchema.optional(),
  }),
  pr_ci_status: z.strictObject({
    ...prVersion,
    offset: z.number().int().nonnegative().optional(),
    runId: id.optional(),
  }),
  pr_ci_run: z.strictObject(prVersion),
  pr_ci_cancel: z.strictObject(ciRun),
  pr_ci_log: z
    .strictObject({
      ...ciRun,
      offset: z.number().int().nonnegative().optional(),
      beforeOffset: z.number().int().nonnegative().nullable().optional(),
      limit: z.number().int().min(4).max(localPrCiLogLimit).optional(),
    })
    .refine(
      ({ offset, beforeOffset }) =>
        offset !== undefined || beforeOffset !== undefined,
      { message: "Specify offset or beforeOffset." },
    ),
} as const;

/** Agentに公開した各PR操作の成功時に渡すデータを検証する。 */
export const localPrAgentData = {
  pr_repository_conditions_list: repositoryConditionsData,
  pr_repository_condition_update: repositoryConditionsData,
  pr_conditions_list: prConditionsData,
  pr_condition_update: prConditionsData,
  pr_list: z.strictObject({
    entries: z.array(localPrListEntrySchema),
    hasMore: z.boolean(),
  }),
  pr_branches: z.strictObject({
    repositoryId: path.nullable(),
    repositoryPath: path,
    branches: z.array(
      z.strictObject({ ref: branch, commit: localPrCommitSchema }),
    ),
    head: localPrCommitSchema.nullable(),
    headBranch: branch.nullable(),
  }),
  pr_get: localPrDetailSchema.extend({
    mergeAvailability: localPrMergeAvailabilitySchema
      .pick({ state: true })
      .optional(),
  }),
  pr_create: localPrDetailSchema,
  pr_submit: localPrDetailSchema,
  pr_request_approval: localPrWindowTargetSchema.extend({ version }),
  pr_set_review_contact: localPrAgentInput.pr_set_review_contact,
  pr_update_description: localPrDetailSchema,
  pr_close: localPrDetailSchema,
  pr_reopen: localPrDetailSchema,
  pr_diff: localPrDiffSchema.extend({ repositoryId: path }),
  pr_comment: localPrCommentSchema,
  pr_merge: localPrDetailSchema,
  pr_ci_status: z.strictObject({
    allowed: z.boolean(),
    headCommit: localPrCommitSchema,
    definition: localPrCiDefinitionSchema,
    runs: z.array(localPrCiRunSchema),
    hasMore: z.boolean(),
    selectedRun: localPrCiRunSchema.nullable().optional(),
  }),
  pr_ci_run: localPrCiRunSchema,
  pr_ci_cancel: localPrCiRunSchema,
  pr_ci_log: z.strictObject({
    text: z.string(),
    startOffset: z.number().int().nonnegative().optional(),
    nextOffset: z.number().int().nonnegative(),
    hasMore: z.boolean(),
  }),
} as const satisfies Record<keyof typeof localPrAgentInput, z.ZodType>;

/** 信頼済みのメインフレーム IPC 専用。これらの操作を Agent ツールに展開しない。 */
export const localPrGuiInput = {
  ...localPrAgentInput,
  pr_submit: localPrAgentInput.pr_submit.extend({
    expectedSourceCommit: localPrCommitSchema.optional(),
  }),
  pr_get: localPrAgentInput.pr_get.extend({
    reviewMode: z.enum(["history", "display"]).optional(),
  }),
  review_prs: localPrReviewSelectionSchema,
  approve: localPrApprovalTargetSchema.extend({
    expectedRepositoryPath: path.optional(),
  }),
  revoke: localPrApprovalTargetSchema,
  pr_ci_permission_review: z.strictObject(prVersion),
  pr_ci_set_permission: z.strictObject({
    ...prVersion,
    headCommit: localPrCommitSchema,
    blobId: localPrCommitSchema,
    previousBlobId: localPrCommitSchema.nullable(),
    allowed: z.boolean(),
  }),
  save_draft: commentInput.extend({ commentId: id.optional() }),
  discard_draft: z.strictObject({ ...prId, commentId: id }),
  publish_drafts: z.strictObject({
    ...prId,
    commentIds: z.array(id).min(1).max(50),
  }),
  post_comment: commentInput
    .extend({
      requestId: id,
      draftId: id.optional(),
    })
    .refine(({ draftId, requestId }) => !draftId || draftId === requestId, {
      path: ["requestId"],
      message: "Publishing a draft uses its existing ID.",
    }),
  open_comment_session: z.strictObject({ ...prId, commentId: id }),
  open_participant_session: z.strictObject({
    ...prId,
    commentId: id.optional(),
  }),
  open_comment_editor: commentEditorTarget,
  get_comment_editor: z.strictObject({}),
  close_comment_editor: z.strictObject({}),
} as const;

/** Agentと共通の結果に、承認・下書き・相談などウィンドウ専用操作の結果を加える。 */
export const localPrGuiData = {
  ...localPrAgentData,
  pr_ci_status: localPrAgentData.pr_ci_status.extend({
    activeRun: localPrCiRunSchema.nullable().optional(),
    latestRun: localPrCiRunSchema
      .pick({ id: true, state: true })
      .nullable()
      .optional(),
  }),
  pr_get: guiLocalPrDetailSchema,
  review_prs: z.strictObject({
    entries: z.array(localPrReviewEntrySchema),
  }),
  pr_create: guiLocalPrDetailSchema,
  pr_submit: guiLocalPrDetailSchema,
  pr_update_description: guiLocalPrDetailSchema,
  pr_close: guiLocalPrDetailSchema,
  pr_reopen: guiLocalPrDetailSchema,
  pr_merge: guiLocalPrDetailSchema,
  approve: guiLocalPrDetailSchema,
  revoke: guiLocalPrDetailSchema,
  pr_ci_permission_review: z.strictObject({
    headCommit: localPrCommitSchema,
    definition: localPrCiDefinitionSchema,
    permission: z
      .strictObject({
        blobId: localPrCommitSchema,
        allowed: z.boolean(),
        previous: z
          .strictObject({
            blobId: localPrCommitSchema,
            source: z.string(),
          })
          .nullable(),
      })
      .nullable(),
  }),
  pr_ci_set_permission: z.strictObject({ allowed: z.boolean() }),
  save_draft: localPrCommentSchema,
  discard_draft: z.strictObject({ commentId: id }),
  publish_drafts: z.strictObject({ comments: z.array(localPrCommentSchema) }),
  post_comment: localPrCommentSchema,
  open_comment_session: z.strictObject({}),
  open_participant_session: z.strictObject({}),
  open_comment_editor: z.strictObject({}),
  get_comment_editor: z.strictObject({
    target: commentEditorTarget,
    title: z.string(),
    body: z.string(),
  }),
  close_comment_editor: z.strictObject({}),
} as const satisfies Record<keyof typeof localPrGuiInput, z.ZodType>;

/** 失敗の診断に加え、操作の作用がなかったか結果不明かを区別する。 */
export const localPrFailureSchema = z.strictObject({
  ok: z.literal(false),
  code: z.string(),
  message: z.string(),
  effect: z.enum(["none", "unknown"]),
});

/** AgentのMCP・CLIに公開するPR操作名。 */
export type LocalPrAgentOperation = keyof typeof localPrAgentInput;
/** 承認や下書きを含め、ウィンドウから呼び出せる操作名。 */
export type LocalPrOperation = keyof typeof localPrGuiInput;
/** ウィンドウ操作ごとの入力型。対象や提出版が必要かは操作によって異なる。 */
export type LocalPrInput<T extends LocalPrOperation> = z.infer<
  (typeof localPrGuiInput)[T]
>;
/** ウィンドウ操作が成功した場合に返す、操作固有のデータ。 */
export type LocalPrData<T extends LocalPrOperation> = z.infer<
  (typeof localPrGuiData)[T]
>;
/** 操作内容に関係なく返せるエラーとその作用の確実性。 */
export type LocalPrFailure = z.infer<typeof localPrFailureSchema>;
/** 操作固有の成功データと、共通形式の失敗のいずれかを返す。 */
export type LocalPrResult<T extends LocalPrOperation> =
  { ok: true; data: LocalPrData<T> } | LocalPrFailure;
/** 元とマージ先のコミットを固定したPRの提出版。 */
export type LocalPrVersion = z.infer<typeof localPrVersionSchema>;
/** 提出版と対象を持つコメント。返信先と下書きかどうかも区別する。 */
export type LocalPrComment = z.infer<typeof routedCommentSchema>;
/** 版の履歴、レビューコメント、承認と現在のマージ先を含むPR詳細。 */
export type LocalPrDetail = z.infer<typeof guiLocalPrDetailSchema>;

/** 一覧の再取得が必要な変更と、対象の行だけを更新する照合結果。 */
export type LocalPrWindowChange =
  | { kind: "metadata"; prId?: string }
  | LocalPrRepositoryMoved
  | { kind: "reviews"; entries: LocalPrReviewEntry[] };

/** 台帳の現在地が変わり、同じ ID の Git 状態を読み直す契機。 */
export type LocalPrRepositoryMoved = {
  kind: "repository-moved";
  repositoryId: string;
};

/** PR Window 専用の操作・通知・添付 API。 */
export type LocalPrWindowApi = {
  /** PR に対して操作名に応じた入力を処理する。 */
  execute<T extends LocalPrOperation>(
    operation: T,
    input: LocalPrInput<T>,
  ): Promise<LocalPrResult<T>>;
  /** ファイル選択画面で選ばれた添付候補のパスを受け取る。 */
  pickAttachment(): Promise<string[]>;
  /** クリップボードのFileから、既存の実ファイルパスを取り出す。 */
  clipboardFilePath(file: File): string;
  /** パスを持たないクリップボード画像を保存し、添付に使うパスを返す。 */
  saveClipboardImage(request: {
    mimeType: string;
    data: ArrayBuffer;
  }): Promise<string>;
  /** ウィンドウの所有元から添付の対象を解決して開き、開いた結果を返す。 */
  openAttachment(
    target: string,
  ): Promise<import("../window/withmate-window-types.js").OpenPathResult>;
  /** 添付画像を分割取得する前に、サイズや版などの情報を調べる。 */
  inspectImage(
    target: string,
    prId?: string,
    commentId?: string,
  ): Promise<SessionFileDescriptor>;
  /** 添付画像の必要な部分だけを、事前に調べた版に対して取得する。 */
  readImageChunk(
    request: Omit<SessionImageChunkRequest, "sessionId" | "baseResource"> & {
      prId?: string;
      commentId?: string;
    },
  ): Promise<SessionFileChunkResult>;
  /** 保存行またはそのレビュー状態の変更を購読する。 */
  subscribeChanged(listener: (change: LocalPrWindowChange) => void): () => void;
  /** 開いている CI の状態を読み直す。 */
  subscribeCiChanged(listener: () => void): () => void;
  /** Home や通知が既存の Window に開く PR を購読する。 */
  subscribeOpen(listener: (prId: string) => void): () => void;
};
