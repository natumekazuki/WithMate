import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { prepareAppDatabase } from "../../src-electron/storage/app-database-path.js";
import { ensureDatabaseSchema } from "../../src-electron/storage/database-schema.js";

const releasedSchema = new URL(
  "./fixtures/released-10.1.0-preview.0.sql",
  import.meta.url,
);

/** ALTER TABLEが付ける識別子の引用符と、DDLの整形だけを比較から除く。 */
function schema(db: DatabaseSync) {
  return db
    .prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name",
    )
    .all()
    .map(({ sql, ...object }) => ({
      ...object,
      sql:
        typeof sql === "string"
          ? sql.replace(/"(\w+)"/g, "$1").replace(/\s+/g, "")
          : sql,
    }));
}

/** タグ版の実スキーマに保存した会話・実行・受付と別機能からの参照を、更新失敗と再起動をまたいで確認する。 */
test("v10.1.0-preview.0からの更新はFK違反で全体を戻し、再試行で新規DBと同じ構造になる", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "withmate-schema-"));
  /** 合成データを入れた一時ディレクトリだけを取り除く。 */
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "withmate.sqlite");
  const ddl = await readFile(releasedSchema, "utf8");
  const source = new DatabaseSync(file);
  try {
    source.exec(ddl);
    source.exec(`
      INSERT INTO app_settings VALUES ('setting', 'preserved', 'now');
      INSERT INTO project_scopes_v6 VALUES ('scope', 'directory', 'key', 'workspace', '', '', 'Project', 'now', 'now');
      INSERT INTO sessions_v6 (id, incarnation_id, title, state, provider_id, catalog_revision, model_id, approval_mode,
        project_scope_id, created_at, updated_at, last_active_at)
        VALUES ('main', 'owner', 'Title', 'active', 'codex', 1, 'model', 'on-request', 'scope', 'now', 'now', 'now');
      INSERT INTO session_file_pins_v6 VALUES ('main', 'workspace', 'root', 'a', 'a', 'file', 'Root');
      INSERT INTO session_lifecycle_operations_v6 VALUES ('op', 'create', '{}', '[]', '[]', NULL, 'complete', 'now', 'now');
      INSERT INTO session_messages_v6 VALUES (32, 'main', 1, 'user', '{"text":"会話"}', NULL, 'now');
      INSERT INTO session_turns_v6 (id, session_id, phase, user_message_seq, started_at, updated_at)
        VALUES (23, 'main', 'completed', 1, 'now', 'now');
      INSERT INTO session_turn_queue_v6 (sequence, queue_position, id, session_id, incarnation_id, request_id, state,
        captured_json, accepted_json, source_display_position, source_display_verified, turn_id, created_at, updated_at)
        VALUES (5, 3, 'receipt', 'main', 'owner', 'request', 'completed', '{}', '{"a":1}', 9, 1, '23', 'now', 'now');
      UPDATE sqlite_sequence SET seq = 80 WHERE name = 'session_turn_queue_v6';
      INSERT INTO local_prs_v7 VALUES ('repo', 'pr', 'now', 1, '{}', NULL);
      INSERT INTO local_pr_chat_links_v7 VALUES (1, 'repo', 'pr', 'main', 'owner', 23, 'Link', 'created');
      PRAGMA foreign_keys = OFF;
      UPDATE session_messages_v6 SET session_id = 'missing';
    `);
  } finally {
    source.close();
  }
  await assert.rejects(prepareAppDatabase(root), /foreign key/i);
  const repair = new DatabaseSync(file);
  try {
    assert.equal(repair.prepare("PRAGMA user_version").get()?.user_version, 6);
    repair.exec(
      "UPDATE session_messages_v6 SET session_id = 'main' WHERE id = 32",
    );
    assert.equal(
      repair.prepare("SELECT sequence FROM session_turn_queue_v6").get()
        ?.sequence,
      5,
    );
  } finally {
    repair.close();
  }
  assert.equal(await prepareAppDatabase(root), file);
  assert.equal(await prepareAppDatabase(root), file);
  const fresh = new DatabaseSync(await prepareAppDatabase(join(root, "fresh")));
  const db = new DatabaseSync(file);
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 7);
    assert.deepEqual(schema(db), schema(fresh));
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.deepEqual(
      {
        ...db
          .prepare(
            `SELECT setting_value, title, body, turn_id, queue_position, accepted_json,
      source_display_position, source_display_verified, relative_path, operation_id
      FROM sessions s JOIN project_scopes p ON p.id=s.project_scope_id
      JOIN session_messages m ON m.session_id=s.id JOIN session_file_pins f ON f.session_id=s.id
      JOIN session_turn_queue q ON q.session_id=s.id AND q.incarnation_id=s.incarnation_id
      CROSS JOIN app_settings CROSS JOIN session_lifecycle_operations`,
          )
          .get(),
      },
      {
        setting_value: "preserved",
        title: "Title",
        body: '{"text":"会話"}',
        turn_id: "23",
        queue_position: 3,
        accepted_json: '{"a":1}',
        source_display_position: 9,
        source_display_verified: 1,
        relative_path: "a",
        operation_id: "op",
      },
    );
    assert.equal(
      db
        .prepare(
          `INSERT INTO session_turn_queue
      (id,session_id,incarnation_id,request_id,state,captured_json,created_at,updated_at)
      VALUES ('next','main','owner','next','queued','{}','now','now')`,
        )
        .run().lastInsertRowid,
      81,
    );
    assert.equal(
      db.prepare("SELECT turn_id FROM local_pr_chat_links_v7").get()?.turn_id,
      23,
    );
    db.exec("DELETE FROM sessions WHERE id='main'");
    assert.equal(
      db.prepare("SELECT 1 FROM local_pr_chat_links_v7").get(),
      undefined,
    );
  } finally {
    db.close();
    fresh.close();
  }
});

/** 新規作成時とは違い、v9.0.0からの更新では実行IDが再試行日時の後に追加される。 */
test("v9.0.0からv10.1.0-preview.0に更新した予約履歴は実行IDを保ち新規DBと同じ構造になる", async () => {
  const db = new DatabaseSync(":memory:");
  const fresh = new DatabaseSync(":memory:");
  try {
    db.exec(await readFile(releasedSchema, "utf8"));
    db.exec(`
      DROP TABLE session_schedule_runs_v9;
      CREATE TABLE session_schedule_runs_v9 (
        schedule_id TEXT NOT NULL REFERENCES session_schedules_v9(id) ON DELETE CASCADE,
        occurrence_at TEXT NOT NULL,
        attempt INTEGER NOT NULL CHECK(attempt >= 1),
        fired_at TEXT NOT NULL,
        receipt_id TEXT UNIQUE,
        confirmed_state TEXT CHECK(confirmed_state IS NULL OR confirmed_state IN ('completed','failed','canceled')),
        reason TEXT,
        retry_at TEXT, execution_id TEXT, error_acknowledged INTEGER NOT NULL DEFAULT 0, command_rejected INTEGER NOT NULL DEFAULT 0, manual_request_id TEXT, manual_error_attempts_json TEXT,
        PRIMARY KEY (schedule_id, occurrence_at, attempt)
      ) STRICT;
      CREATE INDEX idx_session_schedule_runs_v9_retry
        ON session_schedule_runs_v9(retry_at) WHERE retry_at IS NOT NULL;
      CREATE UNIQUE INDEX idx_session_schedule_manual_request
        ON session_schedule_runs_v9(schedule_id, manual_request_id) WHERE manual_request_id IS NOT NULL;
      INSERT INTO sessions_v6 (id, incarnation_id, title, state, provider_id, catalog_revision, model_id, approval_mode,
        created_at, updated_at, last_active_at)
        VALUES ('main', 'owner', 'Title', 'active', 'codex', 1, 'model', 'on-request', 'now', 'now', 'now');
      INSERT INTO session_schedules_v9 (id, session_id, incarnation_id, main_incarnation_id, state,
        revision, evaluated_through, definition_json, created_at, updated_at)
        VALUES ('schedule', 'main', 'owner', 'owner', 'active', 1, 'now', '{}', 'now', 'now');
      INSERT INTO session_schedule_runs_v9 (schedule_id, occurrence_at, attempt, fired_at, receipt_id,
        confirmed_state, reason, retry_at, execution_id)
        VALUES ('schedule', 'now', 1, 'now', 'receipt', 'failed', 'error', 'later', 'execution');
    `);
    ensureDatabaseSchema(db);
    ensureDatabaseSchema(fresh);
    assert.deepEqual(schema(db), schema(fresh));
    assert.deepEqual(
      {
        ...db
          .prepare(
            "SELECT receipt_id, execution_id, confirmed_state, reason, retry_at FROM session_schedule_runs_v9 WHERE schedule_id = 'schedule'",
          )
          .get(),
      },
      {
        receipt_id: "receipt",
        execution_id: "execution",
        confirmed_state: "failed",
        reason: "error",
        retry_at: "later",
      },
    );
  } finally {
    db.close();
    fresh.close();
  }
});
