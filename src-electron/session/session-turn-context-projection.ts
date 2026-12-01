import type { SessionTurnContext } from "../../src-shared/session/session-turn-context.js";
import {
  projectSessionInputSender,
  type SessionTurnQueueReceipt,
} from "../../src-shared/session/session-turn-queue.js";

/** 待機項目と回収済み項目で共通のメタデータを返す。 */
export function projectQueuedTurnContext(
  receipt: SessionTurnQueueReceipt,
  unreleasedSourceTurnIds: readonly string[] = [],
): SessionTurnContext["queuedMessages"][number] {
  const input = receipt.dispatched ?? receipt.captured;
  const { origin, request, retrySource } = input;
  const sender = projectSessionInputSender(origin);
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
      ...(origin?.actorTurnId && { turnId: origin.actorTurnId }),
      ...(sender.character && { characterName: sender.character.name }),
    },
    replyTo: request.replyTo ?? null,
    mainConversationFrame: request.mainConversationFrame ?? null,
    availability: retrySource
      ? "new-turn-required"
      : sourcePending
        ? "source-turn-pending"
        : "ready",
    coordinationId: input.coordination?.id ?? null,
    text: null,
  };
}
