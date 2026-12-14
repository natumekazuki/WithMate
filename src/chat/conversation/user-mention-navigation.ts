import {
  conversationPeerKey,
  type ConversationThreads,
} from "../../../src-shared/session/conversation-threads.js";
import { ALL_MAIN_THREADS_ID } from "./use-main-conversation-threads.js";

/** Main のメンション返信ジャンプで、現在表示中の枠に対象が含まれないときだけ切替先の枠 ID を返す。 */
export function resolveMainMentionJumpFrame(input: {
  frameMessageIndexes?: readonly number[];
  projection?: ConversationThreads;
  seq: number;
}): string | null {
  if (
    !input.frameMessageIndexes ||
    input.frameMessageIndexes.includes(input.seq)
  ) {
    return null;
  }
  const projection = input.projection;
  if (!projection) return ALL_MAIN_THREADS_ID;
  const inInitial = projection.initialMessageIndexes.includes(input.seq);
  const matchingChildren = projection.children.filter((child) =>
    child.messageIndexes.includes(input.seq),
  );
  if (inInitial && matchingChildren.length === 0) return "";
  if (!inInitial && matchingChildren.length === 1) {
    return conversationPeerKey(matchingChildren[0]!.target);
  }
  return ALL_MAIN_THREADS_ID;
}
