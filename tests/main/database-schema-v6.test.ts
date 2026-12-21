import assert from "node:assert/strict";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { conversationMessageColumns } from "../../src-electron/storage/conversation-query.js";

import {
  APP_DATABASE_V6_FILENAME,
  APP_DATABASE_V6_SCHEMA_VERSION,
  CREATE_V6_AUXILIARY_SESSIONS_TABLE_SQL,
  CREATE_V6_CHARACTERS_TABLE_SQL,
  CREATE_V6_PROJECT_SCOPES_TABLE_SQL,
  CREATE_V6_SCHEMA_SQL,
  CREATE_V6_SESSIONS_TABLE_SQL,
  CREATE_V6_SESSION_TURNS_TABLE_SQL,
  CREATE_V6_SESSION_FILE_PINS_TABLE_SQL,
  REQUIRED_V6_TABLES,
  V6_SCHEMA_STATUS,
  ensureV6Schema,
  isValidV6Database,
  readV6DatabaseUserVersion,
  resolveV6FreshDatabasePath,
} from "../../src-electron/storage/database-schema-v6.js";

/** V6の列定義から名前とNULL制約を調べるための行。 */
type TableInfoRow = {
  name: string;
  notnull: number;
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

/** SQLiteのスキーマに登録された索引名を取り出すための行。 */
type SchemaObjectRow = {
  name: string;
};

const LEGACY_MEMORY_TABLES = [
  "session_memories",
  "project_scopes",
  "project_memory_entries",
  "character_scopes",
  "character_memory_entries",
] as const;

/** 製品のV6定義を適用し、外部キーを有効にした検証用接続を返す。 */
function createV6Schema(dbPath = ":memory:"): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = ON;");
  for (const statement of CREATE_V6_SCHEMA_SQL) {
    db.exec(statement);
  }
  return db;
}

/** 旧版の確認状態を持たない履歴では、入力まで保存した同一発火回の自動再試行だけが元エラーを解除する。 */
it("旧予約の実開始済み再試行だけを移行で確認済みにする", () => {
  const db = createV6Schema();
  try {
    db.exec(`
      INSERT INTO sessions_v6 (id, incarnation_id, title, state, provider_id, catalog_revision,
        model_id, approval_mode, created_at, updated_at, last_active_at)
        VALUES ('main', 'inc', 'Main', 'active', 'codex', 1, 'model', 'never', 'now', 'now', 'now');
      INSERT INTO session_schedules_v9
        (id, session_id, incarnation_id, main_incarnation_id, state, revision, evaluated_through,
         definition_json, created_at, updated_at)
        VALUES ('schedule', 'main', 'inc', 'inc', 'paused', 1, 'now', '{}', 'now', 'now');
      INSERT INTO session_turn_queue_v6
        (id, session_id, incarnation_id, request_id, state, captured_json, turn_id, user_message_seq, created_at, updated_at)
        VALUES ('started', 'main', 'inc', 'start', 'failed', '{}', '42', 0, 'now', 'now'),
               ('claimed', 'main', 'inc', 'claim', 'starting', '{}', '43', NULL, 'now', 'now'),
               ('unknown', 'main', 'inc', 'recover', 'interrupted', '{}', '44', NULL, 'now', 'now');
      INSERT INTO session_schedule_runs_v9
        (schedule_id, occurrence_at, attempt, fired_at, receipt_id, confirmed_state, reason)
        VALUES ('schedule', 'a', 1, 'a', NULL, 'failed', 'first error'),
               ('schedule', 'a', 2, 'a', 'started', 'failed', NULL),
               ('schedule', 'b', 1, 'b', NULL, 'failed', 'second error'),
               ('schedule', 'b', 2, 'b', 'claimed', NULL, NULL),
               ('schedule', 'c', 1, 'c', NULL, 'failed', 'third error'),
               ('schedule', 'c', 2, 'c', 'unknown', NULL, NULL);
    `);
    const history = db.prepare(`
      SELECT occurrence_at, attempt, receipt_id, confirmed_state, reason
      FROM session_schedule_runs_v9 ORDER BY occurrence_at, attempt
    `);
    const original = history.all();
    ensureV6Schema(db);
    ensureV6Schema(db);
    assert.deepEqual(history.all(), original);
    assert.deepEqual(
      db
        .prepare(
          `SELECT occurrence_at, attempt FROM session_schedule_runs_v9
        WHERE error_acknowledged = 1`,
        )
        .all()
        .map((row) => ({ ...row })),
      [{ occurrence_at: "a", attempt: 1 }],
    );
  } finally {
    db.close();
  }
});

/** 必須集合の比較対象として、SQLite内部を除いたテーブル名を取得する。 */
function tableNames(db: DatabaseSync): string[] {
  return (
    db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name",
      )
      .all() as TableInfoRow[]
  )
    .map((row) => row.name)
    .filter((name) => !name.startsWith("sqlite_"));
}

/** 新旧索引が実際に登録されているかを調べるため、索引名を列挙する。 */
function indexNames(db: DatabaseSync): string[] {
  return (
    db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'index' ORDER BY name",
      )
      .all() as SchemaObjectRow[]
  ).map((row) => row.name);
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

/** 指定列の参照先に、期待するテーブルが含まれるかを判定する。 */
function hasForeignKey(
  db: DatabaseSync,
  tableName: string,
  fromColumn: string,
  targetTable: string,
): boolean {
  const keys = db
    .prepare(`PRAGMA foreign_key_list(${tableName})`)
    .all() as ForeignKeyRow[];
  return keys.some(
    (row) => row.from === fromColumn && row.table === targetTable,
  );
}

/** 名前と版だけ正しく、実際の列が不足する不正DBを用意する。 */
function createV6DatabaseWithEmptyRequiredTables(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    for (const tableName of REQUIRED_V6_TABLES) {
      db.exec(`CREATE TABLE IF NOT EXISTS ${tableName} (id TEXT PRIMARY KEY);`);
    }
    db.exec(`PRAGMA user_version = ${APP_DATABASE_V6_SCHEMA_VERSION};`);
  } finally {
    db.close();
  }
}

/** 実SQLiteに対し、V6の初期定義と既存ファイルへの更新結果を確認する。 */
describe("database-schema-v6", () => {
  // @test-value v2
  // kind = "contract"
  // claim = "公開済みV6のPinを保持したままCrewFolder Pinを追加でき、いずれも親削除で除去される"
  // oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/928; src-electron/storage/database-schema-v6.ts" }
  // fault = "root_kind CHECK更新で既存Pinを失うかCrewFolderを保存できない、または親削除後にPinが孤立する"
  // observable = "旧Pinの保存行、CrewFolder PinのINSERT結果、再ensure後と親削除後のPin行"
  // observation_boundary = "component-behavior"
  // scope = "V6 Files Pin CrewFolder schema migration"
  // lifecycle = "permanent"
  // distinction = "fresh schema検査やFiles型検査では既存SQLite CHECK更新時のPin保持を保証できない"
  // @end-test-value
  /** 既存のPin行を保ったままCrewフォルダーのPinを追加でき、親削除で両方が消えることを確認する。 */
  it("既存Pinを保持してCrewFolder Pinを許容し親削除をcascadeする", () => {
    const db = createV6Schema();
    try {
      db.exec("DROP TABLE session_file_pins_v6");
      db.exec(
        CREATE_V6_SESSION_FILE_PINS_TABLE_SQL.replace(
          "'session-folder', 'crew-folder'",
          "'session-folder'",
        ),
      );
      db.exec(`INSERT INTO sessions_v6(id,title,state,provider_id,catalog_revision,model_id,approval_mode,created_at,updated_at,last_active_at)
        VALUES ('main','saved','completed','codex',1,'model','never','now','now','now');
        INSERT INTO session_file_pins_v6 VALUES ('main','workspace','C:/project','note.md','note.md','file','Workspace')`);
      const previous = {
        ...db.prepare("SELECT * FROM session_file_pins_v6").get(),
      };
      ensureV6Schema(db);
      assert.deepEqual(
        { ...db.prepare("SELECT * FROM session_file_pins_v6").get() },
        previous,
      );
      db.exec(
        "INSERT INTO session_file_pins_v6 VALUES ('main','crew-folder','C:/crew','output.md','output.md','file','CrewFolder')",
      );
      const pins = db
        .prepare("SELECT * FROM session_file_pins_v6 ORDER BY root_kind")
        .all();
      ensureV6Schema(db);
      assert.deepEqual(
        db
          .prepare("SELECT * FROM session_file_pins_v6 ORDER BY root_kind")
          .all(),
        pins,
      );
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
      db.exec("DELETE FROM sessions_v6 WHERE id = 'main'");
      assert.deepEqual(
        db.prepare("SELECT * FROM session_file_pins_v6").all(),
        [],
      );
    } finally {
      db.close();
    }
  });

  // @test-value v2
  // kind = "contract"
  // claim = "既存V6会話とqueueを保持し、未知の受付時・採用入力と旧Auxiliaryの未指定Reviewerを明示値にしない"
  // oracle = { type = "contract", ref = "docs/design/database-schema.md; https://github.com/natumekazuki/WithMate/issues/834; https://github.com/natumekazuki/WithMate/issues/735" }
  // fault = "列追加で既存会話・queueを破壊する、root identityを失う、未知の入力や旧Reviewerの明示選択を捏造する"
  // observable = "ensure前後のSession・Auxiliary・message・queue行、追加列、index、JSON入力拒否結果"
  // observation_boundary = "component-behavior"
  // scope = "V6 additive Crew and turn queue migration"
  // lifecycle = "permanent"
  // distinction = "fresh schemaの列検査では既存行の移行・入力の未知状態保持・再実行時のデータ保持を検証できない"
  // @end-test-value
  /** スキーマ更新で既存の本文と受付を保持し、旧データで未知だった入力やReviewerを確定値に変えない。 */
  it("既存V6の会話とqueueを保持してCrew列と未知の入力snapshotを追加する", () => {
    const db = createV6Schema();
    try {
      db.exec(`
        DROP INDEX idx_v6_sessions_root;
        DROP INDEX idx_v6_sessions_parent;
        ALTER TABLE sessions_v6 DROP COLUMN session_role;
        ALTER TABLE sessions_v6 DROP COLUMN root_session_id;
        ALTER TABLE sessions_v6 DROP COLUMN parent_session_id;
        ALTER TABLE sessions_v6 DROP COLUMN created_by_session_id;
        ALTER TABLE sessions_v6 DROP COLUMN description;
        ALTER TABLE session_turn_queue_v6 DROP COLUMN accepted_json;
        ALTER TABLE session_turn_queue_v6 DROP COLUMN dispatched_json;
        ALTER TABLE auxiliary_sessions DROP COLUMN description;
        ALTER TABLE auxiliary_sessions ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed'));
        ALTER TABLE auxiliary_sessions ADD COLUMN closed_at TEXT NOT NULL DEFAULT '';
        INSERT INTO sessions_v6 (id, incarnation_id, title, state, provider_id, catalog_revision,
          model_id, approval_mode, thread_id, created_at, updated_at, last_active_at)
          VALUES ('main', 'incarnation', '保存済み会話', 'active', 'codex', 1, 'model', 'never', 'thread', 'now', 'now', 'now');
        INSERT INTO auxiliary_sessions (id, parent_session_id, title, thread_id, status, closed_at, created_at, updated_at)
          VALUES ('aux', 'main', '保存済みAuxiliary', 'aux-thread', 'closed', 'closed-time', 'now', 'now');
        INSERT INTO auxiliary_session_messages (auxiliary_session_id, seq, role, body, created_at)
          VALUES ('aux', 0, 'user', '{"text":"保存本文"}', 'now');
        INSERT INTO session_turn_queue_v6 (id, queue_position, session_id, incarnation_id, request_id, state, captured_json, created_at, updated_at)
          VALUES ('receipt', 7, 'main', 'incarnation', 'request', 'queued', '{"text":"編集済み入力"}', 'now', 'now');
      `);
      const previousSession = {
        ...db.prepare("SELECT * FROM sessions_v6 WHERE id = 'main'").get(),
      };
      const {
        status,
        closed_at: closedAt,
        ...previousAuxiliary
      } = db
        .prepare("SELECT * FROM auxiliary_sessions WHERE id = 'aux'")
        .get()!;
      assert.equal(status, "closed");
      assert.equal(closedAt, "closed-time");
      const previousMessage = {
        ...db.prepare("SELECT * FROM auxiliary_session_messages").get(),
      };
      const previousQueue = {
        ...db.prepare("SELECT * FROM session_turn_queue_v6").get(),
      };

      ensureV6Schema(db);
      ensureV6Schema(db);

      assert.deepEqual(
        { ...db.prepare("SELECT * FROM sessions_v6 WHERE id = 'main'").get() },
        {
          ...previousSession,
          session_role: "standalone",
          root_session_id: "main",
          parent_session_id: null,
          created_by_session_id: null,
          description: "",
        },
      );
      assert.deepEqual(
        {
          ...db
            .prepare("SELECT * FROM auxiliary_sessions WHERE id = 'aux'")
            .get(),
        },
        {
          ...previousAuxiliary,
          description: "",
        },
      );
      assert.deepEqual(
        { ...db.prepare("SELECT * FROM auxiliary_session_messages").get() },
        previousMessage,
      );
      assert.deepEqual(
        { ...db.prepare("SELECT * FROM session_turn_queue_v6").get() },
        {
          ...previousQueue,
          accepted_json: null,
          dispatched_json: null,
        },
      );
      assert.ok(indexNames(db).includes("idx_v6_sessions_root"));
      assert.ok(indexNames(db).includes("idx_v6_sessions_parent"));
      for (const name of ["accepted_json", "dispatched_json"]) {
        assert.throws(
          () => db.exec(`UPDATE session_turn_queue_v6 SET ${name} = 'invalid'`),
          /CHECK constraint failed/,
        );
      }
      db.exec(`UPDATE sessions_v6 SET session_role = 'worker', root_session_id = 'crew-root', parent_session_id = 'parent',
        created_by_session_id = 'creator', description = '担当範囲' WHERE id = 'main';
        UPDATE session_turn_queue_v6 SET accepted_json = '{"text":"受付時入力"}', dispatched_json = '{"text":"採用入力"}'`);
      const migratedSession = {
        ...db.prepare("SELECT * FROM sessions_v6 WHERE id = 'main'").get(),
      };
      const migratedQueue = {
        ...db.prepare("SELECT * FROM session_turn_queue_v6").get(),
      };
      ensureV6Schema(db);
      assert.deepEqual(
        { ...db.prepare("SELECT * FROM sessions_v6 WHERE id = 'main'").get() },
        migratedSession,
      );
      assert.deepEqual(
        { ...db.prepare("SELECT * FROM session_turn_queue_v6").get() },
        migratedQueue,
      );
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      db.close();
    }
  });

  // @test-value v2
  // kind = "contract"
  // claim = "新規DBと既存DBのschema ensure後は、履歴の失敗情報をownerとmessage seqで索引検索し、追加sortなしで最新failed turnを取得する"
  // oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/857: A 履歴取得の性能回帰と既存データ保持" }
  // fault = "schema適用後も失敗情報をphaseやownerだけで走査する、sortを要する、または既存turnとmessageを変更する"
  // observable = "productionの履歴列SQLのquery plan、取得した失敗理由、ensure前後のturnとmessage行"
  // observation_boundary = "component-behavior"
  // scope = "Main/Auxiliary failure lookup schema initialization"
  // lifecycle = "permanent"
  // impact = "履歴が長い場合に全turn群の反復検索で会話の読込・保存が長時間占有されることを防ぐ"
  // distinction = "既存の本文・Bookmark・page testは同じ結果を返す低速なplanを検出できない。小さいSQLite fixtureで時間閾値や索引名を固定せず検索範囲を確認する"
  // @end-test-value
  /** 新規作成時と既存DB更新時の両方で、会話の所有者とメッセージ番号から最新の失敗を索引で引けることを確認する。 */
  it("履歴の失敗情報は新規DBと既存DBのensure後にownerとseqで索引検索する", () => {
    const db = createV6Schema();
    try {
      for (const id of ["target", "other"]) {
        db.prepare(
          `INSERT INTO sessions_v6 (id, title, state, provider_id, catalog_revision,
          model_id, approval_mode, created_at, updated_at, last_active_at)
          VALUES (?, '', 'active', 'codex', 1, '', 'never', 'now', 'now', 'now')`,
        ).run(id);
        db.prepare(
          `INSERT INTO auxiliary_sessions (id, parent_session_id, created_at, updated_at)
          VALUES (?, 'target', 'now', 'now')`,
        ).run(id);
      }
      const owners = [
        ["session_messages_v6", "session_id"],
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
        const turn = db.prepare(`INSERT INTO session_turns_v6 (${owner}, phase,
          assistant_message_seq, error_summary, started_at, updated_at) VALUES (?, ?, ?, ?, 'now', 'now')`);
        turn.run("target", "failed", 1, "old");
        turn.run("target", "failed", 1, `latest ${owner}`);
        turn.run("target", "completed", 1, "not failed");
        turn.run("other", "failed", 1, "other owner");
        turn.run("target", "failed", null, "no message");
      }
      const turnsBefore = db
        .prepare("SELECT * FROM session_turns_v6 ORDER BY id")
        .all();
      const messagesBefore = owners.map(([table]) =>
        db.prepare(`SELECT * FROM ${table} ORDER BY seq`).all(),
      );
      for (const existing of [false, true]) {
        if (existing) {
          db.exec(`DROP INDEX idx_v6_session_turns_session_failed_message;
            DROP INDEX idx_v6_session_turns_auxiliary_failed_message;`);
          ensureV6Schema(db);
          ensureV6Schema(db);
        }
        for (const [table, owner] of owners) {
          const sql = `SELECT ${conversationMessageColumns(table, db)} FROM ${table}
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
          db.prepare("SELECT * FROM session_turns_v6 ORDER BY id").all(),
          turnsBefore,
        );
        assert.deepEqual(
          owners.map(([table]) =>
            db.prepare(`SELECT * FROM ${table} ORDER BY seq`).all(),
          ),
          messagesBefore,
        );
      }
    } finally {
      db.close();
    }
  });

  // @test-value v2
  // kind = "contract"
  // claim = "旧SessionへのPin列追加は保存済みSessionを失わず既定falseで再実行できる"
  // oracle = { type = "contract", ref = "docs/design/database-schema.md: Main Sessionの継続性" }
  // fault = "既存Sessionを再作成して失うかPinを無断で有効にする"
  // observable = "ensureを2回実行したDBの既存Session IDとis_pinned"
  // observation_boundary = "component-behavior"
  // scope = "既存V6 SessionのPin列schema更新"
  // lifecycle = "permanent"
  // @end-test-value
  /** 旧V6を更新しても保存済みセッションが残り、追加されたPin列が未固定になることを確かめる。 */
  it("ensureV6Schemaは既存sessionを保持してis_pinnedを既定falseで追加する", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(CREATE_V6_CHARACTERS_TABLE_SQL);
      db.exec(CREATE_V6_PROJECT_SCOPES_TABLE_SQL);
      db.exec(
        CREATE_V6_SESSIONS_TABLE_SQL.replace(
          "    is_pinned INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned IN (0, 1)),\n",
          "",
        ),
      );
      db.prepare(
        `
        INSERT INTO sessions_v6 (
          id, title, state, session_kind, provider_id, catalog_revision, model_id,
          reasoning_effort, custom_agent_name, approval_mode, codex_sandbox_mode,
          allowed_additional_directories_json, runtime_policy_json, thread_id,
          workspace_path, created_at, updated_at, last_active_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      ).run(
        "existing-session",
        "Existing",
        "active",
        "default",
        "codex",
        1,
        "gpt-test",
        "high",
        "",
        "never",
        "danger-full-access",
        "[]",
        "{}",
        "",
        "C:/workspace",
        "2026-08-01T00:00:00.000Z",
        "2026-08-09T04:38:00.000Z",
        "2026-08-09T04:38:00.000Z",
      );

      ensureV6Schema(db);
      ensureV6Schema(db);

      const row = db.prepare("SELECT id, is_pinned FROM sessions_v6").get() as {
        id: string;
        is_pinned: number;
      };
      assert.equal(row.id, "existing-session");
      assert.equal(row.is_pinned, 0);
    } finally {
      db.close();
    }
  });

  /** 旧パスのPR・CI・会話参照を外部キー有効のまま移し、再起動でも許可を復元しない。 */
  it("既存V6のリポジトリ参照を固定IDに移してもレビュー履歴とWorktree方針を保持する", () => {
    const db = createV6Schema();
    const missing = join(tmpdir(), "WithMate-Missing-Repository", ".git");
    const alias =
      process.platform === "win32"
        ? missing.toLowerCase().replaceAll("\\", "/")
        : missing + "/.";
    const rule = {
      categoryPath: "test",
      repositoryName: "repo",
      layout: "{repository}/{branch}",
    };
    const policy = { rootPath: tmpdir(), repositories: { [alias]: rule } };
    try {
      db.exec(`
        INSERT INTO sessions_v6 (id, title, state, provider_id, catalog_revision,
          model_id, approval_mode, created_at, updated_at, last_active_at)
          VALUES ('session', '', 'active', 'codex', 1, '', 'never', 'now', 'now', 'now');
        INSERT INTO session_turns_v6 (id, session_id, phase, started_at, updated_at)
          VALUES (14, 'session', 'completed', 'now', 'now');
      `);
      db.prepare(
        "INSERT INTO local_prs_v7 VALUES (?, 'pr', 'now', 3, ?, ?)",
      ).run(missing, '{"title":"test"}', '{"version":2}');
      db.prepare(
        "INSERT INTO local_pr_versions_v7 VALUES (?, 'pr', 1, '{}'), (?, 'pr', 2, '{}')",
      ).run(missing, missing);
      db.prepare(
        "INSERT INTO local_pr_comments_v7 VALUES (?, 'pr', 'published', 1, 0, 'now', '{}'), (?, 'pr', 'draft', 2, 1, 'now', '{}')",
      ).run(missing, missing);
      db.prepare(
        "INSERT INTO local_pr_chat_links_v7 VALUES (42, ?, 'pr', 'session', 'incarnation', 14, 'test', 'created')",
      ).run(missing);
      db.prepare(
        "INSERT INTO local_pr_ci_runs VALUES (?, 'pr', 2, 'run', 'now', '{}')",
      ).run(missing);
      db.exec(
        "CREATE TABLE local_pr_ci_permissions (repository_id TEXT PRIMARY KEY) STRICT",
      );
      db.prepare("INSERT INTO local_pr_ci_permissions VALUES (?)").run(missing);
      const updatePolicy = db.prepare(
        "INSERT OR REPLACE INTO app_settings VALUES ('worktree_policy_json', ?, 'now')",
      );
      updatePolicy.run(
        JSON.stringify({
          ...policy,
          repositories: {
            [missing]: rule,
            [alias]: { ...rule, repositoryName: "conflict" },
          },
        }),
      );

      assert.throws(() => ensureV6Schema(db), /Conflicting worktree rules/u);
      assert.equal(
        db.prepare("SELECT repository_id FROM local_prs_v7").get()
          ?.repository_id,
        missing,
      );
      assert.equal(
        db.prepare("SELECT repository_id FROM local_pr_ci_permissions").get()
          ?.repository_id,
        missing,
      );
      assert.equal(
        db
          .prepare("SELECT name FROM sqlite_schema WHERE name='repositories'")
          .get(),
        undefined,
      );
      updatePolicy.run(JSON.stringify(policy));

      const tables = [
        "local_prs_v7",
        "local_pr_versions_v7",
        "local_pr_comments_v7",
        "local_pr_chat_links_v7",
        "local_pr_ci_runs",
      ];
      const before = tables.map((table) =>
        db.prepare(`SELECT * FROM ${table} ORDER BY 2, 3`).all(),
      );
      ensureV6Schema(db);
      const registered = db
        .prepare("SELECT id, common_directory FROM repositories")
        .all();
      assert.equal(registered.length, 1);
      const [repository] = registered;
      assert.equal(repository.common_directory, missing);
      assert.notEqual(repository.id, missing);

      ensureV6Schema(db);
      assert.deepEqual(
        db.prepare("SELECT id, common_directory FROM repositories").all(),
        registered,
      );
      for (const [index, table] of tables.entries()) {
        const after = db.prepare(`SELECT * FROM ${table} ORDER BY 2, 3`).all();
        assert.deepEqual(
          after.map((row) => ({ ...row })),
          before[index].map((row) => ({
            ...row,
            repository_id: repository.id,
          })),
        );
      }
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
      assert.deepEqual(
        tableNames(db).includes("local_pr_ci_permissions"),
        false,
      );
      assert.deepEqual(
        db.prepare("SELECT * FROM local_pr_ci_definition_permissions").all(),
        [],
      );
      const updated = db
        .prepare(
          "SELECT setting_value, updated_at FROM app_settings WHERE setting_key='worktree_policy_json'",
        )
        .get()!;
      assert.equal(updated.updated_at, "now");
      assert.deepEqual(JSON.parse(String(updated.setting_value)), {
        ...policy,
        repositories: { [String(repository.id)]: rule },
      });
    } finally {
      db.close();
    }
  });

  /** 昔の実体パスの跡地が別の登録へのリンクに変わっても、PRと方針をその登録へ移さない。 */
  it("V6の台帳移行は旧Gitディレクトリの現在のリンク先を追わない", () => {
    const root = mkdtempSync(join(tmpdir(), "withmate-repository-migration-"));
    const oldPath = join(root, "old");
    const otherPath = join(root, "other");
    mkdirSync(otherPath);
    symlinkSync(
      otherPath,
      oldPath,
      process.platform === "win32" ? "junction" : "dir",
    );
    const db = createV6Schema();
    try {
      const summary = db.prepare(
        "INSERT INTO local_prs_v7 VALUES (?, ?, 'now', 1, '{}', NULL)",
      );
      summary.run(oldPath, "original-pr");
      summary.run(otherPath, "other-pr");
      const rule = { categoryPath: "", layout: "{repository}/{branch}" };
      db.prepare(
        "INSERT INTO app_settings VALUES ('worktree_policy_json', ?, 'now')",
      ).run(
        JSON.stringify({
          rootPath: null,
          repositories: {
            [oldPath]: { ...rule, repositoryName: "Original" },
            [otherPath]: { ...rule, repositoryName: "Other" },
          },
        }),
      );

      ensureV6Schema(db);

      const entries = db
        .prepare(
          `
        SELECT p.id, p.repository_id, r.common_directory
        FROM local_prs_v7 p JOIN repositories r ON r.id = p.repository_id
        ORDER BY p.id
      `,
        )
        .all();
      assert.equal(entries.length, 2);
      assert.notEqual(entries[0].repository_id, entries[1].repository_id);
      assert.deepEqual(
        entries.map((row) => [row.id, row.common_directory]),
        [
          ["original-pr", oldPath],
          ["other-pr", otherPath],
        ],
      );
      const setting = db
        .prepare(
          "SELECT setting_value FROM app_settings WHERE setting_key = 'worktree_policy_json'",
        )
        .get()!;
      const policy = JSON.parse(String(setting.setting_value));
      assert.equal(
        policy.repositories[String(entries[0].repository_id)].repositoryName,
        "Original",
      );
      assert.equal(
        policy.repositories[String(entries[1].repository_id)].repositoryName,
        "Other",
      );
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  /** 新規 DB に作成するテーブルと、既存 V6 DB の検証に必要なテーブルは区別する。 */
  it("withmate-v6.db 用の schema constants、fresh path、required tables を固定する", () => {
    assert.equal(APP_DATABASE_V6_FILENAME, "withmate-v6.db");
    assert.equal(APP_DATABASE_V6_SCHEMA_VERSION, 6);
    assert.equal(V6_SCHEMA_STATUS, "foundation");
    assert.equal(
      resolveV6FreshDatabasePath("user-data"),
      join("user-data", APP_DATABASE_V6_FILENAME),
    );

    const db = createV6Schema();
    try {
      const names = tableNames(db).sort();
      assert.deepEqual(
        names,
        [
          ...REQUIRED_V6_TABLES,
          "auxiliary_session_drafts",
          "local_prs_v7",
          "local_pr_versions_v7",
          "local_pr_comments_v7",
          "local_pr_chat_links_v7",
          "local_pr_repository_conditions",
          "local_pr_version_conditions",
          "local_pr_ci_definition_permissions",
          "local_pr_ci_runs",
          "managed_subagent_callers",
          "managed_subagent_returns",
          "provider_quota_history",
          "session_commands",
          "session_schedules_v9",
          "session_schedule_runs_v9",
        ].sort(),
      );
      const userVersion = db.prepare("PRAGMA user_version").get() as {
        user_version: number;
      };
      assert.equal(userVersion.user_version, APP_DATABASE_V6_SCHEMA_VERSION);
    } finally {
      db.close();
    }
  });

  // @test-value v2
  // kind = "contract"
  // claim = "V6検証は正しい名前/version/必須schemaだけを認め欠落・旧世代混在を拒否する"
  // oracle = { type = "contract", ref = "src-electron/storage/app-database-v6-bootstrap.ts" }
  // fault = "不完全なDBをvalidと判定して保存先に選ぶ"
  // observable = "synthetic各DBへのisValidV6DatabaseとreadV6DatabaseUserVersionの結果"
  // observation_boundary = "public-boundary"
  // scope = "runtime DBのdeep validation入口"
  // lifecycle = "permanent"
  // @end-test-value
  /** V6として認めるには、ファイル名・版番号だけでなく必要な列を含むスキーマが揃うことを確かめる。 */
  it("isValidV6Database は filename、schema version、required tables を検証する", () => {
    const dirPath = mkdtempSync(join(tmpdir(), "withmate-v6-schema-"));
    try {
      const validDbPath = join(dirPath, APP_DATABASE_V6_FILENAME);
      const validDb = createV6Schema(validDbPath);
      validDb.close();

      const wrongNameDbPath = join(dirPath, "withmate-v4.db");
      const wrongNameDb = createV6Schema(wrongNameDbPath);
      wrongNameDb.close();

      const emptyDirPath = join(dirPath, "empty");
      const emptyV6DbPath = join(emptyDirPath, APP_DATABASE_V6_FILENAME);
      rmSync(emptyDirPath, { recursive: true, force: true });
      mkdirSync(emptyDirPath);
      closeSync(openSync(emptyV6DbPath, "w"));

      const partialV6DbPath = join(
        dirPath,
        "partial",
        APP_DATABASE_V6_FILENAME,
      );
      mkdirSync(join(dirPath, "partial"));
      const partialV6Db = new DatabaseSync(partialV6DbPath);
      partialV6Db.exec(
        `PRAGMA user_version = ${APP_DATABASE_V6_SCHEMA_VERSION};`,
      );
      partialV6Db.close();

      const malformedV6DbPath = join(
        dirPath,
        "malformed",
        APP_DATABASE_V6_FILENAME,
      );
      mkdirSync(join(dirPath, "malformed"));
      createV6DatabaseWithEmptyRequiredTables(malformedV6DbPath);

      const legacyMixedV6DbPath = join(
        dirPath,
        "legacy-mixed",
        APP_DATABASE_V6_FILENAME,
      );
      mkdirSync(join(dirPath, "legacy-mixed"));
      const legacyMixedDb = createV6Schema(legacyMixedV6DbPath);
      legacyMixedDb.exec(
        "CREATE TABLE IF NOT EXISTS project_memory_entries (id TEXT PRIMARY KEY);",
      );
      legacyMixedDb.close();

      assert.equal(isValidV6Database(validDbPath), true);
      assert.equal(
        readV6DatabaseUserVersion(validDbPath),
        APP_DATABASE_V6_SCHEMA_VERSION,
      );
      assert.equal(isValidV6Database(wrongNameDbPath), false);
      assert.equal(readV6DatabaseUserVersion(wrongNameDbPath), null);
      assert.equal(isValidV6Database(emptyV6DbPath), false);
      assert.equal(isValidV6Database(partialV6DbPath), false);
      assert.equal(isValidV6Database(malformedV6DbPath), false);
      assert.equal(isValidV6Database(legacyMixedV6DbPath), false);
    } finally {
      rmSync(dirPath, { recursive: true, force: true });
    }
  });

  // @test-value v2
  // kind = "contract"
  // claim = "V6 schemaはlegacy Memory tableを再利用しない"
  // oracle = { type = "contract", ref = "src-electron/database-schema-v6.ts" }
  // fault = "V6 schemaが廃止済みMemory tableを再作成し、旧保存形式を現行schemaへ戻す"
  // observable = "created V6 table names"
  // observation_boundary = "declaration"
  // scope = "V6 legacy Memory schema boundary"
  // lifecycle = "permanent"
  // @end-test-value
  /** 新規V6のテーブル集合に旧Memory用テーブルが混入していないことを検証する。 */
  it("V6 schema は legacy Memory table を再利用しない", () => {
    const db = createV6Schema();
    try {
      const names = tableNames(db);
      for (const tableName of LEGACY_MEMORY_TABLES) {
        assert.equal(
          names.includes(tableName),
          false,
          `${tableName} must not exist in V6 schema`,
        );
      }
    } finally {
      db.close();
    }
  });

  // @test-value v2
  // kind = "contract"
  // claim = "V6のProject・会話・最小turnにはownerと排他的所有のSQLite制約が存在する"
  // oracle = { type = "contract", ref = "docs/design/database-schema.md" }
  // fault = "turn ownerのcascadeまたは排他的owner CHECKを失い、孤立turnや複数ownerを許す"
  // observable = "実SQLite schemaのcolumns・foreign key・CHECK"
  // observation_boundary = "declaration"
  // scope = "V6 project/session/turn schema"
  // lifecycle = "permanent"
  // distinction = "TypeScript型はSQLite owner制約を保証しない"
  // @end-test-value
  /** 所有者テーブルを維持し、履歴の所有関係を変えずに独立した指示の列を追加する。 */
  it("V6 project scope と session/message/turn の最小 schema を固定する", () => {
    const db = createV6Schema();
    try {
      assert.deepEqual(columnNames(db, "project_scopes_v6"), [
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
        tableSql(db, "project_scopes_v6").includes(
          "UNIQUE (project_type, project_key)",
        ),
        true,
      );

      assert.deepEqual(columnNames(db, "sessions_v6"), [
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
        findForeignKey(db, "sessions_v6", "character_id")?.table,
        "characters",
      );
      assert.equal(
        findForeignKey(db, "sessions_v6", "project_scope_id")?.table,
        "project_scopes_v6",
      );
      assert.equal(
        tableSql(db, "sessions_v6").includes(
          "json_valid(character_snapshot_json)",
        ),
        true,
      );
      assert.equal(
        tableSql(db, "sessions_v6").includes(
          "allowed_additional_directories_json TEXT NOT NULL DEFAULT '[]'",
        ),
        true,
      );
      assert.equal(
        tableSql(db, "sessions_v6").includes(
          "is_pinned INTEGER NOT NULL DEFAULT 0",
        ),
        true,
      );

      assert.deepEqual(columnNames(db, "session_messages_v6"), [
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
          "session_messages_v6",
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

      assert.deepEqual(columnNames(db, "session_turns_v6"), [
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
        findForeignKey(db, "session_turns_v6", "session_id")?.table,
        "sessions_v6",
      );
      assert.equal(
        findForeignKey(
          db,
          "session_turns_v6",
          "session_id",
        )?.on_delete.toUpperCase(),
        "CASCADE",
      );
      assert.equal(
        findForeignKey(db, "session_turns_v6", "auxiliary_session_id")?.table,
        "auxiliary_sessions",
      );
      assert.equal(
        findForeignKey(
          db,
          "session_turns_v6",
          "auxiliary_session_id",
        )?.on_delete.toUpperCase(),
        "CASCADE",
      );
      assert.equal(
        tableSql(db, "session_turns_v6").includes(
          "phase IN ('running', 'completed', 'failed', 'canceled')",
        ),
        true,
      );
      assert.equal(
        tableSql(db, "session_turns_v6").includes(
          "session_id IS NOT NULL OR auxiliary_session_id IS NOT NULL",
        ),
        true,
      );
      assert.equal(
        tableSql(db, "session_turns_v6").includes(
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
    const db = createV6Schema();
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
        INSERT INTO sessions_v6 (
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
        .prepare("SELECT COUNT(*) AS count FROM sessions_v6")
        .get() as { count: number };
      assert.equal(count.count, 1);
    } finally {
      db.close();
    }
  });

  /** 廃止済みのレビュー列と設定だけを削除し、Codex側のレビュー設定は維持する。 */
  it("旧WithMate reviewerを撤去しCodex reviewerを維持する", () => {
    const db = createV6Schema();
    try {
      db.exec(`
        ALTER TABLE auxiliary_sessions ADD COLUMN withmate_reviewer_explicit INTEGER NOT NULL DEFAULT 0 CHECK (withmate_reviewer_explicit IN (0, 1));
        INSERT INTO auxiliary_sessions (id, parent_session_id, created_at, updated_at, codex_reviewer, withmate_reviewer_explicit)
          VALUES ('aux', 'main', 'now', 'now', 'auto-review', 1);
        INSERT INTO app_settings VALUES ('withmate_auto_review_json', '{}', 'now'),
          ('coding_provider_settings_json', '{"codex":{"reviewer":"auto-review"}}', 'now');
      `);
      ensureV6Schema(db);

      assert.equal(
        columnNames(db, "auxiliary_sessions").includes(
          "withmate_reviewer_explicit",
        ),
        false,
      );
      assert.equal(
        db
          .prepare(
            "SELECT codex_reviewer FROM auxiliary_sessions WHERE id = 'aux'",
          )
          .get()?.codex_reviewer,
        "auto-review",
      );
      assert.deepEqual(
        db
          .prepare("SELECT setting_key, setting_value FROM app_settings")
          .all()
          .map((row) => ({ ...row })),
        [
          {
            setting_key: "coding_provider_settings_json",
            setting_value: '{"codex":{"reviewer":"auto-review"}}',
          },
        ],
      );
    } finally {
      db.close();
    }
  });

  // @test-value v2
  // kind = "contract"
  // claim = "V6 schemaのensureは既存DBに残ったAuxiliary作成順indexを削除し、最終使用順indexを保持する"
  // oracle = { type = "contract", ref = "docs/design/database-schema.md:5" }
  // fault = "schema ensure後も旧作成順indexが残って不要な維持コストを発生させるか、最終使用順indexを欠落させる"
  // observable = "auxiliary_sessionsのindex names"
  // observation_boundary = "public-boundary"
  // scope = "v6-auxiliary-index-cleanup"
  // impact = "既存DBの不要なindex領域と書き込み維持コストが残る"
  // distinction = "isValidV6Databaseは余分なindexを許容するため、ensureV6Schemaの既存DB修復を直接確認する"
  // lifecycle = "permanent"
  // @end-test-value
  /** 作成時刻順の旧Auxiliary索引を落とし、最終利用順の索引は残ることを検証する。 */
  it("ensureV6Schema は既存の旧Auxiliary indexを削除する", () => {
    const db = createV6Schema();
    try {
      db.exec(`
        DROP INDEX idx_auxiliary_sessions_parent_updated;
        CREATE INDEX idx_auxiliary_sessions_parent_created
          ON auxiliary_sessions(parent_session_id, created_at ASC)
      `);

      ensureV6Schema(db);

      assert.equal(
        indexNames(db).includes("idx_auxiliary_sessions_parent_updated"),
        true,
      );
      assert.equal(
        indexNames(db).includes("idx_auxiliary_sessions_parent_created"),
        false,
      );
    } finally {
      db.close();
    }
  });

  /** 旧版で正規化した補助会話に制約を追加し、既存履歴の外部キー違反が解消されるまでは更新を確定しない。 */
  it("既存の外部キー違反で更新を巻き戻し、修復後に旧run_stateを値ごと制約付きへ移す", () => {
    const db = createV6Schema();
    try {
      db.exec(`
        ALTER TABLE auxiliary_sessions DROP COLUMN run_state;
        ALTER TABLE auxiliary_sessions ADD COLUMN run_state TEXT NOT NULL DEFAULT 'idle';
        INSERT INTO auxiliary_sessions (id, parent_session_id, created_at, updated_at, run_state)
          VALUES ('aux', 'main', 'now', 'now', 'running');
        INSERT INTO auxiliary_session_messages (auxiliary_session_id, seq, role, body, created_at)
          VALUES ('aux', 0, 'assistant', '{"text":"aux history"}', 'now');
        PRAGMA foreign_keys = OFF;
        INSERT INTO session_messages_v6 (session_id, seq, role, body, created_at)
          VALUES ('main', 0, 'assistant', '{"text":"main history"}', 'now');
        PRAGMA foreign_keys = ON;
      `);
      const schema = db.prepare(
        "SELECT sql FROM sqlite_schema WHERE name = 'auxiliary_sessions'",
      );
      const original = schema.get();
      assert.throws(() => ensureV6Schema(db), /foreign key violations/i);
      assert.deepEqual(schema.get(), original);
      assert.equal(
        db
          .prepare("SELECT run_state FROM auxiliary_sessions WHERE id = 'aux'")
          .get()?.run_state,
        "running",
      );

      db.exec(`
        INSERT INTO sessions_v6 (id, title, state, provider_id, catalog_revision,
          model_id, approval_mode, created_at, updated_at, last_active_at)
          VALUES ('main', 'Main', 'active', 'codex', 1, 'model', 'never', 'now', 'now', 'now');
      `);
      ensureV6Schema(db);
      ensureV6Schema(db);
      assert.equal(
        db
          .prepare("SELECT run_state FROM auxiliary_sessions WHERE id = 'aux'")
          .get()?.run_state,
        "running",
      );
      assert.throws(
        () => db.exec("UPDATE auxiliary_sessions SET run_state = 'invalid'"),
        /CHECK constraint failed/,
      );
      assert.equal(
        db.prepare("SELECT body FROM auxiliary_session_messages").get()?.body,
        '{"text":"aux history"}',
      );
      assert.equal(
        db.prepare("SELECT body FROM session_messages_v6").get()?.body,
        '{"text":"main history"}',
      );
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      db.close();
    }
  });

  /** 旧Auxiliaryの会話と下書きの移行を、旧監査イベントの失敗ごと巻き戻して同じDBで再試行する。 */
  it("旧Auxiliaryの会話をTurnに紐付け、失敗時は旧データを残して再試行できる", () => {
    const db = new DatabaseSync(":memory:");
    try {
      for (const statement of CREATE_V6_SCHEMA_SQL) {
        if (
          statement !== CREATE_V6_AUXILIARY_SESSIONS_TABLE_SQL &&
          statement !== CREATE_V6_SESSION_TURNS_TABLE_SQL
        )
          db.exec(statement);
      }
      db.exec(`
        CREATE TABLE auxiliary_sessions (
          id TEXT PRIMARY KEY,
          parent_session_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('active', 'closed')),
          updated_at TEXT NOT NULL,
          payload_json TEXT NOT NULL
        );
        CREATE TABLE audit_events_v6 (
          id INTEGER PRIMARY KEY,
          session_id TEXT,
          auxiliary_session_id TEXT,
          event_type TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          metadata_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        INSERT INTO sessions_v6 (id, title, state, provider_id, catalog_revision,
          model_id, approval_mode, created_at, updated_at, last_active_at)
          VALUES ('main', 'Main', 'active', 'codex', 1, 'model', 'never', 'now', 'now', 'now');
        INSERT INTO audit_events_v6 VALUES (7, NULL, 'aux', 'session_turn', 'codex', 'broken', 'now');
      `);
      const payload = JSON.stringify({
        id: "aux",
        parentSessionId: "main",
        threadId: "aux-thread",
        composerDraft: "retained draft",
        messages: [
          { role: "user", text: "question", isBookmarked: true },
          { role: "assistant", text: "answer" },
        ],
      });
      db.prepare(
        "INSERT INTO auxiliary_sessions VALUES ('aux', 'main', 'closed', '2026-07-04', ?)",
      ).run(payload);
      const before = tableNames(db);

      assert.throws(() => ensureV6Schema(db), /malformed JSON/);
      assert.deepEqual(tableNames(db), before);
      assert.equal(
        db
          .prepare(
            "SELECT payload_json FROM auxiliary_sessions WHERE id = 'aux'",
          )
          .get()?.payload_json,
        payload,
      );
      assert.equal(
        db
          .prepare("SELECT metadata_json FROM audit_events_v6 WHERE id = 7")
          .get()?.metadata_json,
        "broken",
      );

      db.prepare(
        "UPDATE audit_events_v6 SET metadata_json = ? WHERE id = 7",
      ).run(
        JSON.stringify({
          phase: "completed",
          assistantText: "answer",
          userMessageSeq: 0,
          threadId: "aux-thread",
        }),
      );
      ensureV6Schema(db);
      const draft = db.prepare(
        "SELECT incarnation, draft_text FROM auxiliary_session_drafts WHERE auxiliary_session_id = 'aux'",
      );
      const restored = draft.get();
      assert.equal(restored?.draft_text, "retained draft");
      ensureV6Schema(db);
      assert.deepEqual(draft.get(), restored);
      assert.equal(
        db
          .prepare("SELECT created_at FROM auxiliary_sessions WHERE id = 'aux'")
          .get()?.created_at,
        "2026-07-04",
      );
      assert.deepEqual(
        db
          .prepare(
            "SELECT auxiliary_session_id, assistant_message_seq FROM session_turns_v6 WHERE id = 7",
          )
          .get(),
        Object.assign(Object.create(null), {
          auxiliary_session_id: "aux",
          assistant_message_seq: 1,
        }),
      );
      const message = db.prepare(
        "SELECT json_extract(body, '$.isBookmarked') AS bookmarked FROM auxiliary_session_messages WHERE auxiliary_session_id = 'aux' AND seq = 0",
      );
      assert.equal(message.get()?.bookmarked, 1);
      assert.equal(tableNames(db).includes("audit_events_v6"), false);
      assert.equal(
        columnNames(db, "auxiliary_sessions").includes("payload_json"),
        false,
      );
      assert.throws(
        () => db.exec("UPDATE auxiliary_sessions SET run_state = 'invalid'"),
        /CHECK constraint failed/,
      );
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      db.close();
    }
  });
});
