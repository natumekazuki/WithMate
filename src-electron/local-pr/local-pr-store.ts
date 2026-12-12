import type { DatabaseSync } from "node:sqlite";
import type { LocalPrCiRun } from "../../src-shared/local-pr/local-pr-ci-contract.js";
import type {
  LocalPrChatAction,
  LocalPrChatLink,
  LocalPrChatRead,
} from "../../src-shared/local-pr/local-pr-chat.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import type {
  LocalPrComment,
  LocalPrDetail,
  LocalPrVersion,
} from "../../src-shared/local-pr/local-pr-contract.js";
import { assertRuntimeTurnAdmission } from "../platform/agent-runtime/runtime-turn-admission.js";
import { openAppDatabase } from "../storage/sqlite-connection.js";

/** 現在の Git ref に依存しない保存項目。 */
export type LocalPrSummary = Omit<
  LocalPrDetail,
  | "versions"
  | "comments"
  | "approval"
  | "currentTargetCommit"
  | "repositoryId"
  | "review"
>;

/** 親の特定に使う保存済みのブランチと提出履歴。本文や会話は取得しない。 */
export type LocalPrStackEntry = Pick<
  LocalPrSummary,
  "id" | "sourceBranch" | "targetBranch" | "state" | "mergedCommit"
> & { latest: LocalPrVersion; submittedHeads: string[] };

/** SQLite の比較・交換に使う読み取りスナップショット。公開の呼び出し元には開示しない。 */
export type LocalPrRecord = {
  repositoryId: string;
  revision: number;
  notifyOnCiCompletion: boolean;
  summary: LocalPrSummary;
  approval: LocalPrDetail["approval"];
  versions: LocalPrVersion[];
  comments: LocalPrComment[];
};

/** レビューとその従属行に対する、一つのアトミックな変更。 */
export type LocalPrChange = {
  summary: LocalPrSummary;
  approval: LocalPrDetail["approval"];
  version?: LocalPrVersion;
  comments?: LocalPrComment[];
  deleteDraft?: string;
  chatSource?: LocalPrChatSource;
};

/** PR と同時に保存する操作種別と、認可済みの実行元。 */
export type LocalPrChatSource = {
  actor: SessionTarget;
  turnId: string;
  action: LocalPrChatAction;
};

/** 既存の SQLite Worker が公開する非同期インターフェース。 */
export type LocalPrStore = {
  /** リポジトリの PR 概要を更新日時順でページ読み取りする。版やコメントの内容は含めない。 */
  listLocalPrs(
    repositoryId: string | undefined,
    offset: number,
    limit: number,
  ): Promise<Array<LocalPrSummary & { repositoryId: string }>>;
  /** 同じ Git common dir に属する PR の親子判定に必要な情報をまとめて読む。 */
  listLocalPrStack(repositoryId: string): Promise<LocalPrStackEntry[]>;
  /** 同じリポジトリの PR を一貫した状態で読み、要求元に必要な場合だけ下書きを含める。 */
  readLocalPr(
    repositoryId: string | undefined,
    prId: string,
    includeDrafts: boolean,
  ): Promise<LocalPrRecord | null>;
  /** レビューの概要と比較端点を固定した初版を同時に保存する。 */
  createLocalPr(
    repositoryId: string,
    summary: LocalPrSummary,
    version: LocalPrVersion,
    chatSource?: LocalPrChatSource,
    notifyOnCiCompletion?: boolean,
  ): Promise<void>;
  /** 期待リビジョンと一致した PR にだけ変更を適用する。不一致は false を返す。 */
  saveLocalPr(
    repositoryId: string,
    expectedRevision: number,
    change: LocalPrChange,
    finishingMerge?: boolean,
  ): Promise<boolean>;
  /** 指定された会話の表示範囲に属する操作の結果だけを返す。 */
  readLocalPrChatLinks(request: LocalPrChatRead): Promise<LocalPrChatLink[]>;
  /** リポジトリ単位のホスト実行許可を取得する。 */
  readCiPermission(repositoryId: string): Promise<boolean>;
  /** GUI から確定した実行許可だけを保存する。 */
  setCiPermission(repositoryId: string, allowed: boolean): Promise<void>;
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
type PrRow = {
  repositoryId: string;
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

  /** 記録がなければ未許可とする。 */
  readCiPermission(repositoryId: string): boolean {
    assertRuntimeTurnAdmission();
    return !!this.db
      .prepare("SELECT 1 FROM local_pr_ci_permissions WHERE repository_id=?")
      .get(repositoryId);
  }

  /** リポジトリに対する許可を保存または解除する。 */
  setCiPermission(repositoryId: string, allowed: boolean): void {
    assertRuntimeTurnAdmission();
    this.db
      .prepare(
        allowed
          ? "INSERT OR IGNORE INTO local_pr_ci_permissions(repository_id) VALUES (?)"
          : "DELETE FROM local_pr_ci_permissions WHERE repository_id=?",
      )
      .run(repositoryId);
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
  ): Array<LocalPrSummary & { repositoryId: string }> {
    assertRuntimeTurnAdmission();
    const rows = this.db
      .prepare(
        `
        SELECT repository_id AS repositoryId, json_remove(summary_json, '$.notifyOnCiCompletion') AS value FROM local_prs_v7
        WHERE (? IS NULL OR repository_id=?)
        ORDER BY updated_at DESC, id, repository_id LIMIT ? OFFSET ?
    `,
      )
      .all(repositoryId ?? null, repositoryId ?? null, limit, offset) as Array<
      JsonRow & { repositoryId: string }
    >;
    return rows.map((row) => ({
      ...(JSON.parse(row.value) as LocalPrSummary),
      repositoryId: row.repositoryId,
    }));
  }

  /** 既に再提出した親も、子を提出した時点のコミットから識別できる。 */
  listLocalPrStack(repositoryId: string): LocalPrStackEntry[] {
    assertRuntimeTurnAdmission();
    const rows = this.db
      .prepare(
        `
      SELECT p.id,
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
      Omit<LocalPrStackEntry, "latest" | "submittedHeads"> & {
        latest: string;
        submittedHeads: string;
      }
    >;
    return rows.map(({ latest, submittedHeads, ...entry }) => ({
      ...entry,
      latest: JSON.parse(latest) as LocalPrVersion,
      submittedHeads: JSON.parse(submittedHeads) as string[],
    }));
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
        SELECT repository_id AS repositoryId, revision, summary_json, approval_json
        FROM local_prs_v7 WHERE id=? AND (? IS NULL OR repository_id=?) LIMIT 2
      `,
        )
        .all(prId, repositoryId ?? null, repositoryId ?? null) as PrRow[];
      // ID が一意でない既存データを、先頭の行で代用しない。
      if (rows.length > 1) throw new Error("The saved PR ID is ambiguous.");
      const row = rows[0];
      if (!row) return null;
      const { notifyOnCiCompletion, ...summary } = JSON.parse(
        row.summary_json,
      ) as LocalPrSummary & { notifyOnCiCompletion?: boolean };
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
        revision: row.revision,
        summary,
        notifyOnCiCompletion: notifyOnCiCompletion === true,
        approval:
          row.approval_json === null
            ? null
            : (JSON.parse(row.approval_json) as LocalPrDetail["approval"]),
        versions: versions.map(
          (version) => JSON.parse(version.value) as LocalPrVersion,
        ),
        comments: comments.map(
          (comment) => JSON.parse(comment.value) as LocalPrComment,
        ),
      };
    });
  }

  /** PR と、コミットを固定した初版をまとめて挿入する。 */
  createLocalPr(
    repositoryId: string,
    summary: LocalPrSummary,
    version: LocalPrVersion,
    chatSource?: LocalPrChatSource,
    notifyOnCiCompletion = false,
  ): void {
    this.transaction(() => {
      this.db
        .prepare(
          `
        INSERT INTO local_prs_v7(repository_id,id,updated_at,revision,summary_json) VALUES(?,?,?,1,?)
      `,
        )
        .run(
          repositoryId,
          summary.id,
          summary.updatedAt,
          JSON.stringify({ ...summary, notifyOnCiCompletion }),
        );
      this.insertVersion(repositoryId, summary.id, version);
      if (chatSource) this.insertChatLink(repositoryId, summary, chatSource);
    });
  }

  /** サービスが確認したスナップショットと完全に一致する場合だけ変更を適用する。 */
  saveLocalPr(
    repositoryId: string,
    expectedRevision: number,
    change: LocalPrChange,
    finishingMerge = false,
  ): boolean {
    return this.transaction(() => {
      const id = change.summary.id;
      const update = this.db
        .prepare(
          `
        UPDATE local_prs_v7 SET revision=revision+1, updated_at=?,
          summary_json=json_patch(?, json_object('notifyOnCiCompletion', summary_json -> '$.notifyOnCiCompletion')),
          approval_json=?
        WHERE repository_id=? AND id=? AND revision=?
      `,
        )
        .run(
          change.summary.updatedAt,
          JSON.stringify(change.summary),
          change.approval ? JSON.stringify(change.approval) : null,
          repositoryId,
          id,
          expectedRevision,
        );
      // サービスが読み取った後に PR が変わっていれば、従属行は変更できない。
      if (!update.changes) return false;
      // 表示用の状態と異なり、提出版は追加のみで更新しない。
      if (change.version) this.insertVersion(repositoryId, id, change.version);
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
