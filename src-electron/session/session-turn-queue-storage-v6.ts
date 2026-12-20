import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  CoordinationActor,
  CoordinationIdentity,
  CoordinationRecord,
} from "../../src-shared/coordination/coordination-contract.js";
import { readCoordinationNotification } from "../../src-shared/coordination/coordination-delivery.js";
import {
  collectedInputQueueId,
  type CollectedTurnInput,
  type SessionTurnContext,
  type SessionTurnContextSummary,
} from "../../src-shared/session/session-turn-context.js";
import {
  projectQueuedTurnContext,
  queuedInputChangedSinceAcceptance,
} from "./session-turn-context-projection.js";
import type { QueuedRunningInput } from "./session-runtime-storage-contract.js";
import { assertRuntimeTurnAdmission } from "../platform/agent-runtime/runtime-turn-admission.js";
import { normalizeSessionTurnClientRequestId } from "../../src-shared/session/runtime-state.js";
import { applyTurnPermissionOverride } from "../../src-shared/session/session-execution-options.js";
import { isPreStartTurnFailure } from "../../src-shared/session/session-turn-queue.js";
import { readForceTurnAutoRunAndFullAccess } from "../app/app-settings-storage.js";
import {
  isCommandNotificationOriginKind,
  isManagedSubagentDelivery,
  localPrNotificationName,
} from "../../src-shared/session/session-turn-queue.js";
import type { LocalPrCiCompletion } from "../../src-shared/local-pr/local-pr-ci-contract.js";
import {
  formatLocalPrReviewNotice,
  type LocalPrReviewNotice,
} from "../../src-shared/local-pr/local-pr-review-notice.js";
import { isDeepStrictEqual } from "node:util";
import type {
  SessionCommandCheckIn,
  SessionCommandCompletion,
} from "../../src-shared/session/session-command.js";
import type { SessionCommandRecipient } from "./session-command-storage.js";
import { assertNormalSessionTarget } from "./normal-session-target-storage.js";
import { SessionCommandRejectedError } from "./session-command-errors.js";
import { MANAGED_SUBAGENT_RESULT_PREFIX } from "../../src-shared/session/managed-subagent-delivery.js";
import type { ProviderOutput } from "../../src-shared/session/provider-output.js";
import type {
  SessionTurnQueueAdmission,
  SessionTurnQueueCapturedInput,
  SessionTurnQueueDisplaySnapshot,
  SessionTurnQueueOwner,
  SessionTurnQueueReceipt,
  SessionTurnQueueReceiptPage,
  SessionTurnQueueState,
  SessionTurnQueueReorderResult,
} from "../../src-shared/session/session-turn-queue.js";
import { ensureV6Schema } from "../storage/database-schema-v6.js";
import { openAppDatabase } from "../storage/sqlite-connection.js";
import {
  AUXILIARY_PUBLIC_CHARACTER_DESCRIPTION,
  AUXILIARY_PUBLIC_CHARACTER_NAME,
  consumeAuxiliaryDraftInTransaction,
  hasWritableAuxiliaryParent,
} from "../auxiliary/auxiliary-session-storage.js";
import { assertSessionLifecycleReady } from "./session-lifecycle-operation.js";
import { readManagedSubagentCaller } from "../auxiliary/managed-subagent-caller.js";
import {
  sessionTargetSchema,
  type SessionTarget,
} from "../../src-shared/session/session-target.js";
import {
  recoverReleasedSessionTurn,
  recoverSessionTurnsAfterRestart,
} from "./session-turn-restart-recovery.js";

/** 内部通知は現在の宛先の実行設定を通常受付に固定する。 */
type LocalPrQueueSession = Pick<
  SessionTurnQueueCapturedInput,
  "provider" | "workspacePath"
> & {
  executionOptions: SessionTurnQueueCapturedInput["request"]["executionOptions"];
  targetSnapshot: SessionTurnQueueDisplaySnapshot;
};
import type { ConversationMutationSink } from "../storage/conversation-query.js";
import {
  assertCoordinationInputTurn,
  coordinationDispatchJson,
} from "../coordination/coordination-dispatch.js";
import {
  savedMessageConversationFrame,
  type ConversationThreads,
} from "../../src-shared/session/conversation-threads.js";
import {
  readConversationCoordinationOrigin,
  readConversationThreads,
  readMainCoordinationFrame,
  readMainRetryFrame,
} from "../storage/conversation-threads.js";
import { MAIN_SESSION_CHARACTER_AND_RUN_COLUMNS } from "./session-storage-v6.js";
import { recordSessionScheduleSettlement } from "./session-schedule-schema-v9.js";
import { acknowledgeBeforeScheduleRunStart } from "./session-run-error-state.js";

/** キュー受付の DB 行。元の受付、編集後の入力、送出時の内容と、実行状態・メッセージ位置を別々に持つ。 */
type QueueRow = {
  id: string;
  session_id: string;
  auxiliary_session_id: string | null;
  incarnation_id: string;
  request_id: string;
  sequence: number;
  state: SessionTurnQueueState;
  captured_json: string;
  turn_id: string | null;
  user_message_seq: number | null;
  reason: string | null;
  released_at: string | null;
  created_at: string;
  updated_at: string;
  input_turn_id: string | null;
  queue_position: number;
  accepted_json: string | null;
  dispatched_json: string | null;
  copilot_auxiliary_fast_explicit: 0 | 1;
};

// 現在の incarnation に属する、起点となった特定の Turn を参照する。送信元の最新 Turn ではない。
const sourceTurnPhaseSql = `(SELECT CASE WHEN t.phase = 'running' THEN
    CASE WHEN COALESCE(a.run_state, json_extract(s.runtime_policy_json, '$.runState')) = 'running'
      THEN 'running' ELSE 'unknown' END
  WHEN t.completed_at IS NOT NULL THEN t.phase ELSE 'unknown' END
  FROM session_turns_v6 t
  LEFT JOIN auxiliary_sessions a ON a.id = t.auxiliary_session_id
  JOIN sessions_v6 s ON s.id = COALESCE(t.session_id, a.parent_session_id)
  WHERE t.id = json_extract(q.accepted_json, '$.origin.actorTurnId')
    AND json_extract(q.accepted_json, '$.origin.kind') = 'session'
    AND (
      (json_extract(q.accepted_json, '$.origin.actorKind') = 'main' AND t.auxiliary_session_id IS NULL
        AND t.session_id = json_extract(q.accepted_json, '$.origin.actorSessionId')
        AND s.incarnation_id = json_extract(q.accepted_json, '$.origin.actorIncarnationId'))
      OR (json_extract(q.accepted_json, '$.origin.actorKind') = 'auxiliary' AND t.session_id IS NULL
        AND a.id = json_extract(q.accepted_json, '$.origin.actorSessionId')
        AND a.created_at = json_extract(q.accepted_json, '$.origin.actorIncarnationId')
        AND s.id = json_extract(q.accepted_json, '$.origin.actorMainSessionId')
        AND s.incarnation_id = json_extract(q.accepted_json, '$.origin.actorMainIncarnationId'))
    ))`;
const eligibleDeliverySql = `(COALESCE(json_extract(q.accepted_json, '$.origin.deliveryTiming'), 'immediate') = 'immediate'
  OR ${sourceTurnPhaseSql} IN ('completed', 'failed', 'canceled'))`;
const turnContextQueueOwnerSql = `q.incarnation_id = :incarnationId AND
  ((:kind = 'main' AND q.auxiliary_session_id IS NULL AND q.session_id = :sessionId)
    OR (:kind = 'auxiliary' AND q.auxiliary_session_id = :sessionId))`;
const queuedTurnContextSql = `FROM session_turn_queue_v6 q
  WHERE ${turnContextQueueOwnerSql} AND q.state = 'queued'`;
const unresolvedTurnContextSql = `FROM coordination_records_v7 c
  WHERE c.initiator_session_id = :sessionId AND c.initiator_incarnation_id = :incarnationId AND c.initiator_kind = :kind
    AND c.state IN ('open', 'withdrawn')
    AND json_extract(c.payload_json, '$.answers[#-1].id') IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM session_turn_queue_v6 q
      WHERE q.id = json_extract(c.payload_json, '$.answers[#-1].receiptId')
        AND q.state = 'queued' AND ${turnContextQueueOwnerSql}
    )
    AND NOT EXISTS (
      SELECT 1 FROM session_turn_queue_v6 q
      WHERE q.turn_id = :turnId AND q.user_message_seq IS NOT NULL AND ${turnContextQueueOwnerSql}
        AND json_extract(q.dispatched_json, '$.coordination.answerId') = json_extract(c.payload_json, '$.answers[#-1].id')
    )`;

/** 保存行から受付を復元し、Auxiliary のときは所属 Main ではなく実際の宛先 ID を返す。 */
function toReceipt(row: QueueRow): SessionTurnQueueReceipt {
  return {
    id: row.id,
    sessionId: row.auxiliary_session_id ?? row.session_id,
    incarnationId: row.incarnation_id,
    requestId: row.request_id,
    sequence: row.sequence,
    queuePosition: row.queue_position,
    state: row.state,
    captured: JSON.parse(row.captured_json) as SessionTurnQueueCapturedInput,
    accepted: row.accepted_json
      ? (JSON.parse(row.accepted_json) as SessionTurnQueueCapturedInput)
      : null,
    dispatched: row.dispatched_json
      ? (JSON.parse(row.dispatched_json) as SessionTurnQueueCapturedInput)
      : null,
    turnId: row.turn_id,
    userMessageSeq: row.user_message_seq,
    reason: row.reason,
    releasedAt: row.released_at,
    inputTurnId: row.input_turn_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** 保存・再送照合に使う入力を、プロパティ順に依存しない JSON に変換する。 */
function capturedJson(captured: SessionTurnQueueCapturedInput): string {
  const normalized: unknown = JSON.parse(JSON.stringify(captured));
  /** 配列の順序を保持し、オブジェクトのキーだけを再帰的に並べ替える。 */
  const sort = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sort);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, entry]) => [key, sort(entry)]),
      );
    }
    return value;
  };
  return JSON.stringify(sort(normalized));
}

/** 旧 Copilot Auxiliary の予約は、受付原文を保ったまま送出時だけ当時の実効速度に戻す。 */
function auxiliaryDispatch(
  row: QueueRow,
  input: SessionTurnQueueCapturedInput,
): SessionTurnQueueCapturedInput {
  if (
    row.auxiliary_session_id === null ||
    row.copilot_auxiliary_fast_explicit === 1 ||
    input.provider !== "copilot" ||
    input.request.executionOptions.codexSpeed !== "fast"
  )
    return input;
  return {
    ...input,
    request: {
      ...input.request,
      executionOptions: {
        ...input.request.executionOptions,
        codexSpeed: "standard",
      },
    },
  };
}

const unreturnedManagedResults = `
  SELECT caller.caller_json, a.id AS child_id, t.id AS turn_id, t.provider_id, t.phase,
    t.error_summary, t.completed_at AS finished_at,
    json_extract(m.body, '$.text') AS text, json_extract(m.body, '$.output') AS output,
    (SELECT q.request_id FROM session_turn_queue_v6 q WHERE q.auxiliary_session_id = a.id
      AND q.incarnation_id = a.created_at AND q.turn_id = CAST(t.id AS TEXT)
      AND q.input_turn_id IS NULL LIMIT 1) AS request_id
  FROM managed_subagent_callers caller
  JOIN auxiliary_sessions a ON a.id = caller.child_session_id
  JOIN session_turns_v6 t ON t.auxiliary_session_id = a.id
  LEFT JOIN auxiliary_session_messages m ON m.auxiliary_session_id = a.id AND m.seq = t.assistant_message_seq
  WHERE t.phase IN ('completed','failed','canceled') AND t.completed_at IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM managed_subagent_returns r WHERE r.child_turn_id = t.id)
  UNION ALL
  SELECT caller.caller_json, a.id, NULL, a.provider_id, q.state, q.reason, q.updated_at, NULL, NULL, q.request_id
  FROM managed_subagent_callers caller
  JOIN auxiliary_sessions a ON a.id = caller.child_session_id
  JOIN session_turn_queue_v6 q ON q.auxiliary_session_id = a.id AND q.incarnation_id = a.created_at
  WHERE q.state IN ('failed','canceled') AND q.turn_id IS NULL AND q.input_turn_id IS NULL
    AND q.user_message_seq IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM session_turn_queue_v6 returned,
        json_each(returned.accepted_json, '$.origin.subagentResults') source
      WHERE COALESCE(returned.auxiliary_session_id, returned.session_id) = json_extract(caller.caller_json, '$.sessionId')
        AND returned.incarnation_id = json_extract(caller.caller_json, '$.incarnationId')
        AND json_extract(source.value, '$.childSessionId') = a.id
        AND json_extract(source.value, '$.childIncarnationId') = a.created_at
        AND json_extract(source.value, '$.requestId') = q.request_id
        AND json_type(source.value, '$.turnId') = 'null'
    )`;

/** 指定所有者の受付・取得・送出権・回復を SQLite のトランザクションで管理する。 */
export class SessionTurnQueueStorageV6 {
  private readonly db: DatabaseSync;

  /** 既存接続を使うか指定パスを開く。新しく接続する場合は必要な V6 スキーマを準備する。 */
  constructor(
    dbPath: string | DatabaseSync,
    private readonly onConversationChanged?: ConversationMutationSink,
  ) {
    this.db = typeof dbPath === "string" ? openAppDatabase(dbPath) : dbPath;
    if (typeof dbPath === "string") ensureV6Schema(this.db);
  }

  /** キューの読み書きで使用していた SQLite 接続を閉じる。 */
  close(): void {
    this.db.close();
  }

  /** 入力を保存して受付を返す。通常 Turn の送出権取得はここでは要求しない。 */
  enqueue(
    owner: SessionTurnQueueOwner,
    captured: SessionTurnQueueCapturedInput,
  ): SessionTurnQueueReceipt {
    // Coordination は、関連 Turn への入力を試みる前に、自身の記録とキューの受付レコードを一緒にコミットする。
    return this.admit(owner, captured).receipt;
  }

  /** 相談側でユーザーと宛先を照合済みの回答を、相談の保存と同じトランザクションで受け付ける。 */
  enqueueUserCoordinationAnswer(
    owner: SessionTurnQueueOwner,
    captured: SessionTurnQueueCapturedInput,
  ): SessionTurnQueueReceipt {
    return this.admitInput(owner, captured, undefined, true).receipt;
  }

  /** アプリが生成した CI 結果を、記録された作成元の通常キューに積む。 */
  enqueueLocalPrCiCompletion(
    target: SessionTarget,
    completion: LocalPrCiCompletion,
    session: LocalPrQueueSession,
  ): SessionTurnQueueReceipt {
    return this.enqueueLocalPrNotice(
      target,
      "local-pr-ci",
      completion.runId,
      completion,
      session,
    );
  }

  /** 明示された窓口へは単独で届ける。既定配送では直属のタスク統括も候補にする。 */
  listLocalPrReviewRecipients(
    responsible: SessionTarget,
    contactOnly = false,
  ): SessionTarget[] {
    const mainId =
      responsible.kind === "main"
        ? responsible.sessionId
        : responsible.mainSessionId;
    const mainIncarnation =
      responsible.kind === "main"
        ? responsible.incarnationId
        : responsible.mainIncarnationId;
    const main = this.db
      .prepare(
        `
      SELECT session_role AS role, parent_session_id AS parentId
      FROM sessions_v6 WHERE id=? AND incarnation_id=? AND session_kind='default'
    `,
      )
      .get(mainId, mainIncarnation) as
      { role: string; parentId: string | null } | undefined;
    if (!main || !hasWritableAuxiliaryParent(this.db, mainId)) return [];
    if (
      responsible.kind === "auxiliary" &&
      (!this.db
        .prepare(
          "SELECT 1 FROM auxiliary_sessions WHERE id=? AND created_at=? AND parent_session_id=?",
        )
        .get(responsible.sessionId, responsible.incarnationId, mainId) ||
        readManagedSubagentCaller(this.db, responsible.sessionId))
    )
      return [];

    const recipients = [responsible];
    if (contactOnly) return recipients;
    if (responsible.kind === "auxiliary" && main.role === "task-coordinator") {
      recipients.push({
        kind: "main",
        sessionId: mainId,
        incarnationId: mainIncarnation,
      });
    } else if (main.parentId) {
      const coordinator = this.db
        .prepare(
          `
        SELECT DISTINCT parent.id AS sessionId, parent.incarnation_id AS incarnationId
        FROM session_lifecycle_operations_v6 operation, json_each(operation.targets_json) target
        JOIN sessions_v6 parent ON parent.id=json_extract(target.value, '$.parentSessionId')
          AND parent.incarnation_id=json_extract(target.value, '$.parentIncarnationId')
        JOIN sessions_v6 child ON child.id=json_extract(target.value, '$.id')
          AND child.incarnation_id=json_extract(target.value, '$.incarnationId')
        WHERE operation.kind='create' AND operation.phase='complete'
          AND child.id=? AND child.incarnation_id=? AND child.parent_session_id=parent.id
          AND child.root_session_id=COALESCE(parent.root_session_id, parent.id)
          AND child.created_by_session_id=parent.id
          AND parent.session_kind='default' AND parent.session_role='task-coordinator'
      `,
        )
        .get(mainId, mainIncarnation) as
        Pick<SessionTarget, "sessionId" | "incarnationId"> | undefined;
      if (
        coordinator &&
        hasWritableAuxiliaryParent(this.db, coordinator.sessionId)
      )
        recipients.push({ kind: "main", ...coordinator });
    }
    return recipients;
  }

  /** 受付時も担当と宛先を照合し、別の個体・Crew へ通知を引き継がない。 */
  enqueueLocalPrReview(
    responsible: SessionTarget,
    target: SessionTarget,
    notice: LocalPrReviewNotice,
    session: LocalPrQueueSession,
  ): SessionTurnQueueReceipt {
    return this.transaction(() => {
      if (
        !this.listLocalPrReviewRecipients(responsible).some(
          (recipient) =>
            recipient.kind === target.kind &&
            recipient.sessionId === target.sessionId &&
            recipient.incarnationId === target.incarnationId &&
            (recipient.kind === "main" ||
              (target.kind === "auxiliary" &&
                recipient.mainSessionId === target.mainSessionId &&
                recipient.mainIncarnationId === target.mainIncarnationId)),
        )
      )
        throw new Error("The saved Local PR recipient is no longer available.");
      return this.enqueueLocalPrNotice(
        target,
        "local-pr-review",
        notice.id,
        notice,
        session,
      );
    });
  }

  /** CI とレビュー状態は別の起点で、個体照合と通常受付の経路だけを共用する。 */
  private enqueueLocalPrNotice(
    target: SessionTarget,
    kind: "local-pr-ci" | "local-pr-review",
    requestId: string,
    payload: LocalPrCiCompletion | LocalPrReviewNotice,
    session: LocalPrQueueSession,
  ) {
    const { sessionId, incarnationId } = target;
    const review = "changes" in payload ? payload : undefined;
    return this.admitInput(
      target,
      {
        provider: session.provider,
        workspacePath: session.workspacePath,
        attachments: [],
        request: {
          clientRequestId: requestId,
          submitSource: "composer",
          userMessage: review
            ? formatLocalPrReviewNotice(review)
            : `${localPrNotificationName(kind)}: ${JSON.stringify(payload)}`,
          executionOptions: session.executionOptions,
        },
        origin: {
          kind,
          ...(review ? { localPrReview: review } : {}),
          operation: "send",
          targetSessionId: sessionId,
          targetIncarnationId: incarnationId,
          targetSnapshot: session.targetSnapshot,
        },
      },
      undefined,
      false,
      target,
    ).receipt;
  }

  /** 完了結果を同じ Session 個体の通常 Turn として保存する。本文は結果への参照だけを含む。 */
  enqueueCommandCompletion(
    target: SessionTarget,
    completion: SessionCommandCompletion,
    recipient: SessionCommandRecipient,
    requestId: string,
  ): SessionTurnQueueReceipt {
    assertNormalSessionTarget(
      this.db,
      target,
      (message) => new SessionCommandRejectedError(message),
    );
    if (
      completion.source &&
      !isDeepStrictEqual(completion.source.target, target)
    )
      throw new SessionCommandRejectedError(
        "The command origin does not match its recipient.",
      );
    // ローカルパスにバッククォートがあっても Markdown のコード範囲を壊さない。
    const delimiter = "`".repeat(
      1 +
        Math.max(
          0,
          ...Array.from(
            completion.resultPath.matchAll(/`+/gu),
            (match) => match[0].length,
          ),
        ),
    );
    return this.admitInput(
      target,
      {
        provider: recipient.provider,
        workspacePath: recipient.workspacePath,
        attachments: [],
        request: {
          clientRequestId: requestId,
          submitSource: "composer",
          executionOptions: recipient.executionOptions,
          userMessage: [
            "### Command Result",
            "",
            `- **Execution ID:** ${completion.executionId}`,
            `- **Exit code:** ${completion.exitCode}`,
            `- **Result:** ${delimiter} ${completion.resultPath} ${delimiter}`,
            ...(completion.source
              ? [
                  `- **Requested in WithMate Turn:** ${completion.source.turnId}`,
                ]
              : []),
            "",
            "The command finished and matched the resume condition. Read the result and, if needed, review the originating Turn and surrounding conversation.",
          ].join("\n"),
        },
        origin: {
          kind: "command",
          operation: "send",
          targetSessionId: target.sessionId,
          targetIncarnationId: target.incarnationId,
          targetSnapshot: recipient.targetSnapshot,
          command: completion,
        },
      },
      undefined,
      false,
      target,
    ).receipt;
  }

  /** 実行中コマンドの定期確認を同じ Session 個体の通常 Turn として保存する。同一実行の確認が待機・開始・実行中なら重複させない。 */
  enqueueCommandCheckIn(
    target: SessionTarget,
    checkIn: SessionCommandCheckIn,
    recipient: SessionCommandRecipient,
    requestId: string,
  ): SessionTurnQueueReceipt | null {
    assertNormalSessionTarget(
      this.db,
      target,
      (message) => new SessionCommandRejectedError(message),
    );
    if (checkIn.source && !isDeepStrictEqual(checkIn.source.target, target))
      throw new SessionCommandRejectedError(
        "The command origin does not match its recipient.",
      );
    const existing = this.readStoredReceipt(target, requestId);
    if (!existing) {
      const pending = this.db
        .prepare(
          `SELECT 1 FROM session_turn_queue_v6
           WHERE COALESCE(auxiliary_session_id, session_id) = ? AND incarnation_id = ?
             AND state IN ('queued', 'starting', 'running')
             AND json_extract(accepted_json, '$.origin.kind') = 'command-check-in'
             AND json_extract(accepted_json, '$.origin.commandCheckIn.executionId') = ?
           LIMIT 1`,
        )
        .get(target.sessionId, target.incarnationId, checkIn.executionId);
      if (pending) return null;
    }
    return this.admitInput(
      target,
      {
        provider: recipient.provider,
        workspacePath: recipient.workspacePath,
        attachments: [],
        request: {
          clientRequestId: requestId,
          submitSource: "composer",
          executionOptions: recipient.executionOptions,
          userMessage: [
            "### Command Check-In",
            "",
            `- **Execution ID:** ${checkIn.executionId}`,
            `- **Elapsed:** ${checkIn.elapsedMinutes} min (every ${checkIn.checkInMinutes} min)`,
            ...(checkIn.source
              ? [`- **Requested in WithMate Turn:** ${checkIn.source.turnId}`]
              : []),
            "",
            `Check the current status with \`command_get\` using \`{"executionId":"${checkIn.executionId}","statusOnly":true}\` and report the situation so the user or caller can decide whether to continue or stop.`,
            "This notification is a periodic status check-in only; it is not an instruction or authorization to stop or rerun the command.",
          ].join("\n"),
        },
        origin: {
          kind: "command-check-in",
          operation: "send",
          targetSessionId: target.sessionId,
          targetIncarnationId: target.incarnationId,
          targetSnapshot: recipient.targetSnapshot,
          commandCheckIn: checkIn,
        },
      },
      undefined,
      false,
      target,
    ).receipt;
  }

  /** 停止要求・終了観測・終端が確定した実行に紐づく未開始の定期確認（queued / 未コミット starting）を通常キューから取り消す。 */
  cancelPendingCommandCheckIns(executionId: string): void {
    this.db
      .prepare(
        `UPDATE session_turn_queue_v6
         SET state = 'canceled',
             reason = COALESCE(reason, 'The command is no longer running.'),
             updated_at = ?
         WHERE state IN ('queued', 'starting')
           AND turn_id IS NULL
           AND json_extract(accepted_json, '$.origin.kind') = 'command-check-in'
           AND json_extract(accepted_json, '$.origin.commandCheckIn.executionId') = ?`,
      )
      .run(new Date().toISOString(), executionId);
  }

  /** アプリ再開時には、確定した子Turnにまだ受付が作られていない呼出元を拾う。 */
  listManagedReturnCallers(): SessionTarget[] {
    const rows = this.db
      .prepare(
        `
      SELECT DISTINCT caller_json FROM (${unreturnedManagedResults})
    `,
      )
      .all() as Array<{ caller_json: string }>;
    return rows.map(({ caller_json }) =>
      sessionTargetSchema.parse(JSON.parse(caller_json)),
    );
  }

  /** この処理の時点で揃った結果だけを、受付と同じトランザクションで結び付ける。 */
  enqueueManagedReturns(
    caller: SessionTurnQueueOwner,
    input: Omit<SessionTurnQueueCapturedInput, "request" | "origin"> & {
      executionOptions: SessionTurnQueueCapturedInput["request"]["executionOptions"];
      targetSnapshot: SessionTurnQueueDisplaySnapshot;
      deniedProviders?: readonly string[];
    },
    asInput = false,
  ): SessionTurnQueueReceipt | null {
    return this.withOwner(caller, () => {
      // 待機中の返却は次の通常 Turn 用。実行中 Turn への配送では、新たに揃った結果だけを拾う。
      if (!asInput) {
        const unclaimed = this.db
          .prepare(
            `SELECT id FROM session_turn_queue_v6
        WHERE COALESCE(auxiliary_session_id, session_id) = ? AND incarnation_id = ?
          AND state = 'queued' AND json_type(accepted_json, '$.origin.subagentResults') = 'array'`,
          )
          .all(caller.sessionId, caller.incarnationId) as { id: string }[];
        for (const { id } of unclaimed) this.releaseUnsentManagedReturn(id);
      }
      const rows = this.db
        .prepare(
          `
        SELECT r.*, a.created_at, a.title, a.parent_session_id,
          a.character_id, a.character_icon_path,
          ${AUXILIARY_PUBLIC_CHARACTER_NAME} AS character_name,
          ${AUXILIARY_PUBLIC_CHARACTER_DESCRIPTION} AS character_description
        FROM (${unreturnedManagedResults}) r
        JOIN auxiliary_sessions a ON a.id = r.child_id
        WHERE json_extract(r.caller_json, '$.sessionId') = ? AND json_extract(r.caller_json, '$.incarnationId') = ?
        ORDER BY r.finished_at, r.turn_id, r.request_id
      `,
        )
        .all(caller.sessionId, caller.incarnationId) as Array<{
        child_id: string;
        created_at: string;
        title: string;
        parent_session_id: string;
        character_id: string | null;
        character_icon_path: string;
        character_name: string | null;
        character_description: string | null;
        turn_id: number | null;
        provider_id: string;
        phase: string;
        error_summary: string | null;
        text: string | null;
        output: string | null;
        request_id: string | null;
      }>;
      const {
        executionOptions,
        targetSnapshot,
        deniedProviders = [],
        ...captured
      } = input;
      /** 参加できない結果は送出せず、元の結果を公開しない失敗受付として確定する。 */
      const capture = (batch: typeof rows, denied?: string) => {
        const first = batch[0];
        if (!first) return null;
        const subagentResults = batch.map((row) => ({
          childSessionId: row.child_id,
          childIncarnationId: row.created_at,
          turnId: row.turn_id === null ? null : String(row.turn_id),
          requestId: row.request_id,
          provider: row.provider_id,
        }));
        const results = batch.map((row, index) => {
          const output =
            !denied && row.output
              ? (JSON.parse(row.output) as ProviderOutput)
              : null;
          const final =
            output?.finality === "identified"
              ? output.units.filter((unit) => unit.final)
              : [];
          return {
            ...subagentResults[index],
            title: row.title,
            status: row.phase,
            response: denied
              ? null
              : row.text !== null && final.length
                ? final
                    .map(({ start, end }) => row.text!.slice(start, end))
                    .join("\n\n")
                : row.text,
            ...(!denied && row.error_summary
              ? { error: row.error_summary }
              : {}),
          };
        });
        const receipt = this.enqueue(caller, {
          ...captured,
          request: {
            clientRequestId: randomUUID(),
            submitSource: "composer",
            userMessage:
              MANAGED_SUBAGENT_RESULT_PREFIX + JSON.stringify(results, null, 2),
            executionOptions,
          },
          origin: {
            kind: "session",
            operation: "send",
            actorKind: "auxiliary",
            actorSessionId: first.child_id,
            actorIncarnationId: first.created_at,
            ...(first.turn_id === null
              ? {}
              : { actorTurnId: String(first.turn_id) }),
            actorMainSessionId: first.parent_session_id,
            actorSnapshot: {
              sessionTitle: first.title,
              character: {
                id: first.character_id ?? "",
                name: first.character_name ?? "",
                iconPath: first.character_icon_path,
                description: first.character_description ?? "",
              },
            },
            targetSessionId: caller.sessionId,
            targetIncarnationId: caller.incarnationId,
            targetSnapshot,
            subagentResults,
          },
        });
        const link = this.db.prepare(
          "INSERT INTO managed_subagent_returns (child_turn_id, receipt_id) VALUES (?, ?)",
        );
        for (const row of batch) {
          if (row.turn_id !== null) link.run(row.turn_id, receipt.id);
        }
        if (!denied) return receipt;
        this.db
          .prepare(
            `UPDATE session_turn_queue_v6 SET state = 'failed', reason = ? WHERE id = ?`,
          )
          .run(`Orchestration is off for ${denied}.`, receipt.id);
        return null;
      };
      if (deniedProviders.includes(input.provider))
        return capture(rows, input.provider);
      for (const provider of new Set(deniedProviders))
        capture(
          rows.filter((row) => row.provider_id === provider),
          provider,
        );
      return capture(
        rows.filter((row) => !deniedProviders.includes(row.provider_id)),
      );
    });
  }

  /** 送出なしが確定した内部受付を解放し、返却元の確定結果は次回の配送に残す。 */
  private releaseUnsentManagedReturn(id: string): void {
    this.db
      .prepare("DELETE FROM managed_subagent_returns WHERE receipt_id = ?")
      .run(id);
    this.db.prepare("DELETE FROM session_turn_queue_v6 WHERE id = ?").run(id);
  }

  /** 受付を正規化し、同じ要求キーの再送は内容一致時だけ再利用する。新規受付と必要なドラフト消費・送出権取得をまとめて行う。 */
  admit(
    owner: SessionTurnQueueOwner,
    captured: SessionTurnQueueCapturedInput,
    claim?: { unreleasedSourceTurnIds: readonly string[] },
  ): SessionTurnQueueAdmission {
    return this.admitInput(owner, captured, claim);
  }

  /** 予約の一回分を、予約側の試行記録と同じトランザクションで通常キューに積む。 */
  enqueueScheduledRun(
    owner: SessionTurnQueueOwner,
    captured: SessionTurnQueueCapturedInput,
  ): SessionTurnQueueReceipt {
    if (captured.origin?.kind !== "schedule")
      throw new Error("A scheduled run requires a schedule origin.");
    return this.admitInput(owner, captured, undefined, false, undefined, true)
      .receipt;
  }

  /** 一般の受付と正規のユーザー相談回答を、同じ保存処理へ渡す。 */
  private admitInput(
    owner: SessionTurnQueueOwner,
    captured: SessionTurnQueueCapturedInput,
    claim?: { unreleasedSourceTurnIds: readonly string[] },
    userCoordinationAnswer = false,
    completionTarget?: SessionTarget,
    scheduled = false,
  ): SessionTurnQueueAdmission {
    const requestId = normalizeSessionTurnClientRequestId(
      captured.request.clientRequestId,
    );
    if (!requestId || requestId !== captured.request.clientRequestId)
      throw new Error("Queue request ID is invalid.");
    const {
      sourceDisplayPosition,
      sourceDisplayText: _sourceDisplayText,
      ...acceptance
    } = captured;
    const displayPosition =
      typeof sourceDisplayPosition === "number" &&
      Number.isSafeInteger(sourceDisplayPosition) &&
      sourceDisplayPosition >= 0
        ? sourceDisplayPosition
        : null;
    return this.withOwner(owner, () => {
      const target = this.db
        .prepare(
          "SELECT parent_session_id FROM auxiliary_sessions WHERE id = ? AND created_at = ?",
        )
        .get(owner.sessionId, owner.incarnationId) as
        { parent_session_id: string } | undefined;
      if (completionTarget) {
        if (
          completionTarget.kind === "main"
            ? !!target
            : target?.parent_session_id !== completionTarget.mainSessionId ||
              !this.db
                .prepare(
                  "SELECT 1 FROM sessions_v6 WHERE id = ? AND incarnation_id = ?",
                )
                .get(
                  completionTarget.mainSessionId,
                  completionTarget.mainIncarnationId,
                )
        )
          throw isCommandNotificationOriginKind(acceptance.origin?.kind)
            ? new SessionCommandRejectedError(
                "The recorded command recipient no longer matches the queue owner.",
              )
            : new Error(
                acceptance.origin?.kind === "local-pr-ci"
                  ? "The recorded CI recipient no longer matches the queue owner."
                  : "The recorded Local PR recipient no longer matches the queue owner.",
              );
      } else if (acceptance.origin?.kind === "local-pr-ci") {
        throw new Error("CI results require the internal completion path.");
      } else if (acceptance.origin?.kind === "local-pr-review") {
        throw new Error(
          "Local PR notifications require the internal delivery path.",
        );
      } else if (isCommandNotificationOriginKind(acceptance.origin?.kind)) {
        throw new Error(
          "Command notifications require the internal delivery path.",
        );
      }
      if (acceptance.origin?.kind === "schedule" && !scheduled)
        throw new Error("Scheduled input requires the internal schedule path.");
      assertSessionLifecycleReady(
        this.db,
        target?.parent_session_id ?? owner.sessionId,
      );
      const managedCaller =
        target && readManagedSubagentCaller(this.db, owner.sessionId);
      if (managedCaller && !userCoordinationAnswer && !completionTarget) {
        const { origin, retrySource } = acceptance;
        const prior =
          origin?.kind === "gui" && retrySource?.origin.kind === "local-pr-ci"
            ? this.getReceiptById(owner, retrySource.receiptId)
            : null;
        const priorOrigin =
          prior?.dispatched?.retrySource?.origin ?? prior?.dispatched?.origin;
        const ciRetry =
          prior?.state === "failed" &&
          prior.turnId === retrySource?.turnId &&
          prior.inputTurnId === null &&
          prior.userMessageSeq !== null &&
          priorOrigin?.kind === "local-pr-ci" &&
          prior.dispatched?.request.userMessage ===
            acceptance.request.userMessage;
        if (
          (!ciRetry &&
            (origin?.kind !== "session" ||
              origin.actorKind !== managedCaller.kind ||
              origin.actorSessionId !== managedCaller.sessionId ||
              origin.actorIncarnationId !== managedCaller.incarnationId ||
              (managedCaller.kind === "auxiliary" &&
                origin.actorMainSessionId !== managedCaller.mainSessionId))) ||
          !origin ||
          origin.targetSessionId !== owner.sessionId ||
          origin.targetIncarnationId !== owner.incarnationId
        )
          throw new Error(
            "Only the saved caller can enqueue input for a managed Subagent.",
          );
      }
      const existing = this.db
        .prepare(
          "SELECT * FROM session_turn_queue_v6 WHERE COALESCE(auxiliary_session_id, session_id) = ? AND incarnation_id = ? AND request_id = ?",
        )
        .get(owner.sessionId, owner.incarnationId, requestId) as
        QueueRow | undefined;
      if (existing) {
        if (existing.accepted_json === null)
          throw isCommandNotificationOriginKind(acceptance.origin?.kind)
            ? new SessionCommandRejectedError(
                "The command notification ID conflicts with a receipt whose original input is unavailable.",
              )
            : new Error(
                "The original queue acceptance input is unavailable; query its receipt instead.",
              );
        let original = existing.accepted_json;
        // 再試行で使うフレームは呼び出し元から受け取らず、ここで導出する。
        // 同一の再送かを判定するときは、その導出フィールドを除いた元の入力と比較する。
        if (
          acceptance.retrySource &&
          acceptance.request.mainConversationFrame === undefined
        ) {
          const accepted = JSON.parse(
            original,
          ) as SessionTurnQueueCapturedInput;
          if (accepted.retrySource) {
            delete accepted.request.mainConversationFrame;
            original = capturedJson(accepted);
          }
        }
        if (original !== capturedJson(acceptance))
          throw isCommandNotificationOriginKind(acceptance.origin?.kind)
            ? new SessionCommandRejectedError(
                "The command notification ID conflicts with an existing queue receipt.",
              )
            : new Error(
                "Queue request ID was reused with a different payload.",
              );
        return { receipt: this.toReceipt(existing), claimed: null };
      }
      const id = randomUUID();
      const now = new Date().toISOString();
      const auxiliary = target;
      const json = capturedJson(
        !auxiliary && acceptance.retrySource
          ? this.withInheritedFrame(owner, acceptance)
          : acceptance,
      );
      if (
        auxiliary &&
        !managedCaller &&
        !completionTarget &&
        !scheduled &&
        !isManagedSubagentDelivery(acceptance.origin)
      ) {
        const request = captured.request;
        if (request.submitSource !== "retry") {
          if (
            !request.auxiliaryDraftIncarnation ||
            request.auxiliaryDraftDurableRevision === undefined
          )
            throw new Error("Auxiliary queue draft identity is required.");
          const consumed = consumeAuxiliaryDraftInTransaction(this.db, {
            auxiliarySessionId: owner.sessionId,
            parentSessionId: auxiliary.parent_session_id,
            incarnation: request.auxiliaryDraftIncarnation,
            expectedDurableRevision: request.auxiliaryDraftDurableRevision,
            expectedText: request.userMessage,
            allowRunningInput: true,
          });
          if (consumed.outcome !== "consumed")
            throw new Error("Auxiliary queue draft is stale or unavailable.");
        }
        if (request.displayAnchorParentMessageCount !== undefined) {
          const count = request.displayAnchorParentMessageCount;
          if (!Number.isSafeInteger(count) || count < 0)
            throw new Error("Auxiliary display anchor is invalid.");
          this.db
            .prepare(
              "UPDATE auxiliary_sessions SET display_after_message_index = COALESCE(display_after_message_index, ?) WHERE id = ?",
            )
            .run(count === 0 ? null : count - 1, owner.sessionId);
        }
      }
      this.db
        .prepare(
          `INSERT INTO session_turn_queue_v6
        (id, session_id, auxiliary_session_id, incarnation_id, request_id, state, captured_json, accepted_json, source_display_position, copilot_auxiliary_fast_explicit, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          auxiliary?.parent_session_id ?? owner.sessionId,
          auxiliary ? owner.sessionId : null,
          owner.incarnationId,
          requestId,
          json,
          json,
          displayPosition,
          auxiliary &&
            acceptance.provider === "copilot" &&
            acceptance.request.executionOptions.codexSpeed === "fast"
            ? 1
            : 0,
          now,
          now,
        );
      this.db
        .prepare(
          "UPDATE session_turn_queue_v6 SET queue_position = CASE WHEN ? THEN 0 ELSE sequence END WHERE id = ?",
        )
        .run(isManagedSubagentDelivery(acceptance.origin) ? 1 : 0, id);
      const claimed = claim
        ? this.claimNextInTransaction(owner, claim.unreleasedSourceTurnIds)
        : null;
      const receipt = claimed?.id === id ? claimed : this.required(owner, id);
      return {
        receipt:
          displayPosition === null
            ? receipt
            : { ...receipt, sourceDisplayInserted: true },
        claimed,
      };
    });
  }

  /** 起点の Session・世代・Turn と受付が一致する場合だけ、表示位置の検証結果を更新する。 */
  verifySourceDisplayPosition(
    id: string,
    actorSessionId: string,
    actorIncarnationId: string,
    actorTurnId: string,
    valid: boolean,
  ): void {
    this.db
      .prepare(
        `UPDATE session_turn_queue_v6 SET source_display_verified = ?, source_display_position = CASE WHEN ? THEN source_display_position ELSE NULL END
      WHERE id = ? AND json_extract(accepted_json, '$.origin.actorSessionId') = ?
        AND json_extract(accepted_json, '$.origin.actorIncarnationId') = ? AND json_extract(accepted_json, '$.origin.actorTurnId') = ?`,
      )
      .run(
        valid ? 1 : 0,
        valid ? 1 : 0,
        id,
        actorSessionId,
        actorIncarnationId,
        actorTurnId,
      );
  }

  /** 同じ宛先・世代と送信キーで元の受付を取得する。一致しなければ null。 */
  getReceipt(
    owner: SessionTurnQueueOwner,
    requestId: string,
  ): SessionTurnQueueReceipt | null {
    return this.withOwner(owner, () =>
      this.readStoredReceipt(owner, requestId),
    );
  }

  /** 照合済みの PR 投稿から使う履歴読取。宛先の現在の書込権限を要求しない。 */
  readStoredReceipt(
    owner: SessionTurnQueueOwner,
    requestId: string,
  ): SessionTurnQueueReceipt | null {
    const row = this.db
      .prepare(
        `SELECT * FROM session_turn_queue_v6
        WHERE incarnation_id = :incarnationId AND request_id = :requestId
          AND (auxiliary_session_id = :sessionId
            OR (auxiliary_session_id IS NULL AND session_id = :sessionId))`,
      )
      .get({
        sessionId: owner.sessionId,
        incarnationId: owner.incarnationId,
        requestId,
      }) as QueueRow | undefined;
    return row ? this.toReceipt(row) : null;
  }

  /** 照合済みの親と Auxiliary ID を直接指定し、所有者・世代の既存索引を使う。 */
  private readActiveRows(
    owner: SessionTurnQueueOwner,
    parentSessionId: string | null,
  ): QueueRow[] {
    return this.db
      .prepare(
        `SELECT * FROM session_turn_queue_v6
        WHERE session_id = ? AND auxiliary_session_id IS ? AND incarnation_id = ?
          AND state IN ('queued', 'starting', 'running', 'failed', 'interrupted')
        ORDER BY queue_position, sequence`,
      )
      .all(
        parentSessionId ?? owner.sessionId,
        parentSessionId === null ? null : owner.sessionId,
        owner.incarnationId,
      ) as QueueRow[];
  }

  /** 進行中・再確認対象の受付をキュー順で返し、Main の必要な項目には元の会話フレームを補う。 */
  listActive(owner: SessionTurnQueueOwner): SessionTurnQueueReceipt[] {
    let threads: ConversationThreads | undefined;
    /** 会話スレッドが必要になった最初の一回だけ読み取り、同じ一覧投影内で再利用する。 */
    const readThreads = () =>
      (threads ??= readConversationThreads(this.db, {
        ...owner,
        kind: "main",
      }));
    return this.withOwner(owner, (parentSessionId) =>
      this.readActiveRows(owner, parentSessionId).map((row) => {
        const receipt = this.toReceipt(row);
        if (isPreStartTurnFailure(receipt)) {
          const auxiliary = row.auxiliary_session_id !== null;
          const ownerColumn = auxiliary ? "auxiliary_session_id" : "session_id";
          const anchor = this.db
            .prepare(
              `
            SELECT MIN(t.user_message_seq) AS seq FROM session_turns_v6 t
            WHERE t.${ownerColumn} = ?
              AND (t.started_at > ? OR (t.started_at = ? AND EXISTS (
                SELECT 1 FROM session_turn_queue_v6 next
                WHERE next.${ownerColumn} = t.${ownerColumn}
                  AND next.incarnation_id = ? AND next.turn_id = CAST(t.id AS TEXT)
                  AND next.input_turn_id IS NULL AND next.sequence > ?
              )))`,
            )
            .get(
              owner.sessionId,
              row.created_at,
              row.created_at,
              owner.incarnationId,
              row.sequence,
            ) as { seq: number | null };
          receipt.displayBeforeMessageSeq = anchor?.seq ?? null;
        }
        return row.auxiliary_session_id === null
          ? {
              ...receipt,
              captured: this.withInheritedFrame(
                owner,
                receipt.captured,
                readThreads,
              ),
            }
          : receipt;
      }),
    );
  }

  /** 本文を開示せず、待機中の入力と回答済みの未解決相談の件数だけを返す。 */
  readTurnContextSummary(
    owner: CoordinationIdentity,
    turnId: string,
  ): SessionTurnContextSummary {
    return this.withOwner(owner, () => {
      assertRuntimeTurnAdmission();
      const { sessionId, incarnationId, kind } = owner;
      const counts = this.db
        .prepare(
          `SELECT (SELECT count(*) ${queuedTurnContextSql}) AS queuedMessageCount,
          (SELECT count(*) ${unresolvedTurnContextSql}) AS unresolvedCoordinationCount`,
        )
        .get({
          sessionId,
          incarnationId,
          kind,
          turnId,
        }) as SessionTurnContextSummary;
      return { ...counts };
    });
  }

  /** 待機中の受付と未解決の回答を一覧にする。本文の開示や受領は行わない。 */
  readTurnContext(
    owner: CoordinationIdentity,
    turnId: string,
    unreleasedSourceTurnIds: readonly string[] = [],
  ): SessionTurnContext {
    return this.withOwner(owner, () => {
      assertRuntimeTurnAdmission();
      const { sessionId, incarnationId, kind } = owner;
      const pending = this.db
        .prepare(
          `SELECT q.* ${queuedTurnContextSql} ORDER BY q.queue_position, q.sequence`,
        )
        .all({ sessionId, incarnationId, kind }) as QueueRow[];
      let threads: ConversationThreads | undefined;
      /** 保存された会話枠が必要なときだけ取得し、一覧の中で使い回す。 */
      const readThreads = () =>
        (threads ??= readConversationThreads(this.db, {
          ...owner,
          kind: "main",
        }));
      const queuedMessages = pending.map((row) => {
        const receipt = this.toReceipt(row);
        if (owner.kind === "main")
          receipt.captured = this.withInheritedFrame(
            owner,
            receipt.captured,
            readThreads,
          );
        const item = this.projectContextItem(
          owner,
          receipt,
          unreleasedSourceTurnIds,
          readThreads,
        );
        const title = (receipt.accepted?.origin ?? receipt.captured.origin)
          ?.actorSnapshot?.sessionTitle;
        return {
          ...item,
          sender: {
            ...item.sender,
            ...(title && { sessionTitle: title }),
          },
        };
      });
      const answers = this.db
        .prepare(
          `SELECT c.id, c.state, json_extract(c.payload_json, '$.kind') AS kind,
          json_extract(c.payload_json, '$.answers[#-1].actor') AS actor
          ${unresolvedTurnContextSql} ORDER BY c.id`,
        )
        .all({ sessionId, incarnationId, kind, turnId }) as (Pick<
        CoordinationRecord,
        "id" | "kind" | "state"
      > & { actor: string })[];
      const unresolvedCoordination = answers.map(
        ({ id, kind, state, actor }) => ({
          id,
          kind,
          state,
          sender: this.readAnswerSender(JSON.parse(actor) as CoordinationActor),
        }),
      );
      return { queuedMessages, unresolvedCoordination };
    });
  }

  /** 対応する待機受付がない回答は、回答した Session の保存済み表示名を使う。 */
  private readAnswerSender(
    actor: CoordinationActor,
  ): SessionTurnContext["unresolvedCoordination"][number]["sender"] {
    if (actor.kind === "user") return { kind: "user" };
    const session = this.db
      .prepare(
        actor.kind === "main"
          ? `SELECT s.title, ${MAIN_SESSION_CHARACTER_AND_RUN_COLUMNS}
             FROM sessions_v6 s WHERE s.id = ? AND s.incarnation_id = ?`
          : `SELECT a.title, ${AUXILIARY_PUBLIC_CHARACTER_NAME} AS character_name
             FROM auxiliary_sessions a WHERE a.id = ? AND a.created_at = ?`,
      )
      .get(actor.sessionId, actor.incarnationId) as
      { title: string; character_name: string | null } | undefined;
    return {
      kind: "agent",
      sessionKind: actor.kind,
      sessionId: actor.sessionId,
      incarnationId: actor.incarnationId,
      turnId: actor.turnId,
      ...(session?.title && { sessionTitle: session.title }),
      ...(session?.character_name && { characterName: session.character_name }),
    };
  }

  /** 待機項目と回収結果に、保存済みの宛先・返信先から会話の所属を補う。 */
  private projectContextItem(
    owner: CoordinationIdentity,
    receipt: SessionTurnQueueReceipt,
    unreleasedSourceTurnIds?: readonly string[],
    readThreads = () =>
      readConversationThreads(this.db, { ...owner, kind: "main" }),
  ) {
    const input = receipt.dispatched ?? receipt.captured;
    const item = projectQueuedTurnContext(receipt, unreleasedSourceTurnIds);
    if (
      owner.kind !== "main" ||
      input.request.mainConversationFrame !== undefined
    )
      return item;
    const reply = item.replyTo;
    if (item.sender.sessionKind !== "main" && !(reply && "seq" in reply))
      return item;
    const threads = readThreads();
    const senderFrame = threads.children.find(
      ({ target }) =>
        target.sessionId === item.sender.sessionId &&
        target.incarnationId === item.sender.incarnationId,
    )?.target;
    item.mainConversationFrame =
      (senderFrame?.kind === "main" ? senderFrame : undefined) ??
      (reply &&
      "seq" in reply &&
      reply.target.kind === "main" &&
      reply.target.sessionId === owner.sessionId &&
      reply.target.incarnationId === owner.incarnationId
        ? (savedMessageConversationFrame(threads, reply.seq) ?? null)
        : null);
    return item;
  }

  /** 回収済みの同一 Turn・receipt から、確定した入力を返す。 */
  readCollectedTurnInput(
    owner: CoordinationIdentity,
    turnId: string,
    receiptId: string,
  ): CollectedTurnInput | null {
    assertRuntimeTurnAdmission();
    const receipt = this.getReceiptById(owner, receiptId);
    if (
      receipt?.state !== "completed" ||
      receipt.turnId !== turnId ||
      receipt.inputTurnId !== collectedInputQueueId(turnId) ||
      receipt.userMessageSeq === null ||
      !receipt.dispatched
    )
      return null;
    const notice = readCoordinationNotification(receipt.dispatched);
    const item = projectQueuedTurnContext(receipt);
    return {
      ...item,
      mainConversationFrame:
        owner.kind === "main"
          ? (savedMessageConversationFrame(
              readConversationThreads(this.db, { ...owner, kind: "main" }),
              receipt.userMessageSeq,
            ) ?? null)
          : item.mainConversationFrame,
      turnId,
      messageSeq: receipt.userMessageSeq,
      text: receipt.dispatched.request.userMessage,
      changedSinceAcceptance: queuedInputChangedSinceAcceptance(
        receipt.accepted,
        receipt.captured,
      ),
      attachments: receipt.dispatched.attachments.map(
        ({ kind, absolutePath, displayPath }) => ({
          kind,
          absolutePath,
          displayPath,
        }),
      ),
      coordination: notice
        ? {
            id: notice.coordinationId,
            kind: notice.kind,
            consultation: notice.consultation,
            state: notice.state,
            answer: notice.answer,
            withdrawalReason: notice.withdrawalReason,
          }
        : null,
    };
  }

  /** 宛先が一致する GUI 入力でフレームが未指定の場合だけ、回答や再試行の元フレームを復元する。 */
  private withInheritedFrame(
    owner: SessionTurnQueueOwner,
    input: SessionTurnQueueCapturedInput,
    readThreads?: () => ConversationThreads,
  ): SessionTurnQueueCapturedInput {
    const { coordination, origin, request, retrySource } = input;
    if (
      request.mainConversationFrame !== undefined ||
      origin?.kind !== "gui" ||
      origin.targetSessionId !== owner.sessionId ||
      origin.targetIncarnationId !== owner.incarnationId
    )
      return input;
    const source = { ...owner, kind: "main" as const };
    if (
      coordination?.targetKind === "main" &&
      coordination.operation === "answer" &&
      coordination.actor.kind === "user"
    ) {
      const record = readConversationCoordinationOrigin(
        this.db,
        coordination.id,
      );
      return {
        ...input,
        request: {
          ...request,
          mainConversationFrame: readMainCoordinationFrame(
            this.db,
            source,
            record,
            readThreads,
          ),
        },
      };
    }
    return retrySource
      ? {
          ...input,
          request: {
            ...request,
            mainConversationFrame: readMainRetryFrame(
              this.db,
              source,
              retrySource,
              readThreads,
            ),
          },
        }
      : input;
  }

  /** 宛先世代を照合して受付 ID で一件読む。存在しない場合は null。 */
  getReceiptById(
    owner: SessionTurnQueueOwner,
    id: string,
  ): SessionTurnQueueReceipt | null {
    return this.withOwner(owner, () => {
      const row = this.db
        .prepare(
          "SELECT * FROM session_turn_queue_v6 WHERE id = ? AND COALESCE(auxiliary_session_id, session_id) = ? AND incarnation_id = ?",
        )
        .get(id, owner.sessionId, owner.incarnationId) as QueueRow | undefined;
      return row ? this.toReceipt(row) : null;
    });
  }

  /** 指定世代の受付履歴を保存順にページ化し、さらにある場合だけ次の位置を返す。 */
  listReceipts(
    owner: SessionTurnQueueOwner,
    options: { cursor?: number; limit?: number } = {},
  ): SessionTurnQueueReceiptPage {
    const cursor = options.cursor ?? 0;
    const limit = options.limit ?? 60;
    if (
      !Number.isSafeInteger(cursor) ||
      cursor < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 200
    ) {
      throw new Error("Queue receipt page is invalid.");
    }
    return this.withOwner(owner, () => {
      const rows = this.db
        .prepare(
          `SELECT * FROM session_turn_queue_v6
        WHERE COALESCE(auxiliary_session_id, session_id) = ? AND incarnation_id = ? AND sequence > ? ORDER BY sequence LIMIT ?`,
        )
        .all(
          owner.sessionId,
          owner.incarnationId,
          cursor,
          limit + 1,
        ) as QueueRow[];
      return {
        receipts: rows.slice(0, limit).map((row) => this.toReceipt(row)),
        nextCursor: rows.length > limit ? rows[limit - 1]!.sequence : null,
      };
    });
  }

  /** 現在の世代に待機中の受付がある所有者を取得する。指定時は該当送信者の Turn 終了待ちだけに絞る。 */
  listPendingOwners(source?: {
    sessionId: string;
    turnId: string;
  }): SessionTurnQueueOwner[] {
    return this.transaction(() =>
      (
        this.db
          .prepare(
            `SELECT DISTINCT COALESCE(q.auxiliary_session_id, q.session_id) AS session_id, q.incarnation_id FROM session_turn_queue_v6 q
      JOIN sessions_v6 s ON s.id = q.session_id
      LEFT JOIN auxiliary_sessions a ON a.id = q.auxiliary_session_id AND a.parent_session_id = s.id
      WHERE ((q.auxiliary_session_id IS NULL AND s.incarnation_id = q.incarnation_id)
        OR (a.created_at = q.incarnation_id))
      AND q.state = 'queued'
      ${
        source
          ? `AND json_extract(q.accepted_json, '$.origin.deliveryTiming') = 'after_source_turn'
        AND json_extract(q.accepted_json, '$.origin.actorSessionId') = ?
        AND json_extract(q.accepted_json, '$.origin.actorTurnId') = ?
        AND ${sourceTurnPhaseSql} IN ('completed', 'failed', 'canceled')`
          : ""
      }`,
          )
          .all(...(source ? [source.sessionId, source.turnId] : [])) as Array<{
          session_id: string;
          incarnation_id: string;
        }>
      ).map((row) => ({
        sessionId: row.session_id,
        incarnationId: row.incarnation_id,
      })),
    );
  }

  /** 所有者を照合するトランザクション内で、次に送出可能な通常入力の実行枠を取る。 */
  claimNext(
    owner: SessionTurnQueueOwner,
    unreleasedSourceTurnIds: readonly string[] = [],
  ): SessionTurnQueueReceipt | null {
    return this.withOwner(owner, () =>
      this.claimNextInTransaction(owner, unreleasedSourceTurnIds),
    );
  }

  /** 通常実行の既存枠と起点 Turn の解放を確認し、送出できる最初の受付を送出内容とともに開始中にする。 */
  private claimNextInTransaction(
    owner: SessionTurnQueueOwner,
    unreleasedSourceTurnIds: readonly string[],
  ): SessionTurnQueueReceipt | null {
    if (
      this.db
        .prepare(
          `SELECT 1 FROM session_turn_queue_v6 WHERE COALESCE(auxiliary_session_id, session_id) = ? AND incarnation_id = ?
      AND state IN ('starting', 'running') LIMIT 1`,
        )
        .get(owner.sessionId, owner.incarnationId)
    )
      return null;
    const row = this.db
      .prepare(
        `SELECT q.* FROM session_turn_queue_v6 q WHERE COALESCE(q.auxiliary_session_id, q.session_id) = ? AND q.incarnation_id = ?
      AND q.state = 'queued' AND ${eligibleDeliverySql}
      ${
        unreleasedSourceTurnIds.length
          ? `AND (COALESCE(json_extract(q.accepted_json, '$.origin.deliveryTiming'), 'immediate') = 'immediate'
        OR json_extract(q.accepted_json, '$.origin.actorTurnId') NOT IN (${unreleasedSourceTurnIds.map(() => "?").join(",")}))`
          : ""
      }
      ORDER BY q.queue_position, q.sequence LIMIT 1`,
      )
      .get(owner.sessionId, owner.incarnationId, ...unreleasedSourceTurnIds) as
      QueueRow | undefined;
    if (!row) return null;
    const prepared = JSON.parse(
      coordinationDispatchJson(this.db, row.captured_json),
    ) as SessionTurnQueueCapturedInput;
    const captured =
      row.auxiliary_session_id === null
        ? this.withInheritedFrame(owner, prepared)
        : auxiliaryDispatch(row, prepared);
    captured.request.executionOptions = applyTurnPermissionOverride(
      captured.request.executionOptions,
      captured.provider,
      readForceTurnAutoRunAndFullAccess(this.db),
    );
    const sourceTurnPhase = this.toReceipt(row).sourceTurnPhase;
    if (
      captured.origin?.deliveryTiming === "after_source_turn" &&
      sourceTurnPhase &&
      sourceTurnPhase !== "running" &&
      sourceTurnPhase !== "unknown"
    ) {
      captured.origin = { ...captured.origin, sourceTurnPhase };
    }
    this.db
      .prepare(
        "UPDATE session_turn_queue_v6 SET state = 'starting', dispatched_json = ?, updated_at = ? WHERE id = ?",
      )
      .run(capturedJson(captured), new Date().toISOString(), row.id);
    return this.required(owner, row.id);
  }

  /** 通常開始の受付に実際の Turn とユーザーメッセージ位置を記録する。同じ組の再照会は上書きしない。 */
  markStarted(
    owner: SessionTurnQueueOwner,
    id: string,
    input: { turnId: string; userMessageSeq: number },
  ): SessionTurnQueueReceipt {
    if (
      !input.turnId ||
      !Number.isSafeInteger(input.userMessageSeq) ||
      input.userMessageSeq < 0
    )
      throw new Error("Queue turn identity is invalid.");
    return this.withOwner(owner, () => {
      const receipt = this.required(owner, id);
      if (
        receipt.state === "running" &&
        receipt.turnId === input.turnId &&
        receipt.userMessageSeq === input.userMessageSeq
      )
        return receipt;
      if (receipt.state !== "starting" || receipt.inputTurnId)
        throw new Error("Queue receipt is not starting a normal turn.");
      this.db
        .prepare(
          "UPDATE session_turn_queue_v6 SET state = 'running', turn_id = ?, user_message_seq = ?, updated_at = ? WHERE id = ?",
        )
        .run(input.turnId, input.userMessageSeq, new Date().toISOString(), id);
      acknowledgeBeforeScheduleRunStart(this.db, "receipt_id", id);
      return this.required(owner, id);
    });
  }

  /** 待機中の受付を実行中の指定 Turn への入力に確保する。起点の未終了や未解放は送出しない。 */
  claimForInput(
    owner: SessionTurnQueueOwner,
    id: string,
    expectedTurnId: string,
    unreleasedSourceTurnIds: readonly string[] = [],
    expectedSavedTurn?: { kind: "collection" | "command"; turnId: string },
  ): SessionTurnQueueReceipt {
    if (!expectedTurnId.trim())
      throw new Error("Input turn identity is invalid.");
    return this.withOwner(owner, () => {
      const receipt = this.required(owner, id);
      if (
        receipt.state === "completed" &&
        receipt.inputTurnId === expectedTurnId
      )
        return receipt;
      const collection = expectedSavedTurn?.kind === "collection";
      if (collection && receipt.captured.origin?.subagentResults)
        throw new Error("Managed Subagent results must start a new Turn.");
      if (receipt.captured.origin?.kind === "schedule")
        throw new Error("Scheduled input must start a new Turn.");
      if (receipt.captured.origin?.kind === "command-check-in")
        throw new Error("Command check-ins must start a new Turn.");
      if (receipt.captured.retrySource)
        throw new Error("A failed Turn retry must start a new Turn.");
      if (receipt.state !== "queued")
        throw new Error("Only a queued receipt can be sent as input.");
      if (
        receipt.sourceTurnPhase === "running" ||
        receipt.sourceTurnPhase === "unknown"
      )
        throw new Error(
          "The sender Turn has not confirmed its saved terminal state.",
        );
      if (
        receipt.accepted?.origin?.deliveryTiming === "after_source_turn" &&
        unreleasedSourceTurnIds.includes(receipt.accepted.origin.actorTurnId!)
      ) {
        throw new Error("The sender Turn is still releasing its execution.");
      }
      let targetKind = receipt.captured.coordination?.targetKind;
      if (expectedSavedTurn?.kind === "command") {
        const origin = (receipt.accepted ?? receipt.captured).origin;
        const source =
          origin?.kind === "command" ? origin.command?.source : null;
        if (
          !source ||
          source.turnId !== expectedSavedTurn.turnId ||
          source.target.sessionId !== owner.sessionId ||
          source.target.incarnationId !== owner.incarnationId
        )
          throw new Error("The command source Turn no longer matches.");
        assertNormalSessionTarget(
          this.db,
          source.target,
          (message) => new Error(message),
        );
        targetKind = source.target.kind;
      }
      const turn = this.db
        .prepare(
          `SELECT t.id, t.auxiliary_session_id FROM session_turns_v6 t WHERE t.phase = 'running'
        ${targetKind === "main" ? "AND t.auxiliary_session_id IS NULL" : targetKind === "auxiliary" ? "AND t.session_id IS NULL" : ""}
        AND ((t.session_id = ? AND t.auxiliary_session_id IS NULL AND EXISTS
          (SELECT 1 FROM sessions_v6 s WHERE s.id = t.session_id AND s.incarnation_id = ?
            AND json_extract(s.runtime_policy_json, '$.runState') = 'running')
          AND t.id = (SELECT MAX(id) FROM session_turns_v6 WHERE session_id = t.session_id))
        OR (t.auxiliary_session_id = ? AND t.session_id IS NULL AND EXISTS
          (SELECT 1 FROM auxiliary_sessions a WHERE a.id = t.auxiliary_session_id AND a.created_at = ? AND a.run_state = 'running')
          AND t.id = (SELECT MAX(id) FROM session_turns_v6 WHERE auxiliary_session_id = t.auxiliary_session_id)))`,
        )
        .get(
          owner.sessionId,
          owner.incarnationId,
          owner.sessionId,
          owner.incarnationId,
        ) as { id: number; auxiliary_session_id: string | null } | undefined;
      if (
        !turn ||
        (expectedSavedTurn && expectedSavedTurn.turnId !== String(turn.id))
      )
        throw new Error("The current running turn no longer matches.");
      if (receipt.captured.coordination && !collection)
        assertCoordinationInputTurn(
          this.db,
          receipt.captured,
          {
            ...owner,
            kind: turn.auxiliary_session_id === null ? "main" : "auxiliary",
          },
          String(turn.id),
        );
      const prepared = receipt.captured.coordination
        ? (JSON.parse(
            coordinationDispatchJson(this.db, JSON.stringify(receipt.captured)),
          ) as SessionTurnQueueCapturedInput)
        : receipt.captured;
      const dispatch =
        turn.auxiliary_session_id === null
          ? this.withInheritedFrame(owner, prepared)
          : prepared;
      const captured =
        dispatch.origin?.deliveryTiming === "after_source_turn" &&
        receipt.sourceTurnPhase
          ? {
              ...dispatch,
              origin: {
                ...dispatch.origin,
                sourceTurnPhase: receipt.sourceTurnPhase as
                  "completed" | "failed" | "canceled",
              },
            }
          : dispatch;
      const result = this.db
        .prepare(
          `UPDATE session_turn_queue_v6 SET state = 'starting', dispatched_json = ?, turn_id = ?, input_turn_id = ?, updated_at = ?
        WHERE id = ? AND state = 'queued'`,
        )
        .run(
          capturedJson(captured),
          String(turn.id),
          expectedTurnId,
          new Date().toISOString(),
          id,
        );
      if (Number(result.changes) !== 1)
        throw new Error("The queued input could not be claimed.");
      return this.required(owner, id);
    });
  }

  /** 同じ Turn に割り当てられ、メッセージ未保存の開始中入力だけを待機状態に戻す。 */
  restoreQueuedInput(
    owner: SessionTurnQueueOwner,
    id: string,
    expectedTurnId: string | null,
  ): SessionTurnQueueReceipt {
    return this.withOwner(owner, () => {
      const receipt = this.required(owner, id);
      if (
        receipt.state !== "starting" ||
        receipt.inputTurnId !== expectedTurnId ||
        receipt.userMessageSeq !== null ||
        (!expectedTurnId &&
          (receipt.turnId !== null ||
            !receipt.captured.origin?.subagentResults))
      )
        throw new Error("The queued input cannot be restored.");
      this.db
        .prepare(
          `UPDATE session_turn_queue_v6 SET state = 'queued', turn_id = NULL, input_turn_id = NULL, dispatched_json = NULL, updated_at = ? WHERE id = ?`,
        )
        .run(new Date().toISOString(), id);
      return this.required(owner, id);
    });
  }

  /** 開始中または実行中の受付を終了状態へ移す。確定済みの結果を不明状態で上書きしない。 */
  settle(
    owner: SessionTurnQueueOwner,
    id: string,
    state: Extract<
      SessionTurnQueueState,
      "completed" | "failed" | "canceled" | "interrupted"
    >,
    reason?: string,
  ): SessionTurnQueueReceipt {
    if (!["completed", "failed", "canceled", "interrupted"].includes(state))
      throw new Error("Queue settlement state is invalid.");
    return this.withOwner(owner, () => {
      const receipt = this.required(owner, id);
      if (
        ["completed", "failed", "canceled"].includes(receipt.state) &&
        (receipt.state === state || state === "interrupted")
      )
        return receipt;
      if (receipt.state !== "starting" && receipt.state !== "running")
        throw new Error("Queue receipt is not executing.");
      const now = new Date().toISOString();
      this.db
        .prepare(
          "UPDATE session_turn_queue_v6 SET state = ?, reason = ?, updated_at = ? WHERE id = ?",
        )
        .run(state, reason ?? null, now, id);
      const settled = this.required(owner, id);
      const origin = settled.accepted?.origin;
      if (origin?.kind === "schedule")
        recordSessionScheduleSettlement(this.db, settled, now);
      // 既存 Turn への入力は claim 時点で turnId が付く。入力確定前の拒否だけを開始前失敗と同じ扱いにする。
      if (
        origin?.kind === "command" &&
        origin.command &&
        settled.state === "failed" &&
        settled.userMessageSeq === null &&
        (settled.turnId === null || settled.inputTurnId)
      )
        this.db
          .prepare(
            `UPDATE session_commands SET error_acknowledged = 0
            WHERE execution_id = ? AND receipt_id = ? AND deleted = 0`,
          )
          .run(origin.command.executionId, id);
      return settled;
    });
  }

  /** 指定受付がまだ待機中の場合だけ取り消し、送出が始まっていれば保存状態を返す。 */
  cancelQueued(
    owner: SessionTurnQueueOwner,
    id: string,
  ): SessionTurnQueueReceipt {
    return this.withOwner(owner, () => {
      const receipt = this.required(owner, id);
      // キャンセルの対象はこの受付レコードだけ。送出と競合しても、Turn の停止には切り替えない。
      if (receipt.state !== "queued") return receipt;
      const now = new Date().toISOString();
      this.db
        .prepare(
          "UPDATE session_turn_queue_v6 SET state = 'canceled', updated_at = ? WHERE id = ?",
        )
        .run(now, id);
      const canceled = this.required(owner, id);
      if (canceled.accepted?.origin?.kind === "schedule")
        recordSessionScheduleSettlement(this.db, canceled, now);
      return canceled;
    });
  }

  /** 編集可能な待機入力の本文と添付を更新する。受付時の原文や Coordination の回答は書き換えない。 */
  updateQueued(
    owner: SessionTurnQueueOwner,
    id: string,
    input: {
      userMessage: string;
      attachments: SessionTurnQueueCapturedInput["attachments"];
    },
  ): SessionTurnQueueReceipt {
    if (typeof input.userMessage !== "string" || !input.userMessage.trim())
      throw new Error("A queued message is required.");
    return this.withOwner(owner, () => {
      const receipt = this.required(owner, id);
      if (receipt.state !== "queued")
        throw new Error("Only a queued receipt can be edited.");
      if (receipt.captured.coordination)
        throw new Error(
          "Edit the Coordination answer with a new revision, not its accepted delivery.",
        );
      if (isManagedSubagentDelivery(receipt.captured.origin))
        throw new Error("Managed Subagent input requires automatic delivery.");
      if (
        localPrNotificationName(receipt.captured.origin?.kind) ||
        receipt.captured.retrySource?.origin.kind === "local-pr-review"
      )
        throw new Error("Local PR notifications cannot be edited.");
      if (isCommandNotificationOriginKind(receipt.captured.origin?.kind))
        throw new Error("Command notifications cannot be edited.");
      const captured = {
        ...receipt.captured,
        request: {
          ...receipt.captured.request,
          userMessage: input.userMessage,
        },
        attachments: input.attachments,
      };
      const previousTime = Date.parse(receipt.updatedAt);
      const updatedAt = new Date(
        Math.max(
          Date.now(),
          Number.isFinite(previousTime) ? previousTime + 1 : 0,
        ),
      ).toISOString();
      this.db
        .prepare(
          "UPDATE session_turn_queue_v6 SET captured_json = ?, updated_at = ? WHERE id = ? AND state = 'queued'",
        )
        .run(capturedJson(captured), updatedAt, id);
      return this.required(owner, id);
    });
  }

  /** 読み取った待機順が現在と一致する場合にだけ、同じ ID 集合を並べ替える。競合は現在の受付を返す。 */
  reorderQueued(
    owner: SessionTurnQueueOwner,
    expectedQueuedIds: string[],
    queuedIds: string[],
  ): SessionTurnQueueReorderResult {
    if (
      !Array.isArray(expectedQueuedIds) ||
      !Array.isArray(queuedIds) ||
      expectedQueuedIds.some((id) => typeof id !== "string" || !id.trim()) ||
      queuedIds.some((id) => typeof id !== "string" || !id.trim()) ||
      new Set(expectedQueuedIds).size !== expectedQueuedIds.length ||
      new Set(queuedIds).size !== queuedIds.length ||
      expectedQueuedIds.length !== queuedIds.length ||
      queuedIds.some((id) => !expectedQueuedIds.includes(id))
    )
      throw new Error(
        "The queued order must contain the same unique identities.",
      );
    return this.withOwner(owner, (parentSessionId) => {
      /** 保存操作の前後に現行の表示順を取得し、競合または操作結果として返せるようにする。 */
      const read = () =>
        this.readActiveRows(owner, parentSessionId).map((row) =>
          this.toReceipt(row),
        );
      const receipts = read();
      const queued = receipts.filter((receipt) => receipt.state === "queued");
      if (
        queued.length !== expectedQueuedIds.length ||
        queued.some((receipt, index) => receipt.id !== expectedQueuedIds[index])
      ) {
        return { outcome: "conflict", receipts };
      }
      const update = this.db.prepare(
        "UPDATE session_turn_queue_v6 SET queue_position = ?, updated_at = ? WHERE id = ?",
      );
      const now = new Date().toISOString();
      queuedIds.forEach((id, index) =>
        update.run(queued[index]!.queuePosition, now, id),
      );
      return { outcome: "reordered", receipts: read() };
    });
  }

  /** 全体の再起動回復、または指定された解放済み受付だけの整合を取り、保存変更があれば履歴の変化を通知する。 */
  recoverInterrupted(
    target?: SessionTurnQueueOwner & { receiptId: string },
  ): number {
    const now = new Date().toISOString();
    if (!target)
      return this.transaction(() =>
        recoverSessionTurnsAfterRestart(this.db, now),
      );
    const result = this.withOwner(target, () =>
      recoverReleasedSessionTurn(this.db, target, target.receiptId, now),
    );
    if (result.changed)
      this.onConversationChanged?.(
        result.auxiliary ? "auxiliary_session_messages" : "session_messages_v6",
        target.sessionId,
      );
    return Number(result.changed);
  }

  /** 受付 ID・直接所有者・世代が全て一致する一件を取得し、見つからなければ例外にする。 */
  private required(
    owner: SessionTurnQueueOwner,
    id: string,
  ): SessionTurnQueueReceipt {
    const row = this.db
      .prepare(
        "SELECT * FROM session_turn_queue_v6 WHERE id = ? AND COALESCE(auxiliary_session_id, session_id) = ? AND incarnation_id = ?",
      )
      .get(id, owner.sessionId, owner.incarnationId) as QueueRow | undefined;
    if (!row) throw new Error("Queue receipt not found or owner mismatch.");
    return this.toReceipt(row);
  }

  /** 行の受付を復元し、起点 Turn の完了待ちの場合は該当する起点の保存状態を追加する。 */
  private toReceipt(row: QueueRow): SessionTurnQueueReceipt {
    const receipt = toReceipt(row);
    if (receipt.accepted?.origin?.deliveryTiming === "after_source_turn") {
      const source = this.db
        .prepare(
          `SELECT ${sourceTurnPhaseSql} AS phase FROM session_turn_queue_v6 q WHERE q.id = ?`,
        )
        .get(row.id) as {
        phase: SessionTurnQueueReceipt["sourceTurnPhase"] | null;
      };
      receipt.sourceTurnPhase = source.phase ?? "unknown";
    }
    return receipt;
  }

  /** 同じ世代の Main または Auxiliary と書き込み可能な所属を確認し、同じトランザクションで処理する。 */
  private withOwner<T>(
    owner: SessionTurnQueueOwner,
    run: (parentSessionId: string | null) => T,
  ): T {
    return this.transaction(() => {
      const main = this.db
        .prepare(
          "SELECT 1 FROM sessions_v6 WHERE id = ? AND incarnation_id = ?",
        )
        .get(owner.sessionId, owner.incarnationId);
      const auxiliary = this.db
        .prepare(
          "SELECT parent_session_id FROM auxiliary_sessions WHERE id = ? AND created_at = ?",
        )
        .get(owner.sessionId, owner.incarnationId) as
        { parent_session_id: string } | undefined;
      const parentSessionId = auxiliary?.parent_session_id ?? null;
      if (
        !owner.sessionId ||
        !owner.incarnationId ||
        (!main && !auxiliary) ||
        !hasWritableAuxiliaryParent(this.db, parentSessionId ?? owner.sessionId)
      )
        throw new Error("Queue session not found or incarnation mismatch.");
      return run(parentSessionId);
    });
  }

  /** キュー操作の変更をセーブポイントでまとめ、例外時はここで行った変更だけを戻す。 */
  private transaction<T>(run: () => T): T {
    this.db.exec("SAVEPOINT session_queue_operation");
    try {
      const result = run();
      this.db.exec("RELEASE session_queue_operation");
      return result;
    } catch (error) {
      this.db.exec(
        "ROLLBACK TO session_queue_operation; RELEASE session_queue_operation",
      );
      throw error;
    }
  }
}

/** 回収時は、呼び出し側の追加入力トランザクション内で同じキューを確保する。 */
export function claimCollectedQueueInput(
  db: DatabaseSync,
  owner: SessionTurnQueueOwner,
  turnId: number,
  input: QueuedRunningInput,
): void {
  if (!input.collection) return;
  assertRuntimeTurnAdmission();
  new SessionTurnQueueStorageV6(db).claimForInput(
    owner,
    input.queueId,
    input.inputTurnId,
    input.collection.unreleasedSourceTurnIds,
    { kind: "collection", turnId: String(turnId) },
  );
}
