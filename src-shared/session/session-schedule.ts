import { z } from "zod";
import { CODEX_SPEED_VALUES } from "../settings/codex-speed.js";
import { SESSION_TURN_CLIENT_REQUEST_ID_PATTERN } from "./runtime-state.js";
import { sessionTargetSchema } from "./session-target.js";
import {
  sessionCommandInputSchema,
  storedSessionCommandInputSchema,
  sessionCommandExecutionIdSchema,
  sessionCommandSourceSchema,
  sessionCommandResultSchema,
} from "./session-command.js";
import {
  isValidSessionScheduleWindow,
  SESSION_SCHEDULE_WINDOW_ORDER_ERROR,
  validateSessionScheduleCron,
  type SessionScheduleTrigger,
} from "./session-schedule-trigger.js";

const id = z.string().trim().min(1).max(256);
const uuid = z
  .string()
  .trim()
  .regex(SESSION_TURN_CLIENT_REQUEST_ID_PATTERN, "Expected a UUID.");
const turnId = z.string().regex(/^[1-9]\d*$/);
const isoDateTime = z.iso.datetime();
const normalizedIsoDateTime = isoDateTime.transform((at) =>
  new Date(at).toISOString(),
);
const optionalNullableIsoDateTime = normalizedIsoDateTime.nullable().optional();

/** 有効期間の開始日時・終了日時が両方指定されたとき、終了が開始以上であることを検証する。 */
export function refineSessionScheduleWindow(
  value: { startsAt?: string | null; endsAt?: string | null },
  context: z.RefinementCtx,
): void {
  if (!isValidSessionScheduleWindow(value)) {
    context.addIssue({
      code: "custom",
      path: ["endsAt"],
      message: SESSION_SCHEDULE_WINDOW_ORDER_ERROR,
    });
  }
}

/** 単発はUTCの瞬間、繰り返しは5-field Cronを受け付け、保存形はUTCのISO日時にそろえる。 */
export const sessionScheduleTriggerSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("once"),
      at: isoDateTime.transform((at) => new Date(at).toISOString()),
    })
    .strict(),
  z
    .object({
      kind: z.literal("cron"),
      expression: z
        .string()
        .trim()
        .min(1)
        .superRefine((expression, context) => {
          try {
            validateSessionScheduleCron(expression);
          } catch (error) {
            context.addIssue({
              code: "custom",
              message: error instanceof Error ? error.message : String(error),
            });
          }
        }),
    })
    .strict(),
]) satisfies z.ZodType<SessionScheduleTrigger, unknown>;

/** 発火する通常Turnの本文と、Session間送信と同じ範囲で指定できる実行設定。権限は宛先の保存値を使う。 */
export const sessionScheduleInputSchema = z
  .object({
    userMessage: z.string().trim().min(1).max(100000),
    executionOptions: z
      .object({
        model: z.string().min(1).max(500).optional(),
        reasoningEffort: z.string().max(100).optional(),
        codexSpeed: z.enum(CODEX_SPEED_VALUES).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/** 通常本文とコマンド入力を混在させず、既存の通常予約は同じ形式で受け付ける。 */
export const sessionScheduleActionSchema = z.union([
  sessionScheduleInputSchema,
  sessionCommandInputSchema,
]);
/** 保存済み予約の読み取り形。終端済みの旧コマンド予約では checkInMinutes が省略され得る。 */
export const storedSessionScheduleActionSchema = z.union([
  sessionScheduleInputSchema,
  storedSessionCommandInputSchema,
]);

/**
 * 予約を登録・変更した主体。Agentは認証済みbindingの個体（Auxiliaryは所属Mainの個体を含む）と、
 * 操作したWithMate Turnで表す。現在の親から補わない。
 */
export const sessionScheduleActorSchema = z.union([
  z.object({ kind: z.literal("user") }).strict(),
  z
    .object({
      kind: z.literal("main"),
      sessionId: id,
      incarnationId: id,
      turnId,
    })
    .strict(),
  z
    .object({
      kind: z.literal("auxiliary"),
      sessionId: id,
      incarnationId: id,
      mainSessionId: id,
      mainIncarnationId: id,
      turnId,
    })
    .strict(),
]);

const revision = z.number().int().min(1);
const page = {
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(100).optional(),
};

/** 予約定義の状態。取消は将来分だけを止め、受付済みの回は通常操作で扱う。 */
export const sessionScheduleStateSchema = z.enum([
  "active",
  "paused",
  "canceled",
]);

/** 予約作成の共通オブジェクト定義。Agent 公開スキーマではここから target を除いて再利用する。 */
export const sessionScheduleCreateObjectSchema = z
  .object({
    id: uuid,
    target: sessionTargetSchema,
    trigger: sessionScheduleTriggerSchema,
    startsAt: optionalNullableIsoDateTime,
    endsAt: optionalNullableIsoDateTime,
    input: sessionScheduleActionSchema,
  })
  .strict();

/** 予約管理の保存操作。Agentの操作対象は保存層でも呼出元の個体に限る。 */
export const sessionScheduleRequestSchemas = {
  create: sessionScheduleCreateObjectSchema.superRefine(
    refineSessionScheduleWindow,
  ),
  update: z
    .object({
      id: uuid,
      expectedRevision: revision.optional(),
      trigger: sessionScheduleTriggerSchema.optional(),
      startsAt: optionalNullableIsoDateTime,
      endsAt: optionalNullableIsoDateTime,
      input: sessionScheduleActionSchema.optional(),
    })
    .strict()
    .refine(
      (value) =>
        value.trigger !== undefined ||
        value.input !== undefined ||
        value.startsAt !== undefined ||
        value.endsAt !== undefined,
      "Trigger, input, or active window is required.",
    )
    .superRefine(refineSessionScheduleWindow),
  pause: z.object({ id: uuid, expectedRevision: revision.optional() }).strict(),
  resume: z
    .object({ id: uuid, expectedRevision: revision.optional() })
    .strict(),
  cancel: z
    .object({ id: uuid, expectedRevision: revision.optional() })
    .strict(),
  get: z.object({ id: uuid }).strict(),
  acknowledge: z.strictObject({
    id: uuid,
    occurrenceAt: isoDateTime,
    attempt: z.number().int().positive(),
  }),
  retry: z.strictObject({
    id: uuid,
    requestId: uuid,
    expectedRevision: revision.optional(),
  }),
  delete: z.strictObject({ id: uuid, expectedRevision: revision.optional() }),
  list: z
    .object({
      target: sessionTargetSchema.optional(),
      state: sessionScheduleStateSchema.optional(),
      unconfirmedOnly: z.boolean().optional(),
      deletedOnly: z.boolean().optional(),
      ...page,
    })
    .strict(),
  list_runs: z.object({ id: uuid, ...page }).strict(),
} as const;

/**
 * 一回分の試行の表示状態。実行状態の正本は通常キューの受付で、ここでは次を区別する。
 * rejected は受付前検証または実行前検証で拒否、interrupted は実行境界で確定していない回復結果、
 * unknown は受付の結果照合待ち。
 */
export const sessionScheduleRunStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "failed",
  "canceled",
  "rejected",
  "interrupted",
  "unknown",
]);

/** 発火した一回分の一試行。再試行は同じ発火時刻で attempt を増やした別の受付になる。 */
export const sessionScheduleRunSchema = z
  .object({
    scheduleId: uuid,
    occurrenceAt: isoDateTime,
    attempt: z.number().int().min(1),
    firedAt: isoDateTime,
    receiptId: id.nullable(),
    receiptState: z
      .enum([
        "queued",
        "starting",
        "running",
        "completed",
        "failed",
        "canceled",
        "interrupted",
      ])
      .nullable(),
    turnId: turnId.nullable(),
    status: sessionScheduleRunStatusSchema,
    reason: z.string().nullable(),
    retryAt: isoDateTime.nullable(),
    executionId: sessionCommandExecutionIdSchema.optional(),
    commandResult: sessionCommandResultSchema.optional(),
    unconfirmedError: z.boolean().optional(),
  })
  .strict();

/** 保存済みの予約定義と、次回予定・直近の試行。取消は将来分だけを止め、受付済みの回は通常操作で扱う。 */
export const sessionScheduleSchema = z
  .object({
    id: uuid,
    target: sessionTargetSchema,
    trigger: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("once"), at: isoDateTime }).strict(),
      z.object({ kind: z.literal("cron"), expression: z.string() }).strict(),
    ]),
    startsAt: isoDateTime.nullable(),
    endsAt: isoDateTime.nullable(),
    input: storedSessionScheduleActionSchema,
    commandSource: sessionCommandSourceSchema.nullable().optional(),
    registrar: sessionScheduleActorSchema,
    state: sessionScheduleStateSchema,
    /** WithMate が無効な入力・設定を理由に止めた場合の説明。ユーザーの一時停止では null。 */
    pauseReason: z.string().nullable(),
    revision,
    nextAt: isoDateTime.nullable(),
    nextRetryAt: isoDateTime.optional(),
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
    latestRun: sessionScheduleRunSchema.nullable(),
    unconfirmedRun: sessionScheduleRunSchema.optional(),
    deleted: z.boolean().optional(),
  })
  .strict();

const nextOffset = z.number().int().min(0).nullable();
/** 予約一覧のページ。次回予定の早い順。 */
export const sessionSchedulePageSchema = z
  .object({
    items: z.array(sessionScheduleSchema),
    total: z.number().int().min(0),
    nextOffset,
  })
  .strict();
/** 予約の試行履歴のページ。新しい試行から返す。 */
export const sessionScheduleRunPageSchema = z
  .object({
    items: z.array(sessionScheduleRunSchema),
    total: z.number().int().min(0),
    nextOffset,
  })
  .strict();

/** 予約管理の操作ごとの応答。 */
export const sessionScheduleResponseSchemas = {
  create: sessionScheduleSchema,
  update: sessionScheduleSchema,
  pause: sessionScheduleSchema,
  resume: sessionScheduleSchema,
  cancel: sessionScheduleSchema,
  get: sessionScheduleSchema,
  list: sessionSchedulePageSchema,
  list_runs: sessionScheduleRunPageSchema,
  acknowledge: sessionScheduleSchema,
  retry: sessionScheduleRunSchema,
  delete: sessionScheduleSchema,
} as const;

/** 予約定義の起動条件。 */
export type SessionScheduleTriggerInput = z.infer<
  typeof sessionScheduleTriggerSchema
>;
/** 発火で通常Turnへ渡す入力。 */
export type SessionScheduleInput = z.infer<typeof sessionScheduleInputSchema>;
/** 通常 Turn またはコマンドの排他的な入力。 */
export type SessionScheduleAction = z.infer<typeof sessionScheduleActionSchema>;
/** 保存済み予約の通常 Turn またはコマンド入力。 */
export type StoredSessionScheduleAction = z.infer<
  typeof storedSessionScheduleActionSchema
>;
/** 予約の登録・変更主体。 */
export type SessionScheduleActor = z.infer<typeof sessionScheduleActorSchema>;
/** 予約管理の操作名。 */
export type SessionScheduleOperation =
  keyof typeof sessionScheduleRequestSchemas;
/** 操作名ごとの検証済み入力。 */
export type SessionScheduleRequest<K extends SessionScheduleOperation> =
  z.infer<(typeof sessionScheduleRequestSchemas)[K]>;
/** 操作名ごとの応答。 */
export type SessionScheduleResponse<K extends SessionScheduleOperation> =
  z.infer<(typeof sessionScheduleResponseSchemas)[K]>;
/** 一回分の試行の表示状態。 */
export type SessionScheduleRunStatus = z.infer<
  typeof sessionScheduleRunStatusSchema
>;
/** 発火した一回分の一試行。 */
export type SessionScheduleRun = z.infer<typeof sessionScheduleRunSchema>;
/** 保存済みの予約。 */
export type SessionSchedule = z.infer<typeof sessionScheduleSchema>;
/** 予約定義の状態。 */
export type SessionScheduleState = SessionSchedule["state"];
/** 予約一覧のページ。 */
export type SessionSchedulePage = z.infer<typeof sessionSchedulePageSchema>;
/** 予約の試行履歴のページ。 */
export type SessionScheduleRunPage = z.infer<
  typeof sessionScheduleRunPageSchema
>;

/** 確定した実行失敗に対する自動再試行の固定方針。待機時間の数が再試行回数の上限になる。 */
export const SESSION_SCHEDULE_RETRY_DELAYS_MS = [
  5 * 60_000,
  15 * 60_000,
] as const;

/** 予約の定義変更・発火・受付状態の変化を購読側へ知らせる通知。 */
export type SessionScheduleChangeEvent = {
  scheduleId: string;
  target?: z.infer<typeof sessionTargetSchema>;
  reason: "definition" | "fire" | "queue";
};
