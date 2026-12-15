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

/** Home の履歴には旧世代が残るが、未確認の対象は現行の Main と通常 Auxiliary の個体だけ。 */
const currentOwnerSql = (
  mainId: string,
  mainIncarnation: string,
  isMain: string,
  auxiliaryId: string,
  auxiliaryIncarnation: string,
) =>
  `EXISTS (
    SELECT 1 FROM sessions_v6 s WHERE s.id = ${mainId}
      AND s.incarnation_id = ${mainIncarnation}
      AND (${isMain} OR EXISTS (
        SELECT 1 FROM auxiliary_sessions a
        WHERE a.parent_session_id = s.id AND a.id = ${auxiliaryId}
          AND a.created_at = ${auxiliaryIncarnation}
      )))`;

/** コマンド実行の受付時に保存した宛先から、所属 Main と実行対象の個体を照合する。 */
export const commandRunCurrentOwnerSql = (alias: string) => {
  /** 操作対象の一部はコマンド結果の JSON に保存される。 */
  const target = (key: string) =>
    `json_extract(${alias}.result_json, '$.target.${key}')`;
  const kind = target("kind");
  const incarnation = target("incarnationId");
  return currentOwnerSql(
    `${alias}.main_id`,
    `CASE ${kind} WHEN 'main' THEN ${incarnation}
      WHEN 'auxiliary' THEN ${target("mainIncarnationId")} END`,
    `${kind} = 'main'`,
    target("sessionId"),
    incarnation,
  );
};

/** 結果ファイルを書き換えず、読み取り時に管理状態を付ける。 */
export function projectCommandRun(
  result: SessionCommandResult,
  row: {
    deleted: number;
    error_acknowledged: number;
    retry_of: string | null;
    current_owner?: number;
  },
): SessionCommandResult {
  return {
    ...result,
    ...(row.deleted ? { deleted: true } : {}),
    ...(!row.deleted &&
    !row.error_acknowledged &&
    row.current_owner !== 0 &&
    isSessionCommandFailure(result)
      ? { unconfirmedError: true }
      : {}),
    ...(row.retry_of ? { retryOf: row.retry_of } : {}),
  };
}

/** 予約履歴からの参照とコマンド一覧で、同じ実行行の確認状態を判定する。 */
export const commandRunUnconfirmedSql = (alias: string) =>
  `(${alias}.deleted = 0 AND ${alias}.error_acknowledged = 0
    AND ${commandRunFailedSql(alias)} AND ${commandRunCurrentOwnerSql(alias)})`;

/** 予約から発火したコマンドの確認状態の正本は、その executionId の行に置く。 */
export const scheduleRunUnconfirmedSql = `(
  parent.deleted = 0 AND ${currentOwnerSql(
    "parent.session_id",
    "parent.main_incarnation_id",
    "parent.auxiliary_session_id IS NULL",
    "parent.auxiliary_session_id",
    "parent.incarnation_id",
  )} AND (
    (c.execution_id IS NOT NULL AND ${commandRunUnconfirmedSql("c")})
    OR (r.execution_id IS NULL AND r.error_acknowledged = 0
      AND (r.reason IS NOT NULL OR r.confirmed_state = 'failed'))))`;

/** 手動試行の受付トランザクションで、実開始時に確認してよい既存の失敗だけを固定する。 */
export function snapshotScheduleErrors(
  db: DatabaseSync,
  scheduleId: string,
  occurrenceAt: string,
  attempt: number,
): string {
  const row = db
    .prepare(
      `SELECT json_group_array(json_array(r.occurrence_at, r.attempt)) AS attempts
      FROM session_schedule_runs_v9 r JOIN session_schedules_v9 parent ON parent.id = r.schedule_id
      LEFT JOIN session_commands c ON c.execution_id = r.execution_id
      WHERE r.schedule_id = ? AND (r.occurrence_at, r.attempt) < (?, ?)
        AND ${scheduleRunUnconfirmedSql}`,
    )
    .get(scheduleId, occurrenceAt, attempt) as { attempts: string };
  return row.attempts;
}

/** 古い試行から開始しても、新しい試行のエラーには触れない。 */
export function acknowledgeScheduleRunsThrough(
  db: DatabaseSync,
  scheduleId: string,
  occurrenceAt: string,
  attempt: number,
  onlyOccurrence = false,
): void {
  const scope = `r.schedule_id = ? AND (r.occurrence_at, r.attempt) <= (?, ?)
    ${onlyOccurrence ? "AND r.occurrence_at = ?" : ""}`;
  const args = onlyOccurrence
    ? [scheduleId, occurrenceAt, attempt, occurrenceAt]
    : [scheduleId, occurrenceAt, attempt];
  acknowledgeScheduleRuns(db, scope, args);
}

/** 予約試行の種類に応じた正本だけを書き換え、失敗した試行そのものは保持する。 */
function acknowledgeScheduleRuns(
  db: DatabaseSync,
  scope: string,
  args: (string | number)[],
): void {
  db.prepare(
    `UPDATE session_commands SET error_acknowledged = 1 WHERE execution_id IN (
      SELECT execution_id FROM session_schedule_runs_v9 r
      WHERE ${scope}
    ) AND ${commandRunFailedSql("session_commands")}`,
  ).run(...args);
  db.prepare(
    `UPDATE session_schedule_runs_v9 AS r SET error_acknowledged = 1
      WHERE ${scope}
        AND execution_id IS NULL AND (reason IS NOT NULL OR confirmed_state = 'failed')`,
  ).run(...args);
}

/** 自動再試行は同じ発火回、手動の一回実行は受付時に固定した失敗にだけ効く。 */
export function acknowledgeBeforeScheduleRunStart(
  db: DatabaseSync,
  key: "receipt_id" | "execution_id",
  id: string,
): void {
  const run = db
    .prepare(
      `SELECT schedule_id, occurrence_at, attempt, manual_request_id, manual_error_attempts_json
      FROM session_schedule_runs_v9 WHERE ${key} = ?`,
    )
    .get(id) as
    | {
        schedule_id: string;
        occurrence_at: string;
        attempt: number;
        manual_request_id: string | null;
        manual_error_attempts_json: string | null;
      }
    | undefined;
  if (!run) return;
  if (run.manual_request_id !== null) {
    if (run.manual_error_attempts_json !== null)
      acknowledgeScheduleRuns(
        db,
        `r.schedule_id = ? AND (r.occurrence_at, r.attempt) IN (
          SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)
        )`,
        [run.schedule_id, run.manual_error_attempts_json],
      );
    return;
  }
  if (run.attempt === 1) return;
  acknowledgeScheduleRunsThrough(
    db,
    run.schedule_id,
    run.occurrence_at,
    run.attempt - 1,
    true,
  );
}
