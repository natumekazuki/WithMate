import type { DatabaseSync } from "node:sqlite";
import {
  isSessionCommandFailure,
  SESSION_COMMAND_FAILURE_STATES,
  type SessionCommandResult,
} from "../../src-shared/session/session-command.js";

/** 永続ストアのエラー絞り込みも、共有の失敗状態と実終了コードに従う。 */
export const commandRunFailedSql = (alias: string) =>
  `(${alias}.state IN (${SESSION_COMMAND_FAILURE_STATES.map((state) => `'${state}'`).join(",")})
    OR (${alias}.state = 'completed' AND json_extract(${alias}.result_json, '$.exitCode') <> 0))`;

/** 結果ファイルを書き換えず、読み取り時に管理状態を付ける。 */
export function projectCommandRun(
  result: SessionCommandResult,
  row: { deleted: number; error_acknowledged: number; retry_of: string | null },
): SessionCommandResult {
  return {
    ...result,
    ...(row.deleted ? { deleted: true } : {}),
    ...(!row.deleted &&
    !row.error_acknowledged &&
    isSessionCommandFailure(result)
      ? { unconfirmedError: true }
      : {}),
    ...(row.retry_of ? { retryOf: row.retry_of } : {}),
  };
}

/** 予約履歴からの参照とコマンド一覧で、同じ実行行の確認状態を判定する。 */
export const commandRunUnconfirmedSql = (alias: string) =>
  `(${alias}.deleted = 0 AND ${alias}.error_acknowledged = 0 AND ${commandRunFailedSql(alias)})`;

/** 予約から発火したコマンドの確認状態の正本は、その executionId の行に置く。 */
export const scheduleRunUnconfirmedSql = `(
  (c.execution_id IS NOT NULL AND ${commandRunUnconfirmedSql("c")})
  OR (parent.deleted = 0 AND r.execution_id IS NULL AND r.error_acknowledged = 0
    AND (r.reason IS NOT NULL OR r.confirmed_state = 'failed')))`;

/** 古い試行から開始しても、新しい試行のエラーには触れない。 */
export function acknowledgeScheduleRunsThrough(
  db: DatabaseSync,
  scheduleId: string,
  occurrenceAt: string,
  attempt: number,
  onlyOccurrence = false,
): void {
  const scope = `schedule_id = ? AND (occurrence_at, attempt) <= (?, ?)
    ${onlyOccurrence ? "AND occurrence_at = ?" : ""}`;
  const args = onlyOccurrence
    ? [scheduleId, occurrenceAt, attempt, occurrenceAt]
    : [scheduleId, occurrenceAt, attempt];
  db.prepare(
    `UPDATE session_commands SET error_acknowledged = 1 WHERE execution_id IN (
      SELECT execution_id FROM session_schedule_runs_v9
      WHERE ${scope}
    ) AND ${commandRunFailedSql("session_commands")}`,
  ).run(...args);
  db.prepare(
    `UPDATE session_schedule_runs_v9 SET error_acknowledged = 1
      WHERE ${scope}
        AND execution_id IS NULL AND (reason IS NOT NULL OR confirmed_state = 'failed')`,
  ).run(...args);
}

/** 自動再試行は同じ発火回、手動の一回実行は同じ予約の先行試行にだけ効く。 */
export function acknowledgeBeforeScheduleRunStart(
  db: DatabaseSync,
  key: "receipt_id" | "execution_id",
  id: string,
): void {
  const prior = db
    .prepare(
      `SELECT p.schedule_id, p.occurrence_at, p.attempt, s.manual_request_id
      FROM session_schedule_runs_v9 s JOIN session_schedule_runs_v9 p ON p.schedule_id = s.schedule_id
      WHERE s.${key} = ? AND (p.occurrence_at, p.attempt) < (s.occurrence_at, s.attempt)
        AND (s.manual_request_id IS NOT NULL OR p.occurrence_at = s.occurrence_at)
      ORDER BY p.occurrence_at DESC, p.attempt DESC LIMIT 1`,
    )
    .get(id) as
    | {
        schedule_id: string;
        occurrence_at: string;
        attempt: number;
        manual_request_id: string | null;
      }
    | undefined;
  if (prior)
    acknowledgeScheduleRunsThrough(
      db,
      prior.schedule_id,
      prior.occurrence_at,
      prior.attempt,
      prior.manual_request_id === null,
    );
}
