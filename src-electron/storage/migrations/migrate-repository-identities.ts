import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  worktreePolicySchema,
  type WorktreePolicy,
} from "../../../src-shared/session/session-operating-policy.js";
import {
  CREATE_REPOSITORIES_SQL,
  registerRepository,
} from "../../repository/repository-storage.js";
import { WORKTREE_POLICY_KEY } from "../../app/app-settings-storage.js";

/** 旧IDは共通ディレクトリ。消えた場所も明示移動できるよう保存する。 */
function legacyDirectory(value: string): string {
  try {
    return realpathSync.native(value);
  } catch {
    return resolve(value);
  }
}

/** V6のセーブポイント内で、旧パス参照を固定IDへ移す。 */
export function migrateRepositoryIdentities(db: DatabaseSync): void {
  if (
    db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='repositories'",
      )
      .get()
  )
    return;
  db.exec(CREATE_REPOSITORIES_SQL);
  const legacy = db
    .prepare(
      "SELECT DISTINCT repository_id AS path FROM local_prs_v7 ORDER BY repository_id",
    )
    .all() as { path: string }[];
  const ids = new Map<string, string>();
  for (const { path } of legacy) {
    const { repositoryId } = registerRepository(db, legacyDirectory(path));
    ids.set(path, repositoryId);
    // 複合外部キーを無効にせず、子の参照を移してから旧親行を削除する。
    db.prepare(
      `
      INSERT INTO local_prs_v7
      SELECT ?, id, updated_at, revision, summary_json, approval_json
      FROM local_prs_v7 WHERE repository_id = ?
    `,
    ).run(repositoryId, path);
    db.prepare(
      `
      INSERT INTO local_pr_versions_v7
      SELECT ?, pr_id, version, version_json
      FROM local_pr_versions_v7 WHERE repository_id = ?
    `,
    ).run(repositoryId, path);
    for (const table of [
      "local_pr_comments_v7",
      "local_pr_chat_links_v7",
      "local_pr_ci_runs",
    ]) {
      db.prepare(
        `UPDATE ${table} SET repository_id = ? WHERE repository_id = ?`,
      ).run(repositoryId, path);
    }
    db.prepare("DELETE FROM local_pr_versions_v7 WHERE repository_id = ?").run(
      path,
    );
    db.prepare("DELETE FROM local_prs_v7 WHERE repository_id = ?").run(path);
  }
  const row = db
    .prepare("SELECT setting_value FROM app_settings WHERE setting_key = ?")
    .get(WORKTREE_POLICY_KEY) as { setting_value: string } | undefined;
  if (row) {
    const policy = worktreePolicySchema.parse(JSON.parse(row.setting_value));
    const repositories: WorktreePolicy["repositories"] = {};
    for (const [path, rule] of Object.entries(policy.repositories)) {
      const id =
        ids.get(path) ??
        registerRepository(db, legacyDirectory(path)).repositoryId;
      if (
        repositories[id] &&
        JSON.stringify(repositories[id]) !== JSON.stringify(rule)
      )
        throw new Error(
          `Conflicting worktree rules for the Git common directory at ${path}.`,
        );
      repositories[id] = rule;
    }
    db.prepare(
      "UPDATE app_settings SET setting_value = ? WHERE setting_key = ?",
    ).run(JSON.stringify({ ...policy, repositories }), WORKTREE_POLICY_KEY);
  }
  // パス単位のホスト実行許可は、新しいリポジトリへの許可として扱わない。
  db.exec("DELETE FROM local_pr_ci_permissions");
}
