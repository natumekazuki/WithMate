import type { DatabaseSync } from "node:sqlite";
import { LEGACY_SESSION_COMMAND_CHECK_IN_MINUTES } from "../../src-shared/session/session-command.js";
import type { SessionTurnQueueCapturedInput } from "../../src-shared/session/session-turn-queue.js";
import {
  isRevocationState,
  isRevocationStateRevoked,
} from "../platform/agent-runtime/runtime-turn-admission.js";
import { QueuedTurnPreStartCanceledError } from "./session-runtime-storage-contract.js";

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
    resume_pending INTEGER NOT NULL DEFAULT 0,
    publish_pending INTEGER NOT NULL DEFAULT 0,
    process_group INTEGER
  );
  CREATE INDEX IF NOT EXISTS session_commands_active
    ON session_commands(state, position) WHERE state IN ('waiting', 'running', 'stopping');
  CREATE INDEX IF NOT EXISTS session_commands_waiting
    ON session_commands(position) WHERE state = 'waiting';
  CREATE INDEX IF NOT EXISTS session_commands_main ON session_commands(main_id);
  CREATE INDEX IF NOT EXISTS session_commands_origin ON session_commands(
    main_id, json_extract(result_json, '$.source.turnId')
  ) WHERE json_extract(result_json, '$.source.turnId') IS NOT NULL;
  CREATE INDEX IF NOT EXISTS session_commands_list ON session_commands(
    CASE WHEN state IN ('running','stopping') THEN 0 WHEN state = 'waiting' THEN 1 ELSE 2 END,
    CASE WHEN state = 'waiting' THEN position ELSE -position END
  );
`;
/** 旧版で定期確認間隔を持たない未終端コマンド予約と未実行待機行にだけ固定 30 分を補う。終端済み履歴は書き換えない。 */
export function migrateLegacySessionCommandCheckInMinutes(
  db: DatabaseSync,
): void {
  db.prepare(
    `UPDATE session_schedules_v9
     SET definition_json = json_set(definition_json, '$.input.checkInMinutes', ?)
     WHERE state IN ('active', 'paused')
       AND json_type(definition_json, '$.input.command') = 'text'
       AND json_type(definition_json, '$.input.checkInMinutes') IS NULL`,
  ).run(LEGACY_SESSION_COMMAND_CHECK_IN_MINUTES);
  db.prepare(
    `UPDATE session_commands
     SET result_json = json_set(result_json, '$.checkInMinutes', ?), publish_pending = 1
     WHERE state = 'waiting'
       AND json_type(result_json, '$.checkInMinutes') IS NULL`,
  ).run(LEGACY_SESSION_COMMAND_CHECK_IN_MINUTES);
}

/** 定期確認 Turn の開始保存トランザクション内で、Main からの共有失効フラグと DB 上の running 状態を照合する。 */
export function assertCommandCheckInStillRunning(
  db: DatabaseSync,
  captured: SessionTurnQueueCapturedInput,
  revocationState?: SharedArrayBuffer,
): void {
  if (revocationState !== undefined && !isRevocationState(revocationState)) {
    throw new Error("Command check-in revocation state is invalid.");
  }
  if (captured.origin?.kind !== "command-check-in") return;
  if (revocationState && isRevocationStateRevoked(revocationState)) {
    throw new QueuedTurnPreStartCanceledError(
      "The command is no longer running.",
    );
  }
  const executionId = captured.origin.commandCheckIn?.executionId;
  if (!executionId) {
    throw new QueuedTurnPreStartCanceledError(
      "The command is no longer running.",
    );
  }
  const row = db
    .prepare("SELECT state FROM session_commands WHERE execution_id = ?")
    .get(executionId) as { state: string } | undefined;
  if (row?.state !== "running") {
    throw new QueuedTurnPreStartCanceledError(
      "The command is no longer running.",
    );
  }
}

/** Crew 削除で、結果の公開待ちや旧プロセスの停止未確認に使う実行行も失わない。 */
export function readActiveSessionCommands(
  db: DatabaseSync,
  mainIds?: readonly string[],
): { id: string; sessionId: string }[] {
  if (mainIds?.length === 0) return [];
  return db
    .prepare(
      `SELECT execution_id AS id, main_id AS sessionId FROM session_commands
    WHERE (state IN ('waiting', 'running', 'stopping') OR publish_pending = 1 OR process_group IS NOT NULL)
    ${mainIds ? `AND main_id IN (${mainIds.map(() => "?").join(",")})` : ""}`,
    )
    .all(...(mainIds ?? [])) as { id: string; sessionId: string }[];
}
