import { isDeepStrictEqual } from "node:util";
import type { SessionTurnContext } from "../../src-shared/session/session-turn-context.js";
import {
  isCommandNotificationOriginKind,
  localPrNotificationName,
  projectSessionInputSender,
  type SessionTurnQueueCapturedInput,
  type SessionTurnQueueReceipt,
} from "../../src-shared/session/session-turn-queue.js";

/** 受付原本と現在の本文・添付が異なるかを、原本が残っている場合だけ返す。 */
export function queuedInputChangedSinceAcceptance(
  accepted: SessionTurnQueueReceipt["accepted"],
  current: SessionTurnQueueCapturedInput,
): boolean | null {
  return accepted
    ? accepted.request.userMessage !== current.request.userMessage ||
        !isDeepStrictEqual(accepted.attachments, current.attachments)
    : null;
}

/** 待機項目と回収済み項目で共通のメタデータを返す。 */
export function projectQueuedTurnContext(
  receipt: SessionTurnQueueReceipt,
  unreleasedSourceTurnIds: readonly string[] = [],
): SessionTurnContext["queuedMessages"][number] {
  const input = receipt.dispatched ?? receipt.captured;
  const { origin, request, retrySource } = input;
  const senderOrigin = receipt.accepted?.origin ?? origin;
  const sender = projectSessionInputSender(senderOrigin);
  const sourcePending =
    receipt.sourceTurnPhase === "running" ||
    receipt.sourceTurnPhase === "unknown" ||
    (origin?.deliveryTiming === "after_source_turn" &&
      unreleasedSourceTurnIds.includes(origin.actorTurnId!));
  return {
    receiptId: receipt.id,
    sender: {
      kind: sender.kind,
      ...(sender.session && { sessionId: sender.session.id }),
      ...(sender.session?.incarnationId && {
        incarnationId: sender.session.incarnationId,
      }),
      ...(sender.session?.kind && { sessionKind: sender.session.kind }),
      ...(senderOrigin?.actorTurnId && { turnId: senderOrigin.actorTurnId }),
      ...(sender.character && { characterName: sender.character.name }),
    },
    replyTo: request.replyTo ?? null,
    mainConversationFrame: request.mainConversationFrame ?? null,
    availability:
      retrySource ||
      origin?.subagentResults ||
      localPrNotificationName(origin?.kind) ||
      isCommandNotificationOriginKind(origin?.kind) ||
      origin?.kind === "schedule"
        ? "new-turn-required"
        : sourcePending
          ? "source-turn-pending"
          : "ready",
    coordinationId: input.coordination?.id ?? null,
  };
}
