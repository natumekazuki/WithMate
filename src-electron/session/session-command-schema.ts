import type { DatabaseSync } from "node:sqlite";

/** 永続 FIFO の受付順と、結果保存中の Session を照会するためのテーブル。 */
export const CREATE_SESSION_COMMAND_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS session_commands (
    position INTEGER PRIMARY KEY,
    execution_id TEXT NOT NULL UNIQUE,
    main_id TEXT NOT NULL REFERENCES sessions_v6(id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN (
      'waiting', 'running', 'stopping', 'completed', 'canceled', 'stopped',
      'start_failed', 'interrupted', 'unknown', 'save_failed'
    )),
    result_json TEXT NOT NULL CHECK (json_valid(result_json)),
    recipient_json TEXT NOT NULL CHECK (json_valid(recipient_json)),
    receipt_id TEXT,
    resume_pending INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS session_commands_active
    ON session_commands(state, position) WHERE state IN ('waiting', 'running', 'stopping');
  CREATE INDEX IF NOT EXISTS session_commands_main ON session_commands(main_id);
`;
/** Crew 削除前に、待機・出力保存・最終結果保存のいずれかが残っている実行を確認する。 */
export function readActiveSessionCommands(
  db: DatabaseSync,
  mainIds?: readonly string[],
): { id: string; sessionId: string }[] {
  if (mainIds?.length === 0) return [];
  return db
    .prepare(
      `SELECT execution_id AS id, main_id AS sessionId FROM session_commands
    WHERE state IN ('waiting', 'running', 'stopping')
    ${mainIds ? `AND main_id IN (${mainIds.map(() => "?").join(",")})` : ""}`,
    )
    .all(...(mainIds ?? [])) as { id: string; sessionId: string }[];
}
