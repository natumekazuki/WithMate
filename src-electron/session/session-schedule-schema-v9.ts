import type { DatabaseSync } from "node:sqlite";
import {
  SESSION_SCHEDULE_RETRY_DELAYS_MS,
  type SessionScheduleInput,
  type StoredSessionScheduleAction,
} from "../../src-shared/session/session-schedule.js";
import {
  isWithinSessionScheduleWindow,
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
    execution_id TEXT,
    confirmed_state TEXT CHECK(confirmed_state IS NULL OR confirmed_state IN ('completed','failed','canceled')),
    reason TEXT,
    retry_at TEXT,
    PRIMARY KEY (schedule_id, occurrence_at, attempt)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_session_schedule_runs_v9_retry
    ON session_schedule_runs_v9(retry_at) WHERE retry_at IS NOT NULL;
`;

/** 旧版の自動再試行は通常 Turn のみ。claim の turn_id ではなく、開始時に保存する入力の連番を根拠にする。 */
export function migrateStartedScheduleRetryAcknowledgements(
  db: DatabaseSync,
): void {
  db.exec(`UPDATE session_schedule_runs_v9 AS failed
    SET error_acknowledged = 1
    WHERE failed.execution_id IS NULL
      AND (failed.reason IS NOT NULL OR failed.confirmed_state = 'failed')
      AND EXISTS (
        SELECT 1 FROM session_schedule_runs_v9 retry
        JOIN session_turn_queue_v6 q ON q.id = retry.receipt_id
        WHERE retry.schedule_id = failed.schedule_id
          AND retry.occurrence_at = failed.occurrence_at
          AND retry.attempt > failed.attempt
          AND q.user_message_seq IS NOT NULL
      )`);
}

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

/** 実行設定の未指定項目を除き、キー順に依存しない比較用の文字列へそろえる。 */
function executionOptionsKey(
  options: SessionScheduleInput["executionOptions"] | null | undefined,
): string {
  return JSON.stringify(
    Object.entries(options ?? {})
      .filter(([, value]) => value !== undefined)
      .sort(([left], [right]) => left.localeCompare(right)),
  );
}

/** 拒否された試行の入力が、現在の定義が次回送る入力と同じか判定する。異なれば拒否理由は現行定義に当てはまらない。 */
export function isCurrentSessionScheduleInput(
  current: StoredSessionScheduleAction,
  userMessage: string | null,
  executionOptions: SessionScheduleInput["executionOptions"] | null | undefined,
): boolean {
  return (
    "userMessage" in current &&
    userMessage?.trim() === current.userMessage.trim() &&
    executionOptionsKey(executionOptions) ===
      executionOptionsKey(current.executionOptions)
  );
}

/**
 * 実行境界で確定した終端を、その受付を起動した試行へ記録する。
 * Turn 開始後の失敗だけを固定方針で再試行し、開始前の拒否は現行定義が同じ入力を送る場合だけ Cron を止める。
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
      `SELECT r.schedule_id, r.occurrence_at, r.attempt, r.manual_request_id, s.state, s.next_at, s.definition_json,
        json_extract(COALESCE(q.dispatched_json, q.captured_json), '$.request.userMessage') AS user_message,
        json_extract(q.accepted_json, '$.origin.requestedExecutionOptions') AS requested
      FROM session_schedule_runs_v9 r
      JOIN session_schedules_v9 s ON s.id = r.schedule_id
      LEFT JOIN session_turn_queue_v6 q ON q.id = r.receipt_id
      WHERE r.receipt_id = ? AND r.confirmed_state IS NULL`,
    )
    .get(receipt.id) as
    | {
        schedule_id: string;
        occurrence_at: string;
        attempt: number;
        manual_request_id: string | null;
        state: string;
        next_at: string | null;
        definition_json: string;
        user_message: string | null;
        requested: string | null;
      }
    | undefined;
  if (!run) return;
  const definition = JSON.parse(run.definition_json) as {
    trigger: SessionScheduleTrigger;
    startsAt?: string | null;
    endsAt?: string | null;
    input: StoredSessionScheduleAction;
  };
  const window = {
    startsAt: definition.startsAt ?? null,
    endsAt: definition.endsAt ?? null,
  };
  const delay =
    run.manual_request_id === null &&
    receipt.state === "failed" &&
    receipt.turnId !== null &&
    "userMessage" in definition.input &&
    run.state === "active" &&
    isWithinSessionScheduleWindow(run.occurrence_at, window)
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
  if (run.manual_request_id !== null) return;
  if (receipt.state === "failed" && receipt.turnId === null) {
    if (
      isCurrentSessionScheduleInput(
        definition.input,
        run.user_message,
        run.requested
          ? (JSON.parse(
              run.requested,
            ) as SessionScheduleInput["executionOptions"])
          : undefined,
      )
    ) {
      pauseSessionScheduleForInvalidInput(
        db,
        run.schedule_id,
        receipt.reason ??
          "The scheduled input was rejected before its Turn started.",
        now,
      );
      return;
    }
  }
  if (run.state === "active" && run.next_at !== null && run.next_at <= now) {
    const trigger = definition.trigger;
    if (trigger.kind === "cron") {
      const nextAt =
        nextSessionScheduleOccurrence(
          trigger,
          new Date(now),
          window,
        )?.toISOString() ?? null;
      db.prepare(
        "UPDATE session_schedules_v9 SET evaluated_through = ?, next_at = ? WHERE id = ?",
      ).run(now, nextAt, run.schedule_id);
    }
  }
}

/** Timer の評価より先に終端を保存しても、実行が重なった Cron 回を後追いしない。 */
export function skipOverlappedCommandOccurrences(
  db: DatabaseSync,
  executionId: string,
  now: string,
): void {
  const row = db
    .prepare(
      `SELECT s.id, s.definition_json FROM session_schedule_runs_v9 r
    JOIN session_schedules_v9 s ON s.id = r.schedule_id
    WHERE r.execution_id = ? AND r.manual_request_id IS NULL AND s.state = 'active' AND s.next_at <= ?`,
    )
    .get(executionId, now) as
    { id: string; definition_json: string } | undefined;
  if (!row) return;
  const { trigger, startsAt, endsAt } = JSON.parse(row.definition_json) as {
    trigger: SessionScheduleTrigger;
    startsAt: string | null;
    endsAt: string | null;
  };
  if (trigger.kind !== "cron") return;
  const next = nextSessionScheduleOccurrence(trigger, new Date(now), {
    startsAt,
    endsAt,
  });
  db.prepare(
    "UPDATE session_schedules_v9 SET evaluated_through = ?, next_at = ? WHERE id = ?",
  ).run(now, next?.toISOString() ?? null, row.id);
}
