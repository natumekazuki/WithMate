import type { DatabaseSync } from "node:sqlite";
import {
  savedMessageConversationFrame,
  type ConversationThread,
  type ConversationThreads,
} from "../../src-shared/session/conversation-threads.js";
import type { CoordinationRecord } from "../../src-shared/coordination/coordination-contract.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import { mainSessionTargetSchema } from "../../src-shared/session/session-target.js";
import { sessionReplySchema } from "../../src-shared/session/session-reply.js";
import { collectedInputQueueId } from "../../src-shared/session/session-turn-context.js";
import type { SessionTurnQueueCapturedInput } from "../../src-shared/session/session-turn-queue.js";
import { MAIN_SESSION_CHARACTER_AND_RUN_COLUMNS } from "../session/session-storage-v6.js";

/** Main 会話の所属を照合するときに使う Session 識別子。 */
type MainTarget = Extract<SessionTarget, { kind: "main" }>;
/** 開始・配送に保存された出所のうち、操作と送受信者の照合に使う属性。 */
type Origin = {
  kind: string;
  operation: string;
  actorKind?: string;
  actorSessionId?: string;
  actorIncarnationId?: string;
  actorTurnId?: string;
  targetSessionId?: string;
  targetIncarnationId?: string;
};
/** Main の Turn のフェーズと、所属判定に用いる入出力の保存 seq。 */
type Turn = {
  id: number;
  phase: string;
  user_message_seq: number | null;
  assistant_message_seq: number | null;
};
/** 受信側キューから読んだ、入力の所在と送信元を示す受領記録。 */
type Inbound = {
  turn_id: string | null;
  input_turn_id: string | null;
  user_message_seq: number | null;
  created_at: string;
  origin: string;
};
/** 送信先に保存された受領記録。現存する子とその incarnation との照合に使う。 */
type Outbound = {
  session_id: string;
  incarnation_id: string;
  created_at: string;
  origin: string;
};

/** Coordination の所属を継承するために使う、起点の Session・Turn・受領記録。 */
type CoordinationOrigin = Pick<
  CoordinationRecord,
  "initiator" | "initiatorTurnId" | "originReceiptId"
>;

/** 指定 Main の正確な開始受領記録と Turn を照合し、保存された入力の所属を返す。再試行では両方が失敗済みであることも確認する。 */
function readMainStartFrame(
  db: DatabaseSync,
  source: MainTarget,
  receiptId: string,
  turnId: string,
  retry: boolean,
  readThreads: () => ConversationThreads = () =>
    readConversationThreads(db, source),
): MainTarget | null {
  const start = db
    .prepare(
      `SELECT q.user_message_seq AS seq FROM session_turn_queue_v6 q
    JOIN session_turns_v6 t ON t.id=CAST(q.turn_id AS INTEGER) AND q.turn_id=CAST(t.id AS TEXT)
      AND t.session_id=q.session_id AND t.auxiliary_session_id IS NULL AND t.user_message_seq=q.user_message_seq
    WHERE q.id=? AND q.session_id=? AND q.incarnation_id=? AND q.auxiliary_session_id IS NULL
      AND q.turn_id=? AND q.input_turn_id IS NULL${retry ? " AND q.state='failed' AND t.phase='failed'" : ""}`,
    )
    .get(receiptId, source.sessionId, source.incarnationId, turnId) as
    { seq: number } | undefined;
  return start
    ? (savedMessageConversationFrame(readThreads(), start.seq) ?? null)
    : null;
}

/** 不変の開始記録と同じ保存済みの所属情報を使い、待機中の受領記録の所属を初期化する。 */
export function readMainCoordinationFrame(
  db: DatabaseSync,
  source: MainTarget,
  record: CoordinationOrigin | undefined,
  readThreads?: () => ConversationThreads,
): MainTarget | null {
  if (
    record?.initiator.kind !== "main" ||
    record.initiator.sessionId !== source.sessionId ||
    record.initiator.incarnationId !== source.incarnationId ||
    !record.originReceiptId
  )
    return null;
  return readMainStartFrame(
    db,
    source,
    record.originReceiptId,
    record.initiatorTurnId,
    false,
    readThreads,
  );
}

/** 再試行元の送信先が同じ Main incarnation を指す場合に限り、元の失敗した開始入力の所属を返す。 */
export function readMainRetryFrame(
  db: DatabaseSync,
  source: MainTarget,
  retry: { receiptId: string; turnId: string | null; origin: Origin },
  readThreads?: () => ConversationThreads,
): MainTarget | null {
  if (
    retry.origin.targetSessionId !== source.sessionId ||
    retry.origin.targetIncarnationId !== source.incarnationId
  )
    return null;
  if (retry.turnId === null) {
    const row = db
      .prepare(
        `
      SELECT COALESCE(dispatched_json, captured_json) AS input
      FROM session_turn_queue_v6
      WHERE id=? AND session_id=? AND incarnation_id=? AND auxiliary_session_id IS NULL
        AND turn_id IS NULL AND input_turn_id IS NULL AND user_message_seq IS NULL
        AND state IN ('failed','interrupted')`,
      )
      .get(retry.receiptId, source.sessionId, source.incarnationId) as
      { input: string } | undefined;
    if (!row) return null;
    const { origin, request } = JSON.parse(
      row.input,
    ) as SessionTurnQueueCapturedInput;
    if (request.mainConversationFrame !== undefined)
      return request.mainConversationFrame;
    const threads = readThreads?.() ?? readConversationThreads(db, source);
    if (origin?.kind === "session" && origin.actorKind === "main") {
      const sender = threads.children.find(
        ({ target }) =>
          target.sessionId === origin.actorSessionId &&
          target.incarnationId === origin.actorIncarnationId,
      )?.target;
      if (sender?.kind === "main") return sender;
    }
    return null;
  }
  return readMainStartFrame(
    db,
    source,
    retry.receiptId,
    retry.turnId,
    true,
    readThreads,
  );
}

/** 指定 ID の Coordination の保存ペイロードを読み、元の開始入力をたどれる情報を得る。 */
export function readConversationCoordinationOrigin(
  db: DatabaseSync,
  id: string,
): CoordinationOrigin | undefined {
  const row = db
    .prepare("SELECT payload_json FROM coordination_records_v7 WHERE id=?")
    .get(id) as { payload_json: string } | undefined;
  return row && (JSON.parse(row.payload_json) as CoordinationOrigin);
}

/** 保存済みの Main の履歴を投影する。フレームの作成や選択で会話記録は作成されない。 */
export function readConversationThreads(
  db: DatabaseSync,
  source: MainTarget,
): ConversationThreads {
  const childRows = db
    .prepare(
      `SELECT s.id, s.incarnation_id, s.title, s.session_role, ${MAIN_SESSION_CHARACTER_AND_RUN_COLUMNS}
    FROM sessions_v6 s JOIN sessions_v6 parent ON parent.id = s.parent_session_id
    WHERE parent.id = ? AND s.created_by_session_id = parent.id
      AND s.root_session_id = COALESCE(NULLIF(TRIM(parent.root_session_id), ''), parent.id)
      AND s.session_kind = 'default' AND s.session_role IN ('task-coordinator', 'executor')
    ORDER BY s.created_at, s.id`,
    )
    .all(source.sessionId) as {
    id: string;
    incarnation_id: string;
    title: string;
    session_role: "task-coordinator" | "executor";
    character_name: unknown;
    character_icon_path: unknown;
    run_state: unknown;
  }[];
  const children = new Map(
    childRows.map((row): [string, ConversationThread] => [
      row.id,
      {
        target: {
          kind: "main",
          sessionId: row.id,
          incarnationId: row.incarnation_id.trim() || `legacy:${row.id}`,
        },
        title: row.title,
        sessionRole: row.session_role,
        character: {
          name:
            typeof row.character_name === "string" ? row.character_name : "",
          iconPath:
            typeof row.character_icon_path === "string"
              ? row.character_icon_path
              : "",
        },
        isProcessing: row.run_state === "running",
        messageIndexes: [],
        inboundTurnIds: [],
        sentMessageIndexes: [],
      },
    ]),
  );
  const savedRows = db
    .prepare(
      "SELECT seq, created_at FROM session_messages_v6 WHERE session_id = ? ORDER BY seq",
    )
    .all(source.sessionId) as { seq: number; created_at: string }[];
  const savedMessages = savedRows.map(({ seq }) => seq);
  if (!children.size)
    return { initialMessageIndexes: savedMessages, children: [] };

  const savedTimestamps = new Map(
    savedRows.map(({ seq, created_at }) => [seq, created_at]),
  );
  /** 対象 Main の保存履歴に現存するメッセージの seq だけを採用する。 */
  const saved = (seq: number | null) =>
    seq !== null && savedTimestamps.has(seq) ? seq : null;
  // このフレームに属する記録だけを反映し、Session のメタデータや実行状態は反映しない。
  /** 有効な日時を持つフレーム内の記録に限り、最後の活動時刻を前進させる。 */
  const touch = (frame: ConversationThread, timestamp: string | undefined) => {
    const time = timestamp === undefined ? NaN : Date.parse(timestamp);
    if (
      Number.isFinite(time) &&
      (frame.lastActivityAt === undefined || time > frame.lastActivityAt)
    )
      frame.lastActivityAt = time;
  };
  const turns = new Map(
    (
      db
        .prepare(
          "SELECT id, phase, user_message_seq, assistant_message_seq FROM session_turns_v6 WHERE session_id = ? AND auxiliary_session_id IS NULL",
        )
        .all(source.sessionId) as Turn[]
    ).map((turn) => [String(turn.id), turn]),
  );
  /** ID だけでなく incarnation も一致する子のフレームを取得する。 */
  const child = (id: string | undefined, incarnationId: string | undefined) => {
    const frame = id && children.get(id);
    return frame && frame.target.incarnationId === incarnationId
      ? frame
      : undefined;
  };
  /** 送信元 Turn を子フレームに結び付け、保存済みの応答を優先して送信位置を記録する。 */
  const addSent = (
    frame: ConversationThread,
    turnId: string | undefined,
    timestamp: string,
  ) => {
    const turn = turnId && turns.get(turnId);
    if (!turn) return;
    const index =
      saved(turn.assistant_message_seq) ?? saved(turn.user_message_seq);
    if (index !== null) frame.sentMessageIndexes.push(index);
    touch(frame, timestamp);
  };
  /** 配送記録が、今投影している Main の同一 incarnation 宛てか判定する。 */
  const receivedHere = (origin: Origin) =>
    origin.targetSessionId === source.sessionId &&
    origin.targetIncarnationId === source.incarnationId;

  const inbound = db
    .prepare(
      `SELECT turn_id, input_turn_id, user_message_seq, created_at,
      json_extract(COALESCE(dispatched_json, accepted_json), '$.origin') AS origin
    FROM session_turn_queue_v6 WHERE session_id=? AND auxiliary_session_id IS NULL AND incarnation_id=? AND origin IS NOT NULL`,
    )
    .iterate(source.sessionId, source.incarnationId) as Iterable<Inbound>;
  for (const row of inbound) {
    const origin: Origin = JSON.parse(row.origin);
    if (
      origin.kind !== "session" ||
      origin.operation !== "send" ||
      origin.actorKind !== "main" ||
      !receivedHere(origin)
    )
      continue;
    const frame = child(origin.actorSessionId, origin.actorIncarnationId);
    if (!frame) continue;
    const seq = saved(row.user_message_seq);
    touch(frame, row.created_at);
    if (seq !== null) {
      frame.messageIndexes.push(seq);
      touch(frame, savedTimestamps.get(seq));
    }
    // キューに入った追加入力は、その送信者に属する。Turn の通常応答には含めない。
    const turn =
      row.turn_id && row.input_turn_id === null
        ? turns.get(row.turn_id)
        : undefined;
    if (
      turn &&
      turn.user_message_seq === row.user_message_seq &&
      (seq !== null || row.user_message_seq === null)
    ) {
      frame.inboundTurnIds.push(String(turn.id));
      const response = saved(turn.assistant_message_seq);
      if (response !== null) {
        frame.messageIndexes.push(response);
        touch(frame, savedTimestamps.get(response));
      }
    }
  }

  // GUI 入力をシーケンス順にたどる。返信や後続の Coordination が、
  // 所属を別のメッセージから継承したメッセージを参照することがあるため。
  const membership = new Map<number, ConversationThread | null>();
  for (const frame of children.values()) {
    for (const seq of frame.messageIndexes) {
      if (!membership.has(seq)) membership.set(seq, frame);
      else if (membership.get(seq) !== frame) membership.set(seq, null);
    }
  }
  const gui = db
    .prepare(
      `SELECT q.turn_id, q.input_turn_id IS NOT NULL AS additional, q.user_message_seq AS user_message_seq, q.created_at,
      q.accepted_json -> '$.request.mainConversationFrame' AS frame,
      m.body -> '$.replyTo' AS reply,
      (json_extract(q.accepted_json, '$.coordination.id') IS NOT NULL OR json_extract(q.accepted_json, '$.retrySource.turnId') IS NOT NULL) AS inherited,
      origin_turn.user_message_seq AS origin_start_seq
    FROM session_turn_queue_v6 q
    JOIN session_messages_v6 m ON m.session_id=q.session_id AND m.seq=q.user_message_seq AND m.role='user'
    LEFT JOIN coordination_records_v7 c ON c.id=json_extract(q.accepted_json, '$.coordination.id')
      AND json_extract(q.accepted_json, '$.coordination.operation')='answer'
      AND json_extract(q.accepted_json, '$.coordination.targetKind')='main'
      AND json_extract(q.accepted_json, '$.coordination.actor.kind')='user'
      AND c.initiator_kind='main' AND c.initiator_session_id=q.session_id AND c.initiator_incarnation_id=q.incarnation_id
    LEFT JOIN session_turn_queue_v6 origin_receipt
      ON origin_receipt.id=COALESCE(json_extract(c.payload_json, '$.originReceiptId'), json_extract(q.accepted_json, '$.retrySource.receiptId'))
      AND origin_receipt.session_id=q.session_id AND origin_receipt.incarnation_id=q.incarnation_id
      AND origin_receipt.auxiliary_session_id IS NULL AND origin_receipt.input_turn_id IS NULL
      AND origin_receipt.turn_id=COALESCE(json_extract(c.payload_json, '$.initiatorTurnId'), json_extract(q.accepted_json, '$.retrySource.turnId'))
      AND (q.input_turn_id IS NULL OR origin_receipt.turn_id=q.turn_id
        OR q.input_turn_id='${collectedInputQueueId("")}' || q.turn_id)
    LEFT JOIN session_turns_v6 origin_turn ON origin_turn.id=CAST(origin_receipt.turn_id AS INTEGER)
      AND origin_receipt.turn_id=CAST(origin_turn.id AS TEXT) AND origin_turn.session_id=q.session_id
      AND origin_turn.auxiliary_session_id IS NULL AND origin_turn.user_message_seq=origin_receipt.user_message_seq
      AND (c.id IS NOT NULL OR (q.input_turn_id IS NULL AND origin_receipt.state='failed' AND origin_turn.phase='failed'
        AND json_extract(q.accepted_json, '$.retrySource.origin.targetSessionId')=q.session_id
        AND json_extract(q.accepted_json, '$.retrySource.origin.targetIncarnationId')=q.incarnation_id))
    WHERE q.session_id=? AND q.incarnation_id=? AND q.auxiliary_session_id IS NULL
      AND json_extract(q.accepted_json, '$.origin.kind')='gui'
      AND json_extract(q.accepted_json, '$.origin.operation')='send'
      AND json_extract(q.accepted_json, '$.origin.targetSessionId')=q.session_id
      AND json_extract(q.accepted_json, '$.origin.targetIncarnationId')=q.incarnation_id
      AND (q.input_turn_id IS NOT NULL OR json_extract(q.accepted_json, '$.request.submitSource')='composer'
        OR json_extract(q.accepted_json, '$.coordination.operation')='answer' OR json_extract(q.accepted_json, '$.retrySource') IS NOT NULL)
    UNION ALL
    SELECT json_extract(body, '$.turnInput.turnId'), 1, seq, created_at, NULL, NULL, 0, NULL
    FROM session_messages_v6 WHERE session_id=? AND role='user'
      AND json_extract(body, '$.turnInput.turnId') IS NOT NULL AND json_extract(body, '$.turnInput.queueId') IS NULL
      AND json_extract(body, '$.turnInput.origin') IS NULL AND json_extract(body, '$.turnInput.questionRequestId') IS NULL
    ORDER BY user_message_seq`,
    )
    .iterate(
      source.sessionId,
      source.incarnationId,
      source.sessionId,
    ) as Iterable<{
    turn_id: string | null;
    additional: number;
    user_message_seq: number;
    created_at: string;
    frame: string | null;
    reply: string | null;
    inherited: number;
    origin_start_seq: number | null;
  }>;
  const readAssistant = db.prepare(
    "SELECT 1 FROM session_messages_v6 WHERE session_id=? AND seq=? AND role='assistant'",
  );
  for (const row of gui) {
    const turn = row.turn_id && turns.get(row.turn_id);
    if (
      !turn ||
      turn.user_message_seq === null ||
      membership.has(row.user_message_seq) ||
      (row.additional
        ? turn.user_message_seq >= row.user_message_seq
        : turn.user_message_seq !== row.user_message_seq)
    )
      continue;
    let frame: ConversationThread | undefined;
    if (row.inherited) {
      if (
        row.origin_start_seq !== null &&
        row.origin_start_seq < row.user_message_seq
      ) {
        frame = membership.get(row.origin_start_seq) ?? undefined;
      }
    } else if (row.additional) {
      frame = membership.get(turn.user_message_seq) ?? undefined;
    } else if (row.frame !== null) {
      const target = mainSessionTargetSchema
        .nullable()
        .safeParse(JSON.parse(row.frame));
      if (target.success && target.data)
        frame = child(target.data.sessionId, target.data.incarnationId);
    } else if (row.reply !== null) {
      const reply = sessionReplySchema.safeParse(JSON.parse(row.reply));
      if (reply.success && "seq" in reply.data) {
        const reference = reply.data;
        const final = reference.finalAnswerTurnId
          ? turns.get(reference.finalAnswerTurnId)
          : undefined;
        if (
          reference.target.kind === "main" &&
          reference.target.sessionId === source.sessionId &&
          reference.target.incarnationId === source.incarnationId &&
          reference.seq < row.user_message_seq &&
          (reference.finalAnswerTurnId === undefined ||
            (final?.phase === "completed" &&
              final.assistant_message_seq === reference.seq &&
              readAssistant.get(source.sessionId, reference.seq)))
        ) {
          frame = membership.get(reference.seq) ?? undefined;
        }
      }
    }
    if (!frame) continue;
    if (!row.additional) frame.inboundTurnIds.push(String(turn.id));
    touch(frame, row.created_at);
    for (const seq of [
      row.user_message_seq,
      row.additional ? null : saved(turn.assistant_message_seq),
    ]) {
      if (seq === null || membership.has(seq)) continue;
      membership.set(seq, frame);
      frame.messageIndexes.push(seq);
      touch(frame, savedTimestamps.get(seq));
    }
  }

  const outbound = db
    .prepare(
      `SELECT session_id, incarnation_id, created_at, json_extract(accepted_json, '$.origin') AS origin
    FROM session_turn_queue_v6
    WHERE auxiliary_session_id IS NULL AND json_extract(accepted_json, '$.origin.kind')='session'
      AND json_extract(accepted_json, '$.origin.actorKind')='main'
      AND json_extract(accepted_json, '$.origin.actorSessionId')=?
      AND json_extract(accepted_json, '$.origin.actorIncarnationId')=?`,
    )
    .iterate(source.sessionId, source.incarnationId) as Iterable<Outbound>;
  for (const row of outbound) {
    const origin: Origin = JSON.parse(row.origin);
    if (
      origin.operation !== "send" ||
      origin.targetSessionId !== row.session_id ||
      origin.targetIncarnationId !== row.incarnation_id
    )
      continue;
    const frame = child(row.session_id, row.incarnation_id);
    if (frame) addSent(frame, origin.actorTurnId, row.created_at);
  }

  // 直接の Steer は子側に保存する。送信元の受領記録や子の返信としては保存しない。
  const steer = db
    .prepare(
      `SELECT session_id, created_at, json_extract(body, '$.turnInput.origin') AS origin
    FROM session_messages_v6 WHERE role='user' AND json_extract(body, '$.turnInput.queueId') IS NULL
      AND json_extract(body, '$.turnInput.origin.kind')='session'
      AND json_extract(body, '$.turnInput.origin.operation')='steer'
      AND json_extract(body, '$.turnInput.origin.actorKind')='main'
      AND json_extract(body, '$.turnInput.origin.actorSessionId')=?
      AND json_extract(body, '$.turnInput.origin.actorIncarnationId')=?`,
    )
    .iterate(source.sessionId, source.incarnationId) as Iterable<{
    session_id: string;
    created_at: string;
    origin: string;
  }>;
  for (const row of steer) {
    const origin: Origin = JSON.parse(row.origin);
    if (origin.targetSessionId !== row.session_id) continue;
    const frame = child(row.session_id, origin.targetIncarnationId);
    if (frame) addSent(frame, origin.actorTurnId, row.created_at);
  }

  const assigned = new Set(
    [...children.values()].flatMap((frame) => frame.messageIndexes),
  );
  /** フレームの保存 seq の重複を除き、履歴順に並べる。 */
  const indexes = (values: number[]) =>
    [...new Set(values)].sort((a, b) => a - b);
  return {
    initialMessageIndexes: savedMessages.filter((seq) => !assigned.has(seq)),
    children: [...children.values()].map((frame) => ({
      ...frame,
      messageIndexes: indexes(frame.messageIndexes),
      inboundTurnIds: [...new Set(frame.inboundTurnIds)],
      sentMessageIndexes: indexes(frame.sentMessageIndexes),
    })),
  };
}
