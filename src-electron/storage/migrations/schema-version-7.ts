import type { DatabaseSync } from "node:sqlite";
import { CREATE_SESSION_SCHEDULE_SCHEMA_SQL } from "../../session/session-schedule-schema-v9.js";

const retiredTables = [
  "character_affect_turn_settlements",
  "character_affect_observations_v6",
  "character_affect_mutations_v6",
  "character_affect_idempotency_v6",
  "character_affect_resets_v6",
  "character_affect_events_v6",
  "memory_entry_relations_v6",
  "memory_entry_tags_v6",
  "memory_idempotency_forget_results_v6",
  "memory_idempotency_keys_v6",
  "memory_move_events_v6",
  "memory_mutation_events_v6",
  "memory_protected_objects_v6",
  "memory_target_tag_stats_v6",
  "memory_tag_catalog_v6",
  "memory_entries_v6",
  "session_graph_relations_v6",
  "session_graph_records_v6",
  "session_graph_topics_v6",
  "session_graphs_v6",
  "session_turn_interims_v6",
  "session_turn_provider_outputs_v6",
  "audit_events_v6",
  "session_memories",
  "project_memory_entries",
  "character_memory_entries",
  "character_scopes",
  "model_catalog_models",
  "model_catalog_providers",
  "model_catalog_revisions",
  // 旧パス単位のCI許可からは、どの定義を許可したか証明できない。
  "local_pr_ci_permissions",
];

/** 退役処理が完了していないDBを、現用のスキーマとして受け入れない。 */
export function hasRetiredTables(tables: ReadonlySet<unknown>): boolean {
  return retiredTables.some((name) => tables.has(name));
}

/** 更新歴によって追加列の位置が異なるため、新規DDLの列名で対応付ける。 */
function copyRows(db: DatabaseSync, source: string, destination: string): void {
  const columns = db
    .prepare(`PRAGMA table_info(${destination})`)
    .all()
    .map(({ name }) => name)
    .join(", ");
  db.exec(
    `INSERT INTO ${destination} (${columns}) SELECT ${columns} FROM ${source}`,
  );
}

/** v10.1.0で現用名に移行済みの表を改名する。参照先と自動採番の更新はSQLiteに任せる。 */
export function migrateDatabaseFromVersion6(
  db: DatabaseSync,
  createQueue: string,
): void {
  db.exec(`
    ALTER TABLE project_scopes_v6 RENAME TO project_scopes;
    ALTER TABLE sessions_v6 RENAME TO sessions;
    ALTER TABLE session_lifecycle_operations_v6 RENAME TO session_lifecycle_operations;
    ALTER TABLE session_file_pins_v6 RENAME TO session_file_pins;
    ALTER TABLE session_messages_v6 RENAME TO session_messages;
    ALTER TABLE session_turns_v6 RENAME TO session_turns;
  `);
  // テーブルの改名だけでは明示的な索引名は変わらない。新規作成と同じDDLで張り直す。
  for (const { name } of db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'index' AND name GLOB 'idx_v6_*'",
    )
    .all()) {
    db.exec(`DROP INDEX "${String(name).replaceAll('"', '""')}"`);
  }

  // v9由来の履歴表だけはexecution_idがretry_atの後にある。旧索引は旧表とともに落ち、共通DDLで復元される。
  const runColumns = db
    .prepare("PRAGMA table_info(session_schedule_runs_v9)")
    .all()
    .map(({ name }) => name);
  if (runColumns.indexOf("execution_id") > runColumns.indexOf("retry_at")) {
    db.exec(
      "ALTER TABLE session_schedule_runs_v9 RENAME TO previous_schedule_runs",
    );
    db.exec(CREATE_SESSION_SCHEDULE_SCHEMA_SQL);
    copyRows(db, "previous_schedule_runs", "session_schedule_runs_v9");
    db.exec("DROP TABLE previous_schedule_runs");
  }

  // 削除済みの最大受付番号も再利用しない。
  if (
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name = 'session_turn_queue'")
      .get()
  ) {
    throw new Error("Destination session_turn_queue already exists.");
  }
  db.exec(createQueue);
  copyRows(db, "session_turn_queue_v6", "session_turn_queue");
  db.exec(`
    UPDATE sqlite_sequence SET seq = max(seq, coalesce(
      (SELECT seq FROM sqlite_sequence WHERE name = 'session_turn_queue_v6'), 0
    )) WHERE name = 'session_turn_queue';
    DROP TABLE session_turn_queue_v6;
  `);
}
