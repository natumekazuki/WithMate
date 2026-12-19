import type { DatabaseSync } from "node:sqlite";
import type { LocalPrCiRun } from "../../src-shared/local-pr/local-pr-ci-contract.js";
import type {
  LocalPrChatAction,
  LocalPrChatLink,
  LocalPrChatRead,
} from "../../src-shared/local-pr/local-pr-chat.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import { formatWithMateMarkdownLink } from "../../src-shared/window/withmate-open-link.js";
import type {
  LocalPrComment,
  LocalPrCondition,
  LocalPrData,
  LocalPrDetail,
  LocalPrRepositoryCondition,
  LocalPrReview,
  LocalPrVersion,
} from "../../src-shared/local-pr/local-pr-contract.js";
import { assertRuntimeTurnAdmission } from "../platform/agent-runtime/runtime-turn-admission.js";
import { openAppDatabase } from "../storage/sqlite-connection.js";
import {
  findRepository,
  registerRepository,
  type RegisteredRepository,
} from "../repository/repository-storage.js";
import type { LocalPrObservation } from "./local-pr-review.js";
import type { LocalPrDiffVersion } from "./local-pr-diff.js";
import { snapshotLocalPrCondition } from "./local-pr-conditions.js";

/** 照会不能は表示に使い、状態変化の比較には最後に確定できた観測を残す。 */
export type LocalPrRecordedObservation = LocalPrObservation & {
  version: number;
  lastAvailable?: LocalPrObservation & { version: number };
};

/** 現在の Git ref に依存しない保存項目。 */
export type LocalPrSummary = Omit<
  LocalPrDetail,
  | "versions"
  | "comments"
  | "approval"
  | "approvalRequest"
  | "currentTargetCommit"
  | keyof RegisteredRepository
  | "review"
  | "markdownLink"
> & {
  /** 依頼状態は、マージや GUI 承認とは別に版に結び付ける。 */
  lastApprovalRequest?: { version: number; active: boolean };
  /** 依頼を閉じたり比較先が戻ったりしても、一度通知対象にした組は再発行しない。 */
  notifiedApprovalPairs?: Pick<LocalPrVersion, "headCommit" | "targetCommit">[];
};

/** 旧データや別の版の依頼を、現在の承認待ちとして扱わない。 */
export function projectLocalPrApprovalRequest(
  summary: Pick<
    LocalPrSummary,
    "state" | "latestVersion" | "lastApprovalRequest"
  >,
): LocalPrDetail["approvalRequest"] {
  if (summary.state !== "open") return null;
  const request = summary.lastApprovalRequest;
  return request?.version === summary.latestVersion && request.active
    ? "awaiting-approval"
    : "preparing";
}

/** 現在の版の依頼状態と、版を特定しない共有リンクを保存済みの概要から作る。 */
export function projectLocalPrSummary(summary: LocalPrSummary) {
  const {
    lastApprovalRequest: _lastApprovalRequest,
    notifiedApprovalPairs: _notifiedApprovalPairs,
    ...publicSummary
  } = summary;
  return {
    ...publicSummary,
    markdownLink: formatWithMateMarkdownLink(summary.title, {
      kind: "local-pr",
      prId: summary.id,
    }),
    approvalRequest: projectLocalPrApprovalRequest(summary),
  };
}

/** 保存済みの概要から組み立てる、操作と Home の共通一覧行。 */
type LocalPrListRow = LocalPrData<"pr_list">["entries"][number];

/** 親の特定に使う保存済みのブランチと提出履歴。本文や会話は取得しない。 */
export type LocalPrStackEntry = Pick<
  LocalPrSummary,
  | "id"
  | "title"
  | "sourceBranch"
  | "targetBranch"
  | "state"
  | "mergedCommit"
  | "reviewContact"
> &
  Pick<LocalPrRecord, "revision" | "approval" | "observation"> & {
    latest: LocalPrVersion;
    submittedHeads: string[];
  };

/** SQLite の比較・交換に使う読み取りスナップショット。公開の呼び出し元には開示しない。 */
export type LocalPrRecord = RegisteredRepository & {
  revision: number;
  notifyOnCiCompletion: boolean;
  summary: LocalPrSummary;
  approval: LocalPrDetail["approval"];
  observation?: LocalPrRecordedObservation;
  versions: LocalPrVersion[];
  comments: LocalPrComment[];
};

/** レビューとその従属行に対する、一つのアトミックな変更。 */
export type LocalPrChange = {
  summary: LocalPrSummary;
  approval: LocalPrDetail["approval"];
  /** 明示依頼と同じ保存で、新しい組を記録した場合だけ通知する。 */
  notifyApprovalRequest?: boolean;
  observation?: LocalPrRecordedObservation;
  version?: LocalPrVersion;
  previousTargetBranch?: string;
  conditions?: LocalPrCondition[];
  comments?: LocalPrComment[];
  newCommentRequestId?: string;
  deleteDraft?: string;
  chatSource?: LocalPrChatSource;
};

/** PR と同時に保存する操作種別と、認可済みの実行元。 */
export type LocalPrChatSource = {
  actor: SessionTarget;
  turnId: string;
  action: LocalPrChatAction;
};

/** 許可済み定義をGitの現在地と独立に比較するための記録。 */
export type LocalPrCiPermission = { blobId: string; source: string };

/** 既存の SQLite Worker が公開する非同期インターフェース。 */
export type LocalPrStore = {
  /** リポジトリの PR 概要を更新日時順でページ読み取りする。版やコメントの内容は含めない。 */
  listLocalPrs(
    repositoryId: string | undefined,
    offset: number,
    limit: number,
    state?: LocalPrListRow["state"],
  ): Promise<LocalPrListRow[]>;
  /** 同じ固定リポジトリ ID に属する PR の親子判定に必要な情報をまとめて読む。 */
  listLocalPrStack(repositoryId: string): Promise<LocalPrStackEntry[]>;
  /** 表示順を変えず、明示 PR 操作で照合した状態だけを記録する。 */
  saveLocalPrObservation(
    repositoryId: string,
    prId: string,
    revision: number,
    observation: NonNullable<LocalPrRecord["observation"]>,
  ): Promise<boolean>;
  /** 最後に Agent が提出した正確な Session を、GUI 再提出の担当解決に使う。 */
  readLocalPrSubmitter(
    repositoryId: string,
    prId: string,
  ): Promise<SessionTarget | null>;
  /** 待ち合わせ先の固定 ID を、PR 本文や履歴を取得せずに解決する。 */
  readLocalPrRepositoryId(prId: string): Promise<string | null>;
  /** 固定リポジトリ ID の現在の共通観点を読む。 */
  readRepositoryConditions(
    repositoryId: string,
  ): Promise<LocalPrRepositoryCondition[]>;
  /** 共通観点を更新し、すでに取り込まれた条件には触れない。 */
  saveRepositoryConditions(
    repositoryId: string,
    conditions: LocalPrRepositoryCondition[],
  ): Promise<void>;
  /** 指定版の条件と判定だけを読む。 */
  readVersionConditions(
    repositoryId: string,
    prId: string,
    version: number,
  ): Promise<LocalPrCondition[]>;
  /** 登録先と指定版の差分端点だけを取得する。 */
  readLocalPrDiffVersions(
    repositoryId: string,
    prId: string,
    version: number,
    previousVersion: number | null,
  ): Promise<{ repositoryPath: string; versions: LocalPrDiffVersion[] } | null>;
  /** 同じリポジトリの PR を一貫した状態で読み、要求元に必要な場合だけ下書きを含める。 */
  readLocalPr(
    repositoryId: string | undefined,
    prId: string,
    includeDrafts: boolean,
  ): Promise<LocalPrRecord | null>;
  /** 比較端点を固定した初版と、未登録の場合の固定 ID を同時に保存する。 */
  createLocalPr(
    repository: { repositoryPath: string; repositoryId?: string },
    summary: LocalPrSummary,
    version: LocalPrVersion,
    chatSource?: LocalPrChatSource,
    notifyOnCiCompletion?: boolean,
  ): Promise<RegisteredRepository>;
  /** リビジョン不一致や Agent の投稿キーが使用済みの場合は、変更を適用しない。 */
  saveLocalPr(
    repositoryId: string,
    expectedRevision: number,
    change: LocalPrChange,
    finishingMerge?: boolean,
  ): Promise<boolean | "comment-request-conflict">;
  /** 指定された会話の表示範囲に属する操作の結果だけを返す。 */
  readLocalPrChatLinks(request: LocalPrChatRead): Promise<LocalPrChatLink[]>;
  /** 指定されたGit blobの許可だけを取得する。 */
  readCiPermission(repositoryId: string, blobId: string): Promise<boolean>;
  /** 解除されていない許可のうち、現在もっとも新しい定義を返す。 */
  readLatestCiPermission(
    repositoryId: string,
  ): Promise<LocalPrCiPermission | null>;
  /** GUI から確定した実行許可だけを保存する。 */
  setCiPermission(
    repositoryId: string,
    definition: LocalPrCiPermission,
    allowed: boolean,
  ): Promise<void>;
  /** 提出された版に属する実行だけを取得する。 */
  readCiRuns(
    repositoryId: string,
    prId: string,
    version: number,
    offset: number,
    limit: number,
    runId?: string,
  ): Promise<LocalPrCiRun[]>;
  /** 実行の受付または確定した結果を保存する。 */
  saveCiRun(
    repositoryId: string,
    prId: string,
    version: number,
    run: LocalPrCiRun,
  ): Promise<void>;
};

/** SQLite で別名を付けて取得する、概要・提出版・コメントなどの JSON 列。 */
type JsonRow = { value: string };
/** PR の比較・交換に使う版番号と、保存済みの概要・承認の JSON 列。 */
type PrRow = RegisteredRepository & {
  revision: number;
  summary_json: string;
  approval_json: string | null;
};

/** 永続ストア Worker 内で Local PR 機能の SQL を担う。 */
export class LocalPrStorage {
  private readonly db: DatabaseSync;

  /** この接続を開く時点で、Worker はスキーマを適用済み。 */
  constructor(dbPath: string) {
    this.db = openAppDatabase(dbPath);
  }

  /** ストレージ世代の終了に合わせて接続を解放する。 */
  close(): void {
    this.db.close();
  }

  /** 旧データに共通観点の行がなければ、観点はない。 */
  readRepositoryConditions(repositoryId: string): LocalPrRepositoryCondition[] {
    assertRuntimeTurnAdmission();
    const row = this.db
      .prepare(
        "SELECT conditions_json AS value FROM local_pr_repository_conditions WHERE repository_id=?",
      )
      .get(repositoryId) as JsonRow | undefined;
    return row ? (JSON.parse(row.value) as LocalPrRepositoryCondition[]) : [];
  }

  /** 次の PR 作成・明示追加で使う共通観点を保存する。 */
  saveRepositoryConditions(
    repositoryId: string,
    conditions: LocalPrRepositoryCondition[],
  ): void {
    assertRuntimeTurnAdmission();
    this.db
      .prepare(
        `
      INSERT INTO local_pr_repository_conditions(repository_id, conditions_json) VALUES(?, ?)
      ON CONFLICT(repository_id) DO UPDATE SET conditions_json=excluded.conditions_json
    `,
      )
      .run(repositoryId, JSON.stringify(conditions));
  }

  /** 条件の保存前に作成された版も、同じ一覧として読み取る。 */
  readVersionConditions(
    repositoryId: string,
    prId: string,
    version: number,
  ): LocalPrCondition[] {
    assertRuntimeTurnAdmission();
    const row = this.db
      .prepare(
        `
      SELECT conditions_json AS value FROM local_pr_version_conditions
      WHERE repository_id=? AND pr_id=? AND version=?
    `,
      )
      .get(repositoryId, prId, version) as JsonRow | undefined;
    return row ? (JSON.parse(row.value) as LocalPrCondition[]) : [];
  }

  /** 記録がなければ未許可とする。 */
  readCiPermission(repositoryId: string, blobId: string): boolean {
    assertRuntimeTurnAdmission();
    return !!this.db
      .prepare(
        "SELECT 1 FROM local_pr_ci_definition_permissions WHERE repository_id=? AND blob_id=?",
      )
      .get(repositoryId, blobId);
  }

  /** 保存した本文は、Gitで旧コミットが読めないときも比較に使える。 */
  readLatestCiPermission(repositoryId: string): LocalPrCiPermission | null {
    assertRuntimeTurnAdmission();
    return (
      (this.db
        .prepare(
          `SELECT blob_id AS blobId, source FROM local_pr_ci_definition_permissions
        WHERE repository_id=? ORDER BY grant_order DESC LIMIT 1`,
        )
        .get(repositoryId) as LocalPrCiPermission | undefined) ?? null
    );
  }

  /** 同じ定義への再許可では、既存の許可順を動かさない。 */
  setCiPermission(
    repositoryId: string,
    { blobId, source }: LocalPrCiPermission,
    allowed: boolean,
  ): void {
    assertRuntimeTurnAdmission();
    if (allowed)
      this.db
        .prepare(
          `INSERT INTO local_pr_ci_definition_permissions(repository_id, blob_id, source)
         VALUES (?, ?, ?) ON CONFLICT(repository_id, blob_id) DO NOTHING`,
        )
        .run(repositoryId, blobId, source);
    else
      this.db
        .prepare(
          "DELETE FROM local_pr_ci_definition_permissions WHERE repository_id=? AND blob_id=?",
        )
        .run(repositoryId, blobId);
  }

  /** 最新の実行からページングし、実行 ID を指定した場合は同じ版からのみ探す。 */
  readCiRuns(
    repositoryId: string,
    prId: string,
    version: number,
    offset: number,
    limit: number,
    runId?: string,
  ): LocalPrCiRun[] {
    assertRuntimeTurnAdmission();
    const rows = this.db
      .prepare(
        `SELECT run_json AS value FROM local_pr_ci_runs
          WHERE repository_id=? AND pr_id=? AND version=? ${runId ? "AND id=?" : ""}
          ORDER BY started_at DESC, id LIMIT ? OFFSET ?`,
      )
      .all(
        ...[
          repositoryId,
          prId,
          version,
          ...(runId ? [runId] : []),
          limit,
          offset,
        ],
      ) as JsonRow[];
    return rows.map((row) => JSON.parse(row.value) as LocalPrCiRun);
  }

  /** 版との紐づけを変えず、受付後の確定結果を記録する。 */
  saveCiRun(
    repositoryId: string,
    prId: string,
    version: number,
    run: LocalPrCiRun,
  ): void {
    assertRuntimeTurnAdmission();
    this.db
      .prepare(
        `INSERT INTO local_pr_ci_runs(repository_id, pr_id, version, id, started_at, run_json)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(repository_id, pr_id, version, id) DO UPDATE SET run_json=excluded.run_json`,
      )
      .run(
        repositoryId,
        prId,
        version,
        run.id,
        run.startedAt,
        JSON.stringify(run),
      );
  }

  /** レビューの会話や Git オブジェクトを読み込まずに、表示用の一ページを組み立てる。 */
  listLocalPrs(
    repositoryId: string | undefined,
    offset: number,
    limit: number,
    state?: LocalPrListRow["state"],
  ): LocalPrListRow[] {
    assertRuntimeTurnAdmission();
    const rows = this.db
      .prepare(
        `
        SELECT repository_id AS repositoryId, r.common_directory AS repositoryPath, json_remove(summary_json, '$.notifyOnCiCompletion', '$.observation') AS value,
          CASE WHEN json_extract(summary_json, '$.state') = 'open'
            AND json_extract(summary_json, '$.latestVersion') = json_extract(summary_json, '$.observation.version')
            THEN summary_json -> '$.observation.review' END AS review
        FROM local_prs_v7 p JOIN repositories r ON r.id=p.repository_id
        WHERE (? IS NULL OR repository_id=?)
          AND (? IS NULL OR json_extract(summary_json, '$.state') = ?)
        ORDER BY updated_at DESC, p.id, repository_id LIMIT ? OFFSET ?
    `,
      )
      .all(
        repositoryId ?? null,
        repositoryId ?? null,
        state ?? null,
        state ?? null,
        limit,
        offset,
      ) as Array<JsonRow & RegisteredRepository & { review: string | null }>;
    return rows.map((row) => ({
      ...projectLocalPrSummary(JSON.parse(row.value) as LocalPrSummary),
      repositoryId: row.repositoryId,
      repositoryPath: row.repositoryPath,
      ...(row.review
        ? { review: JSON.parse(row.review) as LocalPrReview }
        : {}),
    }));
  }

  /** 既に再提出した親も、子を提出した時点のコミットから識別できる。 */
  listLocalPrStack(repositoryId: string): LocalPrStackEntry[] {
    assertRuntimeTurnAdmission();
    const rows = this.db
      .prepare(
        `
      SELECT p.id, p.revision, p.approval_json AS approval,
        p.summary_json -> '$.observation' AS observation,
        p.summary_json -> '$.reviewContact' AS reviewContact,
        json_extract(p.summary_json, '$.title') AS title,
        json_extract(p.summary_json, '$.sourceBranch') AS sourceBranch,
        json_extract(p.summary_json, '$.targetBranch') AS targetBranch,
        json_extract(p.summary_json, '$.state') AS state,
        json_extract(p.summary_json, '$.mergedCommit') AS mergedCommit,
        latest.version_json AS latest,
        json_group_array(json_extract(v.version_json, '$.headCommit')) AS submittedHeads
      FROM local_prs_v7 p
      JOIN local_pr_versions_v7 latest ON latest.repository_id=p.repository_id
        AND latest.pr_id=p.id AND latest.version=json_extract(p.summary_json, '$.latestVersion')
      JOIN local_pr_versions_v7 v ON v.repository_id=p.repository_id AND v.pr_id=p.id
      WHERE p.repository_id=?
      GROUP BY p.id
    `,
      )
      .all(repositoryId) as Array<
      Omit<
        LocalPrStackEntry,
        | "latest"
        | "submittedHeads"
        | "approval"
        | "observation"
        | "reviewContact"
      > & {
        latest: string;
        submittedHeads: string;
        approval: string | null;
        observation: string | null;
        reviewContact: string | null;
      }
    >;
    return rows.map(
      ({
        latest,
        submittedHeads,
        approval,
        observation,
        reviewContact,
        ...entry
      }) => ({
        ...entry,
        ...(reviewContact
          ? { reviewContact: JSON.parse(reviewContact) as SessionTarget }
          : {}),
        approval: approval
          ? (JSON.parse(approval) as LocalPrRecord["approval"])
          : null,
        ...(observation
          ? {
              observation: JSON.parse(
                observation,
              ) as LocalPrRecord["observation"],
            }
          : {}),
        latest: JSON.parse(latest) as LocalPrVersion,
        submittedHeads: JSON.parse(submittedHeads) as string[],
      }),
    );
  }

  /** SQLite の既存 PR revision と照合し、並び順やレビュー版を変更しない。 */
  saveLocalPrObservation(
    repositoryId: string,
    prId: string,
    revision: number,
    observation: NonNullable<LocalPrRecord["observation"]>,
  ): boolean {
    assertRuntimeTurnAdmission();
    return !!this.db
      .prepare(
        `
      UPDATE local_prs_v7
      SET revision=revision+1, summary_json=json_set(summary_json, '$.observation', json(?))
      WHERE repository_id=? AND id=? AND revision=?
    `,
      )
      .run(JSON.stringify(observation), repositoryId, prId, revision).changes;
  }

  /** GUI の版から作成者へ飛ばず、最後の非 GUI 提出版に記録した個体を使う。 */
  readLocalPrSubmitter(
    repositoryId: string,
    prId: string,
  ): SessionTarget | null {
    assertRuntimeTurnAdmission();
    const row = this.db
      .prepare(
        `
      SELECT version_json -> '$.submittedBy' AS value FROM local_pr_versions_v7
      WHERE repository_id=? AND pr_id=? AND json_extract(version_json, '$.submittedBy.kind') <> 'user'
      ORDER BY version DESC LIMIT 1
    `,
      )
      .get(repositoryId, prId) as JsonRow | undefined;
    return row ? (JSON.parse(row.value) as SessionTarget) : null;
  }

  /** 同じ PR ID が複数のリポジトリにあれば、任意のキューを選ばず拒否する。 */
  readLocalPrRepositoryId(prId: string): string | null {
    assertRuntimeTurnAdmission();
    const rows = this.db
      .prepare(
        `
        SELECT p.repository_id AS repositoryId
        FROM local_prs_v7 p JOIN repositories r ON r.id=p.repository_id
        WHERE p.id=? LIMIT 2
      `,
      )
      .all(prId) as Array<{ repositoryId: string }>;
    if (rows.length > 1) throw new Error("The saved PR ID is ambiguous.");
    return rows[0]?.repositoryId ?? null;
  }

  /** 版が存在しなくても PR の登録先を返し、Git 利用不可と版の不在を区別する。 */
  readLocalPrDiffVersions(
    repositoryId: string,
    prId: string,
    version: number,
    previousVersion: number | null,
  ): { repositoryPath: string; versions: LocalPrDiffVersion[] } | null {
    assertRuntimeTurnAdmission();
    const rows = this.db
      .prepare(
        `
        SELECT r.common_directory AS repositoryPath, v.version,
          json_extract(v.version_json, '$.mergeBaseCommit') AS mergeBaseCommit,
          json_extract(v.version_json, '$.headCommit') AS headCommit
        FROM local_prs_v7 p JOIN repositories r ON r.id=p.repository_id
        LEFT JOIN local_pr_versions_v7 v ON v.repository_id=p.repository_id
          AND v.pr_id=p.id AND v.version IN (?, ?)
        WHERE p.repository_id=? AND p.id=?
      `,
      )
      .all(version, previousVersion, repositoryId, prId) as Array<
      { repositoryPath: string } & (LocalPrDiffVersion | { version: null })
    >;
    const row = rows[0];
    if (!row) return null;
    return {
      repositoryPath: row.repositoryPath,
      versions: rows.flatMap((row) =>
        row.version === null
          ? []
          : [
              {
                version: row.version,
                mergeBaseCommit: row.mergeBaseCommit,
                headCommit: row.headCommit,
              },
            ],
      ),
    };
  }

  /** 版とコメントを一貫したスナップショットから読み取る。Agent 向けでは SQL の段階で下書きを除外する。 */
  readLocalPr(
    repositoryId: string | undefined,
    prId: string,
    includeDrafts: boolean,
  ): LocalPrRecord | null {
    return this.transaction(() => {
      const rows = this.db
        .prepare(
          `
        SELECT repository_id AS repositoryId, r.common_directory AS repositoryPath, revision, summary_json, approval_json
        FROM local_prs_v7 p JOIN repositories r ON r.id=p.repository_id
        WHERE p.id=? AND (? IS NULL OR repository_id=?) LIMIT 2
      `,
        )
        .all(prId, repositoryId ?? null, repositoryId ?? null) as PrRow[];
      // ID が一意でない既存データを、先頭の行で代用しない。
      if (rows.length > 1) throw new Error("The saved PR ID is ambiguous.");
      const row = rows[0];
      if (!row) return null;
      const { notifyOnCiCompletion, observation, ...summary } = JSON.parse(
        row.summary_json,
      ) as LocalPrSummary &
        Pick<LocalPrRecord, "observation"> & { notifyOnCiCompletion?: boolean };
      const versions = this.db
        .prepare(
          `
        SELECT version_json AS value FROM local_pr_versions_v7 WHERE repository_id=? AND pr_id=? ORDER BY version
      `,
        )
        .all(row.repositoryId, prId) as JsonRow[];
      const comments = this.db
        .prepare(
          `
        SELECT comment_json AS value FROM local_pr_comments_v7
        WHERE repository_id=? AND pr_id=? AND (? OR draft=0) ORDER BY created_at, id
      `,
        )
        .all(row.repositoryId, prId, Number(includeDrafts)) as JsonRow[];
      return {
        repositoryId: row.repositoryId,
        repositoryPath: row.repositoryPath,
        revision: row.revision,
        summary,
        observation,
        notifyOnCiCompletion: notifyOnCiCompletion === true,
        approval:
          row.approval_json === null
            ? null
            : (JSON.parse(row.approval_json) as LocalPrDetail["approval"]),
        versions: versions.map(({ value }) => ({
          targetBranch: summary.targetBranch,
          ...(JSON.parse(value) as LocalPrVersion),
        })),
        comments: comments.map(
          (comment) => JSON.parse(comment.value) as LocalPrComment,
        ),
      };
    });
  }

  /** PR の受付が失敗しても、新しいリポジトリ登録だけを残さない。 */
  createLocalPr(
    repository: { repositoryPath: string; repositoryId?: string },
    summary: LocalPrSummary,
    version: LocalPrVersion,
    chatSource?: LocalPrChatSource,
    notifyOnCiCompletion = false,
  ): RegisteredRepository {
    return this.transaction(() => {
      const { repositoryId, repositoryPath } = repository;
      const registered = repositoryId
        ? findRepository(this.db, repositoryPath)
        : registerRepository(this.db, repositoryPath);
      if (
        !registered ||
        (repositoryId && registered.repositoryId !== repositoryId)
      )
        throw new Error("The repository registration changed.");
      this.db
        .prepare(
          `
        INSERT INTO local_prs_v7(repository_id,id,updated_at,revision,summary_json) VALUES(?,?,?,1,?)
      `,
        )
        .run(
          registered.repositoryId,
          summary.id,
          summary.updatedAt,
          JSON.stringify({ ...summary, notifyOnCiCompletion }),
        );
      this.insertVersion(registered.repositoryId, summary.id, version);
      const conditions = this.readRepositoryConditions(registered.repositoryId);
      if (conditions.length)
        this.saveVersionConditions(
          registered.repositoryId,
          summary.id,
          version.version,
          conditions.map(snapshotLocalPrCondition),
        );
      if (chatSource)
        this.insertChatLink(registered.repositoryId, summary, chatSource);
      return registered;
    });
  }

  /** サービスが確認したスナップショットと完全に一致する場合だけ変更を適用する。 */
  saveLocalPr(
    repositoryId: string,
    expectedRevision: number,
    change: LocalPrChange,
    finishingMerge = false,
  ): boolean | "comment-request-conflict" {
    return this.transaction(() => {
      const id = change.summary.id;
      // リポジトリごとのキューをまたぐ競合や非公開の下書きも、保存と同じトランザクションで確認する。
      if (
        change.newCommentRequestId &&
        this.db
          .prepare("SELECT 1 FROM local_pr_comments_v7 WHERE id=? LIMIT 1")
          .get(change.newCommentRequestId)
      )
        return "comment-request-conflict";
      // json_patch では観測オブジェクト内の null も削除扱いになる。
      const update = this.db
        .prepare(
          `
        UPDATE local_prs_v7 SET revision=revision+1, updated_at=?,
          summary_json=json_set(?,
            CASE WHEN json_type(summary_json, '$.notifyOnCiCompletion') IS NOT NULL
              THEN '$.notifyOnCiCompletion' END, summary_json -> '$.notifyOnCiCompletion',
            CASE WHEN ? AND json_type(summary_json, '$.observation') IS NOT NULL
              THEN '$.observation' END, summary_json -> '$.observation'
          ),
          approval_json=?
        WHERE repository_id=? AND id=? AND revision=?
      `,
        )
        .run(
          change.summary.updatedAt,
          JSON.stringify({
            ...change.summary,
            observation: change.observation,
          }),
          Number(change.observation === undefined),
          change.approval ? JSON.stringify(change.approval) : null,
          repositoryId,
          id,
          expectedRevision,
        );
      // サービスが読み取った後に PR が変わっていれば、従属行は変更できない。
      if (!update.changes) return false;
      if (change.previousTargetBranch) {
        // v9 の版はまだ summary の対象名を参照している。初回変更時にその名前だけ固定する。
        this.db
          .prepare(
            `
          UPDATE local_pr_versions_v7 SET version_json=json_set(version_json, '$.targetBranch', ?)
          WHERE repository_id=? AND pr_id=? AND json_type(version_json, '$.targetBranch') IS NULL
        `,
          )
          .run(change.previousTargetBranch, repositoryId, id);
      }
      // 表示用の状態と異なり、提出版は追加のみで更新しない。
      if (change.version) {
        const version = change.version.version;
        this.insertVersion(repositoryId, id, change.version);
        const previous = this.readVersionConditions(
          repositoryId,
          id,
          version - 1,
        );
        if (previous.length)
          this.saveVersionConditions(
            repositoryId,
            id,
            version,
            previous.map((condition) => ({ ...condition, judgment: null })),
          );
      }
      if (change.conditions)
        this.saveVersionConditions(
          repositoryId,
          id,
          change.summary.latestVersion,
          change.conditions,
        );
      // 要求されたすべてのコメント行の公開・追加・編集を同じトランザクションで行う。
      for (const comment of change.comments ?? []) {
        this.db
          .prepare(
            `
          INSERT INTO local_pr_comments_v7(repository_id,pr_id,id,version,draft,created_at,comment_json) VALUES(?,?,?,?,?,?,?)
          ON CONFLICT(repository_id,pr_id,id) DO UPDATE SET draft=excluded.draft, comment_json=excluded.comment_json
        `,
          )
          .run(
            repositoryId,
            id,
            comment.id,
            comment.version,
            Number(comment.draft),
            comment.createdAt,
            JSON.stringify(comment),
          );
      }
      // 公開済みコメントは下書き操作では削除できない。
      if (change.deleteDraft) {
        this.db
          .prepare(
            "DELETE FROM local_pr_comments_v7 WHERE repository_id=? AND pr_id=? AND id=? AND draft=1",
          )
          .run(repositoryId, id, change.deleteDraft);
      }
      if (change.chatSource)
        this.insertChatLink(
          repositoryId,
          change.summary,
          change.chatSource,
          finishingMerge,
        );
      return true;
    });
  }

  /** 実行元の照合と表示位置の決定に、同じ保存済み Turn を使う。 */
  readLocalPrChatLinks({
    target,
    messageSeqs,
    liveTurnId,
  }: LocalPrChatRead): LocalPrChatLink[] {
    const owner =
      target.kind === "main" ? "session_id" : "auxiliary_session_id";
    return this.db
      .prepare(
        `
      SELECT l.id, l.pr_id AS prId, l.title, l.action, CAST(l.turn_id AS TEXT) AS turnId,
             t.user_message_seq AS userMessageSeq, t.assistant_message_seq AS assistantMessageSeq
      FROM local_pr_chat_links_v7 l JOIN session_turns_v6 t ON t.id = l.turn_id
      WHERE l.session_id = ? AND l.incarnation_id = ? AND t.${owner} = l.session_id
        AND (l.turn_id = ? OR EXISTS (
          SELECT 1 FROM json_each(?)
          WHERE value IN (t.user_message_seq, t.assistant_message_seq)
        ))
      ORDER BY l.id
    `,
      )
      .all(
        target.sessionId,
        target.incarnationId,
        liveTurnId ?? null,
        JSON.stringify(messageSeqs),
      ) as LocalPrChatLink[];
  }

  /** Git 成功後のマージ確定だけは、削除済みの Turn にリンクを作らず PR を保存する。 */
  private insertChatLink(
    repositoryId: string,
    summary: LocalPrSummary,
    source: LocalPrChatSource,
    finishingMerge = false,
  ): void {
    this.db
      .prepare(
        `
      INSERT INTO local_pr_chat_links_v7 (repository_id, pr_id, session_id, incarnation_id, turn_id, title, action)
      SELECT ?, ?, ?, ?, ?, ?, ?
      WHERE ? = 0 OR EXISTS (SELECT 1 FROM session_turns_v6 WHERE id = ?)
    `,
      )
      .run(
        repositoryId,
        summary.id,
        source.actor.sessionId,
        source.actor.incarnationId,
        source.turnId,
        summary.title,
        source.action,
        Number(finishingMerge),
        source.turnId,
      );
  }

  /** 新版の不変の Git 比較端点を記録する。 */
  private insertVersion(
    repositoryId: string,
    prId: string,
    version: LocalPrVersion,
  ): void {
    this.db
      .prepare(
        "INSERT INTO local_pr_versions_v7(repository_id,pr_id,version,version_json) VALUES(?,?,?,?)",
      )
      .run(repositoryId, prId, version.version, JSON.stringify(version));
  }

  /** 版の受付や最新 PR のリビジョン照合と同じトランザクションで保存する。 */
  private saveVersionConditions(
    repositoryId: string,
    prId: string,
    version: number,
    conditions: LocalPrCondition[],
  ): void {
    this.db
      .prepare(
        `
      INSERT INTO local_pr_version_conditions(repository_id, pr_id, version, conditions_json) VALUES(?, ?, ?, ?)
      ON CONFLICT(repository_id, pr_id, version) DO UPDATE SET conditions_json=excluded.conditions_json
    `,
      )
      .run(repositoryId, prId, version, JSON.stringify(conditions));
  }

  /** SQLite を使い、接続をまたいで PR の状態と従属行の整合性を保つ。 */
  private transaction<T>(operation: () => T): T {
    assertRuntimeTurnAdmission();
    this.db.exec("BEGIN");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      // SQL 文の実行が失敗した場合、従属する書き込みは残さない。
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
