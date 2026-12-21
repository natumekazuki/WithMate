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
  "Own Crew only. scope: crew (no target), session (exact Main/Auxiliary), window (Main and Auxiliaries), subtree (Main and descendants). Except crew, pass target or current Main sessionId. includeAuxiliary (default true) includes Subagents but never expands scope=session. " +
  "Single Main thread: omit for all, null for initial or exact peer Main for linked records only. types: conversation (default), execution and/or operation. Execution separates acceptance, terminal receipt and Turn start/result. Other Sessions' command/schedule inputs hidden. " +
  "Saved times, not event times: operations use message time. Inclusive from/to with UTC offset; exclusive after/before IDs. Continue with nextAfter. To refresh, omit after, overlap at least the last minute from its start (local minute precision), compare IDs and content. Use returned IDs for message, execution or operation details.";
