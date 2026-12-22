import { basename, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openAppDatabaseReadOnly } from "./sqlite-connection.js";
import { CREATE_AUXILIARY_SESSIONS_TABLE_SQL } from "../auxiliary/auxiliary-session-database.js";
import { CREATE_REPOSITORIES_SQL } from "../repository/repository-storage.js";
import {
  migrateDatabaseFromVersion6,
  hasRetiredTables,
} from "./migrations/schema-version-7.js";
import { CREATE_V7_COORDINATION_RECORDS_SQL } from "../coordination/coordination-schema-v7.js";
import { CREATE_LOCAL_PR_SCHEMA_SQL } from "../local-pr/local-pr-schema.js";
import { CREATE_MANAGED_SUBAGENT_CALLERS_SQL } from "../auxiliary/managed-subagent-caller.js";
import { CREATE_SESSION_SCHEDULE_SCHEMA_SQL } from "../session/session-schedule-schema-v9.js";
import { CREATE_SESSION_COMMAND_SCHEMA_SQL } from "../session/session-command-schema.js";
import { CREATE_PROVIDER_QUOTA_HISTORY_SCHEMA_SQL } from "../provider-usage/provider-quota-history-schema.js";

/** 通常起動で使用するDBのファイル名。 */
export const APP_DATABASE_FILENAME = "withmate.sqlite";
/** 新規作成と既存ファイル判定に使うSQLiteユーザー版番号。 */
export const APP_DATABASE_SCHEMA_VERSION = 7;
/** v10.1.0で現用ファイルに移行した時点の版番号。 */
export const PREVIOUS_DATABASE_SCHEMA_VERSION = 6;

/** DBの有効性確認で存在を求める基盤テーブル。後から追加できる機能表は必ずしも含まない。 */
export const REQUIRED_TABLES = [
  "app_settings",
  "prompt_templates",
  "provider_model_cache",
  "characters",
  "project_scopes",
  "sessions",
  "session_lifecycle_operations",
  "coordination_records_v7",
  "session_messages",
  "session_file_pins",
  "auxiliary_sessions",
  "auxiliary_session_messages",
  "auxiliary_session_drafts",
  "session_turns",
  "session_turn_queue",
] as const;

const REQUIRED_INDEXES = [
  "idx_prompt_templates_name",
  "idx_characters_state_updated",
  "idx_project_scopes_key",
  "idx_sessions_last_active",
  "idx_sessions_root",
  "idx_sessions_parent",
  "idx_session_lifecycle_operations_kind_phase",
  "idx_coordination_v7_crew",
  "idx_coordination_v7_respondent",
  "idx_session_messages_session_seq",
  "idx_auxiliary_sessions_parent_updated",
  "idx_session_turns_session_updated",
  "idx_session_turns_auxiliary_updated",
  "idx_session_turns_phase_updated",
  "idx_session_turn_queue_owner_state",
  "idx_session_turn_queue_main_request",
  "idx_session_turn_queue_auxiliary_request",
] as const;

const REQUIRED_TABLE_COLUMNS = {
  app_settings: ["setting_key", "setting_value", "updated_at"],
  prompt_templates: ["id", "name", "prompt", "created_at", "updated_at"],
  provider_model_cache: [
    "provider_id",
    "provider_json",
    "context_key",
    "fetched_at",
  ],
  characters: [
    "id",
    "name",
    "description",
    "icon_file_path",
    "theme_main",
    "theme_sub",
    "state",
    "created_at",
    "updated_at",
    "archived_at",
  ],
  project_scopes: [
    "id",
    "project_type",
    "project_key",
    "workspace_path",
    "git_root",
    "git_remote_url",
    "display_name",
    "created_at",
    "updated_at",
  ],
  sessions: [
    "id",
    "title",
    "state",
    "incarnation_id",
    "is_pinned",
    "instructions_json",
    "session_kind",
    "session_role",
    "root_session_id",
    "parent_session_id",
    "created_by_session_id",
    "description",
    "provider_id",
    "catalog_revision",
    "model_id",
    "reasoning_effort",
    "custom_agent_name",
    "approval_mode",
    "codex_sandbox_mode",
    "allowed_additional_directories_json",
    "runtime_policy_json",
    "thread_id",
    "character_id",
    "character_snapshot_json",
    "project_scope_id",
    "workspace_path",
    "created_at",
    "updated_at",
    "last_active_at",
  ],
  session_messages: [
    "id",
    "session_id",
    "seq",
    "role",
    "body",
    "artifact_body",
    "created_at",
  ],
  session_lifecycle_operations: [
    "operation_id",
    "kind",
    "input_json",
    "targets_json",
    "resources_json",
    "prepared_json",
    "phase",
    "created_at",
    "updated_at",
  ],
  coordination_records_v7: [
    "id",
    "crew_root_session_id",
    "initiator_session_id",
    "initiator_kind",
    "initiator_incarnation_id",
    "respondent_session_id",
    "respondent_kind",
    "state",
    "payload_json",
  ],
  session_file_pins: [
    "session_id",
    "root_kind",
    "root_path",
    "relative_path",
    "relative_path_key",
    "kind",
    "root_label",
  ],
  session_turn_queue: [
    "sequence",
    "queue_position",
    "id",
    "session_id",
    "auxiliary_session_id",
    "incarnation_id",
    "request_id",
    "state",
    "captured_json",
    "accepted_json",
    "dispatched_json",
    "copilot_auxiliary_fast_explicit",
    "source_display_position",
    "source_display_verified",
    "turn_id",
    "input_turn_id",
    "user_message_seq",
    "reason",
    "released_at",
    "created_at",
    "updated_at",
  ],
  auxiliary_sessions: ["id", "parent_session_id", "created_at", "updated_at"],
  auxiliary_session_drafts: [
    "auxiliary_session_id",
    "parent_session_id",
    "incarnation",
    "durable_revision",
    "draft_text",
    "updated_at",
  ],
  auxiliary_session_messages: [
    "auxiliary_session_id",
    "seq",
    "role",
    "body",
    "artifact_body",
    "created_at",
  ],
  session_turns: [
    "id",
    "session_id",
    "auxiliary_session_id",
    "phase",
    "provider_id",
    "model_id",
    "reasoning_effort",
    "approval_mode",
    "sandbox_mode",
    "user_message_seq",
    "assistant_message_seq",
    "thread_id",
    "error_summary",
    "started_at",
    "completed_at",
    "updated_at",
  ],
} as const satisfies Record<
  (typeof REQUIRED_TABLES)[number],
  readonly string[]
>;

/** ユーザーデータ直下に新規DBのパスを解決する。ファイルは作成しない。 */
export function resolveAppDatabasePath(userDataPath: string): string {
  return join(userDataPath, APP_DATABASE_FILENAME);
}

/** DBのファイル名に対して読み取り専用でユーザー版番号を取得し、取得できなければnullを返す。 */
export function readDatabaseUserVersion(dbPath: string): number | null {
  if (basename(dbPath) !== APP_DATABASE_FILENAME) {
    return null;
  }

  let db: DatabaseSync | null = null;
  try {
    db = openAppDatabaseReadOnly(dbPath);
    const row = db.prepare("PRAGMA user_version").get() as
      { user_version?: number } | undefined;
    return typeof row?.user_version === "number" ? row.user_version : null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** DBのファイル名・版番号・テーブル・列・索引・制約を確認し、外部キー違反のある行や読み取れないDBを拒否する。 */
export function isValidAppDatabase(dbPath: string): boolean {
  if (basename(dbPath) !== APP_DATABASE_FILENAME) {
    return false;
  }

  let db: DatabaseSync | null = null;
  try {
    db = openAppDatabaseReadOnly(dbPath);
    return hasValidDatabaseSchema(db);
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

/** 起動前の読み取り検査と、スキーマ更新を確定する直前の検査で、同じDBの条件を使う。 */
function hasValidDatabaseSchema(db: DatabaseSync): boolean {
  if (
    db.prepare("PRAGMA user_version").get()?.user_version !==
    APP_DATABASE_SCHEMA_VERSION
  )
    return false;
  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .all()
      .map(({ name }) => name),
  );
  return (
    REQUIRED_TABLES.every((name) => tables.has(name)) &&
    !hasRetiredTables(tables) &&
    hasRequiredColumns(db) &&
    hasRequiredIndexes(db) &&
    hasRequiredForeignKeys(db) &&
    hasRequiredCheckConstraints(db) &&
    !db.prepare("PRAGMA foreign_key_check").get()
  );
}

/** DBのファイル名と版番号、必須・禁止テーブルだけを調べる簡易判定。列・索引・格納行の整合性は検証しない。 */
export function isValidAppDatabaseShallow(dbPath: string): boolean {
  if (basename(dbPath) !== APP_DATABASE_FILENAME) {
    return false;
  }

  let db: DatabaseSync | null = null;
  try {
    db = openAppDatabaseReadOnly(dbPath);
    const row = db.prepare("PRAGMA user_version").get() as
      { user_version?: number } | undefined;
    if (row?.user_version !== APP_DATABASE_SCHEMA_VERSION) {
      return false;
    }

    const existingTables = new Set(
      (
        db
          .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
          .all() as Array<{ name?: unknown }>
      )
        .map((table) => table.name)
        .filter((name): name is string => typeof name === "string"),
    );
    return (
      REQUIRED_TABLES.every((tableName) => existingTables.has(tableName)) &&
      !hasRetiredTables(existingTables)
    );
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

/** 必須列と正規化済みのAuxiliaryメタデータ列を確認する。 */
function hasRequiredColumns(db: DatabaseSync): boolean {
  for (const [tableName, expectedColumns] of Object.entries(
    REQUIRED_TABLE_COLUMNS,
  )) {
    const columns = new Set(
      (
        db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{
          name?: unknown;
        }>
      )
        .map((column) => column.name)
        .filter((name): name is string => typeof name === "string"),
    );
    if (!expectedColumns.every((column) => columns.has(column))) {
      return false;
    }
  }

  const auxiliaryColumns = tableColumnNames(db, "auxiliary_sessions");
  const normalizedColumns = [
    "title",
    "description",
    "run_state",
    "preview",
    "provider_id",
    "catalog_revision",
    "model_id",
    "reasoning_effort",
    "approval_mode",
    "codex_sandbox_mode",
    "codex_speed",
    "codex_reviewer",
    "custom_agent_name",
    "thread_id",
    "display_after_message_index",
    "character_id",
    "character_snapshot_json",
    "character_snapshot_invalid",
    "character_icon_path",
    "client_request_id",
    "creation_context_json",
    "creation_request_json",
    "instructions_json",
  ];
  return normalizedColumns.every((name) => auxiliaryColumns.has(name));
}

/** SQLiteのスキーマ情報から必須インデックス名が揃っているか確認する。 */
function hasRequiredIndexes(db: DatabaseSync): boolean {
  const indexes = new Set(
    (
      db
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'index'")
        .all() as Array<{ name?: unknown }>
    )
      .map((index) => index.name)
      .filter((name): name is string => typeof name === "string"),
  );
  return REQUIRED_INDEXES.every((indexName) => indexes.has(indexName));
}

/** 指定した参照元列・参照先と、指定がある場合は親削除時の動作まで一致する外部キーを探す。 */
function hasForeignKey(
  db: DatabaseSync,
  tableName: string,
  fromColumn: string,
  targetTable: string,
  targetColumn = "id",
  onDelete?: "CASCADE" | "RESTRICT" | "SET NULL",
): boolean {
  const keys = db
    .prepare(`PRAGMA foreign_key_list(${tableName})`)
    .all() as Array<{
    from?: unknown;
    on_delete?: unknown;
    table?: unknown;
    to?: unknown;
  }>;
  return keys.some(
    (key) =>
      key.from === fromColumn &&
      key.table === targetTable &&
      key.to === targetColumn &&
      (onDelete === undefined || key.on_delete === onDelete),
  );
}

/** Sessionと会話・受付などの関係を支える所定の外部キーが宣言されているか確認する。 */
function hasRequiredForeignKeys(db: DatabaseSync): boolean {
  return (
    hasForeignKey(db, "sessions", "character_id", "characters") &&
    hasForeignKey(
      db,
      "coordination_records_v7",
      "crew_root_session_id",
      "sessions",
      "id",
      "CASCADE",
    ) &&
    hasForeignKey(db, "sessions", "project_scope_id", "project_scopes") &&
    hasForeignKey(db, "session_messages", "session_id", "sessions") &&
    hasForeignKey(
      db,
      "session_file_pins",
      "session_id",
      "sessions",
      "id",
      "CASCADE",
    ) &&
    hasForeignKey(
      db,
      "session_turn_queue",
      "session_id",
      "sessions",
      "id",
      "CASCADE",
    ) &&
    hasForeignKey(
      db,
      "session_turn_queue",
      "auxiliary_session_id",
      "auxiliary_sessions",
      "id",
      "CASCADE",
    ) &&
    hasForeignKey(
      db,
      "auxiliary_session_messages",
      "auxiliary_session_id",
      "auxiliary_sessions",
    ) &&
    hasForeignKey(db, "session_turns", "session_id", "sessions") &&
    hasForeignKey(
      db,
      "session_turns",
      "auxiliary_session_id",
      "auxiliary_sessions",
    )
  );
}

/** テーブルのDDLをSQLiteから取得する。未作成などで取得できない場合は空文字列を返す。 */
function tableSql(db: DatabaseSync, tableName: string): string {
  const row = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?")
    .get(tableName) as { sql?: unknown } | undefined;
  return typeof row?.sql === "string" ? row.sql : "";
}

/** 保存JSONや状態の許容値、Turn所有者の排他性など、必須の制約がDDLに含まれるか確認する。 */
function hasRequiredCheckConstraints(db: DatabaseSync): boolean {
  const sessionsSql = tableSql(db, "sessions");
  const lifecycleSql = tableSql(db, "session_lifecycle_operations");
  const coordinationSql = tableSql(db, "coordination_records_v7");
  const filePinsSql = tableSql(db, "session_file_pins");
  const turnQueueSql = tableSql(db, "session_turn_queue");
  const sessionTurnsSql = tableSql(db, "session_turns");

  return (
    sessionsSql.includes("json_valid(character_snapshot_json)") &&
    lifecycleSql.includes("kind IN ('create', 'delete')") &&
    lifecycleSql.includes("phase IN ('preparing', 'applied', 'complete')") &&
    coordinationSql.includes(
      "state IN ('open','resolved','withdrawn','corrected')",
    ) &&
    coordinationSql.includes("json_valid(payload_json)") &&
    filePinsSql.includes(
      "root_kind IN ('workspace', 'session-folder', 'crew-folder', 'additional')",
    ) &&
    filePinsSql.includes("kind IN ('file', 'directory')") &&
    filePinsSql.includes("root_path <> ''") &&
    filePinsSql.includes("relative_path <> ''") &&
    filePinsSql.includes("relative_path_key <> ''") &&
    filePinsSql.includes(
      "PRIMARY KEY (session_id, root_kind, root_path, relative_path_key)",
    ) &&
    turnQueueSql.includes(
      "state IN ('queued', 'starting', 'running', 'completed', 'failed', 'canceled', 'interrupted')",
    ) &&
    turnQueueSql.includes("json_valid(captured_json)") &&
    turnQueueSql.includes(
      "accepted_json IS NULL OR json_valid(accepted_json)",
    ) &&
    turnQueueSql.includes(
      "dispatched_json IS NULL OR json_valid(dispatched_json)",
    ) &&
    turnQueueSql.includes("FOREIGN KEY (auxiliary_session_id)") &&
    sessionTurnsSql.includes(
      "phase IN ('running', 'completed', 'failed', 'canceled')",
    ) &&
    sessionTurnsSql.includes(
      "session_id IS NOT NULL OR auxiliary_session_id IS NOT NULL",
    ) &&
    sessionTurnsSql.includes(
      "NOT (session_id IS NOT NULL AND auxiliary_session_id IS NOT NULL)",
    )
  );
}

/** アプリ共通設定をキー・値・更新時刻で保持するDDL。 */
export const CREATE_APP_SETTINGS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS app_settings (
    setting_key TEXT PRIMARY KEY,
    setting_value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

/** 再利用するプロンプト本文を名前や更新時刻とともに保持するDDL。 */
export const CREATE_PROMPT_TEMPLATES_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS prompt_templates (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE,
    prompt TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_prompt_templates_name
    ON prompt_templates(name COLLATE NOCASE);
`;

/** プロバイダーごとのモデル取得結果をコンテキストキーで区別して保存するDDL。 */
export const CREATE_PROVIDER_MODEL_CACHE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS provider_model_cache (
    provider_id TEXT NOT NULL,
    provider_json TEXT NOT NULL,
    context_key TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (provider_id, context_key)
  );
`;

/** Characterカタログの表示・定義参照・状態を管理するDDL。 */
export const CREATE_CHARACTERS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS characters (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    icon_file_path TEXT NOT NULL DEFAULT '',
    theme_main TEXT NOT NULL DEFAULT '#6f8cff',
    theme_sub TEXT NOT NULL DEFAULT '#6fb8c7',
    state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'archived')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_characters_state_updated
    ON characters(state, updated_at DESC);
`;

/** Projectの識別キーとworkspace・Git情報を保存し、Sessionから共有できるようにするDDL。 */
const CREATE_PROJECT_SCOPES_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS project_scopes (
    id TEXT PRIMARY KEY,
    project_type TEXT NOT NULL CHECK (project_type IN ('git', 'directory')),
    project_key TEXT NOT NULL,
    workspace_path TEXT NOT NULL,
    git_root TEXT NOT NULL DEFAULT '',
    git_remote_url TEXT NOT NULL DEFAULT '',
    display_name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (project_type, project_key)
  );

  CREATE INDEX IF NOT EXISTS idx_project_scopes_key
    ON project_scopes(project_type, project_key);

  CREATE INDEX IF NOT EXISTS idx_project_scopes_workspace
    ON project_scopes(workspace_path);
`;

/** 通常Sessionの識別子・親子関係・実行設定・Characterスナップショットを会話本文から分離して保持するDDL。 */
const CREATE_SESSIONS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    incarnation_id TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('active', 'completed', 'failed', 'archived')),
    session_kind TEXT NOT NULL DEFAULT 'default',
    session_role TEXT NOT NULL DEFAULT 'standalone',
    root_session_id TEXT,
    parent_session_id TEXT,
    created_by_session_id TEXT,
    description TEXT NOT NULL DEFAULT '',
    provider_id TEXT NOT NULL,
    catalog_revision INTEGER NOT NULL,
    model_id TEXT NOT NULL,
    reasoning_effort TEXT NOT NULL DEFAULT '',
    custom_agent_name TEXT NOT NULL DEFAULT '',
    approval_mode TEXT NOT NULL,
    codex_sandbox_mode TEXT NOT NULL DEFAULT '',
    allowed_additional_directories_json TEXT NOT NULL DEFAULT '[]',
    runtime_policy_json TEXT NOT NULL DEFAULT '{}',
    thread_id TEXT NOT NULL DEFAULT '',
    character_id TEXT,
    character_snapshot_json TEXT DEFAULT NULL,
    project_scope_id TEXT,
    workspace_path TEXT NOT NULL DEFAULT '',
    is_pinned INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_active_at TEXT NOT NULL,
    instructions_json TEXT NOT NULL DEFAULT '""',
    FOREIGN KEY (character_id) REFERENCES characters(id) ON DELETE SET NULL,
    FOREIGN KEY (project_scope_id) REFERENCES project_scopes(id) ON DELETE SET NULL,
    CHECK (
      character_id IS NULL
      OR (
        character_snapshot_json IS NOT NULL
        AND character_snapshot_json <> ''
        AND json_valid(character_snapshot_json)
      )
    )
  );

  CREATE INDEX IF NOT EXISTS idx_sessions_last_active
    ON sessions(last_active_at DESC, id DESC);

  CREATE INDEX IF NOT EXISTS idx_sessions_project
    ON sessions(project_scope_id, last_active_at DESC);

  CREATE INDEX IF NOT EXISTS idx_sessions_character
    ON sessions(character_id, last_active_at DESC);

  CREATE INDEX IF NOT EXISTS idx_sessions_root ON sessions(root_session_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id);
`;

/** Sessionの作成・削除操作を、準備内容と再開に使う段階とともに保持するDDL。 */
const CREATE_SESSION_LIFECYCLE_OPERATIONS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS session_lifecycle_operations (
    operation_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('create', 'delete')),
    input_json TEXT NOT NULL,
    targets_json TEXT NOT NULL,
    resources_json TEXT NOT NULL DEFAULT '[]',
    prepared_json TEXT,
    phase TEXT NOT NULL CHECK (phase IN ('preparing', 'applied', 'complete')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_session_lifecycle_operations_kind_phase
    ON session_lifecycle_operations(kind, phase);
`;

/** 親Session内のルートと相対パスを識別キーとしてファイルのピンを保存し、親の削除に追従させるDDL。 */
const CREATE_SESSION_FILE_PINS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS session_file_pins (
    session_id TEXT NOT NULL,
    root_kind TEXT NOT NULL CHECK (root_kind IN ('workspace', 'session-folder', 'crew-folder', 'additional')),
    root_path TEXT NOT NULL CHECK (root_path <> ''),
    relative_path TEXT NOT NULL CHECK (relative_path <> ''),
    relative_path_key TEXT NOT NULL CHECK (relative_path_key <> ''),
    kind TEXT NOT NULL CHECK (kind IN ('file', 'directory')),
    root_label TEXT NOT NULL,
    PRIMARY KEY (session_id, root_kind, root_path, relative_path_key),
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );
`;

/** 通常Sessionの会話本文をSession内で一意な順序番号とともに保存するDDL。 */
const CREATE_SESSION_MESSAGES_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS session_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool', 'system')),
    body TEXT NOT NULL,
    artifact_body TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
    UNIQUE (session_id, seq),
    UNIQUE (id, session_id)
  );

  CREATE INDEX IF NOT EXISTS idx_session_messages_session_seq
    ON session_messages(session_id, seq);
`;

/** MainまたはAuxiliaryの一方だけを所有者とする最小Turnの実行情報を保存するDDL。 */
const CREATE_SESSION_TURNS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS session_turns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT,
    auxiliary_session_id TEXT,
    phase TEXT NOT NULL CHECK (phase IN ('running', 'completed', 'failed', 'canceled')),
    provider_id TEXT NOT NULL DEFAULT '',
    model_id TEXT NOT NULL DEFAULT '',
    reasoning_effort TEXT NOT NULL DEFAULT '',
    approval_mode TEXT NOT NULL DEFAULT '',
    sandbox_mode TEXT NOT NULL DEFAULT '',
    user_message_seq INTEGER CHECK (user_message_seq IS NULL OR user_message_seq >= 0),
    assistant_message_seq INTEGER CHECK (assistant_message_seq IS NULL OR assistant_message_seq >= 0),
    thread_id TEXT NOT NULL DEFAULT '',
    error_summary TEXT NOT NULL DEFAULT '',
    started_at TEXT NOT NULL,
    completed_at TEXT,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
    FOREIGN KEY (auxiliary_session_id) REFERENCES auxiliary_sessions(id) ON DELETE CASCADE,
    CHECK (session_id IS NOT NULL OR auxiliary_session_id IS NOT NULL),
    CHECK (NOT (session_id IS NOT NULL AND auxiliary_session_id IS NOT NULL))
  );

  CREATE INDEX IF NOT EXISTS idx_session_turns_session_updated
    ON session_turns(session_id, updated_at DESC, id DESC);

  CREATE INDEX IF NOT EXISTS idx_session_turns_auxiliary_updated
    ON session_turns(auxiliary_session_id, updated_at DESC, id DESC);

  CREATE INDEX IF NOT EXISTS idx_session_turns_phase_updated
    ON session_turns(phase, updated_at DESC);

  CREATE INDEX IF NOT EXISTS idx_session_turns_session_failed_message
    ON session_turns(session_id, assistant_message_seq, id DESC)
    WHERE phase = 'failed' AND session_id IS NOT NULL;

  CREATE INDEX IF NOT EXISTS idx_session_turns_auxiliary_failed_message
    ON session_turns(auxiliary_session_id, assistant_message_seq, id DESC)
    WHERE phase = 'failed' AND auxiliary_session_id IS NOT NULL;
`;

/** 受付順と実行順、受付・予定・採用入力と状態を保存し、所有者ごとのリクエストID重複を防ぐDDL。 */
const CREATE_SESSION_TURN_QUEUE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS session_turn_queue (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    queue_position INTEGER NOT NULL DEFAULT 0 CHECK (queue_position >= 0),
    id TEXT NOT NULL UNIQUE,
    session_id TEXT NOT NULL,
    auxiliary_session_id TEXT,
    incarnation_id TEXT NOT NULL CHECK (incarnation_id <> ''),
    request_id TEXT NOT NULL CHECK (request_id <> ''),
    state TEXT NOT NULL CHECK (state IN ('queued', 'starting', 'running', 'completed', 'failed', 'canceled', 'interrupted')),
    captured_json TEXT NOT NULL CHECK (json_valid(captured_json)),
    accepted_json TEXT CHECK (accepted_json IS NULL OR json_valid(accepted_json)),
    dispatched_json TEXT CHECK (dispatched_json IS NULL OR json_valid(dispatched_json)),
    copilot_auxiliary_fast_explicit INTEGER NOT NULL DEFAULT 0 CHECK (copilot_auxiliary_fast_explicit IN (0, 1)),
    source_display_position INTEGER CHECK (source_display_position IS NULL OR source_display_position >= 0),
    source_display_verified INTEGER NOT NULL DEFAULT 0 CHECK (source_display_verified IN (0, 1)),
    turn_id TEXT,
    input_turn_id TEXT,
    user_message_seq INTEGER CHECK (user_message_seq IS NULL OR user_message_seq >= 0),
    reason TEXT,
    released_at TEXT CHECK (released_at IS NULL OR state = 'interrupted'),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
    FOREIGN KEY (auxiliary_session_id) REFERENCES auxiliary_sessions(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_session_turn_queue_owner_state
    ON session_turn_queue(session_id, auxiliary_session_id, incarnation_id, state, sequence);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_session_turn_queue_main_request
    ON session_turn_queue(session_id, incarnation_id, request_id) WHERE auxiliary_session_id IS NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_session_turn_queue_auxiliary_request
    ON session_turn_queue(auxiliary_session_id, incarnation_id, request_id) WHERE auxiliary_session_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_session_turn_queue_main_message
    ON session_turn_queue(session_id, incarnation_id, user_message_seq)
    WHERE auxiliary_session_id IS NULL AND user_message_seq IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_session_turn_queue_auxiliary_message
    ON session_turn_queue(auxiliary_session_id, incarnation_id, user_message_seq)
    WHERE auxiliary_session_id IS NOT NULL AND user_message_seq IS NOT NULL;
`;

/** 新規DBのテーブルと機能表の作成SQLを依存順に並べ、最後に版番号を設定する。 */
const CREATE_SCHEMA_SQL = [
  CREATE_APP_SETTINGS_TABLE_SQL,
  CREATE_PROMPT_TEMPLATES_TABLE_SQL,
  CREATE_PROVIDER_MODEL_CACHE_TABLE_SQL,
  CREATE_CHARACTERS_TABLE_SQL,
  CREATE_PROJECT_SCOPES_TABLE_SQL,
  CREATE_SESSIONS_TABLE_SQL,
  CREATE_SESSION_LIFECYCLE_OPERATIONS_TABLE_SQL,
  CREATE_V7_COORDINATION_RECORDS_SQL,
  CREATE_REPOSITORIES_SQL,
  CREATE_LOCAL_PR_SCHEMA_SQL,
  CREATE_PROVIDER_QUOTA_HISTORY_SCHEMA_SQL,
  CREATE_SESSION_FILE_PINS_TABLE_SQL,
  CREATE_SESSION_MESSAGES_TABLE_SQL,
  CREATE_AUXILIARY_SESSIONS_TABLE_SQL,
  CREATE_SESSION_TURNS_TABLE_SQL,
  CREATE_MANAGED_SUBAGENT_CALLERS_SQL,
  CREATE_SESSION_TURN_QUEUE_TABLE_SQL,
  CREATE_SESSION_SCHEDULE_SCHEMA_SQL,
  CREATE_SESSION_COMMAND_SCHEMA_SQL,
  `CREATE INDEX IF NOT EXISTS idx_session_turn_queue_sender ON session_turn_queue(
    json_extract(accepted_json, '$.origin.actorKind'),
    json_extract(accepted_json, '$.origin.actorSessionId'),
    json_extract(accepted_json, '$.origin.actorIncarnationId'),
    json_extract(accepted_json, '$.origin.actorTurnId'), sequence)`,
  `CREATE INDEX IF NOT EXISTS idx_session_messages_steer_sender ON session_messages(
    json_extract(body, '$.turnInput.origin.actorKind'),
    json_extract(body, '$.turnInput.origin.actorSessionId'),
    json_extract(body, '$.turnInput.origin.actorIncarnationId'),
    json_extract(body, '$.turnInput.origin.actorTurnId'), id)
    WHERE role='user' AND json_extract(body, '$.turnInput.origin.operation')='steer'`,
  `PRAGMA user_version = ${APP_DATABASE_SCHEMA_VERSION};`,
] as const;

/** SQLiteの列定義から、既存表で利用可能な列名の集合を取得する。 */
function tableColumnNames(db: DatabaseSync, tableName: string): Set<string> {
  return new Set(
    (
      db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{
        name?: unknown;
      }>
    )
      .map((column) => column.name)
      .filter((name): name is string => typeof name === "string"),
  );
}

/** 新規作成とリリース済みの版からの更新を、外部キー検査が通るまで確定しない。 */
export function ensureDatabaseSchema(db: DatabaseSync): void {
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  if (version === APP_DATABASE_SCHEMA_VERSION) return;
  if (version !== 0 && version !== PREVIOUS_DATABASE_SCHEMA_VERSION)
    throw new Error(`Unsupported database user_version: ${version}`);

  db.exec("SAVEPOINT update_schema");
  try {
    if (version === PREVIOUS_DATABASE_SCHEMA_VERSION)
      migrateDatabaseFromVersion6(db, CREATE_SESSION_TURN_QUEUE_TABLE_SQL);
    for (const statement of CREATE_SCHEMA_SQL) db.exec(statement);
    if (!hasValidDatabaseSchema(db)) {
      throw new Error("Invalid database schema or foreign key violations.");
    }
    db.exec("RELEASE update_schema");
  } catch (error) {
    db.exec("ROLLBACK TO update_schema; RELEASE update_schema");
    throw error;
  }
}
