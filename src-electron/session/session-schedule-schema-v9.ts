import type { DatabaseSync } from "node:sqlite";
import { SESSION_SCHEDULE_RETRY_DELAYS_MS } from "../../src-shared/session/session-schedule.js";
import {
  nextSessionScheduleOccurrence,
  type SessionScheduleTrigger,
} from "../../src-shared/session/session-schedule-trigger.js";

/**
 * 予約定義と、発火した一回分の各試行。試行は通常キューの受付を指し、実行状態は受付を正本とする。
 * confirmed_state は実行境界の終端保存と同じトランザクションでだけ書き、再起動回復で合成された終端と区別する。
 */
export const CREATE_SESSION_SCHEDULE_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS session_schedules_v9 (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions_v6(id) ON DELETE CASCADE,
    auxiliary_session_id TEXT REFERENCES auxiliary_sessions(id) ON DELETE CASCADE,
    incarnation_id TEXT NOT NULL CHECK(incarnation_id <> ''),
    main_incarnation_id TEXT NOT NULL CHECK(main_incarnation_id <> ''),
    state TEXT NOT NULL CHECK(state IN ('active','paused','canceled')),
    revision INTEGER NOT NULL CHECK(revision >= 1),
    evaluated_through TEXT NOT NULL,
    next_at TEXT,
    pending_occurrence_at TEXT,
    definition_json TEXT NOT NULL CHECK(json_valid(definition_json)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_session_schedules_v9_due
    ON session_schedules_v9(state, next_at);
  CREATE INDEX IF NOT EXISTS idx_session_schedules_v9_owner
    ON session_schedules_v9(session_id, auxiliary_session_id, incarnation_id, main_incarnation_id);
  CREATE TABLE IF NOT EXISTS session_schedule_runs_v9 (
    schedule_id TEXT NOT NULL REFERENCES session_schedules_v9(id) ON DELETE CASCADE,
    occurrence_at TEXT NOT NULL,
    attempt INTEGER NOT NULL CHECK(attempt >= 1),
    fired_at TEXT NOT NULL,
    receipt_id TEXT UNIQUE,
    confirmed_state TEXT CHECK(confirmed_state IS NULL OR confirmed_state IN ('completed','failed','canceled')),
    reason TEXT,
    retry_at TEXT,
    PRIMARY KEY (schedule_id, occurrence_at, attempt)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_session_schedule_runs_v9_retry
    ON session_schedule_runs_v9(retry_at) WHERE retry_at IS NOT NULL;
`;

/** 定義JSONの中で、無効な入力・設定を理由に WithMate が止めたことを示す説明を設定する。 */
export function pauseSessionScheduleForInvalidInput(
  db: DatabaseSync,
  scheduleId: string,
  reason: string,
  now: string,
): void {
  db.prepare(
    `UPDATE session_schedules_v9 SET state = 'paused', next_at = NULL, pending_occurrence_at = NULL, revision = revision + 1, updated_at = ?,
      definition_json = json_set(definition_json, '$.pauseReason', ?)
    WHERE id = ? AND state = 'active' AND json_extract(definition_json, '$.trigger.kind') = 'cron'`,
  ).run(now, reason, scheduleId);
}

/**
 * 実行境界で確定した終端を、その受付を起動した試行へ記録する。
 * Turn 開始後の失敗だけを固定方針で再試行し、開始前の拒否は同じ入力を繰り返さないよう Cron を止める。
 * 稼働中に前回分が終わる前に通り過ぎた Cron 回はここで評価済みに進め、完了直後の後追いを防ぐ。
 */
export function recordSessionScheduleSettlement(
  db: DatabaseSync,
  receipt: {
    id: string;
    state: string;
    turnId: string | null;
    reason: string | null;
  },
  now: string,
): void {
  if (
    receipt.state !== "completed" &&
    receipt.state !== "failed" &&
    receipt.state !== "canceled"
  )
    return;
  const run = db
    .prepare(
      `SELECT r.schedule_id, r.attempt, s.state, s.next_at, s.definition_json
      FROM session_schedule_runs_v9 r
      JOIN session_schedules_v9 s ON s.id = r.schedule_id
      WHERE r.receipt_id = ? AND r.confirmed_state IS NULL`,
    )
    .get(receipt.id) as
    | {
        schedule_id: string;
        attempt: number;
        state: string;
        next_at: string | null;
        definition_json: string;
      }
    | undefined;
  if (!run) return;
  const delay =
    receipt.state === "failed" &&
    receipt.turnId !== null &&
    run.state === "active"
      ? SESSION_SCHEDULE_RETRY_DELAYS_MS[run.attempt - 1]
      : undefined;
  db.prepare(
    "UPDATE session_schedule_runs_v9 SET confirmed_state = ?, retry_at = ? WHERE receipt_id = ?",
  ).run(
    receipt.state,
    delay === undefined
      ? null
      : new Date(Date.parse(now) + delay).toISOString(),
    receipt.id,
  );
  if (receipt.state === "failed" && receipt.turnId === null) {
    pauseSessionScheduleForInvalidInput(
      db,
      run.schedule_id,
      receipt.reason ??
        "The scheduled input was rejected before its Turn started.",
      now,
    );
    return;
  }
  if (run.state === "active" && run.next_at !== null && run.next_at <= now) {
    const trigger = (
      JSON.parse(run.definition_json) as { trigger: SessionScheduleTrigger }
    ).trigger;
    if (trigger.kind === "cron") {
      const nextAt =
        nextSessionScheduleOccurrence(trigger, new Date(now))?.toISOString() ??
        null;
      db.prepare(
        "UPDATE session_schedules_v9 SET evaluated_through = ?, next_at = ?, pending_occurrence_at = NULL WHERE id = ?",
      ).run(now, nextAt, run.schedule_id);
    }
  }
}
