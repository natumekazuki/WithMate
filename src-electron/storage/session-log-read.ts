import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import { conversationPeerKey } from "../../src-shared/session/conversation-threads.js";
import { SESSION_HISTORY_DEFAULT_LIST_LIMIT } from "../../src-shared/session-history/session-history-contract.js";
import {
  sessionLogRequestSchema,
  sessionLogResultSchema,
} from "../../src-shared/session/session-log-read.js";
import {
  sessionTargetMainId,
  type MainSessionTarget,
  type SessionTarget,
} from "../../src-shared/session/session-target.js";
import type { SessionTurnQueueOrigin } from "../../src-shared/session/session-turn-queue.js";
import { readySessionClause } from "../session/session-storage-v6.js";
import { readConversationThreads } from "./conversation-threads.js";
import {
  projectLogConversation,
  projectLogOperation,
} from "./session-history-read.js";

/** Main 同士の展開は保存済みの作成関係をたどり、root ID の一致だけでは参加とみなさない。 */
function readCrew(db: DatabaseSync, actorMainId: string) {
  return db
    .prepare(
      `WITH RECURSIVE crew(id, incarnation_id, parent_id, role, root_id, depth) AS (
        SELECT r.id, r.incarnation_id, NULL, r.session_role, r.id, 0
        FROM sessions_v6 a JOIN sessions_v6 r
          ON r.id = CASE WHEN NULLIF(TRIM(a.parent_session_id), '') IS NULL THEN a.id ELSE a.root_session_id END
        WHERE a.id = ? AND NULLIF(TRIM(r.parent_session_id), '') IS NULL AND ${readySessionClause("r.id")}
        UNION ALL
        SELECT s.id, s.incarnation_id, s.parent_session_id, s.session_role, p.root_id, p.depth + 1
        FROM crew p JOIN sessions_v6 s ON s.parent_session_id = p.id
        WHERE s.root_session_id = p.root_id
          AND s.created_by_session_id = p.id AND s.session_kind = 'default'
          AND ((p.role = 'overall-coordinator' AND s.session_role IN ('task-coordinator', 'executor'))
            OR (p.role = 'task-coordinator' AND s.session_role = 'executor'))
          AND ${readySessionClause("s.id")}
      )
      SELECT id, incarnation_id, parent_id FROM crew ORDER BY depth`,
    )
    .all(actorMainId)
    .map((row) => {
      const { id, incarnation_id, parent_id } = row as {
        id: string;
        incarnation_id: string;
        parent_id: string | null;
      };
      const target: MainSessionTarget = {
        kind: "main",
        sessionId: id,
        incarnationId: incarnation_id.trim() || `legacy:${id}`,
      };
      return { target, parentId: parent_id };
    });
}

/** 開窓や通常一覧のフィルターではなく、現存する Main に保存された Auxiliary を採用する。 */
function readAuxiliaries(
  db: DatabaseSync,
  mains: Map<string, MainSessionTarget>,
) {
  return db
    .prepare(
      `SELECT a.id, a.parent_session_id, a.created_at,
         COALESCE(json_extract(a.creation_context_json, '$.parentIncarnationId'),
           CASE json_extract(m.caller_json, '$.kind')
             WHEN 'main' THEN json_extract(m.caller_json, '$.incarnationId')
             WHEN 'auxiliary' THEN json_extract(m.caller_json, '$.mainIncarnationId')
           END) AS saved_parent_incarnation
       FROM auxiliary_sessions a LEFT JOIN managed_subagent_callers m ON m.child_session_id = a.id
       WHERE a.parent_session_id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify([...mains.keys()]))
    .flatMap((row): SessionTarget[] => {
      const { id, parent_session_id, created_at, saved_parent_incarnation } =
        row as {
          id: string;
          parent_session_id: string;
          created_at: string;
          saved_parent_incarnation: string | null;
        };
      const mainIncarnationId = mains.get(parent_session_id)!.incarnationId;
      if (
        saved_parent_incarnation !== null &&
        saved_parent_incarnation !== mainIncarnationId
      )
        return [];
      return [
        {
          kind: "auxiliary",
          sessionId: id,
          incarnationId: created_at,
          mainSessionId: parent_session_id,
          mainIncarnationId,
        },
      ];
    });
}

const conversation = 2;
const operation = 3;
const sources = [
  "receipt_accepted",
  "turn_started",
  "conversation",
  "operation",
  "turn_finished",
  "receipt_state",
] as const;
const timestampSources = [
  "receipt_created",
  "turn_started",
  "message_saved",
  "message_saved",
  "turn_completed",
  "receipt_updated",
] as const;
const terminalStates = "'completed', 'failed', 'canceled', 'interrupted'";
const operationArray =
  "COALESCE(m.artifact_body, CASE WHEN json_valid(m.body) THEN json_extract(m.body, '$.artifact') END)";
const validOperation =
  "CASE WHEN j.type = 'object' THEN LENGTH(TRIM(json_extract(j.value, '$.type'))) > 0 AND json_type(j.value, '$.type') = 'text' END";
const tuple = z.tuple([
  z.number().int(),
  z
    .number()
    .int()
    .min(0)
    .max(sources.length - 1),
  z.string(),
  z.number().int().nonnegative(),
  z.number().int().nonnegative(),
]);
const position = z.tuple([z.literal(1), z.string(), tuple]);
/** 時刻・種類・保存元個体・元行・行内位置の辞書順。日時以外は同時刻の決定順にだけ使う。 */
type LogPosition = z.infer<typeof tuple>;
/** SQLite がページ境界を適用して返す、本文を含まないログ位置。 */
type LogKey = {
  time: number;
  source: number;
  owner_key: string;
  row_key: number;
  item_key: number;
};

/** 表示枠の会話と、所属を一意に確定できる関連ログの根拠。 */
type LogThread = {
  peer: MainSessionTarget | null;
  messages: number[];
  linkedMessages: number[];
  inboundTurns: string[];
};

const savedReceiptInput =
  "COALESCE(q.dispatched_json, q.accepted_json, q.captured_json)";
// 未開始の受付には保存 seq がない。選択を確認できる来歴だけを使い、未指定の枠は初期枠とみなさない。
const threadReceipt = `(
  q.user_message_seq IN (SELECT seq FROM frame_links)
  OR (q.user_message_seq IS NULL AND q.input_turn_id IS NULL AND (
    q.turn_id IN (SELECT CAST(id AS TEXT) FROM frame_turns)
    OR (q.turn_id IS NULL
      AND json_extract(${savedReceiptInput}, '$.origin.operation') = 'send'
      AND json_extract(${savedReceiptInput}, '$.origin.targetSessionId') = q.session_id
      AND json_extract(${savedReceiptInput}, '$.origin.targetIncarnationId') = q.incarnation_id
      AND EXISTS (
        SELECT 1 FROM frame f WHERE
          (json_extract(${savedReceiptInput}, '$.origin.kind') = 'session'
            AND json_extract(${savedReceiptInput}, '$.origin.actorKind') = 'main'
            AND json_extract(${savedReceiptInput}, '$.origin.actorSessionId') = f.json ->> '$.peer.sessionId'
            AND json_extract(${savedReceiptInput}, '$.origin.actorIncarnationId') = f.json ->> '$.peer.incarnationId')
          OR (json_extract(${savedReceiptInput}, '$.origin.kind') = 'gui' AND (
            (json_extract(${savedReceiptInput}, '$.request.mainConversationFrame.kind') = 'main'
              AND json_extract(${savedReceiptInput}, '$.request.mainConversationFrame.sessionId') = f.json ->> '$.peer.sessionId'
              AND json_extract(${savedReceiptInput}, '$.request.mainConversationFrame.incarnationId') = f.json ->> '$.peer.incarnationId')
            OR (json_type(f.json, '$.peer') = 'null'
              AND json_type(${savedReceiptInput}, '$.request.mainConversationFrame') = 'null'
              AND json_extract(${savedReceiptInput}, '$.request.submitSource') = 'composer'
              AND json_extract(${savedReceiptInput}, '$.coordination') IS NULL)
          ))
      )
    )
  ))
)`;

/** 位置は行が削除されても使えるが、別 Crew の位置として持ち込むことはできない。 */
function decodePosition(
  id: string | undefined,
  crewKey: string,
): LogPosition | undefined {
  if (id === undefined) return undefined;
  const bytes = Buffer.from(id, "base64url");
  if (bytes.toString("base64url") !== id)
    throw new Error("Invalid log position.");
  const [, crew, key] = position.parse(JSON.parse(bytes.toString("utf8")));
  if (crew !== crewKey)
    throw new Error("The log position belongs to another Crew.");
  return key;
}

/** 選択種類の時刻・キーだけを SQL でページ化し、プレビューに必要な本文や操作はページ確定後に読む。 */
function readPage(
  db: DatabaseSync,
  owners: SessionTarget[],
  request: z.infer<typeof sessionLogRequestSchema>,
  thread: LogThread | undefined,
  after: LogPosition | undefined,
  before: LogPosition | undefined,
  limit: number,
): LogKey[] {
  const types = request.types ?? ["conversation"];
  const inputs: SQLInputValue[] = [];
  const queries = [];
  for (const kind of ["main", "auxiliary"] as const) {
    const targets = owners.filter((target) => target.kind === kind);
    if (!targets.length) continue;
    const main = kind === "main";
    const owner = main ? "session_id" : "auxiliary_session_id";
    const table = main ? "session_messages_v6" : "auxiliary_session_messages";
    const messages = `FROM ${table} m JOIN ${kind} o ON m.${owner} = o.id`;
    const turns = `FROM session_turns_v6 t JOIN ${kind} o ON t.${owner} = o.id
      ${thread ? "AND t.id IN (SELECT id FROM frame_turns)" : ""}`;
    const receipts = `FROM session_turn_queue_v6 q JOIN ${kind} o
      ON q.${owner} = o.id AND q.incarnation_id = o.incarnation AND q.session_id = o.main_id
      ${main ? "AND q.auxiliary_session_id IS NULL" : ""}
      ${thread ? `AND ${threadReceipt}` : ""}`;
    if (types.includes("conversation")) {
      queries.push(
        `SELECT m.created_at, ${conversation}, o.owner_key, m.seq, 0 ${messages}
         WHERE m.role IN ('user','assistant')${thread ? " AND m.seq IN (SELECT seq FROM frame_messages)" : ""}`,
      );
    }
    if (types.includes("operation"))
      queries.push(
        `SELECT m.created_at, ${operation}, o.owner_key, m.seq, j.key ${messages},
         json_each(${operationArray}, '$.operationTimeline') j
         WHERE j.key >= 0 AND typeof(j.key) = 'integer' AND ${validOperation}
         ${thread ? "AND m.seq IN (SELECT seq FROM frame_links)" : ""}`,
      );
    if (types.includes("execution"))
      queries.push(
        `SELECT q.created_at, 0, o.owner_key, q.sequence, 0 ${receipts}`,
        `SELECT t.started_at, 1, o.owner_key, t.id, 0 ${turns}`,
        `SELECT t.completed_at, 4, o.owner_key, t.id, 0 ${turns} WHERE t.phase <> 'running' AND t.completed_at IS NOT NULL`,
        `SELECT q.updated_at, 5, o.owner_key, q.sequence, 0 ${receipts} WHERE q.state IN (${terminalStates})`,
      );
  }
  const frame = thread
    ? `frame(json) AS (VALUES (?)),
       frame_messages(seq) AS (SELECT value FROM frame, json_each(frame.json, '$.messages')),
       frame_links(seq) AS (SELECT value FROM frame, json_each(frame.json, '$.linkedMessages')),
       frame_turns(id) AS (
         SELECT t.id FROM session_turns_v6 t JOIN main o ON o.id = t.session_id
         WHERE t.auxiliary_session_id IS NULL AND (
           COALESCE(t.user_message_seq, t.assistant_message_seq) IN (SELECT seq FROM frame_links)
           OR (t.user_message_seq IS NULL AND CAST(t.id AS TEXT) IN (
             SELECT value FROM frame, json_each(frame.json, '$.inboundTurns')
           ))
         )
       ),`
    : "";
  const clauses = ["time IS NOT NULL"];
  for (const [operator, value] of [
    [">=", request.from],
    ["<=", request.to],
  ] as const) {
    if (value === undefined) continue;
    clauses.push(`time ${operator} session_activity_ms(?)`);
    inputs.push(value);
  }
  const order = "time, source, owner_key, row_key, item_key";
  for (const [operator, key] of [
    [">", after],
    ["<", before],
  ] as const) {
    if (!key) continue;
    clauses.push(`(${order}) ${operator} (?, ?, ?, ?, ?)`);
    inputs.push(...key);
  }
  return db
    .prepare(
      `WITH owners AS (
        SELECT value ->> 0 AS kind, value ->> 1 AS id, value ->> 2 AS incarnation,
          value ->> 3 AS main_id, value ->> 4 AS owner_key
        FROM json_each(?)
      ), main AS (SELECT * FROM owners WHERE kind = 'main'),
      auxiliary AS (SELECT * FROM owners WHERE kind = 'auxiliary'),
      ${frame}
      keys(stamp, source, owner_key, row_key, item_key) AS (${queries.join(" UNION ALL ")}),
      dated AS (SELECT session_activity_ms(stamp) AS time, source, owner_key, row_key, item_key FROM keys)
      SELECT * FROM dated WHERE ${clauses.join(" AND ")} ORDER BY ${order} LIMIT ?`,
    )
    .all(
      JSON.stringify(
        owners.map((owner) => [
          owner.kind,
          owner.sessionId,
          owner.incarnationId,
          sessionTargetMainId(owner),
          conversationPeerKey(owner),
        ]),
      ),
      ...(thread ? [JSON.stringify(thread)] : []),
      ...inputs,
      limit + 1,
    ) as LogKey[];
}

/** 選択済みの位置を公開形に投影する。受付のキャプチャや内部エラーは返さない。 */
function readItem(
  db: DatabaseSync,
  key: LogKey,
  target: SessionTarget,
  crewKey: string,
  own: boolean,
) {
  const { time, source, owner_key, row_key, item_key } = key;
  const common = {
    id: Buffer.from(
      JSON.stringify([
        1,
        crewKey,
        [time, source, owner_key, row_key, item_key],
      ]),
    ).toString("base64url"),
    timestamp: new Date(time).toISOString(),
    target,
    timestampSource: timestampSources[source],
  };
  const main = target.kind === "main";
  const owner = main ? "session_id" : "auxiliary_session_id";
  const receiptWhere = `${owner} = ? AND incarnation_id = ? AND session_id = ?
    ${main ? "AND auxiliary_session_id IS NULL" : ""}`;
  const receiptParams = [
    target.sessionId,
    target.incarnationId,
    sessionTargetMainId(target),
  ];
  if (source === 0 || source === 5) {
    const q = db
      .prepare(
        `SELECT id, state, turn_id, user_message_seq FROM session_turn_queue_v6
         WHERE ${receiptWhere} AND sequence = ?`,
      )
      .get(...receiptParams, row_key) as {
      id: string;
      state: string;
      turn_id: string | null;
      user_message_seq: number | null;
    };
    const turn =
      q.turn_id &&
      db
        .prepare(
          `SELECT id FROM session_turns_v6 WHERE ${owner} = ? AND CAST(id AS TEXT) = ?`,
        )
        .get(target.sessionId, q.turn_id);
    return {
      ...common,
      type: "execution",
      event: sources[source],
      ...(source === 5 ? { state: q.state } : {}),
      turnId: turn ? q.turn_id : null,
      receiptId: q.id,
      userMessageSeq: q.user_message_seq,
      assistantMessageSeq: null,
    };
  }
  if (source === 1 || source === 4) {
    const t = db
      .prepare(
        `SELECT phase, user_message_seq, assistant_message_seq FROM session_turns_v6 WHERE ${owner} = ? AND id = ?`,
      )
      .get(target.sessionId, row_key) as {
      phase: string;
      user_message_seq: number | null;
      assistant_message_seq: number | null;
    };
    const turnId = String(row_key);
    const receipt = db
      .prepare(
        `SELECT id FROM session_turn_queue_v6 WHERE ${receiptWhere}
        AND turn_id = ? AND input_turn_id IS NULL ORDER BY sequence DESC LIMIT 1`,
      )
      .get(...receiptParams, turnId) as { id: string } | undefined;
    return {
      ...common,
      type: "execution",
      event: sources[source],
      ...(source === 4 ? { state: t.phase } : {}),
      turnId,
      receiptId: receipt?.id ?? null,
      userMessageSeq: t.user_message_seq,
      assistantMessageSeq: source === 4 ? t.assistant_message_seq : null,
    };
  }
  const table = main ? "session_messages_v6" : "auxiliary_session_messages";
  const row =
    source === conversation
      ? (db
          .prepare(
            `SELECT seq, role,
          CASE WHEN json_valid(body) THEN body ELSE json_object('text', body) END AS body,
          CASE WHEN json_valid(body) THEN body ->> '$.turnInput.turnId' END AS additional_turn
          FROM ${table} WHERE ${owner} = ? AND seq = ?`,
          )
          .get(target.sessionId, row_key) as {
          seq: number;
          role: string;
          body: string;
          additional_turn: string | null;
        })
      : undefined;
  const turn = db
    .prepare(
      `SELECT id, assistant_message_seq FROM session_turns_v6 WHERE ${owner} = ?
      AND (user_message_seq = ? OR assistant_message_seq = ? OR id = ?)
      ORDER BY id DESC LIMIT 1`,
    )
    .get(target.sessionId, row_key, row_key, row?.additional_turn ?? null) as
    { id: number; assistant_message_seq: number | null } | undefined;
  const receipt = db
    .prepare(
      `SELECT id, user_message_seq,
      ${source === conversation ? `json_extract(${savedReceiptInput}, '$.origin')` : "NULL"} AS origin,
      ${source === conversation ? `json_extract(${savedReceiptInput}, '$.retrySource.origin.kind')` : "NULL"} AS retry_origin_kind
      FROM session_turn_queue_v6 q WHERE ${receiptWhere}
        AND (user_message_seq = ? OR (turn_id = ? AND input_turn_id IS NULL))
      ORDER BY (user_message_seq IS ?) DESC, sequence DESC LIMIT 1`,
    )
    .get(
      ...receiptParams,
      row_key,
      turn?.assistant_message_seq === row_key ? String(turn.id) : null,
      row_key,
    ) as
    | {
        id: string;
        user_message_seq: number | null;
        origin: string | null;
        retry_origin_kind: string | null;
      }
    | undefined;
  const linked = {
    ...common,
    messageSeq: row_key,
    turnId: turn ? String(turn.id) : null,
    receiptId: receipt?.id ?? null,
  };
  if (row) {
    const origin =
      receipt?.user_message_seq === row_key && receipt.origin
        ? (JSON.parse(receipt.origin) as SessionTurnQueueOrigin)
        : null;
    return {
      ...linked,
      type: "conversation",
      ...projectLogConversation(
        db,
        target,
        { table, owner },
        row,
        origin,
        receipt?.user_message_seq === row_key
          ? receipt.retry_origin_kind
          : null,
        own,
      ),
    };
  }
  const storedOperation = db
    .prepare(
      `SELECT COUNT(*) - 1 AS normalized_index,
         MAX(CASE WHEN j.key = ? THEN json_object(
           'id', j.value ->> '$.id', 'type', j.value ->> '$.type',
           'summary', j.value ->> '$.summary', 'status', j.value ->> '$.status',
           'exitCode', j.value ->> '$.exitCode'
         ) END) AS item,
         MAX(CASE WHEN j.key = ? THEN json_type(j.value, '$.details') = 'text' END) AS has_detail
       FROM ${table} m, json_each(${operationArray}, '$.operationTimeline') j
       WHERE m.${owner} = ? AND m.seq = ? AND j.key <= ? AND ${validOperation}`,
    )
    .get(item_key, item_key, target.sessionId, row_key, item_key) as {
    normalized_index: number;
    item: string;
    has_detail: number | null;
  };
  return {
    ...linked,
    type: "operation",
    operation: projectLogOperation(
      storedOperation.normalized_index,
      JSON.parse(storedOperation.item),
      storedOperation.has_detail === 1,
    ),
  };
}

/** 呼出元と範囲を同じ保存スナップショットで解決し、Crew 外の行をクエリ対象に入れない。 */
export function readSessionLogs(
  db: DatabaseSync,
  actor: SessionTarget,
  raw: unknown,
) {
  const parsed = sessionLogRequestSchema.safeParse(raw);
  if (!parsed.success)
    return {
      ok: false,
      code: "SESSION_INVALID_REQUEST",
      effect: "none",
      message: parsed.error.message,
    } as const;
  const request = parsed.data;
  const crew = readCrew(db, sessionTargetMainId(actor));
  const mains = new Map(crew.map(({ target }) => [target.sessionId, target]));
  const expandAux =
    request.scope !== "session" && request.includeAuxiliary !== false;
  const auxiliaries =
    expandAux ||
    actor.kind === "auxiliary" ||
    request.target?.kind === "auxiliary"
      ? readAuxiliaries(db, mains)
      : [];
  const byKey = new Map(
    [...mains.values(), ...auxiliaries].map((target) => [
      conversationPeerKey(target),
      target,
    ]),
  );
  const actorKey = conversationPeerKey(actor);
  if (!byKey.has(actorKey))
    return {
      ok: false,
      code: "SESSION_ACTOR_UNAVAILABLE",
      effect: "none",
      message: "The bound actor no longer exists in a saved Crew.",
    } as const;
  const crewKey = conversationPeerKey(
    crew.find(({ parentId }) => parentId === null)!.target,
  );
  const selected = request.target
    ? byKey.get(conversationPeerKey(request.target))
    : request.sessionId !== undefined
      ? mains.get(request.sessionId)
      : undefined;
  if (request.scope !== "crew" && !selected)
    return {
      ok: false,
      code: "SESSION_LOG_SCOPE_UNAVAILABLE",
      effect: "none",
      message:
        "The target does not identify a saved Session in the bound Crew.",
    } as const;

  let after: LogPosition | undefined, before: LogPosition | undefined;
  try {
    after = decodePosition(request.after, crewKey);
    before = decodePosition(request.before, crewKey);
  } catch {
    return {
      ok: false,
      code: "SESSION_LOG_INVALID_POSITION",
      effect: "none",
      message: "Use a log ID returned for the bound Crew.",
    } as const;
  }
  let frame: LogThread | undefined;
  if (request.thread !== undefined && selected?.kind === "main") {
    const projection = readConversationThreads(db, selected);
    const peer = request.thread;
    const child =
      peer &&
      projection.children.find(
        ({ target }) =>
          conversationPeerKey(peer) === conversationPeerKey(target),
      );
    if (peer && !child)
      return {
        ok: false,
        code: "EXECUTION_THREAD_UNAVAILABLE",
        effect: "none",
        message:
          "The peer does not identify an available thread of this Main Session.",
      } as const;
    const messages = child
      ? child.messageIndexes
      : projection.initialMessageIndexes;
    const otherFrames = projection.children.filter((entry) => entry !== child);
    const otherMessages = new Set(
      otherFrames.flatMap((entry) => entry.messageIndexes),
    );
    const otherTurns = new Set(
      otherFrames.flatMap((entry) => entry.inboundTurnIds),
    );
    frame = {
      peer,
      messages,
      linkedMessages: messages.filter((seq) => !otherMessages.has(seq)),
      inboundTurns: child
        ? child.inboundTurnIds.filter((id) => !otherTurns.has(id))
        : [],
    };
  }
  const selectedMains = new Set<string>();
  if (selected?.kind === "main") selectedMains.add(selected.sessionId);
  if (request.scope === "subtree")
    for (const { target, parentId } of crew)
      if (parentId && selectedMains.has(parentId))
        selectedMains.add(target.sessionId);
  const owners: SessionTarget[] =
    request.scope === "crew"
      ? [...mains.values(), ...(expandAux ? auxiliaries : [])]
      : request.scope === "session"
        ? [selected!]
        : [...selectedMains].map((id) => mains.get(id)!);
  if (expandAux && request.scope !== "crew")
    owners.push(
      ...auxiliaries.filter((target) =>
        selectedMains.has(sessionTargetMainId(target)),
      ),
    );
  const limit = request.limit ?? SESSION_HISTORY_DEFAULT_LIST_LIMIT;
  const rows = readPage(db, owners, request, frame, after, before, limit);
  const items = rows
    .slice(0, limit)
    .map((row) =>
      readItem(
        db,
        row,
        byKey.get(row.owner_key)!,
        crewKey,
        row.owner_key === actorKey,
      ),
    );
  return sessionLogResultSchema.parse({
    ok: true,
    items,
    hasMore: rows.length > limit,
    nextAfter: items.at(-1)?.id ?? null,
  });
}
