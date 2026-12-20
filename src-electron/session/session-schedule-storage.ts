import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type {
  SessionCommandResult,
  SessionCommandSource,
  StoredSessionCommandInput,
} from "../../src-shared/session/session-command.js";
import {
  sessionScheduleRequestSchemas,
  type SessionSchedule,
  type SessionScheduleActor,
  type SessionScheduleInput,
  type SessionSchedulePage,
  type SessionScheduleRequest,
  type SessionScheduleRun,
  type SessionScheduleRunPage,
  type SessionScheduleRunStatus,
  type SessionScheduleState,
  type StoredSessionScheduleAction,
} from "../../src-shared/session/session-schedule.js";
import {
  intersectSessionScheduleWindows,
  isValidSessionScheduleWindow,
  isWithinSessionScheduleWindow,
  latestDueSessionScheduleOccurrence,
  nextSessionScheduleOccurrence,
  SESSION_SCHEDULE_WINDOW_ORDER_ERROR,
  type SessionScheduleTrigger,
  type SessionScheduleWindow,
} from "../../src-shared/session/session-schedule-trigger.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import type {
  SessionTurnQueueCapturedInput,
  SessionTurnQueueReceipt,
  SessionTurnQueueState,
} from "../../src-shared/session/session-turn-queue.js";
import { assertRuntimeTurnAdmission } from "../platform/agent-runtime/runtime-turn-admission.js";
import { openAppDatabase } from "../storage/sqlite-connection.js";
import { ensureV6Schema } from "../storage/database-schema-v6.js";
import {
  assertNormalSessionTarget,
  ownsSavedSessionTurn,
} from "./normal-session-target-storage.js";
import {
  isCurrentSessionScheduleInput,
  pauseSessionScheduleForInvalidInput,
} from "./session-schedule-schema-v9.js";
import {
  SessionScheduleNotFoundError,
  SessionScheduleRejectedError,
} from "./session-schedule-errors.js";
import { SessionTurnQueueStorageV6 } from "./session-turn-queue-storage-v6.js";
import {
  assertSessionCommandCwd,
  SessionCommandStorage,
  type SessionCommandRecipient,
} from "./session-command-storage.js";
import { SessionCommandRejectedError } from "./session-command-errors.js";
import { LEGACY_SESSION_COMMAND_CHECK_IN_MINUTES } from "../../src-shared/session/session-command.js";
import {
  acknowledgeScheduleRunsThrough,
  commandRunCurrentOwnerSql,
  projectCommandRun,
  scheduleRunUnconfirmedSql,
  snapshotScheduleErrors,
} from "./session-run-error-state.js";

/** 保存行の定義JSON。対象・条件・有効期間・入力・登録主体と、WithMate が止めた理由を持つ。 */
type Definition = {
  target: SessionTarget;
  trigger: SessionScheduleTrigger;
  startsAt: string | null;
  endsAt: string | null;
  input: StoredSessionScheduleAction;
  commandSource?: SessionCommandSource | null;
  registrar: SessionScheduleActor;
  pauseReason: string | null;
};
/** 予約定義の保存行。 */
type ScheduleRow = {
  id: string;
  state: SessionScheduleState;
  revision: number;
  evaluated_through: string;
  next_at: string | null;
  pending_occurrence_at: string | null;
  definition_json: string;
  created_at: string;
  updated_at: string;
  deleted: number;
};
/** 試行の保存行に、指している受付の状態を加えたもの。 */
type RunRow = {
  schedule_id: string;
  occurrence_at: string;
  attempt: number;
  fired_at: string;
  receipt_id: string | null;
  confirmed_state: string | null;
  reason: string | null;
  retry_at: string | null;
  receipt_state: SessionTurnQueueState | null;
  receipt_turn_id: string | null;
  receipt_reason: string | null;
  execution_id: string | null;
  command_result_json: string | null;
  command_deleted: number | null;
  command_acknowledged: number | null;
  command_retry_of: string | null;
  command_current_owner: number | null;
  unconfirmed_error: number;
};

/** Main が受付前検証へ回す、期限が来た一回分の試行。 */
type ScheduleDue = {
  scheduleId: string;
  revision: number;
  target: SessionTarget;
  occurrenceAt: string;
  attempt: number;
  previousReceiptId?: string;
  manual?: { actor: SessionScheduleActor; requestId: string };
};

/** 通常 Turn だけが送信前検証と再試行を使う。 */
export type SessionScheduleDueTurn = ScheduleDue & {
  userMessage: string;
  attachments?: SessionTurnQueueCapturedInput["attachments"];
  executionOptions?: SessionScheduleInput["executionOptions"];
  command?: never;
};

/** 一回の発火は普通の Turn か専用コマンドのどちらか。 */
export type SessionScheduleDueRun =
  | SessionScheduleDueTurn
  | (ScheduleDue & { command: StoredSessionCommandInput });

/** 期限評価で見つかった発火候補と、前回分未完了のため今回スキップして次回へ進めた予約。 */
export type SessionScheduleDueBatch = {
  due: SessionScheduleDueRun[];
  skipped: Array<{ scheduleId: string; target: SessionTarget }>;
};

/** 発火の保存結果。stale は期限判定後に定義や状態が変わり、この試行を作らなかったことを表す。 */
export type SessionScheduleFireResult =
  | { outcome: "accepted"; receipt: SessionTurnQueueReceipt }
  | { outcome: "command"; executionId: string }
  | { outcome: "rejected"; reason: string }
  | { outcome: "skipped" | "stale" };

const runColumns = `r.*, q.state AS receipt_state, q.turn_id AS receipt_turn_id, q.reason AS receipt_reason,
    c.result_json AS command_result_json, c.deleted AS command_deleted,
    c.error_acknowledged AS command_acknowledged, c.retry_of AS command_retry_of,
    ${commandRunCurrentOwnerSql("c")} AS command_current_owner,
    ${scheduleRunUnconfirmedSql} AS unconfirmed_error
  FROM session_schedule_runs_v9 r LEFT JOIN session_turn_queue_v6 q ON q.id = r.receipt_id
  JOIN session_schedules_v9 parent ON parent.id = r.schedule_id
  LEFT JOIN session_commands c ON c.execution_id = r.execution_id`;
// 前回分が受付待ち・実行中・再試行待ち・結果照合待ちなら、重なった回を積み増さない。
const unfinishedRunSql = `SELECT 1 FROM session_schedule_runs_v9 r
  LEFT JOIN session_turn_queue_v6 q ON q.id = r.receipt_id
  LEFT JOIN session_commands c ON c.execution_id = r.execution_id
  WHERE r.schedule_id = ? AND r.manual_request_id IS NULL
    AND (r.retry_at IS NOT NULL OR q.state IN ('queued','starting','running','interrupted')
    OR c.state IN ('waiting','running','stopping'))
  LIMIT 1`;

/** 共有 schema で正規化済みのトリガーが同じ種別・同じ値かを判定する。 */
function isSameTrigger(
  left: SessionScheduleTrigger,
  right: SessionScheduleTrigger,
): boolean {
  if (left.kind !== right.kind) return false;
  return left.kind === "once" && right.kind === "once"
    ? left.at === right.at
    : left.kind === "cron" &&
        right.kind === "cron" &&
        left.expression === right.expression;
}

/** 保存操作の入力を検証し、不正な入力は未変更の拒否として返す。 */
function parseRequest<K extends keyof typeof sessionScheduleRequestSchemas>(
  operation: K,
  input: unknown,
): SessionScheduleRequest<K> {
  const parsed = sessionScheduleRequestSchemas[operation].safeParse(input);
  if (!parsed.success)
    throw new SessionScheduleRejectedError(
      parsed.error.issues.map((issue) => issue.message).join(" "),
    );
  return parsed.data as SessionScheduleRequest<K>;
}

/** 保存済みの受付状態から、試行の表示状態を導く。 */
function runStatus(row: RunRow): SessionScheduleRunStatus {
  switch (row.receipt_state) {
    case null:
      return "rejected";
    case "queued":
      return "queued";
    case "starting":
    case "running":
      return "running";
    case "interrupted":
      return "unknown";
    case "completed":
    case "canceled":
      return row.receipt_state;
    case "failed":
      if (row.confirmed_state !== "failed") return "interrupted";
      return row.receipt_turn_id === null ? "rejected" : "failed";
  }
}

/** 予約定義と試行を保存し、発火した回を通常キューの受付と同じトランザクションで結ぶ。 */
export class SessionScheduleStorage {
  private readonly db: DatabaseSync;
  private readonly queue: SessionTurnQueueStorageV6;

  /** 予約テーブルを含むスキーマを準備し、受付と同じ接続を使う。 */
  constructor(
    dbPath: string,
    private readonly userDataPath?: string,
  ) {
    this.db = openAppDatabase(dbPath);
    ensureV6Schema(this.db);
    this.queue = new SessionTurnQueueStorageV6(this.db);
  }

  /** 予約と受付の保存に使っていた接続を閉じる。 */
  close(): void {
    this.db.close();
  }

  /** 予約を登録する。同じ ID の再送は同じ内容の場合だけ保存済みの予約を返す。 */
  create(
    actor: SessionScheduleActor,
    input: SessionScheduleRequest<"create">,
    now: string,
  ): SessionSchedule {
    const request = parseRequest("create", input);
    return this.mutate(actor, () => {
      this.assertActorTarget(actor, request.target);
      const startsAt = request.startsAt ?? null;
      const endsAt = request.endsAt ?? null;
      const window: SessionScheduleWindow = { startsAt, endsAt };
      if (!isValidSessionScheduleWindow(window))
        throw new SessionScheduleRejectedError(
          SESSION_SCHEDULE_WINDOW_ORDER_ERROR,
        );
      const definition: Definition = {
        target: request.target,
        trigger: request.trigger,
        startsAt,
        endsAt,
        input: request.input,
        ...("command" in request.input && {
          commandSource: this.commandSource(
            actor,
            request.target,
            request.input,
          ),
        }),
        registrar: actor,
        pauseReason: null,
      };
      const existing = this.row(request.id);
      if (existing) {
        // 他の個体の予約と自分の別内容の再送を同じ拒否にし、保存済みの定義や所有者を示さない。
        const saved = this.definition(existing);
        if (
          JSON.stringify({ ...saved, pauseReason: null }) !==
          JSON.stringify(definition)
        )
          throw new SessionScheduleRejectedError(
            "The schedule ID cannot be used for this request.",
          );
        return this.project(existing);
      }
      this.assertCurrentTarget(request.target);
      if (
        request.trigger.kind === "once" &&
        Date.parse(request.trigger.at) <= Date.parse(now)
      )
        throw new SessionScheduleRejectedError(
          "A one-time schedule must be in the future.",
        );
      const { target } = request;
      this.db
        .prepare(
          `INSERT INTO session_schedules_v9
          (id, session_id, auxiliary_session_id, incarnation_id, main_incarnation_id, state, revision, evaluated_through, next_at, definition_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'active', 1, ?, ?, ?, ?, ?)`,
        )
        .run(
          request.id,
          ...this.targetColumns(target),
          now,
          this.next(request.trigger, now, window),
          JSON.stringify(definition),
          now,
          now,
        );
      return this.project(this.required(request.id));
    });
  }

  /** 条件または入力を今後の分へ適用する。受付済みの回と実行中の Turn は変更しない。 */
  update(
    actor: SessionScheduleActor,
    input: SessionScheduleRequest<"update">,
    now: string,
  ): SessionSchedule {
    const request = parseRequest("update", input);
    return this.change(actor, request, now, (row, definition) => {
      if (row.state === "canceled")
        throw new SessionScheduleRejectedError(
          "A canceled schedule cannot be updated.",
        );
      const trigger = request.trigger ?? definition.trigger;
      const triggerChanged = !isSameTrigger(trigger, definition.trigger);
      const startsAt =
        request.startsAt !== undefined ? request.startsAt : definition.startsAt;
      const endsAt =
        request.endsAt !== undefined ? request.endsAt : definition.endsAt;
      const nextWindow: SessionScheduleWindow = { startsAt, endsAt };
      if (!isValidSessionScheduleWindow(nextWindow))
        throw new SessionScheduleRejectedError(
          SESSION_SCHEDULE_WINDOW_ORDER_ERROR,
        );
      const windowChanged =
        startsAt !== definition.startsAt || endsAt !== definition.endsAt;
      const input = request.input ?? definition.input;
      const inputChanged = !isDeepStrictEqual(input, definition.input);
      if (inputChanged && "command" in input) this.clearRetries(row.id);
      if (
        trigger.kind === "once" &&
        triggerChanged &&
        Date.parse(trigger.at) <= Date.parse(now)
      )
        throw new SessionScheduleRejectedError(
          "A one-time schedule must be in the future.",
        );
      if (trigger.kind === "once" && row.state === "paused")
        throw new SessionScheduleRejectedError(
          "A one-time schedule cannot remain paused.",
        );

      if (windowChanged) {
        this.clearRetriesOutsideWindow(row.id, nextWindow);
      }

      let evaluatedThrough = row.evaluated_through;
      let nextAt = row.next_at;
      let pendingOccurrenceAt = row.pending_occurrence_at;
      if (triggerChanged) {
        evaluatedThrough = now;
        nextAt =
          row.state === "active" ? this.next(trigger, now, nextWindow) : null;
        pendingOccurrenceAt = null;
      } else if (windowChanged) {
        if (row.state === "active") {
          // 既に選択済みの保留回は新期間内ならそのまま保持し、未選択かつ前回未完了なしのときだけ
          // 新旧期間の共通範囲で最新の到来回を求める（旧期間外の過去回は生み直さない）。
          if (row.pending_occurrence_at !== null) {
            pendingOccurrenceAt = isWithinSessionScheduleWindow(
              row.pending_occurrence_at,
              nextWindow,
            )
              ? row.pending_occurrence_at
              : null;
          } else if (!this.blocksNewOccurrence(row.id, trigger, input)) {
            const commonWindow = intersectSessionScheduleWindows(
              this.windowOf(definition),
              nextWindow,
            );
            pendingOccurrenceAt =
              latestDueSessionScheduleOccurrence(
                definition.trigger,
                new Date(row.evaluated_through),
                new Date(now),
                commonWindow,
              )?.toISOString() ?? null;
          } else {
            pendingOccurrenceAt = null;
          }
          nextAt = this.next(trigger, now, nextWindow);
        } else {
          pendingOccurrenceAt = null;
          nextAt = null;
        }
        evaluatedThrough = now;
      }

      return {
        state: row.state,
        definition: {
          ...definition,
          trigger,
          startsAt,
          endsAt,
          input,
          commandSource:
            "command" in input
              ? inputChanged
                ? this.commandSource(actor, definition.target, input)
                : (definition.commandSource ?? null)
              : undefined,
        },
        evaluatedThrough,
        nextAt,
        pendingOccurrenceAt,
      };
    });
  }

  /** Cron の今後の発火と、まだ受け付けていない自動再試行を止める。 */
  pause(
    actor: SessionScheduleActor,
    input: SessionScheduleRequest<"pause">,
    now: string,
  ): SessionSchedule {
    const request = parseRequest("pause", input);
    return this.change(actor, request, now, (row, definition) => {
      if (definition.trigger.kind !== "cron")
        throw new SessionScheduleRejectedError(
          "Only a Cron schedule can be paused.",
        );
      if (row.state !== "active")
        throw new SessionScheduleRejectedError(
          "Only an active schedule can be paused.",
        );
      this.clearRetries(row.id);
      return {
        state: "paused",
        definition: { ...definition, pauseReason: null },
        evaluatedThrough: row.evaluated_through,
        nextAt: null,
        pendingOccurrenceAt: null,
      };
    });
  }

  /** 一時停止中の分は回収せず、再開時点より後の回から実行する。 */
  resume(
    actor: SessionScheduleActor,
    input: SessionScheduleRequest<"resume">,
    now: string,
  ): SessionSchedule {
    const request = parseRequest("resume", input);
    return this.change(actor, request, now, (row, definition) => {
      if (row.state !== "paused")
        throw new SessionScheduleRejectedError(
          "Only a paused schedule can be resumed.",
        );
      return {
        state: "active",
        definition: { ...definition, pauseReason: null },
        evaluatedThrough: now,
        nextAt: this.next(definition.trigger, now, this.windowOf(definition)),
        pendingOccurrenceAt: null,
      };
    });
  }

  /** 今後の発火とまだ受け付けていない自動再試行を止める。受付済みの回は通常の操作で扱う。 */
  cancel(
    actor: SessionScheduleActor,
    input: SessionScheduleRequest<"cancel">,
    now: string,
  ): SessionSchedule {
    const request = parseRequest("cancel", input);
    return this.change(actor, request, now, (row, definition) => {
      if (row.state === "canceled")
        throw new SessionScheduleRejectedError(
          "The schedule is already canceled.",
        );
      this.clearRetries(row.id);
      return {
        state: "canceled",
        definition,
        evaluatedThrough: row.evaluated_through,
        nextAt: null,
        pendingOccurrenceAt: null,
      };
    });
  }

  /** 予約を一件読む。Agent は自分の個体の予約だけを読める。 */
  get(
    actor: SessionScheduleActor,
    input: SessionScheduleRequest<"get">,
  ): SessionSchedule {
    const request = parseRequest("get", input);
    return this.transaction(() => {
      this.assertActor(actor);
      const row = this.ownSchedule(actor, request.id);
      return this.project(row);
    });
  }

  /** 画面・クライアントが見ていた試行に固定して、新しいエラーを誤って消さない。 */
  acknowledge(
    actor: SessionScheduleActor,
    request: SessionScheduleRequest<"acknowledge">,
  ): SessionSchedule {
    return this.mutate(actor, () => {
      const row = this.ownSchedule(actor, request.id);
      this.assertCurrentTarget(this.definition(row).target);
      const run = this.db
        .prepare(
          `SELECT ${runColumns} WHERE r.schedule_id = ? AND r.occurrence_at = ? AND r.attempt = ?`,
        )
        .get(row.id, request.occurrenceAt, request.attempt) as
        RunRow | undefined;
      if (!run)
        throw new SessionScheduleRejectedError(
          "The schedule attempt was not found.",
        );
      // コマンド履歴と同じ実行を確認する場合は、その executionId 以外を巻き込まない。
      if (run.execution_id && run.unconfirmed_error) {
        this.db
          .prepare(
            "UPDATE session_commands SET error_acknowledged = 1 WHERE execution_id = ?",
          )
          .run(run.execution_id);
      } else if (!run.execution_id && run.unconfirmed_error) {
        this.db
          .prepare(
            `UPDATE session_schedule_runs_v9 SET error_acknowledged = 1
          WHERE schedule_id = ? AND occurrence_at = ? AND attempt = ?`,
          )
          .run(row.id, request.occurrenceAt, request.attempt);
      }
      return this.project(row);
    });
  }

  /** 将来分だけ停止し、既存の受付・履歴への参照を維持する。 */
  delete(
    actor: SessionScheduleActor,
    request: SessionScheduleRequest<"delete">,
    now: string,
  ): SessionSchedule {
    return this.mutate(actor, () => {
      const row = this.ownSchedule(actor, request.id);
      if (row.deleted) return this.project(row);
      this.assertCurrentTarget(this.definition(row).target);
      if (
        request.expectedRevision !== undefined &&
        request.expectedRevision !== row.revision
      )
        throw new SessionScheduleRejectedError("Schedule revision conflict.");
      this.clearRetries(row.id);
      const latest = this.db
        .prepare(
          `SELECT occurrence_at, attempt FROM session_schedule_runs_v9
        WHERE schedule_id = ? ORDER BY occurrence_at DESC, attempt DESC LIMIT 1`,
        )
        .get(row.id) as { occurrence_at: string; attempt: number } | undefined;
      if (latest)
        acknowledgeScheduleRunsThrough(
          this.db,
          row.id,
          latest.occurrence_at,
          latest.attempt,
        );
      this.db
        .prepare(
          `UPDATE session_schedules_v9 SET deleted = 1, state = 'canceled',
        revision = revision + 1, next_at = NULL, pending_occurrence_at = NULL, updated_at = ? WHERE id = ?`,
        )
        .run(now, row.id);
      return this.project(this.required(row.id));
    });
  }

  /** 再送時は定義の最新状態で再発火せず、同じ要求で保存済みの試行を返す。 */
  findManualRun(
    actor: SessionScheduleActor,
    request: SessionScheduleRequest<"retry">,
  ): SessionScheduleRun | null {
    this.assertActor(actor);
    this.ownSchedule(actor, request.id);
    const run = this.db
      .prepare(
        `SELECT ${runColumns} WHERE r.schedule_id = ? AND r.manual_request_id = ?`,
      )
      .get(request.id, request.requestId) as RunRow | undefined;
    return run ? this.projectRun(run) : null;
  }

  /** 手動の一回実行にも受付前検証を通すため、保存済みの版と入力を採取する。 */
  manualRun(
    actor: SessionScheduleActor,
    request: SessionScheduleRequest<"retry">,
    now: string,
  ): SessionScheduleDueRun {
    this.assertActor(actor);
    const row = this.ownSchedule(actor, request.id);
    if (row.deleted)
      throw new SessionScheduleRejectedError(
        "A deleted schedule cannot be retried.",
      );
    if (
      request.expectedRevision !== undefined &&
      request.expectedRevision !== row.revision
    )
      throw new SessionScheduleRejectedError("Schedule revision conflict.");
    const definition = this.definition(row);
    this.assertCurrentTarget(definition.target);
    const common = {
      scheduleId: row.id,
      revision: row.revision,
      target: definition.target,
      occurrenceAt: now,
      attempt: 1,
      manual: { actor, requestId: request.requestId },
    };
    return "command" in definition.input
      ? { ...common, command: definition.input }
      : { ...common, ...definition.input };
  }

  /** 予約を次回予定順に並べる。Agent は自分の個体だけ、GUI は対象を省略すると全体を読む。 */
  list(
    actor: SessionScheduleActor,
    input: SessionScheduleRequest<"list">,
  ): SessionSchedulePage {
    const request = parseRequest("list", input);
    return this.transaction(() => {
      this.assertActor(actor);
      if (request.target) this.assertActorTarget(actor, request.target);
      const target =
        actor.kind === "user" ? request.target : this.actorTarget(actor);
      const clauses = [request.deletedOnly ? "s.deleted = 1" : "s.deleted = 0"];
      if (request.unconfirmedOnly)
        clauses.push(
          `EXISTS (SELECT ${runColumns} WHERE r.schedule_id = s.id AND ${scheduleRunUnconfirmedSql})`,
        );
      const args: Array<string | null> = [];
      if (target) {
        clauses.push(
          "session_id = ? AND auxiliary_session_id IS ? AND incarnation_id = ? AND main_incarnation_id = ?",
        );
        args.push(...this.targetColumns(target));
      }
      if (request.state) {
        clauses.push("state = ?");
        args.push(request.state);
      }
      const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
      const offset = request.offset ?? 0;
      const limit = request.limit ?? 50;
      const total = (
        this.db
          .prepare(`SELECT count(*) AS n FROM session_schedules_v9 s ${where}`)
          .get(...args) as { n: number }
      ).n;
      const rows = this.db
        .prepare(
          `SELECT s.* FROM session_schedules_v9 s ${where}
          ORDER BY
            CASE
              WHEN s.state = 'active' THEN COALESCE(
                (SELECT MIN(r.retry_at) FROM session_schedule_runs_v9 r
                 WHERE r.schedule_id = s.id AND r.retry_at IS NOT NULL),
                s.pending_occurrence_at,
                s.next_at
              )
              ELSE NULL
            END IS NULL,
            CASE
              WHEN s.state = 'active' THEN COALESCE(
                (SELECT MIN(r.retry_at) FROM session_schedule_runs_v9 r
                 WHERE r.schedule_id = s.id AND r.retry_at IS NOT NULL),
                s.pending_occurrence_at,
                s.next_at
              )
              ELSE NULL
            END,
            s.created_at,
            s.id
          LIMIT ? OFFSET ?`,
        )
        .all(...args, limit, offset) as ScheduleRow[];
      return {
        items: rows.map((row) => this.project(row)),
        total,
        nextOffset: offset + rows.length < total ? offset + rows.length : null,
      };
    });
  }

  /** 予約の試行を新しい順に返す。 */
  listRuns(
    actor: SessionScheduleActor,
    input: SessionScheduleRequest<"list_runs">,
  ): SessionScheduleRunPage {
    const request = parseRequest("list_runs", input);
    return this.transaction(() => {
      this.assertActor(actor);
      const row = this.ownSchedule(actor, request.id);
      const offset = request.offset ?? 0;
      const limit = request.limit ?? 50;
      const total = (
        this.db
          .prepare(
            "SELECT count(*) AS n FROM session_schedule_runs_v9 WHERE schedule_id = ?",
          )
          .get(request.id) as { n: number }
      ).n;
      const runs = this.db
        .prepare(
          `SELECT ${runColumns} WHERE r.schedule_id = ?
          ORDER BY r.occurrence_at DESC, r.attempt DESC LIMIT ? OFFSET ?`,
        )
        .all(request.id, limit, offset) as RunRow[];
      return {
        items: runs.map((run) => this.projectRun(run)),
        total,
        nextOffset: offset + runs.length < total ? offset + runs.length : null,
      };
    });
  }

  /** 次に予約を評価すべき時刻。after を指定した場合は、その時刻より後の発火予定と再試行予定の早い方を返す。 */
  nextWakeAt(after?: string): string | null {
    const boundary = after ?? null;
    const row = this.db
      .prepare(
        `SELECT min(at) AS at FROM (
          SELECT next_at AS at FROM session_schedules_v9
          WHERE state = 'active' AND next_at IS NOT NULL AND (? IS NULL OR next_at > ?)
          UNION ALL
          SELECT r.retry_at FROM session_schedule_runs_v9 r JOIN session_schedules_v9 s ON s.id = r.schedule_id
          WHERE r.retry_at IS NOT NULL AND s.state = 'active' AND (? IS NULL OR r.retry_at > ?))`,
      )
      .get(boundary, boundary, boundary, boundary) as { at: string | null };
    return row.at;
  }

  /** 起動・復帰時に、アプリ停止や休止中に未評価だった Cron の最新1回を保存し、前回分確定後に1回だけ回収できるようにする。 */
  captureMissed(now: string): void {
    this.transaction(() => {
      this.captureMissedInTransaction(now);
    });
  }

  /** 期限が来た回と再試行を返す。未受付のまま残っている回は同じ時刻を保ち、未選択なら最新の1回を選んで固定する。 */
  listDue(now: string, recover = false): SessionScheduleDueBatch {
    return this.transaction(() => {
      if (recover) this.captureMissedInTransaction(now);
      const due: SessionScheduleDueRun[] = [];
      const skipped: SessionScheduleDueBatch["skipped"] = [];
      const schedules = this.db
        .prepare(
          `SELECT * FROM session_schedules_v9
          WHERE state = 'active' AND (pending_occurrence_at IS NOT NULL OR (next_at IS NOT NULL AND next_at <= ?))
          ORDER BY COALESCE(pending_occurrence_at, next_at), id`,
        )
        .all(now) as ScheduleRow[];
      for (const row of schedules) {
        const definition = this.definition(row);
        if (
          this.blocksNewOccurrence(row.id, definition.trigger, definition.input)
        ) {
          if (row.next_at !== null && row.next_at <= now) {
            const overlapped = this.latestDue(row, definition, now);
            this.db
              .prepare(
                "UPDATE session_schedules_v9 SET evaluated_through = ?, next_at = ? WHERE id = ?",
              )
              .run(
                now,
                this.next(definition.trigger, now, this.windowOf(definition)),
                row.id,
              );
            if (overlapped)
              skipped.push({ scheduleId: row.id, target: definition.target });
          }
          continue;
        }
        const occurrence =
          row.pending_occurrence_at ?? this.latestDue(row, definition, now);
        if (!occurrence) {
          this.advance(row.id, definition, now);
          continue;
        }
        if (row.pending_occurrence_at === null) {
          this.db
            .prepare(
              "UPDATE session_schedules_v9 SET pending_occurrence_at = ? WHERE id = ?",
            )
            .run(occurrence, row.id);
        }
        due.push({
          scheduleId: row.id,
          revision: row.revision,
          target: definition.target,
          occurrenceAt: occurrence,
          attempt: 1,
          ...("command" in definition.input
            ? { command: definition.input }
            : {
                userMessage: definition.input.userMessage,
                executionOptions: definition.input.executionOptions,
              }),
        });
      }
      const retries = this.db
        .prepare(
          `SELECT r.schedule_id, r.occurrence_at, r.attempt, r.receipt_id, s.revision, s.definition_json,
            json_extract(COALESCE(q.dispatched_json, q.captured_json), '$.request.userMessage') AS user_message,
            json_extract(COALESCE(q.dispatched_json, q.captured_json), '$.attachments') AS attachments_json,
            json_extract(q.accepted_json, '$.origin.requestedExecutionOptions') AS requested
          FROM session_schedule_runs_v9 r
          JOIN session_schedules_v9 s ON s.id = r.schedule_id
          JOIN session_turn_queue_v6 q ON q.id = r.receipt_id
          WHERE r.retry_at IS NOT NULL AND r.retry_at <= ? AND s.state = 'active'
          ORDER BY r.retry_at, r.schedule_id`,
        )
        .all(now) as Array<{
        schedule_id: string;
        occurrence_at: string;
        attempt: number;
        receipt_id: string;
        revision: number;
        definition_json: string;
        user_message: string;
        attachments_json: string | null;
        requested: string | null;
      }>;
      for (const retry of retries) {
        const executionOptions = retry.requested
          ? (JSON.parse(
              retry.requested,
            ) as SessionScheduleInput["executionOptions"])
          : undefined;
        const attachments = retry.attachments_json
          ? (JSON.parse(
              retry.attachments_json,
            ) as SessionTurnQueueCapturedInput["attachments"])
          : [];
        due.push({
          scheduleId: retry.schedule_id,
          revision: retry.revision,
          target: (JSON.parse(retry.definition_json) as Definition).target,
          occurrenceAt: retry.occurrence_at,
          attempt: retry.attempt + 1,
          userMessage: retry.user_message,
          attachments,
          ...(executionOptions && Object.keys(executionOptions).length
            ? { executionOptions }
            : {}),
          previousReceiptId: retry.receipt_id,
        });
      }
      return { due, skipped };
    });
  }

  /** 保存結果が不明な発火の後で、指定した試行の受付が既に保存されているか照合する。 */
  findRunReceipt(
    scheduleId: string,
    occurrenceAt: string,
    attempt: number,
  ): SessionTurnQueueReceipt | null {
    return this.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT r.receipt_id, s.definition_json FROM session_schedule_runs_v9 r
          JOIN session_schedules_v9 s ON s.id = r.schedule_id
          WHERE r.schedule_id = ? AND r.occurrence_at = ? AND r.attempt = ?`,
        )
        .get(scheduleId, occurrenceAt, attempt) as
        { receipt_id: string | null; definition_json: string } | undefined;
      if (!row?.receipt_id) return null;
      const target = (JSON.parse(row.definition_json) as Definition).target;
      return this.queue.getReceiptById(target, row.receipt_id);
    });
  }

  /** 発火応答を失っても、試行を照合して別の executionId を作らない。 */
  findRunCommand(
    scheduleId: string,
    occurrenceAt: string,
    attempt: number,
  ): string | null {
    return (
      (
        this.db
          .prepare(
            "SELECT execution_id FROM session_schedule_runs_v9 WHERE schedule_id = ? AND occurrence_at = ? AND attempt = ?",
          )
          .get(scheduleId, occurrenceAt, attempt) as
          { execution_id: string | null } | undefined
      )?.execution_id ?? null
    );
  }

  /** 検証済みの入力で一回分の試行と通常キューの受付を同時に保存する。同じ試行の再送は元の受付を返す。 */
  fire(
    run: SessionScheduleDueRun,
    captured:
      | SessionTurnQueueCapturedInput
      | { executionId: string; recipient: SessionCommandRecipient },
    now: string,
  ): SessionScheduleFireResult {
    let result: SessionScheduleFireResult;
    let cleanup: (() => void) | undefined;
    try {
      result = this.transaction(() => {
        if (run.manual) {
          if (
            this.findManualRun(run.manual.actor, {
              id: run.scheduleId,
              requestId: run.manual.requestId,
            })
          )
            return { outcome: "stale" as const };
          run = this.withManualAttempt(run);
        }
        const existing = this.db
          .prepare(
            "SELECT receipt_id, execution_id FROM session_schedule_runs_v9 WHERE schedule_id = ? AND occurrence_at = ? AND attempt = ?",
          )
          .get(run.scheduleId, run.occurrenceAt, run.attempt) as
          | { receipt_id: string | null; execution_id: string | null }
          | undefined;
        if (existing)
          return existing.execution_id
            ? {
                outcome: "command" as const,
                executionId: existing.execution_id,
              }
            : existing.receipt_id
              ? {
                  outcome: "accepted" as const,
                  receipt: this.queue.getReceiptById(
                    run.target,
                    existing.receipt_id,
                  )!,
                }
              : { outcome: "stale" as const };
        const row = this.claimable(run, now);
        if (!row) return { outcome: "stale" as const };
        const definition = this.definition(row);
        if (!run.manual) this.assertCurrentTarget(definition.target);
        if (
          !run.manual &&
          run.attempt === 1 &&
          this.blocksNewOccurrence(
            run.scheduleId,
            definition.trigger,
            definition.input,
          )
        ) {
          this.advance(run.scheduleId, definition, now);
          return { outcome: "skipped" as const };
        }
        if ("command" in definition.input) {
          if (
            !run.command ||
            !("recipient" in captured) ||
            !this.userDataPath ||
            (!run.manual && run.attempt !== 1) ||
            !isDeepStrictEqual(run.command, definition.input)
          )
            throw new Error("The scheduled command input does not match.");
          const result = new SessionCommandStorage(
            this.db,
            this.userDataPath,
          ).accept(
            {
              executionId: captured.executionId,
              target: definition.target,
              source: definition.commandSource ?? null,
              input: {
                ...run.command,
                checkInMinutes:
                  run.command.checkInMinutes ??
                  LEGACY_SESSION_COMMAND_CHECK_IN_MINUTES,
              },
              recipient: captured.recipient,
            },
            (undo) => {
              cleanup = undo;
            },
          );
          this.insertRun(run, now, null, null, result.executionId);
          this.settleTrigger(run, definition, now);
          return {
            outcome: "command" as const,
            executionId: result.executionId,
          };
        }
        if (run.command || "recipient" in captured)
          throw new Error("The scheduled Turn input does not match.");
        const origin = captured.origin;
        const attachments = run.attachments;
        const attachmentsMatch =
          attachments === undefined ||
          (captured.attachments.length === attachments.length &&
            captured.attachments.every(
              (item, index) =>
                item.absolutePath === attachments[index]?.absolutePath &&
                item.kind === attachments[index]?.kind,
            ));
        if (
          origin?.kind !== "schedule" ||
          origin.targetSessionId !== run.target.sessionId ||
          origin.targetIncarnationId !== run.target.incarnationId ||
          captured.request.userMessage !== run.userMessage.trim() ||
          !attachmentsMatch
        )
          throw new Error("The scheduled delivery input does not match.");
        const receipt = this.queue.enqueueScheduledRun(run.target, {
          ...captured,
          origin: {
            ...origin,
            schedule: {
              id: run.scheduleId,
              occurrenceAt: run.occurrenceAt,
              attempt: run.attempt,
              registrar: definition.registrar,
              ...(run.previousReceiptId
                ? { previousReceiptId: run.previousReceiptId }
                : {}),
            },
          },
        });
        this.insertRun(run, now, receipt.id, null);
        this.settleTrigger(run, definition, now);
        return { outcome: "accepted" as const, receipt };
      });
    } catch (error) {
      cleanup?.();
      // 保存済みの個体が置き換わった試行は、未受付のまま同じ入力を繰り返さないよう止める。
      if (!(
        error instanceof SessionScheduleRejectedError ||
        error instanceof SessionCommandRejectedError
      ))
        throw error;
      return this.reject(run, error.message, now);
    }
    return result;
  }

  /** 受付前検証で拒否された試行を記録し、拒否した入力を現行定義も送る場合だけ Cron を理由付きで止める。 */
  reject(
    run: SessionScheduleDueRun,
    reason: string,
    now: string,
  ): SessionScheduleFireResult {
    return this.transaction(() => {
      if (run.manual) {
        if (
          this.findManualRun(run.manual.actor, {
            id: run.scheduleId,
            requestId: run.manual.requestId,
          })
        )
          return { outcome: "stale" as const };
        run = this.withManualAttempt(run);
      }
      const row = this.claimable(run, now);
      if (
        !row ||
        this.db
          .prepare(
            "SELECT 1 FROM session_schedule_runs_v9 WHERE schedule_id = ? AND occurrence_at = ? AND attempt = ?",
          )
          .get(run.scheduleId, run.occurrenceAt, run.attempt)
      )
        return { outcome: "stale" as const };
      this.insertRun(run, now, null, reason);
      const definition = this.definition(row);
      this.settleTrigger(run, definition, now);
      if (
        !run.manual &&
        ((run.command && isDeepStrictEqual(run.command, definition.input)) ||
          (!run.command &&
            isCurrentSessionScheduleInput(
              definition.input,
              run.userMessage,
              run.executionOptions,
            )))
      )
        pauseSessionScheduleForInvalidInput(
          this.db,
          run.scheduleId,
          reason,
          now,
        );
      return { outcome: "rejected" as const, reason };
    });
  }

  /** 期限判定時と同じ版・状態で、まだその試行を作れる予約を返す。 */
  private claimable(
    run: SessionScheduleDueRun,
    now: string,
  ): ScheduleRow | null {
    const row = this.row(run.scheduleId);
    if (run.manual) {
      this.assertActor(run.manual.actor);
      assertRuntimeTurnAdmission();
      const owned = this.ownSchedule(run.manual.actor, run.scheduleId);
      if (owned.deleted || owned.revision !== run.revision) return null;
      // 受付前検証中に個体が失効したら、拒否履歴も含めて書き込まない。
      try {
        this.assertCurrentTarget(this.definition(owned).target);
      } catch (error) {
        if (error instanceof SessionScheduleRejectedError) return null;
        throw error;
      }
      return owned;
    }
    if (!row || row.revision !== run.revision || row.state !== "active")
      return null;
    if (run.attempt === 1) {
      return row.pending_occurrence_at === run.occurrenceAt ? row : null;
    }
    const previous = this.db
      .prepare(
        `SELECT 1 FROM session_schedule_runs_v9 WHERE schedule_id = ? AND occurrence_at = ? AND attempt = ?
        AND receipt_id = ? AND retry_at IS NOT NULL AND retry_at <= ?`,
      )
      .get(
        run.scheduleId,
        run.occurrenceAt,
        run.attempt - 1,
        run.previousReceiptId ?? null,
        now,
      );
    return previous ? row : null;
  }

  /** 手動実行と通常の発火回が同じ時刻に重なっても、別の試行として残す。 */
  private withManualAttempt(run: SessionScheduleDueRun): SessionScheduleDueRun {
    const row = this.required(run.scheduleId);
    const definition = this.definition(row);
    let occurrenceAt = run.occurrenceAt;
    // その同じ瞬間に起きる定期回の (occurrence_at, attempt=1) を手動実行で奪わない。
    if (
      this.latestDue(row, definition, occurrenceAt) === occurrenceAt ||
      occurrenceAt === row.next_at ||
      occurrenceAt === row.pending_occurrence_at
    ) {
      occurrenceAt = new Date(Date.parse(occurrenceAt) + 1).toISOString();
    }
    const { attempt } = this.db
      .prepare(
        `SELECT COALESCE(MAX(attempt), 0) + 1 AS attempt
      FROM session_schedule_runs_v9 WHERE schedule_id = ? AND occurrence_at = ?`,
      )
      .get(run.scheduleId, occurrenceAt) as { attempt: number };
    return { ...run, occurrenceAt, attempt };
  }

  /** 試行を保存する。受付を作らなかった試行は理由だけを持つ。 */
  private insertRun(
    run: SessionScheduleDueRun,
    now: string,
    receiptId: string | null,
    reason: string | null,
    executionId: string | null = null,
  ): void {
    this.db
      .prepare(
        `INSERT INTO session_schedule_runs_v9 (schedule_id, occurrence_at, attempt, fired_at, receipt_id, reason, execution_id, command_rejected, manual_request_id, manual_error_attempts_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.scheduleId,
        run.occurrenceAt,
        run.attempt,
        now,
        receiptId,
        reason,
        executionId,
        // 実行 ID がない拒否も、後から予約の入力種別を変更できるため、発火時の種別で区別する。
        Number(run.command !== undefined && reason !== null),
        run.manual?.requestId ?? null,
        run.manual && (receiptId || executionId)
          ? snapshotScheduleErrors(
              this.db,
              run.scheduleId,
              run.occurrenceAt,
              run.attempt,
            )
          : null,
      );
  }

  /** 初回は評価済みの時刻を進め、再試行は元の試行の待機を解く。 */
  private settleTrigger(
    run: SessionScheduleDueRun,
    definition: Definition,
    now: string,
  ): void {
    if (run.manual) return;
    if (run.attempt === 1) {
      this.advance(run.scheduleId, definition, now);
      return;
    }
    this.db
      .prepare(
        "UPDATE session_schedule_runs_v9 SET retry_at = NULL WHERE schedule_id = ? AND occurrence_at = ? AND attempt = ?",
      )
      .run(run.scheduleId, run.occurrenceAt, run.attempt - 1);
  }

  /** 指定時刻までを評価済みとし、未受付の選択を解除して次回予定を元の周期と有効期間で求め直す。 */
  private advance(id: string, definition: Definition, now: string): void {
    this.db
      .prepare(
        "UPDATE session_schedules_v9 SET evaluated_through = ?, next_at = ?, pending_occurrence_at = NULL WHERE id = ?",
      )
      .run(
        now,
        this.next(definition.trigger, now, this.windowOf(definition)),
        id,
      );
  }

  /** 停止・休止中に期限を過ぎた Cron の最新1回を保存し、次回予定だけ現在時刻の後へ進める。 */
  private captureMissedInTransaction(now: string): void {
    const rows = this.db
      .prepare(
        `SELECT * FROM session_schedules_v9
        WHERE state = 'active' AND next_at IS NOT NULL AND next_at <= ?`,
      )
      .all(now) as ScheduleRow[];
    for (const row of rows) {
      const definition = this.definition(row);
      if (definition.trigger.kind !== "cron") continue;
      if ("command" in definition.input && this.hasUnfinishedRun(row.id)) {
        this.advance(row.id, definition, now);
        continue;
      }
      // 前回分が完了していて一時障害で未受付の回を保持中なら、その回を別の時刻へすり替えない。
      if (row.pending_occurrence_at !== null && !this.hasUnfinishedRun(row.id))
        continue;
      const occurrence = this.latestDue(row, definition, now);
      if (!occurrence) {
        this.advance(row.id, definition, now);
        continue;
      }
      this.db
        .prepare(
          "UPDATE session_schedules_v9 SET pending_occurrence_at = ?, evaluated_through = ?, next_at = ? WHERE id = ?",
        )
        .run(
          occurrence,
          now,
          this.next(definition.trigger, now, this.windowOf(definition)),
          row.id,
        );
    }
  }

  /** 定義の変更を保存する。版が指定された場合だけ楽観ロックを照合する。 */
  private change(
    actor: SessionScheduleActor,
    request: { id: string; expectedRevision?: number },
    now: string,
    apply: (
      row: ScheduleRow,
      definition: Definition,
    ) => {
      state: SessionScheduleState;
      definition: Definition;
      evaluatedThrough: string;
      nextAt: string | null;
      pendingOccurrenceAt: string | null;
    },
  ): SessionSchedule {
    return this.mutate(actor, () => {
      const row = this.ownSchedule(actor, request.id);
      if (row.deleted)
        throw new SessionScheduleRejectedError(
          "A deleted schedule cannot be changed.",
        );
      const definition = this.definition(row);
      if (
        request.expectedRevision !== undefined &&
        row.revision !== request.expectedRevision
      )
        throw new SessionScheduleRejectedError("Schedule revision conflict.");
      const next = apply(row, definition);
      this.db
        .prepare(
          `UPDATE session_schedules_v9 SET state = ?, revision = revision + 1, evaluated_through = ?, next_at = ?,
            pending_occurrence_at = ?, definition_json = ?, updated_at = ? WHERE id = ?`,
        )
        .run(
          next.state,
          next.evaluatedThrough,
          next.nextAt,
          next.pendingOccurrenceAt,
          JSON.stringify(next.definition),
          now,
          row.id,
        );
      return this.project(this.required(row.id));
    });
  }

  /** 未受付の自動再試行を止める。 */
  private clearRetries(id: string): void {
    this.db
      .prepare(
        "UPDATE session_schedule_runs_v9 SET retry_at = NULL WHERE schedule_id = ? AND retry_at IS NOT NULL",
      )
      .run(id);
  }

  /** 有効期間から外れた元の発生時刻に紐づく未受付の自動再試行だけを解除する。 */
  private clearRetriesOutsideWindow(
    id: string,
    window: SessionScheduleWindow,
  ): void {
    const rows = this.db
      .prepare(
        `SELECT occurrence_at, attempt FROM session_schedule_runs_v9
        WHERE schedule_id = ? AND retry_at IS NOT NULL`,
      )
      .all(id) as Array<{ occurrence_at: string; attempt: number }>;
    const clear = this.db.prepare(
      `UPDATE session_schedule_runs_v9 SET retry_at = NULL
      WHERE schedule_id = ? AND occurrence_at = ? AND attempt = ?`,
    );
    for (const row of rows) {
      if (!isWithinSessionScheduleWindow(row.occurrence_at, window)) {
        clear.run(id, row.occurrence_at, row.attempt);
      }
    }
  }

  /** Agent の操作は実行中 Turn の権限が有効な間だけ、保存済みの個体と Turn を照合して書き込む。 */
  private mutate<T>(actor: SessionScheduleActor, run: () => T): T {
    return this.transaction(() => {
      this.assertActor(actor);
      const result = run();
      if (actor.kind !== "user") assertRuntimeTurnAdmission();
      return result;
    });
  }

  /** Agent は権限が有効な間だけ、認証された個体が現在もそのままで、操作した Turn がその個体に属する場合だけ操作できる。 */
  private assertActor(actor: SessionScheduleActor): void {
    if (actor.kind === "user") return;
    assertRuntimeTurnAdmission();
    this.assertCurrentTarget(this.actorTarget(actor));
    if (!ownsSavedSessionTurn(this.db, actor, actor.turnId))
      throw new SessionScheduleRejectedError(
        "The schedule actor Turn does not belong to this Session.",
      );
  }

  /** 入力を登録・変更した主体だけを、管理権を持つ登録者とは別に捕捉する。 */
  private commandSource(
    actor: SessionScheduleActor,
    target: SessionTarget,
    command: StoredSessionCommandInput,
  ): SessionCommandSource | null {
    try {
      assertSessionCommandCwd(command.cwd);
    } catch (error) {
      if (error instanceof SessionCommandRejectedError)
        throw new SessionScheduleRejectedError(error.message);
      throw error;
    }
    return actor.kind === "user" ? null : { target, turnId: actor.turnId };
  }

  /** Agent が扱えない個体の予約は、存在しない予約と同じ結果にする。 */
  private ownSchedule(actor: SessionScheduleActor, id: string): ScheduleRow {
    const row = this.required(id);
    if (
      actor.kind !== "user" &&
      JSON.stringify(this.targetColumns(this.actorTarget(actor))) !==
        JSON.stringify(this.targetColumns(this.definition(row).target))
    )
      throw new SessionScheduleNotFoundError();
    return row;
  }

  /** Agent の操作対象を、所属 Main の個体まで含めて呼出元と一致する予約だけに限る。 */
  private assertActorTarget(
    actor: SessionScheduleActor,
    target: SessionTarget,
  ): void {
    if (actor.kind === "user") return;
    const self = this.actorTarget(actor);
    if (
      JSON.stringify(this.targetColumns(self)) !==
      JSON.stringify(this.targetColumns(target))
    )
      throw new SessionScheduleRejectedError(
        "An Agent can manage only its own schedules.",
      );
  }

  /** Agent の呼出元を、認証時の個体のまま宛先の形にする。現在の親から補わない。 */
  private actorTarget(
    actor: Exclude<SessionScheduleActor, { kind: "user" }>,
  ): SessionTarget {
    const { turnId: _turnId, ...target } = actor;
    return target;
  }

  /** 保存列と同じ順の、所属 Main の個体まで含む宛先の識別子。 */
  private targetColumns(
    target: SessionTarget,
  ): [string, string | null, string, string] {
    return target.kind === "main"
      ? [target.sessionId, null, target.incarnationId, target.incarnationId]
      : [
          target.mainSessionId,
          target.sessionId,
          target.incarnationId,
          target.mainIncarnationId,
        ];
  }

  /** 宛先が、所属 Main の個体と通常 Session の条件まで含めて現在の保存状態と一致することを確かめる。 */
  private assertCurrentTarget(target: SessionTarget): void {
    assertNormalSessionTarget(
      this.db,
      target,
      (message) => new SessionScheduleRejectedError(message),
    );
  }

  /** 定義から有効期間の境界を取り出す。 */
  private windowOf(definition: Definition): SessionScheduleWindow {
    return { startsAt: definition.startsAt, endsAt: definition.endsAt };
  }

  /** 評価済みの時刻より後で、現在までに来た有効期間内の最新の回。 */
  private latestDue(
    row: ScheduleRow,
    definition: Definition,
    now: string,
  ): string | null {
    return (
      latestDueSessionScheduleOccurrence(
        definition.trigger,
        new Date(row.evaluated_through),
        new Date(now),
        this.windowOf(definition),
      )?.toISOString() ?? null
    );
  }

  /** 指定時刻より後の有効期間内の次回予定。 */
  private next(
    trigger: SessionScheduleTrigger,
    after: string,
    window: SessionScheduleWindow,
  ): string | null {
    return (
      nextSessionScheduleOccurrence(
        trigger,
        new Date(after),
        window,
      )?.toISOString() ?? null
    );
  }

  /** 前回分が終わっていない予約かを確かめる。 */
  private hasUnfinishedRun(id: string): boolean {
    return Boolean(this.db.prepare(unfinishedRunSql).get(id));
  }

  /** 新しい日時に更新した単発コマンドは、前回分が残っていても専用 FIFO に積める。 */
  private blocksNewOccurrence(
    id: string,
    trigger: SessionScheduleTrigger,
    input: StoredSessionScheduleAction,
  ): boolean {
    return (
      (trigger.kind === "cron" || !("command" in input)) &&
      this.hasUnfinishedRun(id)
    );
  }

  /** 保存行の定義JSONを読み、有効期間を持たない既存定義は無期限へそろえる。 */
  private definition(row: ScheduleRow): Definition {
    const parsed = JSON.parse(row.definition_json) as Omit<
      Definition,
      "startsAt" | "endsAt"
    > & {
      startsAt?: string | null;
      endsAt?: string | null;
    };
    return {
      target: parsed.target,
      trigger: parsed.trigger,
      startsAt: parsed.startsAt ?? null,
      endsAt: parsed.endsAt ?? null,
      input: parsed.input,
      ...(parsed.commandSource !== undefined && {
        commandSource: parsed.commandSource,
      }),
      registrar: parsed.registrar,
      pauseReason: parsed.pauseReason ?? null,
    };
  }

  /** 予約の保存行を読む。 */
  private row(id: string): ScheduleRow | undefined {
    return this.db
      .prepare("SELECT * FROM session_schedules_v9 WHERE id = ?")
      .get(id) as ScheduleRow | undefined;
  }

  /** 予約の保存行を読み、なければ不存在エラーにする。 */
  private required(id: string): ScheduleRow {
    const row = this.row(id);
    if (!row) throw new SessionScheduleNotFoundError();
    return row;
  }

  /** 保存行を公開用の予約に変換し、直近の試行を添える。 */
  private project(row: ScheduleRow): SessionSchedule {
    const definition = this.definition(row);
    const latest = this.db
      .prepare(
        `SELECT ${runColumns} WHERE r.schedule_id = ? ORDER BY r.occurrence_at DESC, r.attempt DESC LIMIT 1`,
      )
      .get(row.id) as RunRow | undefined;
    const unconfirmed = row.deleted
      ? undefined
      : (this.db
          .prepare(
            `SELECT ${runColumns} WHERE r.schedule_id = ? AND ${scheduleRunUnconfirmedSql}
        ORDER BY r.occurrence_at DESC, r.attempt DESC LIMIT 1`,
          )
          .get(row.id) as RunRow | undefined);
    const retry =
      row.state === "active"
        ? (this.db
            .prepare(
              `SELECT MIN(retry_at) AS at
      FROM session_schedule_runs_v9 WHERE schedule_id = ? AND retry_at IS NOT NULL`,
            )
            .get(row.id) as { at: string | null })
        : null;
    return {
      id: row.id,
      target: definition.target,
      trigger: definition.trigger,
      startsAt: definition.startsAt,
      endsAt: definition.endsAt,
      input: definition.input,
      ...(definition.commandSource !== undefined && {
        commandSource: definition.commandSource,
      }),
      registrar: definition.registrar,
      state: row.state,
      pauseReason: definition.pauseReason,
      revision: row.revision,
      nextAt:
        row.state === "active"
          ? (row.pending_occurrence_at ?? row.next_at)
          : null,
      createdAt: row.created_at,
      ...(retry?.at ? { nextRetryAt: retry.at } : {}),
      updatedAt: row.updated_at,
      latestRun: latest ? this.projectRun(latest) : null,
      ...(row.deleted ? { deleted: true } : {}),
      ...(unconfirmed ? { unconfirmedRun: this.projectRun(unconfirmed) } : {}),
    };
  }

  /** 試行の保存行と受付状態を公開用の試行に変換する。 */
  private projectRun(run: RunRow): SessionScheduleRun {
    const command = run.command_result_json
      ? projectCommandRun(
          JSON.parse(run.command_result_json) as SessionCommandResult,
          {
            deleted: run.command_deleted ?? 0,
            error_acknowledged: run.command_acknowledged ?? 0,
            retry_of: run.command_retry_of,
            current_owner: run.command_current_owner ?? 0,
          },
        )
      : null;
    return {
      scheduleId: run.schedule_id,
      occurrenceAt: run.occurrence_at,
      attempt: run.attempt,
      firedAt: run.fired_at,
      receiptId: run.receipt_id,
      receiptState: run.receipt_state,
      turnId: run.receipt_turn_id,
      status: command
        ? command.state === "waiting"
          ? "queued"
          : command.state === "running" || command.state === "stopping"
            ? "running"
            : command.state === "completed"
              ? command.exitCode === 0
                ? "completed"
                : "failed"
              : command.state === "stopped" || command.state === "canceled"
                ? "canceled"
                : command.state === "unknown" || command.state === "interrupted"
                  ? command.state
                  : "failed"
        : runStatus(run),
      reason: command?.error ?? run.reason ?? run.receipt_reason,
      retryAt: run.retry_at,
      ...(run.execution_id && { executionId: run.execution_id }),
      ...(command && { commandResult: command }),
      ...(run.unconfirmed_error ? { unconfirmedError: true } : {}),
    };
  }

  /** 予約と受付の変更を一つのトランザクションで確定する。 */
  private transaction<T>(run: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
