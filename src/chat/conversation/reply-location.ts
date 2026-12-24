import {
  conversationPeerKey,
  type ConversationThreads,
} from "../../../src-shared/session/conversation-threads.js";
import type { SessionTarget } from "../../../src-shared/session/session-target.js";
import type { WithMateWindowApi } from "../../../src-shared/ipc/withmate-window-api.js";
import type { ResolvedReply } from "./reply-quote.js";
import type { SentInstructionCard } from "../../../src-shared/session/session-execution-window-contract.js";
import { sentInstructionKey } from "./use-sent-deliveries.js";

/** 返信元がある会話列・フレームと保存位置。送信カードの場合はカードのキーも持つ。 */
export type ReplyLocation = {
  column: "main" | "auxiliary";
  ownerKey: string;
  frameId: string;
  seq: number;
  sentKey?: string;
};

/** 現在のウィンドウで移動先になり得る Main と Auxiliary、および Main の会話索引。 */
export type ReplyLocationScope = {
  main?: SessionTarget;
  auxiliary?: SessionTarget;
  threads?: ConversationThreads;
};

/** 引用の元の行と、送信カードの位置を保存情報から確かめるための API。 */
type ReadApi = Pick<
  WithMateWindowApi,
  "readSessionExecution" | "getConversationPage"
>;

/** 移動先の所有元と現在の表示を照合し、Main では元の行が指定フレームに含まれるかも確認する。 */
export function replyLocationIsProjected(
  scope: ReplyLocationScope,
  location: ReplyLocation,
): boolean {
  const owner = scope[location.column];
  if (!owner || conversationPeerKey(owner) !== location.ownerKey) return false;
  if (location.column === "auxiliary") return true;
  if (!location.frameId)
    return (
      !location.sentKey &&
      (scope.threads?.initialMessageIndexes.includes(location.seq) ?? false)
    );
  const frame = scope.threads?.children.find(
    (child) => conversationPeerKey(child.target) === location.frameId,
  );
  return (
    (location.sentKey
      ? frame?.sentMessageIndexes
      : frame?.messageIndexes
    )?.includes(location.seq) ?? false
  );
}

/** 描画済みの項目は、許可された送信元の一括読み取りから取得済みである。 */
export function locateSentInstruction(
  scope: ReplyLocationScope,
  source: SessionTarget,
  item: SentInstructionCard,
): ReplyLocation | null {
  const { main } = scope;
  const { origin, target, sourceMessageSeq: seq } = item;
  if (
    !main ||
    main.kind !== "main" ||
    source.kind !== "main" ||
    target.kind !== "main" ||
    conversationPeerKey(source) !== conversationPeerKey(main) ||
    seq === null ||
    origin.kind !== "session" ||
    origin.operation !== ("receiptId" in item ? "send" : "steer") ||
    origin.actorKind !== "main" ||
    origin.actorSessionId !== main.sessionId ||
    origin.actorIncarnationId !== main.incarnationId ||
    origin.actorTurnId !== item.sourceTurnId ||
    origin.targetSessionId !== target.sessionId ||
    origin.targetIncarnationId !== target.incarnationId
  )
    return null;
  const location: ReplyLocation = {
    column: "main",
    ownerKey: conversationPeerKey(main),
    frameId: conversationPeerKey(target),
    seq,
    sentKey: sentInstructionKey(item),
  };
  return replyLocationIsProjected(scope, location) ? location : null;
}

/** この Window に表示される保存済みの対象だけを移動先にできる。 */
export async function locateReply(
  api: ReadApi,
  ownerId: string,
  scope: ReplyLocationScope,
  quote: ResolvedReply,
): Promise<ReplyLocation | null> {
  const { reference, origin } = quote;
  const targetKey = conversationPeerKey(reference.target);
  const mainKey = scope.main && conversationPeerKey(scope.main);
  if ("seq" in reference) {
    const seq = reference.seq;
    let location: ReplyLocation;
    if (scope.main && scope.threads && targetKey === mainKey) {
      const frames = scope.threads.children.filter((child) =>
        child.messageIndexes.includes(seq),
      );
      const initial = scope.threads.initialMessageIndexes.includes(seq);
      if (frames.length + Number(initial) !== 1) return null;
      location = {
        column: "main",
        ownerKey: targetKey,
        frameId: initial ? "" : conversationPeerKey(frames[0].target),
        seq,
      };
    } else if (
      scope.auxiliary &&
      conversationPeerKey(scope.auxiliary) === targetKey
    ) {
      location = { column: "auxiliary", ownerKey: targetKey, frameId: "", seq };
    } else return null;
    const page = await api.getConversationPage(reference.target.sessionId, {
      messageIndexes: [seq],
    });
    const source = page?.messages.find(
      (message) => message.historyIndex === seq,
    );
    // 質問に折り込まれた回答ではなく、独立して描画されるメッセージであることを確認する。
    return page?.sessionId === reference.target.sessionId &&
      page.incarnationId === reference.target.incarnationId &&
      source &&
      !(
        source.turnInput?.state === "confirmed" &&
        source.turnInput.questionRequestId
      )
      ? location
      : null;
  }

  // 受付の宛先は子だが、画面に表示するカードは送信した Main に属する。
  // 受信側の Turn や近くにある別の送信者メッセージを、そのカードの代わりには使えない。
  const main = scope.main;
  const child = scope.threads?.children.find(
    (frame) => conversationPeerKey(frame.target) === targetKey,
  );
  if (
    !main ||
    !mainKey ||
    !child ||
    origin?.kind !== "session" ||
    origin.operation !== "send" ||
    origin.actorKind !== "main" ||
    origin.actorSessionId !== main.sessionId ||
    origin.actorIncarnationId !== main.incarnationId ||
    !origin.actorTurnId ||
    origin.targetSessionId !== reference.target.sessionId ||
    origin.targetIncarnationId !== reference.target.incarnationId
  )
    return null;
  const turn = await api.readSessionExecution(ownerId, "get_execution", {
    target: main,
    turnId: origin.actorTurnId,
  });
  if (!turn.ok || turn.turnId !== origin.actorTurnId) return null;
  const seq =
    turn.resultState === "saved" || turn.resultState === "partial"
      ? turn.assistantMessageSeq
      : turn.userMessageSeq;
  if (seq === null || !child.sentMessageIndexes.includes(seq)) return null;
  let cursor: number | undefined;
  do {
    const result = await api.readSessionExecution(
      ownerId,
      "list_sent_deliveries",
      {
        target: main,
        messageSeqs: [seq],
        cursor,
        limit: 20,
      },
    );
    if (!result.ok) return null;
    if (
      result.items.some(
        (item) =>
          item.receiptId === reference.receiptId &&
          conversationPeerKey(item.target) === targetKey &&
          item.sourceTurnId === origin.actorTurnId &&
          item.sourceMessageSeq === seq,
      )
    ) {
      return {
        column: "main",
        ownerKey: mainKey,
        frameId: targetKey,
        seq,
        sentKey: reference.receiptId,
      };
    }
    if (
      result.nextCursor === null ||
      (cursor !== undefined && result.nextCursor <= cursor)
    )
      return null;
    cursor = result.nextCursor;
  } while (true);
}
