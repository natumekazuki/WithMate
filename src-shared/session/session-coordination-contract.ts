import { z } from "zod";
import { sessionTargetSchema } from "./session-target.js";
import {
  coordinationRequestSchema,
  type CoordinationRequest,
} from "../coordination/coordination-contract.js";

/** 共通スキーマから操作名を取り除き、コマンドごとの本文だけを検証する。 */
function request(operation: CoordinationRequest["operation"]) {
  const schema = coordinationRequestSchema.options.find(
    (option) => option.shape.operation.value === operation,
  );
  if (!schema) throw new Error(`Unknown Coordination operation: ${operation}`);
  const { operation: _operation, ...shape } = schema.shape;
  return z.object(shape).strict();
}
/** Session操作名に対応する、相談操作の本文スキーマ。 */
export const sessionCoordinationRequestSchemas = {
  coordination_list: request("list"),
  coordination_get: request("get"),
  coordination_create: request("create"),
  coordination_deliver: request("deliver"),
  coordination_escalate: request("escalate"),
  coordination_answer: request("answer"),
  coordination_withdraw: request("withdraw"),
  coordination_resolve: request("resolve"),
  coordination_consume: request("consume"),
  coordination_correct: request("correct"),
} as const;
/** Session経由で呼べる相談コマンド名。 */
export type SessionCoordinationOperation =
  keyof typeof sessionCoordinationRequestSchemas;
const record = z
  .object({
    id: z.string(),
    crewRootSessionId: z.string(),
    state: z.enum(["open", "resolved", "withdrawn", "corrected"]),
    answerRevision: z.number().int().nonnegative(),
  })
  .passthrough();
const result = z
  .object({
    ok: z.literal(true),
    record,
    receipt: z
      .object({ id: z.string(), requestId: z.string(), state: z.string() })
      .passthrough()
      .optional(),
  })
  .strict();
/** 一覧のページ、単一レコード、取得時の開始者参照を区別する成功応答スキーマ。 */
export const sessionCoordinationSuccessSchemas = {
  coordination_list: z
    .object({
      ok: z.literal(true),
      items: z.array(record),
      total: z.number().int().nonnegative(),
      nextOffset: z.number().int().nonnegative().nullable(),
    })
    .strict(),
  coordination_get: result.extend({
    record: record.extend({ markdownLink: z.string() }),
    initiatorTarget: sessionTargetSchema,
  }),
  coordination_create: result,
  coordination_deliver: result,
  coordination_escalate: result,
  coordination_answer: result,
  coordination_withdraw: result,
  coordination_resolve: result,
  coordination_consume: result,
  coordination_correct: result,
} as const;
/** CLIやMCPで公開する相談操作の説明。配信や回答が成立する条件も示す。 */
export const SESSION_COORDINATION_DESCRIPTIONS: Record<
  SessionCoordinationOperation,
  string
> = {
  coordination_list:
    "List summaries in your Crew (default), another or all Crews without receiving answers.",
  coordination_get:
    "Read state, answer, initiatorTarget and record.markdownLink across Crews. Initiator read or automatic delivery locks the answer as received; other reads do not. Safe to repeat.",
  coordination_create:
    "Save a consultation. deliver:true also queues to the actual caller as in coordination_deliver; user questions await GUI input. Retry only with identical input and operationId.",
  coordination_deliver:
    "Queue a saved consultation to its actual caller. After acceptance, supported Providers may Steer into the exact related Turn; otherwise stays queued. Never resend unknown delivery.",
  coordination_escalate:
    "If unable to decide as respondent, hand off to the user with a reason. Replaces an unreceived answer and queued delivery; received answers are locked.",
  coordination_answer:
    "Answer as authorized Agent, never user. Pass expectedAnswerRevision. send:true (default) queues to the initiator; may Steer into the originating Turn. Replace only before receipt if delivery permits; never resend or replace unknown delivery.",
  coordination_withdraw:
    "Withdraw your consultation, even in a later Turn. Valid answers and accepted deliveries stand.",
  coordination_resolve:
    "Close your consultation independently of answer receipt or use.",
  coordination_consume:
    "As initiator, mark answerId and answerRevision used, separately from receipt.",
  coordination_correct: "Record a correction to your own consultation.",
};
