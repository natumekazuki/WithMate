import assert from "node:assert/strict";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { conversationMessageColumns } from "../../src-electron/storage/conversation-query.js";

import {
  APP_DATABASE_FILENAME,
  APP_DATABASE_SCHEMA_VERSION,
  REQUIRED_TABLES,
  ensureDatabaseSchema,
  isValidAppDatabase,
  readDatabaseUserVersion,
} from "../../src-electron/storage/database-schema.js";

/** DBの列定義から名前を調べるための行。 */
type TableInfoRow = {
  name: string;
};

/** メタデータから実際のCREATE文を参照するための行。 */
type TableSqlRow = {
  sql: string | null;
};

/** 参照列と削除時動作を確認するためのSQLiteの外部キー定義。 */
type ForeignKeyRow = {
  table: string;
  from: string;
  to: string;
  on_delete: string;
};

/** 製品の定義を適用し、外部キーを有効にした検証用接続を返す。 */
function createSchema(dbPath = ":memory:"): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = ON;");
  ensureDatabaseSchema(db);
  return db;
}

/** 既定値などのテーブル検査に使う列情報をSQLiteから取得する。 */
function columnInfo(db: DatabaseSync, tableName: string): TableInfoRow[] {
  return db.prepare(`PRAGMA table_info(${tableName})`).all() as TableInfoRow[];
}

/** テーブルの列構成を比較できるよう、順序を保って列名を返す。 */
function columnNames(db: DatabaseSync, tableName: string): string[] {
  return columnInfo(db, tableName).map((row) => row.name);
}

/** 構造化情報にない制約を確認するため、テーブルのCREATE文を返す。 */
function tableSql(db: DatabaseSync, tableName: string): string {
  const row = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?")
    .get(tableName) as TableSqlRow | undefined;
  return row?.sql ?? "";
}

/** 削除時動作の検査に使う外部キーを、参照元の列から特定する。 */
function findForeignKey(
  db: DatabaseSync,
  tableName: string,
  fromColumn: string,
): ForeignKeyRow | undefined {
  const keys = db
    .prepare(`PRAGMA foreign_key_list(${tableName})`)
    .all() as ForeignKeyRow[];
  return keys.find((row) => row.from === fromColumn);
}

/** 名前と版だけ正しく、実際の列が不足する不正DBを用意する。 */
function createDatabaseWithEmptyRequiredTables(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    for (const tableName of REQUIRED_TABLES) {
      db.exec(`CREATE TABLE IF NOT EXISTS ${tableName} (id TEXT PRIMARY KEY);`);
    }
    db.exec(`PRAGMA user_version = ${APP_DATABASE_SCHEMA_VERSION};`);
  } finally {
    db.close();
  }
}

/** 実SQLiteに対し、DBの初期定義と既存ファイルへの更新結果を確認する。 */
describe("database-schema", () => {
  // @test-value v2
  // kind = "contract"
  // claim = "新規DBの初期化後は、履歴の失敗情報をownerとmessage seqで索引検索し、追加sortなしで最新failed turnを取得する"
  // oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/857: A 履歴取得の性能回帰と既存データ保持" }
  // fault = "schema適用後も失敗情報をphaseやownerだけで走査する、sortを要する、または既存turnとmessageを変更する"
  // observable = "productionの履歴列SQLのquery plan、取得した失敗理由、ensure前後のturnとmessage行"
  // observation_boundary = "component-behavior"
  // scope = "Main/Auxiliary failure lookup schema initialization"
  // lifecycle = "permanent"
  // impact = "履歴が長い場合に全turn群の反復検索で会話の読込・保存が長時間占有されることを防ぐ"
  // distinction = "既存の本文・Bookmark・page testは同じ結果を返す低速なplanを検出できない。小さいSQLite fixtureで時間閾値や索引名を固定せず検索範囲を確認する"
  // @end-test-value
  /** 会話の所有者とメッセージ番号から最新の失敗を索引で引けることを確認する。 */
  it("履歴の失敗情報はownerとseqで索引検索する", () => {
    const db = createSchema();
    try {
      for (const id of ["target", "other"]) {
        db.prepare(
          `INSERT INTO sessions (id, title, state, provider_id, catalog_revision,
          model_id, approval_mode, created_at, updated_at, last_active_at)
          VALUES (?, '', 'active', 'codex', 1, '', 'never', 'now', 'now', 'now')`,
        ).run(id);
        db.prepare(
          `INSERT INTO auxiliary_sessions (id, parent_session_id, created_at, updated_at)
          VALUES (?, 'target', 'now', 'now')`,
        ).run(id);
      }
      const owners = [
        ["session_messages", "session_id"],
        ["auxiliary_session_messages", "auxiliary_session_id"],
      ] as const;
      for (const [table, owner] of owners) {
        for (const seq of [0, 1]) {
          db.prepare(
            `INSERT INTO ${table} (${owner}, seq, role, body, created_at)
            VALUES ('target', ?, 'assistant', ?, 'now')`,
          ).run(
            seq,
            JSON.stringify({ text: `message ${seq}`, isBookmarked: true }),
          );
        }
        const turn = db.prepare(`INSERT INTO session_turns (${owner}, phase,
          assistant_message_seq, error_summary, started_at, updated_at) VALUES (?, ?, ?, ?, 'now', 'now')`);
        turn.run("target", "failed", 1, "old");
        turn.run("target", "failed", 1, `latest ${owner}`);
        turn.run("target", "completed", 1, "not failed");
        turn.run("other", "failed", 1, "other owner");
        turn.run("target", "failed", null, "no message");
      }
      const turnsBefore = db
        .prepare("SELECT * FROM session_turns ORDER BY id")
        .all();
      const messagesBefore = owners.map(([table]) =>
        db.prepare(`SELECT * FROM ${table} ORDER BY seq`).all(),
      );
      for (const [table, owner] of owners) {
        const sql = `SELECT ${conversationMessageColumns(table)} FROM ${table}
            WHERE ${owner} = ? ORDER BY seq ASC`;
        const plan = (
          db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("target") as Array<{
            detail: string;
          }>
        )
          .map(({ detail }) => detail)
          .join("\n");
        assert.match(
          plan,
          new RegExp(
            `SEARCH t USING (?:COVERING )?INDEX .*\\(${owner}=\\? AND assistant_message_seq=\\?\\)`,
          ),
        );
        assert.doesNotMatch(plan, /TEMP B-TREE/);
        const rows = db.prepare(sql).all("target");
        assert.deepEqual(
          rows.map((row) => row.runFailure),
          [null, `latest ${owner}`],
        );
      }
      assert.deepEqual(
        db.prepare("SELECT * FROM session_turns ORDER BY id").all(),
        turnsBefore,
      );
      assert.deepEqual(
        owners.map(([table]) =>
          db.prepare(`SELECT * FROM ${table} ORDER BY seq`).all(),
        ),
        messagesBefore,
      );
    } finally {
      db.close();
    }
  });

  // @test-value v2
  // kind = "contract"
  // claim = "検証は正しい名前/version/必須schemaだけを認め欠落・旧世代混在を拒否する"
  // oracle = { type = "contract", ref = "src-electron/storage/app-database-bootstrap.ts" }
  // fault = "不完全なDBをvalidと判定して保存先に選ぶ"
  // observable = "synthetic各DBへのisValidAppDatabaseとreadDatabaseUserVersionの結果"
  // observation_boundary = "public-boundary"
  // scope = "runtime DBのdeep validation入口"
  // lifecycle = "permanent"
  // @end-test-value
  /** として認めるには、ファイル名・版番号だけでなく必要な列を含むスキーマが揃うことを確かめる。 */
  it("isValidAppDatabase は filename、schema version、required tables を検証する", () => {
    const dirPath = mkdtempSync(join(tmpdir(), "withmate-schema-"));
    try {
      const validDbPath = join(dirPath, APP_DATABASE_FILENAME);
      const validDb = createSchema(validDbPath);
      validDb.close();

      const wrongNameDbPath = join(dirPath, "withmate-v4.db");
      const wrongNameDb = createSchema(wrongNameDbPath);
      wrongNameDb.close();

      const emptyDirPath = join(dirPath, "empty");
      const emptyDbPath = join(emptyDirPath, APP_DATABASE_FILENAME);
      rmSync(emptyDirPath, { recursive: true, force: true });
      mkdirSync(emptyDirPath);
      closeSync(openSync(emptyDbPath, "w"));

      const partialDbPath = join(dirPath, "partial", APP_DATABASE_FILENAME);
      mkdirSync(join(dirPath, "partial"));
      const partialDb = new DatabaseSync(partialDbPath);
      partialDb.exec(`PRAGMA user_version = ${APP_DATABASE_SCHEMA_VERSION};`);
      partialDb.close();

      const malformedDbPath = join(dirPath, "malformed", APP_DATABASE_FILENAME);
      mkdirSync(join(dirPath, "malformed"));
      createDatabaseWithEmptyRequiredTables(malformedDbPath);

      const legacyMixedDbPath = join(
        dirPath,
        "legacy-mixed",
        APP_DATABASE_FILENAME,
      );
      mkdirSync(join(dirPath, "legacy-mixed"));
      const legacyMixedDb = createSchema(legacyMixedDbPath);
      legacyMixedDb.exec(
        "CREATE TABLE IF NOT EXISTS project_memory_entries (id TEXT PRIMARY KEY);",
      );
      legacyMixedDb.close();

      assert.equal(isValidAppDatabase(validDbPath), true);
      assert.equal(
        readDatabaseUserVersion(validDbPath),
        APP_DATABASE_SCHEMA_VERSION,
      );
      assert.equal(isValidAppDatabase(wrongNameDbPath), false);
      assert.equal(readDatabaseUserVersion(wrongNameDbPath), null);
      assert.equal(isValidAppDatabase(emptyDbPath), false);
      assert.equal(isValidAppDatabase(partialDbPath), false);
      assert.equal(isValidAppDatabase(malformedDbPath), false);
      assert.equal(isValidAppDatabase(legacyMixedDbPath), false);
    } finally {
      rmSync(dirPath, { recursive: true, force: true });
    }
  });

  // @test-value v2
  // kind = "contract"
  // claim = "DBのProject・会話・最小turnにはownerと排他的所有のSQLite制約が存在する"
  // oracle = { type = "contract", ref = "docs/design/database-schema.md" }
  // fault = "turn ownerのcascadeまたは排他的owner CHECKを失い、孤立turnや複数ownerを許す"
  // observable = "実SQLite schemaのcolumns・foreign key・CHECK"
  // observation_boundary = "declaration"
  // scope = "project/session/turn schema"
  // lifecycle = "permanent"
  // distinction = "TypeScript型はSQLite owner制約を保証しない"
  // @end-test-value
  /** 会話と実行の保存列、所有者への外部キー、削除時の動作を検証する。 */
  it("project scope と session/message/turn の最小 schema を固定する", () => {
    const db = createSchema();
    try {
      assert.deepEqual(columnNames(db, "project_scopes"), [
        "id",
        "project_type",
        "project_key",
        "workspace_path",
        "git_root",
        "git_remote_url",
        "display_name",
        "created_at",
        "updated_at",
      ]);
      assert.equal(
        tableSql(db, "project_scopes").includes(
          "UNIQUE (project_type, project_key)",
        ),
        true,
      );

      assert.deepEqual(columnNames(db, "sessions"), [
        "id",
        "incarnation_id",
        "title",
        "state",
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
        "is_pinned",
        "created_at",
        "updated_at",
        "last_active_at",
        "instructions_json",
      ]);
      assert.equal(
        findForeignKey(db, "sessions", "character_id")?.table,
        "characters",
      );
      assert.equal(
        findForeignKey(db, "sessions", "project_scope_id")?.table,
        "project_scopes",
      );
      assert.equal(
        tableSql(db, "sessions").includes(
          "json_valid(character_snapshot_json)",
        ),
        true,
      );
      assert.equal(
        tableSql(db, "sessions").includes(
          "allowed_additional_directories_json TEXT NOT NULL DEFAULT '[]'",
        ),
        true,
      );
      assert.equal(
        tableSql(db, "sessions").includes(
          "is_pinned INTEGER NOT NULL DEFAULT 0",
        ),
        true,
      );

      assert.deepEqual(columnNames(db, "session_messages"), [
        "id",
        "session_id",
        "seq",
        "role",
        "body",
        "artifact_body",
        "created_at",
      ]);
      assert.equal(
        findForeignKey(
          db,
          "session_messages",
          "session_id",
        )?.on_delete.toUpperCase(),
        "CASCADE",
      );

      assert.deepEqual(columnNames(db, "auxiliary_sessions"), [
        "id",
        "parent_session_id",
        "created_at",
        "updated_at",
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
      ]);
      assert.equal(
        findForeignKey(db, "auxiliary_sessions", "parent_session_id"),
        undefined,
      );
      assert.deepEqual(columnNames(db, "auxiliary_session_messages"), [
        "auxiliary_session_id",
        "seq",
        "role",
        "body",
        "artifact_body",
        "created_at",
      ]);
      assert.equal(
        findForeignKey(
          db,
          "auxiliary_session_messages",
          "auxiliary_session_id",
        )?.on_delete.toUpperCase(),
        "CASCADE",
      );

      assert.deepEqual(columnNames(db, "session_turns"), [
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
      ]);
      assert.equal(
        findForeignKey(db, "session_turns", "session_id")?.table,
        "sessions",
      );
      assert.equal(
        findForeignKey(
          db,
          "session_turns",
          "session_id",
        )?.on_delete.toUpperCase(),
        "CASCADE",
      );
      assert.equal(
        findForeignKey(db, "session_turns", "auxiliary_session_id")?.table,
        "auxiliary_sessions",
      );
      assert.equal(
        findForeignKey(
          db,
          "session_turns",
          "auxiliary_session_id",
        )?.on_delete.toUpperCase(),
        "CASCADE",
      );
      assert.equal(
        tableSql(db, "session_turns").includes(
          "phase IN ('running', 'completed', 'failed', 'canceled')",
        ),
        true,
      );
      assert.equal(
        tableSql(db, "session_turns").includes(
          "session_id IS NOT NULL OR auxiliary_session_id IS NOT NULL",
        ),
        true,
      );
      assert.equal(
        tableSql(db, "session_turns").includes(
          "NOT (session_id IS NOT NULL AND auxiliary_session_id IS NOT NULL)",
        ),
        true,
      );
    } finally {
      db.close();
    }
  });

  /** Characterの参照だけがある不完全なセッション行を拒否し、有効なJSONスナップショット付きの行を受け入れる。 */
  it("Character付きsessionではvalid JSON snapshotを必須にする", () => {
    const db = createSchema();
    try {
      db.prepare(
        `
        INSERT INTO characters (
          id,
          name,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?)
      `,
      ).run(
        "char-a",
        "Character A",
        "2026-06-23T00:00:00.000Z",
        "2026-06-23T00:00:00.000Z",
      );

      const insertSession = db.prepare(`
        INSERT INTO sessions (
          id,
          title,
          state,
          provider_id,
          catalog_revision,
          model_id,
          approval_mode,
          character_id,
          character_snapshot_json,
          created_at,
          updated_at,
          last_active_at
        ) VALUES (?, ?, 'active', 'codex', 1, 'gpt-5', 'on-request', ?, ?, ?, ?, ?)
      `);

      assert.throws(() => {
        insertSession.run(
          "session-invalid",
          "Invalid",
          "char-a",
          "",
          "2026-06-23T00:00:00.000Z",
          "2026-06-23T00:00:00.000Z",
          "2026-06-23T00:00:00.000Z",
        );
      });

      insertSession.run(
        "session-valid",
        "Valid",
        "char-a",
        JSON.stringify({
          characterId: "char-a",
          definitionSha256: "sha",
          snapshotAt: "2026-06-23T00:00:00.000Z",
        }),
        "2026-06-23T00:00:00.000Z",
        "2026-06-23T00:00:00.000Z",
        "2026-06-23T00:00:00.000Z",
      );

      const count = db
        .prepare("SELECT COUNT(*) AS count FROM sessions")
        .get() as { count: number };
      assert.equal(count.count, 1);
    } finally {
      db.close();
    }
  });
});
