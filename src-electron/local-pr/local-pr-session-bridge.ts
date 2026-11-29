import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import {
  getSessionIncarnationId,
  type Session,
} from "../../src-shared/session/session-state.js";
import type {
  LocalPrInput,
  LocalPrResult,
} from "../../src-shared/local-pr/local-pr-contract.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import {
  MainSessionTurnQueueFacade,
  SessionTurnQueuePreflightRejectedError,
} from "../app/main-session-turn-queue-facade.js";
import { failure } from "./local-pr-application.js";

/** 保存済みのコメント ID と同じ要求 ID を既存の Session 受付へ渡す。 */
export type LocalPrDiscussionTarget = Pick<
  LocalPrInput<"post_comment">,
  "target" | "requestId"
>;
/** 通常の Session キューが確定した受付を表す。 */
export type LocalPrDiscussionReceipt =
  | { ok: true; data: { receiptId: string } }
  | Extract<LocalPrResult<"post_comment">, { ok: false }>;

/** 保存先の正確な世代を確認してから、読み取り専用の Window 移動だけを実行する。 */
export async function openLocalPrDiscussionWindow(
  target: SessionTarget,
  readCurrentTarget: (target: SessionTarget) => Promise<Session | null>,
  openWindow: (
    mainSessionId: string,
    auxiliarySessionId?: string,
  ) => Promise<unknown>,
  assertCurrent: () => void | Promise<void>,
): Promise<void> {
  if (!(await readCurrentTarget(target)))
    throw new Error("The recorded Session is no longer available.");
  await assertCurrent();
  if (target.kind === "main") await openWindow(target.sessionId);
  else await openWindow(target.mainSessionId, target.sessionId);
}

/** 組み立てた議論を、既存の GUI Turn の受付経路と受領記録の契約に従って送信する。 */
export async function enqueueLocalPrDiscussion(
  queue: Pick<
    MainSessionTurnQueueFacade,
    "enqueueSessionTurn" | "getSessionTurnQueueReceipt"
  >,
  input: LocalPrDiscussionTarget,
  message: string,
  readCurrentTarget: (target: SessionTarget) => Promise<Session | null>,
  assertCurrent: () => void | Promise<void>,
): Promise<LocalPrDiscussionReceipt> {
  const { sessionId, incarnationId } = input.target;
  await assertCurrent();
  const session = await readCurrentTarget(input.target);
  if (
    !session ||
    getSessionIncarnationId(session) !== incarnationId ||
    session.accessMode !== "active"
  ) {
    return failure(
      "PR_DISCUSSION_TARGET",
      "The selected Session is no longer available for sending.",
    );
  }

  // 結果が不明な場合は元の要求 ID で照合する。暗黙に二つ目の Turn を開始しない。
  /** 元の要求 ID を使って受理済みの結果を探し、別の送信内容に紐付く ID なら衝突を返す。 */
  const receipt = async (): Promise<LocalPrDiscussionReceipt | null> => {
    const previous = await queue.getSessionTurnQueueReceipt(
      sessionId,
      input.requestId,
      incarnationId,
    );
    if (!previous) return null;
    if (
      previous.accepted?.origin?.kind !== "gui" ||
      previous.accepted.request.userMessage !== message.trim()
    ) {
      return failure(
        "PR_DISCUSSION_REQUEST_CONFLICT",
        "That request ID belongs to a different Session message.",
      );
    }
    return { ok: true, data: { receiptId: previous.id } };
  };

  try {
    const known = await receipt();
    if (known) return known;
    const accepted = await queue.enqueueSessionTurn(
      sessionId,
      {
        incarnationId,
        clientRequestId: input.requestId,
        userMessage: message,
        executionOptions: captureSessionExecutionOptions(session),
        submitSource: "composer",
      },
      undefined,
      assertCurrent,
    );
    return { ok: true, data: { receiptId: accepted.id } };
  } catch (error) {
    if (error instanceof SessionTurnQueuePreflightRejectedError)
      return failure("PR_DISCUSSION_REJECTED", error.message);
    try {
      const known = await receipt();
      if (known) return known;
    } catch {
      /* 通信結果は引き続き不明なので、要求の識別情報を保持する。 */
    }
    return failure(
      "PR_DISCUSSION_UNKNOWN",
      "Session acceptance could not be confirmed. Retry the same request to check its receipt.",
      "unknown",
    );
  }
}
