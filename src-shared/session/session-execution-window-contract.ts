import { z } from "zod";
import {
  conversationThreadsRequestSchema,
  conversationThreadsResultSchema,
} from "./conversation-threads.js";
import {
  executionOperationRequestSchemas,
  executionOperationResultSchemas,
} from "./session-execution-read.js";
import { SESSION_ROLE_VALUES } from "./session-role.js";
import { sessionTargetSchema, type SessionTarget } from "./session-target.js";

const id = z.string().min(1).max(256);
const nullableId = z.string().nullable();
const turnId = z.string().regex(/^[1-9]\d*$/);
const ok = { ok: z.literal(true) };
const sentScope = executionOperationRequestSchemas.list_sent_deliveries.pick({
  target: true,
  messageSeqs: true,
  liveTurnIds: true,
}).shape;
const deliveryItemSchema =
  executionOperationResultSchemas.list_sent_deliveries.shape.items.element;
const steerItemSchema =
  executionOperationResultSchemas.list_sent_steers.shape.items.element;
const origin = deliveryItemSchema.shape.origin;
const steerOrigin = steerItemSchema.shape.origin;
const displaySnapshot = origin.shape.actorSnapshot.unwrap();
const retrySource =
  executionOperationResultSchemas.get_execution.shape.retrySource
    .unwrap()
    .unwrap();
const coordinationDisplay =
  executionOperationResultSchemas.get_execution.shape.coordination.unwrap();

/** GUI の送信カード一覧で、受付と Steer の各系列から一度に返す最大件数。 */
export const SENT_INSTRUCTION_CARD_PAGE_SIZE = 100;
/** GUI で必要になった送信本文をまとめて読み出す一回あたりの上限。 */
export const SENT_INSTRUCTION_BODY_BATCH_SIZE = 20;
const sentCardCursor = z
  .object({ sourceTurnId: turnId, sequence: z.number().int().nonnegative() })
  .strict();
const sentCardCursors = z
  .object({
    receipts: sentCardCursor.nullable(),
    steers: sentCardCursor.nullable(),
  })
  .strict();
const sentBodyReference = sentCardCursor.extend({
  recipient: sessionTargetSchema,
});
const sentBodyKey = z.union([
  sentBodyReference.extend({ receiptId: id }),
  sentBodyReference.extend({ messageSeq: z.number().int().nonnegative() }),
]);
/** 送信元 Turn・行の連番・受信先に加え、受付 ID または受信メッセージ連番で本文を照合するキー。 */
export type SentInstructionBodyKey = z.infer<typeof sentBodyKey>;
const sentWindowRequestSchemas = {
  list_sent_instruction_cards: z
    .object({ ...sentScope, cursors: sentCardCursors.optional() })
    .strict(),
  read_sent_instruction_bodies: z
    .object({
      ...sentScope,
      cards: z.array(sentBodyKey).min(1).max(SENT_INSTRUCTION_BODY_BATCH_SIZE),
    })
    .strict(),
};
/** 指定した表示範囲の送信カード一覧を読む要求。受付と Steer の取得位置を個別に指定できる。 */
export type SentInstructionCardRequest = z.infer<
  typeof sentWindowRequestSchemas.list_sent_instruction_cards
>;
/** 指定した表示範囲に属する送信カードの保存済み本文を、照合キーでまとめて読む要求。 */
export type SentInstructionBodyRequest = z.infer<
  typeof sentWindowRequestSchemas.read_sent_instruction_bodies
>;
/** 公開の読取に加え、送信カード・スレッド一覧・入力表示の GUI 専用要求を検証するスキーマ。 */
export const executionWindowRequestSchemas = {
  ...executionOperationRequestSchemas,
  ...sentWindowRequestSchemas,
  read_conversation_threads: conversationThreadsRequestSchema,
  /** GUI 専用。実行の詳細を読まず、指定された保存済み入力 1 件を表示する。 */
  read_turn_input_display: executionOperationRequestSchemas.get_execution,
};
/** Session Window から実行読取を呼び出すときの操作名。 */
export type ExecutionWindowReadOperation =
  keyof typeof executionWindowRequestSchemas;
/** IPC で実行読取を呼ぶ際の対象 Session、操作名、操作に渡す入力を束ねる。 */
export type ExecutionReadInput = {
  target: SessionTarget;
  operation: ExecutionWindowReadOperation;
  request: z.infer<
    (typeof executionWindowRequestSchemas)[ExecutionWindowReadOperation]
  >;
};
// 役割は会話画面の識別にだけ使い、公開の実行照会には追加しない。
const windowSnapshot = displaySnapshot
  .extend({ sessionRole: z.enum(SESSION_ROLE_VALUES).optional() })
  .optional();
const windowSnapshots = {
  actorSnapshot: windowSnapshot,
  targetSnapshot: windowSnapshot,
};
const windowOrigin = origin.extend(windowSnapshots);
const windowSteerOrigin = steerOrigin.extend(windowSnapshots);
const sentInstructionCard = z.union([
  deliveryItemSchema.omit({ text: true, coordination: true }).extend({
    origin: windowOrigin,
    coordination: coordinationDisplay.pick({ id: true }).optional(),
    managedCall: z.literal(true).optional(),
  }),
  steerItemSchema.omit({ text: true }).extend({ origin: windowSteerOrigin }),
]);
const sentInstructionBody = z.object({
  sequence: sentCardCursor.shape.sequence,
  kind: z.enum(["receipt", "steer"]),
  text: z.string(),
  consultation: z.string().optional(),
});
/** 送信受付または Steer の一覧表示用メタデータ。入力本文を含まず、相談通知は ID のみを持つ。 */
export type SentInstructionCard = z.infer<typeof sentInstructionCard>;
/** 照合できた送信カードの表示本文。受付と Steer を区別し、該当する場合は相談本文を含む。 */
export type SentInstructionBody = z.infer<typeof sentInstructionBody>;
/** GUI が受け取る読取成功応答。公開結果に加え、本文を除いた送信カードと後から読む本文の応答を定める。 */
export const executionWindowResultSchemas = {
  ...executionOperationResultSchemas,
  read_conversation_threads: conversationThreadsResultSchema,
  read_turn_input_display: z.object({
    ...ok,
    origin: z.union([windowOrigin, windowSteerOrigin]).nullable(),
    managedCall: z.literal(true).optional(),
    managedResultSenders: z
      .array(
        z.object({
          childSessionId: id,
          childIncarnationId: id,
          name: z.string(),
          iconPath: z.string(),
          theme: z.object({ main: z.string(), sub: z.string() }).nullable(),
        }),
      )
      .optional(),
    retrySource: retrySource
      .extend({ origin: windowOrigin })
      .nullable()
      .optional(),
    retryInputUnchanged: z.boolean().nullable(),
    senderTheme: z.object({ main: z.string(), sub: z.string() }).nullable(),
    coordination: coordinationDisplay
      .extend({ fileSessionId: id.optional() })
      .optional(),
    receiptId: nullableId,
    receiptState: nullableId,
    turnId: nullableId,
    turnState: nullableId,
    isFixedStart: z.boolean(),
  }),
  list_sent_instruction_cards: z.object({
    ...ok,
    items: z
      .array(sentInstructionCard)
      .max(2 * SENT_INSTRUCTION_CARD_PAGE_SIZE),
    cursors: sentCardCursors,
  }),
  read_sent_instruction_bodies: z.object({
    ...ok,
    items: z.array(sentInstructionBody).max(SENT_INSTRUCTION_BODY_BATCH_SIZE),
  }),
};

/** 操作に対応した実行履歴、または作用がなかったことを示す読み取り失敗。 */
export type SessionExecutionReadResult<K extends ExecutionWindowReadOperation> =
  | z.infer<(typeof executionWindowResultSchemas)[K]>
  | { ok: false; code: string; message: string; effect: "none" };

/** 実行情報を表示するウィンドウへ公開する、操作別の読み取りAPI。 */
export type SessionExecutionWindowApi = {
  /** ウィンドウ所有Sessionと操作を指定し、操作に対応する型の入力と結果を受け渡す。 */
  readSessionExecution<K extends ExecutionWindowReadOperation>(
    ownerSessionId: string,
    operation: K,
    request: z.infer<(typeof executionWindowRequestSchemas)[K]>,
  ): Promise<SessionExecutionReadResult<K>>;
};
