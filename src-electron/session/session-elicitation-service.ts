import type {
  ElicitationRecord,
  LiveElicitationAction,
  LiveElicitationRequest,
  LiveElicitationResponse,
  LiveSessionRunState,
} from "../../src-shared/session/runtime-state.js";
import { validateLiveElicitationContent } from "../../src-shared/session/codex-elicitation-validation.js";

/** 要求を発行した保存済み Session の世代と WithMate Turn。Provider の Turn ID とは別に保持する。 */
export type LiveRequestTurn = { incarnationId: string; turnId: string };

/** 非同期回答を Provider に送出した後で、受理を確認できなかったことを示す。 */
export class QuestionAnswerDeliveryUnknownError extends Error {}

/** 元の要求を消費せず拒否した理由を公開入口へ伝える。 */
export class LiveElicitationRejectedError extends Error {
  /** GUI 用の説明に加え、MCP と CLI が共用する失敗コードを保持する。 */
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** 送信元を捕捉した Agent 回答経路。非同期回答では送出直前にも要求の有効性を確かめる。 */
type AgentElicitationAnswer = {
  turn: LiveRequestTurn;
  /** Provider の元 Turn へ、親の来歴が付いた追加入力を送る。 */
  sendAsyncAnswer(
    nativeTurnId: string,
    message: string,
    answer: string,
    assertPending: () => void,
  ): Promise<void>;
};

/** URL の外部操作と secret 入力は既存 GUI のユーザーに委ねる。 */
export function elicitationRequiresUser(
  request: LiveElicitationRequest,
): boolean {
  return (
    request.mode === "url" ||
    request.fields.some(
      (field) => field.type === "text" && field.secret === true,
    )
  );
}

/** Agent に許可するフォーム操作を、GUI の質問と汎用フォームの区別に合わせる。 */
export function agentElicitationActions(
  request: LiveElicitationRequest,
): LiveElicitationAction[] {
  if (elicitationRequiresUser(request)) return [];
  return request.kind === "question"
    ? ["accept", "cancel"]
    : ["accept", "decline", "cancel"];
}

/** Session の入力要求一件と、回答の送信中・期限切れ・結果確定を追跡する状態。 */
type PendingElicitationRequest = {
  request: LiveElicitationRequest;
  turn?: LiveRequestTurn;
  response: Promise<LiveElicitationResponse>;
  settle: (
    response: LiveElicitationResponse,
    status: ElicitationRecord["status"],
  ) => void;
  expire: () => void;
  sending: boolean;
  expired: boolean;
};

/** 入力要求を表示・通知し、非同期の質問回答を指定 Turn に送るための依存。 */
type SessionElicitationServiceOptions = {
  notifyQuestion?: (sessionId: string, signal: AbortSignal) => void;
  notifyBlockingRequest?: (
    sessionId: string,
    requestId: string,
    signal: AbortSignal,
  ) => void;
  sendUserMessage?: (
    sessionId: string,
    turnId: string,
    message: string,
    answer: string,
    requestId: string,
    assertPending: () => void,
  ) => Promise<void>;
  updateLiveSessionRun: (
    sessionId: string,
    recipe: (current: LiveSessionRunState) => LiveSessionRunState,
  ) => LiveSessionRunState | null;
};

/** 各欄に空白でない文字列回答を求め、質問と回答を含む送信用本文と回答だけの履歴用本文を組み立てる。 */
function questionAnswerMessage(
  request: LiveElicitationRequest,
  response: LiveElicitationResponse,
): { message: string; answer: string } {
  const answers = request.fields.map((field) => {
    const value = response.content?.[field.name];
    if (typeof value !== "string" || !value.trim())
      throw new LiveElicitationRejectedError(
        "SESSION_INVALID_REQUEST",
        "An answer is required for each question.",
      );
    return { question: field.title, answer: value.trim() };
  });
  return {
    message: answers
      .map(
        ({ question, answer }) => `【質問】\n${question}\n【回答】\n${answer}`,
      )
      .join("\n\n"),
    answer: answers.map(({ answer }) => answer).join("\n\n"),
  };
}

/** Session 内の複数の入力要求を別々に扱い、回答の受付または期限切れまで結果を保持する。 */
export class SessionElicitationService {
  private readonly pendingRequests = new Map<
    string,
    Map<string, PendingElicitationRequest>
  >();

  /** 入力要求の表示先に加え、必要な場合は質問通知と非同期回答の送信先を受け取る。 */
  public constructor(
    private readonly options: SessionElicitationServiceOptions,
  ) {}

  /** すべての Session の入力要求を期限切れにする。送信済みの回答があれば確定まで待つ経路を維持する。 */
  public reset(): void {
    for (const sessionId of this.pendingRequests.keys())
      this.cancelSession(sessionId);
  }

  /** 指定 Session の入力要求を期限切れにし、別の Session の入力待ちは残す。 */
  public cancelSession(sessionId: string): void {
    for (const pending of this.pendingRequests.get(sessionId)?.values() ?? [])
      pending.expire();
  }

  /** 指定された世代・Turn の未解決要求と送信中の状態を、消費せず取得する。 */
  public listLiveElicitations(sessionId: string, turn: LiveRequestTurn) {
    return [...(this.pendingRequests.get(sessionId)?.values() ?? [])]
      .filter(
        (pending) =>
          !pending.expired &&
          pending.turn?.incarnationId === turn.incarnationId &&
          pending.turn.turnId === turn.turnId,
      )
      .map(({ request, sending }) => ({ request, sending }));
  }

  /** 対象要求を検証して回答する。追加入力を確認できたら確定し、未送信が確かな場合だけ再入力を許す。 */
  public resolveLiveElicitation(
    sessionId: string,
    requestId: string,
    response: LiveElicitationResponse,
    agent?: AgentElicitationAnswer,
  ): void | Promise<void> {
    const pending = this.pendingRequests.get(sessionId)?.get(requestId);
    if (
      !pending ||
      pending.expired ||
      (agent &&
        (pending.turn?.incarnationId !== agent.turn.incarnationId ||
          pending.turn.turnId !== agent.turn.turnId))
    )
      throw new LiveElicitationRejectedError(
        "SESSION_LIVE_REQUEST_UNAVAILABLE",
        "The input request no longer exists.",
      );
    if (agent && elicitationRequiresUser(pending.request))
      throw new LiveElicitationRejectedError(
        "SESSION_LIVE_REQUEST_REQUIRES_USER",
        "The user must handle this request in the GUI.",
      );
    if (pending.sending)
      throw new LiveElicitationRejectedError(
        "SESSION_LIVE_REQUEST_BUSY",
        "The answer is already being sent.",
      );
    if (
      response.action !== "accept" &&
      response.action !== "decline" &&
      response.action !== "cancel"
    ) {
      throw new LiveElicitationRejectedError(
        "SESSION_INVALID_REQUEST",
        "Invalid input response.",
      );
    }
    if (
      agent &&
      !agentElicitationActions(pending.request).includes(response.action)
    )
      throw new LiveElicitationRejectedError(
        "SESSION_INVALID_REQUEST",
        "This action is not available for the input request.",
      );
    if (
      response.content !== undefined &&
      (response.action !== "accept" || pending.request.mode === "url")
    )
      throw new LiveElicitationRejectedError(
        "SESSION_INVALID_REQUEST",
        "Only a form answer accepts content.",
      );
    const asyncAnswer =
      pending.request.delivery === "user-message" &&
      response.action === "accept"
        ? questionAnswerMessage(pending.request, response)
        : null;
    if (
      response.action === "accept" &&
      pending.request.mode === "form" &&
      validateLiveElicitationContent(pending.request, response.content)
    ) {
      throw new LiveElicitationRejectedError(
        "SESSION_INVALID_REQUEST",
        "Some answers do not match the form. Correct the answers and submit the same form again.",
      );
    }
    if (
      agent &&
      response.action === "accept" &&
      pending.request.kind === "question"
    ) {
      // Agent は表示用データを送らない。選択の表示は、検証済みの送信値から組み立てる。
      const answerPresentation = Object.fromEntries(
        pending.request.fields.flatMap((field) => {
          const value = response.content?.[field.name];
          if (value === undefined) return [];
          const values = Array.isArray(value) ? value : [String(value)];
          const options =
            field.type === "select" || field.type === "multi-select"
              ? field.options
              : [];
          const selected: number[] = [];
          const text: string[] = [];
          for (const item of values) {
            const index = options.findIndex((option) => option.value === item);
            if (index < 0) text.push(item);
            else selected.push(index);
          }
          return [[field.name, { selected, text }]];
        }),
      );
      response = { ...response, answerPresentation };
    }
    if (asyncAnswer) {
      const { turnId } = pending.request;
      if (!turnId || (!agent && !this.options.sendUserMessage))
        throw new Error("Question answering is unavailable.");
      const { message, answer } = asyncAnswer;
      if (!message) throw new Error("The question has no answer fields.");
      pending.sending = true;
      /** 送出の直前に、Provider または Turn が元の要求を取り消していないことを確かめる。 */
      const assertPending = () => {
        if (pending.expired)
          throw new LiveElicitationRejectedError(
            "SESSION_LIVE_REQUEST_UNAVAILABLE",
            "The input request no longer exists.",
          );
      };
      return Promise.resolve()
        .then(() => {
          assertPending();
          return agent
            ? agent.sendAsyncAnswer(turnId, message, answer, assertPending)
            : this.options.sendUserMessage!(
                sessionId,
                turnId,
                message,
                answer,
                requestId,
                assertPending,
              );
        })
        .then(
          () => {
            pending.settle(response, "answered");
          },
          (error: unknown) => {
            pending.sending = false;
            // 送達を確認できなくても届いている場合がある。回答の二重送信を防ぐ。
            const deliveryUnknown =
              error instanceof QuestionAnswerDeliveryUnknownError;
            if (pending.expired || deliveryUnknown)
              pending.settle({ action: "cancel" }, "expired");
            // 送達不明の分類は Agent の再送判断に使う。GUI の既存エラー表示には持ち込まない。
            if (!agent && deliveryUnknown) throw error.cause;
            throw error;
          },
        );
    }
    pending.settle(
      response,
      response.action === "accept"
        ? "answered"
        : response.action === "decline"
          ? "declined"
          : "canceled",
    );
  }

  /** 同じ要求への待機を共有し、新規なら実行中の表示とフォームの記録を追加する。中断済みなら入力待ちを作らない。 */
  public waitForLiveElicitationResponse(
    sessionId: string,
    request: LiveElicitationRequest,
    signal: AbortSignal,
    turn?: LiveRequestTurn,
  ): Promise<LiveElicitationResponse> {
    if (signal.aborted) return Promise.resolve({ action: "cancel" });
    const existing = this.pendingRequests
      .get(sessionId)
      ?.get(request.requestId);
    if (existing) return existing.response;

    const requests =
      this.pendingRequests.get(sessionId) ??
      new Map<string, PendingElicitationRequest>();
    this.pendingRequests.set(sessionId, requests);
    const notificationController = new AbortController();
    let resolveResponse!: (response: LiveElicitationResponse) => void;
    const response = new Promise<LiveElicitationResponse>((resolve) => {
      resolveResponse = resolve;
    });
    let settled = false;
    /** 未期限切れの要求を再表示し、指定時は対象要求の履歴状態だけを更新する。 */
    const update = (status?: ElicitationRecord["status"]) => {
      this.options.updateLiveSessionRun(sessionId, (current) => {
        const active = [...requests.values()]
          .filter((item) => !item.expired)
          .map((item) => item.request);
        return {
          ...current,
          elicitationRequest: active[0] ?? null,
          elicitationRequests: active,
          ...(status
            ? {
                elicitationRecords: current.elicitationRecords?.map((record) =>
                  record.requestId === request.requestId
                    ? { ...record, status }
                    : record,
                ),
              }
            : {}),
        };
      });
    };
    /** 要求を一度だけ取り除き、通知を停止してから履歴状態と待機結果を確定する。 */
    const settle = (
      value: LiveElicitationResponse,
      status: ElicitationRecord["status"],
    ) => {
      if (settled) return;
      settled = true;
      notificationController.abort();
      signal.removeEventListener("abort", expire);
      requests.delete(request.requestId);
      if (
        requests.size === 0 &&
        this.pendingRequests.get(sessionId) === requests
      )
        this.pendingRequests.delete(sessionId);
      update(status);
      resolveResponse(value);
    };
    /** 期限切れを先に記録して通知を停止する。送信中なら結果の確定を待ち、それ以外はキャンセルで終了する。 */
    const expire = () => {
      pending.expired = true;
      notificationController.abort();
      // 送出済みの回答の結果が確定してから、終了時の履歴を保存する。
      if (pending.sending) update("expired");
      else settle({ action: "cancel" }, "expired");
    };
    const pending: PendingElicitationRequest = {
      request,
      turn,
      response,
      settle,
      expire,
      sending: false,
      expired: false,
    };
    requests.set(request.requestId, pending);
    signal.addEventListener("abort", expire, { once: true });
    this.options.updateLiveSessionRun(sessionId, (current) => {
      const range = current.assistantQuestionRanges?.find(
        (entry) => entry.itemId === request.sourceItemId,
      );
      const position = request.textPosition ?? current.assistantText.length;
      return {
        ...current,
        elicitationRequest: [...requests.values()][0]?.request ?? null,
        elicitationRequests: [...requests.values()]
          .filter((item) => !item.expired)
          .map((item) => item.request),
        ...(request.mode === "form"
          ? {
              elicitationRecords: [
                ...(current.elicitationRecords ?? []),
                {
                  requestId: request.requestId,
                  ...(request.kind ? { kind: request.kind } : {}),
                  ...(request.sourceItemId
                    ? { sourceItemId: request.sourceItemId }
                    : {}),
                  ...(range
                    ? { textRange: { start: range.start, end: range.end } }
                    : request.sourceItemId
                      ? {}
                      : { textRange: { start: position, end: position } }),
                  message: request.message,
                  fields: request.fields.map((field) => ({
                    title: field.title,
                    ...(field.description
                      ? { description: field.description }
                      : {}),
                    ...(field.type === "select" || field.type === "multi-select"
                      ? { options: field.options.map((option) => option.label) }
                      : {}),
                  })),
                  status: "pending" as const,
                },
              ],
            }
          : {}),
      };
    });
    if (request.delivery !== "user-message" && request.blocking !== false)
      this.options.notifyBlockingRequest?.(
        sessionId,
        request.requestId,
        notificationController.signal,
      );
    if (request.provider === "codex" && request.kind === "question") {
      this.options.notifyQuestion?.(sessionId, notificationController.signal);
    }
    return response;
  }
}
