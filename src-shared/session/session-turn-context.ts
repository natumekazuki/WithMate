import { z } from "zod";
import { coordinationKindSchema } from "../coordination/coordination-contract.js";
import { sessionReplySchema } from "./session-reply.js";
import { mainSessionTargetSchema } from "./session-target.js";

const actor = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("user") }),
  z.object({
    kind: z.enum(["main", "auxiliary"]),
    sessionId: z.string(),
    incarnationId: z.string(),
    turnId: z.string(),
  }),
]);
const answer = z.object({
  id: z.string(),
  revision: z.number(),
  actor,
  body: z.string(),
  selectedChoices: z.array(z.string()),
  acquiredAt: z.string().optional(),
  consumedByOperationId: z.string().optional(),
  receiptId: z.string().optional(),
  createdAt: z.string(),
});
const coordination = z.object({
  id: z.string(),
  kind: coordinationKindSchema,
  consultation: z.string(),
  state: z.enum(["open", "resolved", "withdrawn", "corrected"]),
  answer: answer.nullable(),
  withdrawalReason: z.string().nullable(),
});
const sender = z.object({
  kind: z.enum(["user", "agent", "unknown"]),
  sessionId: z.string().optional(),
  incarnationId: z.string().optional(),
  sessionKind: z.enum(["main", "auxiliary"]).optional(),
  turnId: z.string().optional(),
  characterName: z.string().optional(),
});
const listedSender = sender.extend({ sessionTitle: z.string().optional() });
const queuedMessage = z.object({
  receiptId: z.string(),
  sender,
  replyTo: sessionReplySchema.nullable(),
  mainConversationFrame: mainSessionTargetSchema.nullable(),
  availability: z.enum([
    "ready",
    "source-turn-pending",
    "new-turn-required",
    "orchestration-unavailable",
  ]),
  coordinationId: z.string().nullable(),
});
/** 実行中の Turn に関係する待機項目と回答の一覧。本文は含めない。 */
export const sessionTurnContextSchema = z.object({
  queuedMessages: z.array(queuedMessage.extend({ sender: listedSender })),
  unresolvedCoordination: z.array(
    coordination.pick({ id: true, kind: true, state: true }).extend({
      sender: listedSender,
    }),
  ),
});
/** Turn に提示するキューと回答のスナップショット。 */
export type SessionTurnContext = z.infer<typeof sessionTurnContextSchema>;

/** 開始プロンプトに載せる件数。本文は実行中に必要な場合だけ取得する。 */
export type SessionTurnContextSummary = {
  queuedMessageCount: number;
  unresolvedCoordinationCount: number;
};

/** 保存されたキュー受理の内容と、その入力が属する WithMate Turn。 */
export const collectedTurnInputSchema = queuedMessage.extend({
  turnId: z.string(),
  messageSeq: z.number().int().nonnegative(),
  text: z.string(),
  changedSinceAcceptance: z.boolean().nullable(),
  coordination: coordination.nullable(),
  attachments: z.array(
    z.object({
      kind: z.enum(["file", "folder", "image"]),
      absolutePath: z.string(),
      displayPath: z.string(),
    }),
  ),
});
/** 実行中の Turn に保存された回収結果。 */
export type CollectedTurnInput = z.infer<typeof collectedTurnInputSchema>;

/** Provider Turn ID を持たない回収を、開始入力と区別するためのキュー上の識別子。 */
export const collectedInputQueueId = (turnId: string) => `collected:${turnId}`;
