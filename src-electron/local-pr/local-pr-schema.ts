/** リポジトリが所有するレビュー記録。Session の識別情報は履歴として保持し、連鎖削除の起点にはしない。 */
export const CREATE_LOCAL_PR_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS local_prs_v7 (
    repository_id TEXT NOT NULL,
    id TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    revision INTEGER NOT NULL,
    summary_json TEXT NOT NULL CHECK(json_valid(summary_json)),
    approval_json TEXT CHECK(json_valid(approval_json)),
    PRIMARY KEY (repository_id, id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_local_prs_v7_page
    ON local_prs_v7(repository_id, updated_at DESC, id);
  CREATE INDEX IF NOT EXISTS idx_local_prs_v7_id ON local_prs_v7(id);
  CREATE TABLE IF NOT EXISTS local_pr_versions_v7 (
    repository_id TEXT NOT NULL,
    pr_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    version_json TEXT NOT NULL CHECK(json_valid(version_json)),
    PRIMARY KEY (repository_id, pr_id, version),
    FOREIGN KEY (repository_id, pr_id) REFERENCES local_prs_v7(repository_id, id) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS local_pr_comments_v7 (
    repository_id TEXT NOT NULL,
    pr_id TEXT NOT NULL,
    id TEXT NOT NULL,
    version INTEGER NOT NULL,
    draft INTEGER NOT NULL CHECK(draft IN (0,1)),
    created_at TEXT NOT NULL,
    comment_json TEXT NOT NULL CHECK(json_valid(comment_json)),
    PRIMARY KEY (repository_id, pr_id, id),
    FOREIGN KEY (repository_id, pr_id, version)
      REFERENCES local_pr_versions_v7(repository_id, pr_id, version) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS local_pr_repository_conditions (
    repository_id TEXT PRIMARY KEY REFERENCES repositories(id),
    conditions_json TEXT NOT NULL CHECK(json_valid(conditions_json))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS local_pr_version_conditions (
    repository_id TEXT NOT NULL,
    pr_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    conditions_json TEXT NOT NULL CHECK(json_valid(conditions_json)),
    PRIMARY KEY (repository_id, pr_id, version),
    FOREIGN KEY (repository_id, pr_id, version)
      REFERENCES local_pr_versions_v7(repository_id, pr_id, version) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS local_pr_chat_links_v7 (
    id INTEGER PRIMARY KEY,
    repository_id TEXT NOT NULL,
    pr_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    incarnation_id TEXT NOT NULL,
    turn_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    action TEXT NOT NULL CHECK(action IN ('created','resubmitted','description_updated','commented','replied','merged','closed')),
    FOREIGN KEY (repository_id, pr_id) REFERENCES local_prs_v7(repository_id, id) ON DELETE CASCADE,
    FOREIGN KEY (turn_id) REFERENCES session_turns_v6(id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_local_pr_chat_links_v7_source
    ON local_pr_chat_links_v7(session_id, incarnation_id, turn_id);
  CREATE TABLE IF NOT EXISTS local_pr_ci_definition_permissions (
    grant_order INTEGER PRIMARY KEY,
    repository_id TEXT NOT NULL REFERENCES repositories(id),
    blob_id TEXT NOT NULL,
    source TEXT NOT NULL,
    UNIQUE (repository_id, blob_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_local_pr_ci_definition_permissions_latest
    ON local_pr_ci_definition_permissions(repository_id, grant_order DESC);
  CREATE TABLE IF NOT EXISTS local_pr_ci_runs (
    repository_id TEXT NOT NULL,
    pr_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    id TEXT NOT NULL,
    started_at TEXT NOT NULL,
    run_json TEXT NOT NULL CHECK(json_valid(run_json)),
    PRIMARY KEY (repository_id, pr_id, version, id),
    FOREIGN KEY (repository_id, pr_id, version)
      REFERENCES local_pr_versions_v7(repository_id, pr_id, version) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_local_pr_ci_runs_history
    ON local_pr_ci_runs(repository_id, pr_id, version, started_at DESC, id);
`;
