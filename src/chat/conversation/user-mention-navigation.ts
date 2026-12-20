import type { AuxiliarySessionSummary } from "../../../src-shared/auxiliary/auxiliary-session-state.js";
import {
  conversationPeerKey,
  type ConversationThreads,
} from "../../../src-shared/session/conversation-threads.js";
import type { SessionTarget } from "../../../src-shared/session/session-target.js";
import type { OpenUserMentionRequest } from "../../../src-shared/session/session-user-mention.js";
import { ALL_MAIN_THREADS_ID } from "./use-main-conversation-threads.js";

/** Session ウィンドウで受理したメンション遷移から ChatWindow へ渡すジャンプ指示。 */
export type UserMentionJumpRequest = {
  column: "main" | "auxiliary";
  sessionId: string;
  incarnationId: string;
  seq: number;
  token: number;
};

/** メンション遷移要求の評価結果。モーダル表示中や一覧読込中は保留し、破棄と受理を分ける。 */
export type UserMentionNavigationResolution =
  | { status: "defer" }
  | { status: "reject" }
  | { status: "accept"; jump: UserMentionJumpRequest };

/** モーダル保護・現行親子世代・未保存プレビュー確認の順でメンション遷移を評価し、受理時だけ切替を実行する。 */
export function acceptUserMentionWindowNavigation(input: {
  request: OpenUserMentionRequest;
  mainCaller: Pick<SessionTarget, "sessionId" | "incarnationId">;
  isBlockedByModal?: boolean;
  auxiliarySummaries?: readonly Pick<
    AuxiliarySessionSummary,
    "id" | "parentSessionId" | "createdAt"
  >[];
  auxiliarySummariesLoading?: boolean;
  isConversationHidden: boolean;
  requestCentralSurfaceClose: () => boolean;
  clearManagedSubagentView: () => void;
  selectAuxiliarySession: (sessionId: string) => void;
  auxiliaryWidthRatio: number;
  setAuxiliaryWidthRatio: (ratio: number) => void;
  allocateToken: () => number;
}): UserMentionNavigationResolution {
  const { request, mainCaller } = input;
  const expectedMainId =
    request.target.kind === "main"
      ? request.target.sessionId
      : request.target.mainSessionId;
  const expectedMainIncarnation =
    request.target.kind === "main"
      ? request.target.incarnationId
      : request.target.mainIncarnationId;
  if (
    expectedMainId !== mainCaller.sessionId ||
    expectedMainIncarnation !== mainCaller.incarnationId
  ) {
    return { status: "reject" };
  }
  if (input.isBlockedByModal) {
    return { status: "defer" };
  }
  if (request.target.kind === "auxiliary" && input.auxiliarySummaries) {
    const matchedAuxiliary = input.auxiliarySummaries.some(
      (summary) =>
        summary.id === request.target.sessionId &&
        summary.parentSessionId === mainCaller.sessionId &&
        summary.createdAt === request.target.incarnationId,
    );
    if (!matchedAuxiliary) {
      return input.auxiliarySummariesLoading
        ? { status: "defer" }
        : { status: "reject" };
    }
  }
  if (input.isConversationHidden && !input.requestCentralSurfaceClose()) {
    return { status: "reject" };
  }
  const token = input.allocateToken();
  // 残っている表示や読み込み途中の管理 Subagent 遷移を先に解除してから通常会話へ戻す。
  input.clearManagedSubagentView();
  if (request.target.kind === "main") {
    if (input.auxiliaryWidthRatio >= 1) {
      input.setAuxiliaryWidthRatio(0.5);
    }
  } else {
    input.selectAuxiliarySession(request.target.sessionId);
    if (input.auxiliaryWidthRatio <= 0) {
      input.setAuxiliaryWidthRatio(0.5);
    }
  }
  return {
    status: "accept",
    jump: {
      column: request.target.kind === "auxiliary" ? "auxiliary" : "main",
      sessionId: request.target.sessionId,
      incarnationId: request.target.incarnationId,
      seq: request.assistantMessageSeq,
      token,
    },
  };
}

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
