import { z } from "zod";
import { sessionTargetSchema } from "./session-target.js";
import { conversationPeerKey } from "./conversation-threads.js";

const turnId = z.string().regex(/^[1-9]\d*$/);
/** 返信先を、保存メッセージの連番、または配送の受付UUIDのいずれかで指定する。 */
export const sessionReplySchema = z.union([
  z
    .object({
      target: sessionTargetSchema,
      seq: z.number().int().nonnegative(),
      finalAnswerTurnId: turnId.optional(),
    })
    .strict(),
  z
    .object({ target: sessionTargetSchema, receiptId: z.string().uuid() })
    .strict(),
]);
/** 保存されたSessionの個体と、そのうち返信するメッセージまたは受付を示す。 */
export type SessionReply = z.infer<typeof sessionReplySchema>;

/** 同じ保存メッセージ・受付の、同じ世代と完了 Turn を指すか照合する。 */
export function sameSessionReply(
  left: SessionReply | null | undefined,
  right: SessionReply | null | undefined,
): boolean {
  if (!left || !right) return !left && !right;
  if (conversationPeerKey(left.target) !== conversationPeerKey(right.target))
    return false;
  return "receiptId" in left
    ? "receiptId" in right && left.receiptId === right.receiptId
    : "seq" in right &&
        left.seq === right.seq &&
        left.finalAnswerTurnId === right.finalAnswerTurnId;
}

/** 保存済みの完了したアシスタントメッセージから、正の十進数表記のTurn IDだけを採用する。 */
export function savedFinalAnswerTurnId(message: {
  role: string;
  turn: unknown;
}): string | undefined {
  const turn = message.turn;
  if (
    message.role !== "assistant" ||
    typeof turn !== "object" ||
    !turn ||
    !("id" in turn) ||
    !("phase" in turn) ||
    turn.phase !== "completed"
  )
    return undefined;
  const id = String(turn.id);
  return turnId.safeParse(id).success ? id : undefined;
}
