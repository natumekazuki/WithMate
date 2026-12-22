import type { DatabaseSync } from "node:sqlite";

// 親テーブルより先に子テーブルを並べる。エントリの置換関係に使う外部キー制約は、
// 外側のスキーマトランザクションの終了まで検証を遅延するが、無効にはしない。
/** 旧Memory・Affectの専用テーブルを、子から削除できる順序で列挙する。 */
export const RETIRED_MEMORY_AFFECT_TABLES = [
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
] as const;

const RETIRED_SETTING_KEYS = [
  "memory_generation_enabled",
  "memory_extraction_provider_settings_json",
  "mate_memory_generation_settings_json",
  "memory_file_quota_bytes",
  "character_affect_context_enabled",
  "memory_recording_frequencies_json",
  "background_execution_settings_json",
] as const;

/** ストレージ所有者が実行する既存のスキーマセーブポイント内でだけ呼び出す。 */
export function removeRetiredMemoryAffectDatabaseData(db: DatabaseSync): void {
  const existing = new Set(
    db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .all()
      .map((row) => String(row.name)),
  );
  if (RETIRED_MEMORY_AFFECT_TABLES.some((name) => existing.has(name))) {
    db.exec("PRAGMA defer_foreign_keys = ON;");
    for (const name of RETIRED_MEMORY_AFFECT_TABLES)
      db.exec(`DROP TABLE IF EXISTS ${name};`);
  }
  if (existing.has("app_settings")) {
    const remove = db.prepare("DELETE FROM app_settings WHERE setting_key = ?");
    for (const key of RETIRED_SETTING_KEYS) remove.run(key);
  }
}
