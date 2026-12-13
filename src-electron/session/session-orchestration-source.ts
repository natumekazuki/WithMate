import type {
  CoordinationIdentity,
  CoordinationRecord,
} from "../../src-shared/coordination/coordination-contract.js";
import {
  failedTurnRetryInput,
  type SessionTurnQueueCapturedInput,
  type SessionTurnQueueReceipt,
} from "../../src-shared/session/session-turn-queue.js";
import {
  assertProviderOrchestrationAllowed,
  ProviderOrchestrationDeniedError,
} from "../settings/provider-orchestration.js";
import type { SessionTurnContext } from "../../src-shared/session/session-turn-context.js";
import type { AppSettings } from "../../src-shared/settings/provider-settings-state.js";

/** 実行直前の判定に必要な、保存済み入力の起点。 */
export type SessionOrchestrationSource =
  | { kind: "agent"; provider: string; batchProviders?: readonly string[] }
  | { kind: "direct" | "user-answer" };

/** 現在の主体と、受付済み来歴を照合するための読取境界。 */
type OrchestrationSourceReads = {
  /** 種別と世代を含めて、現在も同じ Session であれば Provider を返す。 */
  readProvider(identity: CoordinationIdentity): Promise<string | null>;
  /** GUI が配送する元の相談の起票者を、その保存済みレコードから得る。 */
  readCoordination(id: string): Promise<CoordinationRecord | null>;
  /** この宛先の同一世代に属する再試行元の受付を ID で読み取る。 */
  readRetryReceipt(id: string): Promise<SessionTurnQueueReceipt | null>;
};

/** 回収と同じ送信元と参加設定を使い、一覧には回収可否だけを反映する。 */
export async function markTurnContextOrchestrationAvailability(
  context: SessionTurnContext,
  readRecipientProvider: () => Promise<string | null>,
  readSource: (receiptId: string) => Promise<SessionOrchestrationSource | null>,
  readSettings: () => AppSettings | Promise<AppSettings>,
): Promise<void> {
  const candidates = context.queuedMessages.filter(
    (item) =>
      item.availability === "ready" &&
      (item.coordinationId !== null || item.sender.kind === "agent"),
  );
  if (!candidates.length) return;
  const [recipient, settings] = await Promise.all([
    readRecipientProvider(),
    readSettings(),
  ]);
  await Promise.all(
    candidates.map(async (item) => {
      try {
        const source = await readSource(item.receiptId);
        if (!source || (source.kind === "agent" && !recipient)) {
          item.availability = "orchestration-unavailable";
        } else if (source.kind === "agent" && recipient) {
          assertProviderOrchestrationAllowed(
            settings,
            source.provider,
            recipient,
            ...(source.batchProviders ?? []),
          );
        }
      } catch (error) {
        if (!(error instanceof ProviderOrchestrationDeniedError)) throw error;
        item.availability = "orchestration-unavailable";
      }
    }),
  );
}

/** 本文や GUI の操作主体ではなく、固定された配送・再試行の来歴から参加元を特定する。 */
export async function resolveSessionOrchestrationSource(
  original: SessionTurnQueueCapturedInput,
  reads: OrchestrationSourceReads,
): Promise<SessionOrchestrationSource> {
  let input = original;
  const visited = new Set<string>();
  // 再試行は直前の受付を指す。旧 preview の GUI 配送も、元の Coordination から復元できる。
  while (input.retrySource) {
    const { receiptId, turnId } = input.retrySource;
    if (visited.has(receiptId))
      throw new ProviderOrchestrationDeniedError(
        "The original input could not be verified.",
      );
    visited.add(receiptId);
    const previous = await reads.readRetryReceipt(receiptId);
    const fixed =
      previous?.id === receiptId && previous.turnId === turnId
        ? failedTurnRetryInput(previous)
        : null;
    if (!fixed)
      throw new ProviderOrchestrationDeniedError(
        "The original input is unavailable.",
      );
    input = fixed;
  }

  let source: CoordinationIdentity | undefined;
  const { coordination, origin } = input;
  if (coordination) {
    // 本人の回答は維持する。本人が配送ボタンを押した既存の相談は、起票した Agent が送信元になる。
    if (coordination.actor.kind !== "user") source = coordination.actor;
    else if (coordination.operation === "answer")
      return { kind: "user-answer" };
    else source = (await reads.readCoordination(coordination.id))?.initiator;
  } else if (origin?.kind === "session") {
    if (origin.actorKind && origin.actorSessionId && origin.actorIncarnationId)
      source = {
        kind: origin.actorKind,
        sessionId: origin.actorSessionId,
        incarnationId: origin.actorIncarnationId,
      };
  } else {
    return { kind: "direct" };
  }

  const provider = source && (await reads.readProvider(source));
  if (!provider)
    throw new ProviderOrchestrationDeniedError(
      "The Agent that originated this input is no longer available.",
    );
  return {
    kind: "agent",
    provider,
    ...(original.retrySource && origin?.subagentResults
      ? {
          batchProviders: origin.subagentResults.map(
            (result) => result.provider,
          ),
        }
      : {}),
  };
}
