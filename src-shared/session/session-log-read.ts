import { z } from "zod";
import {
  characterPublicProfileSchema,
  conversationParticipantSchema,
} from "../character/character-participant.js";
import { mainConversationThreadSchema } from "./conversation-threads.js";
import { sessionReplySchema } from "./session-reply.js";
import {
  mainSessionTargetSchema,
  sessionTargetSchema,
} from "./session-target.js";
import { SESSION_HISTORY_LIST_LIMIT } from "../session-history/session-history-contract.js";

const position = z.string().min(1).max(8192);
const dateTime = z.iso.datetime({ offset: true });
const type = z.enum(["conversation", "execution", "operation"]);
const seq = z.number().int().nonnegative();
const turnId = z.string().regex(/^[1-9]\d*$/);

/** 同一 Crew の履歴を、保存時刻と返却済みの位置で絞り込む公開入力。 */
export const sessionLogRequestSchema = z
  .object({
    scope: z.enum(["session", "window", "subtree", "crew"]),
    target: sessionTargetSchema.optional(),
    sessionId: mainSessionTargetSchema.shape.sessionId.optional(),
    includeAuxiliary: z.boolean().optional(),
    thread: mainConversationThreadSchema.optional(),
    types: z.array(type).min(1).max(3).optional(),
    from: dateTime.optional(),
    to: dateTime.optional(),
    after: position.optional(),
    before: position.optional(),
    limit: z.number().int().min(1).max(SESSION_HISTORY_LIST_LIMIT).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    const { scope, target, sessionId, thread, types, from, to } = value;
    if (
      scope === "crew"
        ? target !== undefined || sessionId !== undefined
        : Number(target !== undefined) + Number(sessionId !== undefined) !== 1
    )
      context.addIssue({
        code: "custom",
        message:
          "Specify exactly one target or Main sessionId, except for crew scope, which takes neither.",
      });
    if (
      (scope === "window" || scope === "subtree") &&
      target?.kind === "auxiliary"
    )
      context.addIssue({
        code: "custom",
        message: "Window and subtree require a Main Session.",
      });
    if (
      thread !== undefined &&
      (scope !== "session" || target?.kind === "auxiliary")
    )
      context.addIssue({
        code: "custom",
        message: "A thread requires a single Main Session.",
      });
    if (types && new Set(types).size !== types.length)
      context.addIssue({
        code: "custom",
        message: "List each log type at most once.",
      });
    if (
      from !== undefined &&
      to !== undefined &&
      Date.parse(from) > Date.parse(to)
    )
      context.addIssue({
        code: "custom",
        message: "from must not be later than to.",
      });
  });

/** Crew 内ログ取得に指定できる入力。 */
export type SessionLogRequest = z.infer<typeof sessionLogRequestSchema>;

const common = {
  id: position,
  timestamp: dateTime,
  target: sessionTargetSchema,
};
const originKind = z.enum([
  "gui",
  "session",
  "local-pr-ci",
  "local-pr-review",
  "schedule",
  "command",
  "command-check-in",
]);
const turnReference = {
  turnId: turnId.nullable(),
  receiptId: z.string().nullable(),
};
const operation = z.object({
  index: seq,
  id: z.string().optional(),
  type: z.string(),
  summary: z.string(),
  summaryTruncated: z.literal(true).optional(),
  summaryChars: seq.optional(),
  status: z.string().optional(),
  exitCode: z.number().optional(),
  detailSaved: z.boolean(),
});
const speaker = z.object({
  kind: z.enum(["user", "agent", "unknown"]),
  participant: conversationParticipantSchema.nullable(),
  session: z
    .object({
      id: z.string(),
      incarnationId: z.string().optional(),
      kind: z.enum(["main", "auxiliary"]).optional(),
    })
    .optional(),
  character: characterPublicProfileSchema
    .partial({ description: true })
    .nullable()
    .optional(),
});

/** 本文、実行状態、操作概要を別々の投影にし、詳細は既存の保存履歴操作で参照する。 */
export const sessionLogResultSchema = z.object({
  ok: z.literal(true),
  items: z.array(
    z.discriminatedUnion("type", [
      z.object({
        ...common,
        ...turnReference,
        type: z.literal("conversation"),
        timestampSource: z.literal("message_saved"),
        messageSeq: seq,
        role: z.enum(["user", "assistant"]),
        speaker,
        source: originKind.nullable(),
        sourceOperation: z.enum(["send", "steer"]).optional(),
        sourceTarget: sessionTargetSchema.optional(),
        sourceTurnId: turnId.optional(),
        replyTo: sessionReplySchema.optional(),
        preview: z
          .object({ text: z.string(), chars: seq, truncated: z.boolean() })
          .nullable(),
      }),
      z.object({
        ...common,
        ...turnReference,
        type: z.literal("execution"),
        timestampSource: z.enum([
          "receipt_created",
          "receipt_updated",
          "turn_started",
          "turn_completed",
        ]),
        event: z.enum([
          "receipt_accepted",
          "receipt_state",
          "turn_started",
          "turn_finished",
        ]),
        state: z
          .enum(["completed", "failed", "canceled", "interrupted"])
          .optional(),
        userMessageSeq: seq.nullable(),
        assistantMessageSeq: seq.nullable(),
      }),
      z.object({
        ...common,
        ...turnReference,
        type: z.literal("operation"),
        timestampSource: z.literal("message_saved"),
        messageSeq: seq,
        operation,
      }),
    ]),
  ),
  hasMore: z.boolean(),
  nextAfter: position.nullable(),
});

/** 履歴の対象、時刻と位置の意味、専用操作を代替しないことを両入口で案内する。 */
export const SESSION_LOG_DESCRIPTION =
  "Read saved logs within the bound actor's Crew. " +
  "scope=session reads one exact Main or Auxiliary; window reads one Main and its saved Auxiliaries (whether open or not); subtree reads one Main and its normal descendants; crew reads the actor's whole Crew without a target. " +
  "Use target (exact SessionTarget) or sessionId (current Main by ID). Auxiliary expansion includes managed Subagents and defaults to true; it never expands session scope. " +
  "On a single Main, thread=null selects the initial frame or thread=exact peer Main selects that peer's frame. Only logs that belong to the selected frame are returned, regardless of types; execution and operation records without a confirmed link are omitted. Omit thread for all frames. " +
  "Omitted types selects conversation only. Use any nonempty selection of conversation, execution, operation. " +
  "Execution shows receipt acceptance, saved terminal receipt state, and Turn start/result separately, not intermediate transitions. A receipt's updated time is not necessarily its transition time. " +
  "Operations use their containing message's saved timestamp, not an inferred occurrence time. Use get_message, get_execution or get_operation_detail with the returned target and reference IDs for details. Other Sessions' command and schedule input previews are omitted. " +
  "from/to are inclusive offset-aware datetimes; after/before are exclusive returned log IDs. Order uses saved timestamps, not occurrence order; local minute-precision timestamps sort at the start of the saved minute in the app's local time. Pass nextAfter to continue (default limit 32, max 100). " +
  "For a fresh check, set from to the start of the prior last timestamp's minute or earlier (20:21:30 → 20:21:00), without the prior after. Compare IDs and contents within the overlapping range; changes before that range are not covered. " +
  'For example: {"scope":"crew","after":"previous log ID","types":["conversation","execution"]} or {"scope":"subtree","sessionId":"target Main","from":"2026-12-14T00:00:00+09:00"}.';
