import { z } from "zod";
import { SESSION_ROLE_VALUES } from "./session-role.js";
import {
  sessionCommandCheckInSchema,
  sessionCommandCompletionSchema,
} from "./session-command.js";
import { sessionTargetSchema, type SessionTarget } from "./session-target.js";
import { sessionHistoryOperationRequestSchemas } from "../session-history/session-history-contract.js";
import { providerOutputSchema } from "./provider-output.js";
import {
  conversationThreadsRequestSchema,
  conversationThreadsResultSchema,
  mainConversationThreadSchema,
} from "./conversation-threads.js";
import { sessionReplySchema } from "./session-reply.js";
import { CODEX_SANDBOX_MODE_VALUES } from "../settings/codex-sandbox-mode.js";
import { sessionScheduleActorSchema } from "./session-schedule.js";
import { localPrReviewNoticeSchema } from "../local-pr/local-pr-review-notice.js";

const id = z.string().min(1).max(256);
const turnId = z.string().regex(/^[1-9]\d*$/);
const page = {
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(100).optional(),
};
const reference = {
  target: sessionTargetSchema,
  receiptId: id.optional(),
  turnId: z
    .string()
    .regex(/^[1-9]\d*$/)
    .optional(),
  messageSeq: z.number().int().nonnegative().optional(),
};
const sentScope = {
  target: sessionTargetSchema,
  messageSeqs: z.array(z.number().int().nonnegative()).max(180),
  liveTurnIds: z.array(turnId).max(1).optional(),
};
const sentRequest = z
  .object({
    ...sentScope,
    cursor: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(1).max(20).optional(),
  })
  .strict();
/** 指定の Session で実行の参照キーを一つだけ受け付け、操作固有の入力項目を加える。 */
const exactReference = <T extends z.ZodRawShape>(extra: T) =>
  z
    .object({ ...reference, ...extra })
    .strict()
    .refine((value) => {
      const ref = value as {
        receiptId?: string;
        turnId?: string;
        messageSeq?: number;
      };
      return (
        [ref.receiptId, ref.turnId, ref.messageSeq].filter(
          (value) => value !== undefined,
        ).length === 1
      );
    }, "Specify exactly one receiptId, WithMate turnId or saved messageSeq.");
/** Session 管理ツールの履歴・実行読取入力。個別実行は受付 ID、WithMate Turn ID、保存済みメッセージ連番のいずれかで指定する。 */
export const executionOperationRequestSchemas = {
  list_issued_coordinations: z
    .object({
      target: sessionTargetSchema,
      messageSeqs: z.array(z.number().int().nonnegative()).max(180),
      liveTurnIds: z
        .array(z.string().regex(/^[1-9]\d*$/))
        .max(1)
        .optional(),
      cursor: id.optional(),
      limit: z.number().int().min(1).max(20).optional(),
    })
    .strict(),
  list_sent_deliveries: sentRequest,
  list_sent_steers: sentRequest,
  list_messages: sessionHistoryOperationRequestSchemas.list_messages.extend({
    target: sessionTargetSchema,
    thread: mainConversationThreadSchema
      .optional()
      .describe(
        "Main owner only: null for its initial conversation, or the exact direct peer Main SessionTarget. Omit for the entire target history. Does not change the history owner.",
      ),
  }),
  get_message: sessionHistoryOperationRequestSchemas.get_message.extend({
    target: sessionTargetSchema,
  }),
  list_operations: sessionHistoryOperationRequestSchemas.list_operations.extend(
    { target: sessionTargetSchema },
  ),
  get_operation_detail:
    sessionHistoryOperationRequestSchemas.get_operation_detail.extend({
      target: sessionTargetSchema,
    }),
  list_executions: z
    .object({
      target: sessionTargetSchema,
      kind: z.enum(["receipts", "turns"]).optional(),
      ...page,
    })
    .strict(),
  get_execution: exactReference({}),
  list_execution_inputs: exactReference({
    ...page,
    state: z.enum(["confirmed", "unresolved", "not-sent"]).optional(),
  }),
  get_execution_input: exactReference({
    seq: z.number().int().nonnegative().optional(),
    stage: z.enum(["original", "comparison"]).optional(),
    offset: z.number().int().nonnegative().optional(),
    maxChars: z.number().int().min(1).max(100000).optional(),
    expectedInput: z.string().max(4096).optional(),
  }),
  list_execution_outputs: exactReference(page),
  get_execution_output: exactReference({
    index: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative().optional(),
    maxChars: z.number().int().min(1).max(100000).optional(),
  }),
  list_execution_operations: exactReference(
    sessionHistoryOperationRequestSchemas.list_operations.omit({ seq: true })
      .shape,
  ),
  get_execution_operation_detail: exactReference(
    sessionHistoryOperationRequestSchemas.get_operation_detail.omit({
      seq: true,
    }).shape,
  ),
} as const;
/** GUI 専用の読取を除く、公開の履歴・実行読取操作名。 */
export type ExecutionReadOperation =
  keyof typeof executionOperationRequestSchemas;
/** 公開の履歴・実行読取で、各操作のスキーマが受け付ける入力のいずれか。 */
export type ExecutionReadRequest = z.infer<
  (typeof executionOperationRequestSchemas)[ExecutionReadOperation]
>;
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
const nullableId = z.string().nullable();
const summary = z.object({
  entry: z
    .object({
      receiptId: id,
      inputSeq: z.number().nullable(),
      kind: z.enum(["start", "additional"]),
      stage: z.enum(["fixed", "planned", "not-fixed"]),
      comparison: z.enum(["unchanged", "changed", "unknown"]),
      detail: z.object({
        operation: z.literal("get_execution_input"),
        receiptId: id,
      }),
    })
    .nullable(),
  startChanged: z.boolean().nullable(),
  additional: z.object({
    confirmedCount: z.number().int().nonnegative(),
    references: z.array(z.object({ seq: z.number().int().nonnegative() })),
    referencesNextOffset: z.number().nullable(),
    unresolved: z.array(
      z.object({
        seq: z.number().nullable(),
        receiptId: id.optional(),
        state: z.enum(["pending", "unknown"]),
      }),
    ),
    unresolvedCount: z.number(),
    unresolvedNextOffset: z.number().nullable(),
    notSent: z.array(z.object({ seq: z.number() })),
    notSentCount: z.number(),
    notSentNextOffset: z.number().nullable(),
    coverage: z.enum(["recorded", "unknown"]),
  }),
});
const displaySnapshot = z.object({
  sessionTitle: z.string(),
  character: z.object({
    id: z.string(),
    name: z.string(),
    iconPath: z.string(),
    description: z.string().optional(),
  }),
});
const origin = z.object({
  kind: z.enum([
    "gui",
    "session",
    "local-pr-ci",
    "local-pr-review",
    "schedule",
    "command",
    "command-check-in",
  ]),
  actorKind: z.enum(["main", "auxiliary"]).optional(),
  actorSessionId: id.optional(),
  actorIncarnationId: id.optional(),
  actorTurnId: id.optional(),
  actorMainSessionId: id.optional(),
  subagentResults: z
    .array(
      z.object({
        childSessionId: id,
        childIncarnationId: id,
        turnId: id.nullable(),
        requestId: id.nullable(),
        provider: id,
      }),
    )
    .optional(),
  subagentRequest: z.object({ requestId: id }).optional(),
  localPrReview: localPrReviewNoticeSchema.optional(),
  command: sessionCommandCompletionSchema.optional(),
  commandCheckIn: sessionCommandCheckInSchema.optional(),
  schedule: z
    .object({
      id,
      occurrenceAt: z.string(),
      attempt: z.number().int().min(1),
      registrar: sessionScheduleActorSchema,
      previousReceiptId: id.optional(),
    })
    .optional(),
  actorSnapshot: displaySnapshot.optional(),
  deliveryTiming: z.enum(["immediate", "after_source_turn"]).optional(),
  sourceTurnPhase: z.enum(["completed", "failed", "canceled"]).optional(),
  operation: z.literal("send"),
  targetSessionId: id,
  targetIncarnationId: id,
  targetSnapshot: displaySnapshot.optional(),
});
const retrySource = z.object({
  receiptId: id,
  turnId: nullableId,
  origin,
  changedSinceAcceptance: z.boolean(),
  userEdited: z.literal(true).optional(),
});
const description = z.object({
  origin: origin.nullable(),
  retrySource: retrySource.nullable().optional(),
  receiptId: nullableId,
  receiptState: nullableId,
  turnId: nullableId,
  turnState: nullableId,
  resultState: z.enum([
    "not-started",
    "unknown",
    "running",
    "not-saved",
    "saved",
    "partial",
  ]),
  userMessageSeq: z.number().nullable(),
  assistantMessageSeq: z.number().nullable(),
  inputs: summary,
});
const steerOrigin = origin
  .omit({
    deliveryTiming: true,
    sourceTurnPhase: true,
    subagentResults: true,
    subagentRequest: true,
    command: true,
    commandCheckIn: true,
  })
  .extend({
    kind: z.literal("session"),
    operation: z.literal("steer"),
    actorKind: z.enum(["main", "auxiliary"]),
    actorSessionId: id,
    actorIncarnationId: id,
    actorTurnId: id,
  });
const resultPage = {
  items: z.array(z.unknown()),
  total: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable(),
};
const textPiece = {
  text: z.string(),
  offset: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable(),
  totalChars: z.number().int().nonnegative(),
};
const ok = { ok: z.literal(true) };
const coordinationDisplay = z.object({
  id,
  text: z.string(),
  consultation: z.string().optional(),
});
const publicAttachments = z.array(
  z.object({
    id: z.string(),
    kind: z.enum(["file", "folder", "image"]),
    name: z.string(),
    reference: z.string(),
  }),
);
const inputPiece = z.object({
  ...ok,
  ...textPiece,
  attachments: publicAttachments,
});
const outputUnit = providerOutputSchema.shape.units.element;
const executionSettings = z.object({
  source: z.enum(["input", "turn"]),
  provider: z.string(),
  model: z.string(),
  approvalMode: z.string(),
  reasoningEffort: z.string(),
  codexSandboxMode: z.string(),
  providerSandboxMode: z.enum(CODEX_SANDBOX_MODE_VALUES).optional(),
  codexReviewer: z.string().nullable(),
  codexSpeed: z.string().nullable(),
  customAgentName: z.string().nullable(),
  withMateReviewerExplicit: z.literal(true).optional(),
});
/** 公開の実行読取の成功応答を操作別に検証する。受付・実行の状態と保存済みの入力、出力、操作詳細を区別する。 */
export const executionOperationResultSchemas = {
  list_sent_steers: z.object({
    ...ok,
    items: z.array(
      z.object({
        sequence: z.number().int().nonnegative(),
        sourceTurnId: id,
        sourceMessageSeq: z.number().nullable(),
        target: sessionTargetSchema,
        messageSeq: z.number().int().nonnegative(),
        state: z.enum(["pending", "confirmed", "unknown", "not-sent"]),
        origin: steerOrigin,
        text: z.string(),
      }),
    ),
    nextCursor: z.number().int().nonnegative().nullable(),
  }),
  list_issued_coordinations: z.object({
    ...ok,
    items: z.array(
      z.object({
        id,
        sourceTurnId: id,
        sourceMessageSeq: z.number().nullable(),
        consultation: z.string(),
      }),
    ),
    nextCursor: id.nullable(),
  }),
  list_sent_deliveries: z.object({
    ...ok,
    items: z.array(
      z.object({
        receiptId: id,
        sequence: z.number().int().nonnegative(),
        sourceTurnId: id,
        sourceMessageSeq: z.number().nullable(),
        sourceDisplayPosition: z
          .number()
          .int()
          .nonnegative()
          .nullable()
          .optional(),
        target: sessionTargetSchema,
        state: z.enum([
          "queued",
          "starting",
          "running",
          "completed",
          "failed",
          "canceled",
          "interrupted",
        ]),
        origin,
        text: z.string(),
        replyTo: sessionReplySchema.optional(),
        coordination: coordinationDisplay.optional(),
      }),
    ),
    nextCursor: z.number().int().nonnegative().nullable(),
  }),
  list_messages: z
    .object({
      ...ok,
      window: z.object({ fromSeq: z.number(), toSeq: z.number() }),
      ...resultPage,
    })
    .passthrough(),
  get_message: z
    .object({
      ...ok,
      seq: z.number(),
      role: z.enum(["user", "assistant"]),
      turn: z.unknown(),
      ...textPiece,
    })
    .passthrough(),
  list_operations: z
    .object({
      ...ok,
      seq: z.number(),
      section: z.string(),
      artifactDetailSaved: z.boolean(),
      ...resultPage,
    })
    .passthrough(),
  get_operation_detail: z.union([
    z
      .object({
        ...ok,
        seq: z.number(),
        kind: z.string(),
        index: z.number(),
        ...textPiece,
      })
      .passthrough(),
    z
      .object({
        ...ok,
        seq: z.number(),
        kind: z.literal("changed_file"),
        index: z.number(),
        rows: z.array(z.unknown()),
        offset: z.number(),
        nextOffset: z.number().nullable(),
        totalRows: z.number(),
      })
      .passthrough(),
  ]),
  list_executions: z
    .object({
      ...ok,
      kind: z.enum(["receipts", "turns"]),
      ...resultPage,
      items: z.array(description),
    })
    .passthrough(),
  get_execution: description
    .extend({
      ...ok,
      coordination: coordinationDisplay.optional(),
      executionSettings: executionSettings.nullable(),
      senderTheme: z
        .object({ main: z.string(), sub: z.string() })
        .nullable()
        .optional(),
      output: z
        .object({
          finality: z.enum(["identified", "none", "unknown"]),
          unitCount: z.number().int().nonnegative(),
          textChars: z.number().int().nonnegative(),
          artifactSaved: z.boolean(),
        })
        .nullable(),
    })
    .passthrough(),
  list_execution_inputs: description
    .extend({
      ...ok,
      ...resultPage,
      items: z.array(
        z.object({
          seq: z.number().int().nonnegative().nullable(),
          kind: z.enum(["start", "additional"]),
          textChars: z.number().int().nonnegative().nullable(),
          attachments: publicAttachments.nullable(),
          queueId: nullableId.optional(),
          state: z
            .enum(["confirmed", "pending", "unknown", "not-sent"])
            .optional(),
          inputOrigin: steerOrigin.nullable().optional(),
        }),
      ),
    })
    .passthrough(),
  get_execution_input: description
    .extend({
      ...ok,
      ...textPiece,
      inputOrigin: steerOrigin.nullable().optional(),
      attachments: publicAttachments,
      expectedInput: z.string(),
      originalKnown: z.boolean(),
      inputPair: z.object({
        original: inputPiece.nullable(),
        comparison: inputPiece.nullable(),
      }),
    })
    .passthrough(),
  list_execution_outputs: description
    .extend({
      ...ok,
      ...resultPage,
      items: z.array(
        outputUnit.extend({
          index: z.number().int().nonnegative(),
          textChars: z.number().int().nonnegative(),
        }),
      ),
      finality: z.enum(["identified", "none", "unknown"]),
    })
    .passthrough(),
  get_execution_output: description
    .extend({
      ...ok,
      ...textPiece,
      unit: outputUnit,
      finality: z.enum(["identified", "none", "unknown"]),
    })
    .passthrough(),
  list_execution_operations: description
    .extend({
      ...ok,
      seq: z.number(),
      section: z.string(),
      ...resultPage,
      artifactDetailSaved: z.boolean(),
    })
    .passthrough(),
  get_execution_operation_detail: z.union([
    description
      .extend({
        ...ok,
        seq: z.number(),
        kind: z.string(),
        index: z.number(),
        ...textPiece,
      })
      .passthrough(),
    description
      .extend({
        ...ok,
        seq: z.number(),
        kind: z.literal("changed_file"),
        index: z.number(),
        rows: z.array(z.unknown()),
        offset: z.number(),
        nextOffset: z.number().nullable(),
        totalRows: z.number(),
      })
      .passthrough(),
  ]),
} as const;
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
  executionOperationResultSchemas.list_sent_deliveries.shape.items.element
    .omit({ text: true, coordination: true })
    .extend({
      origin: windowOrigin,
      coordination: coordinationDisplay.pick({ id: true }).optional(),
      managedCall: z.literal(true).optional(),
    }),
  executionOperationResultSchemas.list_sent_steers.shape.items.element
    .omit({
      text: true,
    })
    .extend({ origin: windowSteerOrigin }),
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
/** Session MCP に表示する読取操作の説明。保存済み情報の参照方法、ページ送り、履歴の欠落時の扱いを伝える。 */
export const EXECUTION_OPERATION_DESCRIPTIONS: Record<
  ExecutionReadOperation,
  string
> = {
  list_sent_steers:
    "Direct Steer inputs from recorded source Turns by message cursor, with text, recipient messageSeq and delivery state, not completion. For queued messages use list_sent_deliveries.",
  list_issued_coordinations:
    "Consultations issued in Turns linked to selected messages or a live Turn, even without receipts. Page by record ID (max 20).",
  list_sent_deliveries:
    "Accepted sends from Turns linked to messageSeqs or a live Turn. Page by receipt cursor for original text and available Coordination snapshots. Delivery is not completion.",
  list_messages:
    "Page saved previews across Crews, even without Turn links. Main thread: omit for all, null for initial or exact peer Main. Paging filters rows but keeps owner seqs.",
  get_message: "Read a saved message in UTF-16 pages. Turn link may be null.",
  list_operations:
    "Preview operations, files or checks for a saved message, even without a Turn.",
  get_operation_detail:
    "Page saved artifact or elicitation details by message. Unsaved details fail.",
  list_executions:
    "Page receipts and Turns across Crews, including unpaired records.",
  get_execution:
    "Inspect exact receipt, Turn or linked messageSeq: state, inputs, output references and any Coordination snapshot. Captured settings don't prove Provider settings. Missing links stay unknown. Steer shares the Turn, not a separate answer.",
  list_execution_inputs:
    "List start and confirmed inputs in order; unresolved/not-sent separate. inputOrigin identifies parent Steer. Missing links don't exclude additions.",
  get_execution_input:
    "Compare original/current input and attachments. Omit seq for entry receipt. Null inputOrigin doesn't prove GUI authorship. Page in UTF-16 with first expectedInput; restart if changed.",
  list_execution_outputs:
    "List saved output phases, completeness and finality separately from outcome. Historical finality may be unknown.",
  get_execution_output:
    "Page one saved output. Complete text doesn't prove success.",
  list_execution_operations:
    "Preview operations, files or checks for a Turn's saved reply.",
  get_execution_operation_detail:
    "Page saved Turn artifact detail. Missing detail is not empty success.",
};
