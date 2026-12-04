import type { AppSettings } from "../../src-shared/settings/provider-settings-state.js";
import type { LiveSessionRunState } from "../../src-shared/session/runtime-state.js";
import type { SessionLiveRequestEntry } from "../../src-shared/session/session-live-request-contract.js";
import type { SessionOperationRequest } from "../../src-shared/session/session-management-contract.js";
import {
  assertProviderOrchestrationAllowed,
  ProviderOrchestrationDeniedError,
} from "../settings/provider-orchestration.js";
import type { SessionApprovalService } from "./session-approval-service.js";
import {
  agentElicitationActions,
  elicitationRequiresUser,
  LiveElicitationRejectedError,
  QuestionAnswerDeliveryUnknownError,
  type SessionElicitationService,
} from "./session-elicitation-service.js";
import { SessionManagementError } from "./session-management-application.js";
import type { RelatedSession } from "./session-relationship-resolver.js";
import type { SessionRuntimeService } from "./session-runtime-service.js";

/** ライブ操作に使う、既存の承認・質問・親からの追加入力の境界。 */
type LiveRequestDeps = {
  approvals: Pick<SessionApprovalService, "readPublishedApproval">;
  elicitations: Pick<
    SessionElicitationService,
    "listLiveElicitations" | "resolveLiveElicitation"
  >;
  /** 指定された保存済み Session に対応する実行中の投影だけを取得する。 */
  getLiveRun(target: RelatedSession): LiveSessionRunState | null;
  /** 現行の Provider 参加設定を親と子に適用する。 */
  getSettings(): Promise<AppSettings>;
  /** 非同期質問では追加入力が可能な状態かを確認する。 */
  canAcceptInput(
    sessionId: string,
    nativeTurnId?: string,
    target?: RelatedSession,
  ): boolean;
  steerChild: SessionRuntimeService["steerChildSessionTurn"];
  /** 保存済みの実呼出元に限って、管理下の子の非同期質問への回答を届ける。 */
  steerManagedQuestion?(
    child: RelatedSession,
    caller: RelatedSession,
    ...args: Parameters<SessionRuntimeService["steerChildSessionTurn"]>
  ): ReturnType<SessionRuntimeService["steerChildSessionTurn"]>;
};

/** 保存済みの対象・操作主体を受け取り、GUI と同じ要求へ Agent 操作を接続する。 */
export class SessionLiveRequestManagement {
  /** 質問と承認の正本は既存サービスに置き、公開操作用の状態は別に持たない。 */
  constructor(private readonly deps: LiveRequestDeps) {}

  /** ユーザーが処理する要求を含め、取り扱いと公開できる項目を返す。 */
  async list(
    target: RelatedSession,
    parent: RelatedSession | null,
    assertCurrent: () => void,
  ) {
    let canRespond = false;
    if (parent) {
      const settings = await this.deps.getSettings();
      try {
        assertProviderOrchestrationAllowed(
          settings,
          parent.provider,
          target.provider,
        );
        canRespond = true;
      } catch (error) {
        if (!(error instanceof ProviderOrchestrationDeniedError)) throw error;
      }
    }
    assertCurrent();
    const live = this.deps.getLiveRun(target);
    const turnId = live?.sessionTurnId ?? null;
    const requests: SessionLiveRequestEntry[] = [];
    if (!turnId || live?.cancellationState) return { turnId, requests };

    const turn = { turnId, incarnationId: target.incarnationId };
    const approval = this.deps.approvals.readPublishedApproval(target.id, turn);
    if (approval) {
      const {
        requestId,
        provider,
        textPosition: _textPosition,
        ...details
      } = approval;
      requests.push({
        kind: "approval",
        requestId,
        provider,
        state: "pending",
        responder: "user",
        agentActions: [],
        approval: details,
      });
    }
    for (const {
      request,
      sending,
    } of this.deps.elicitations.listLiveElicitations(target.id, turn)) {
      const { requestId, provider, source, message, fields } = request;
      const actions = canRespond ? agentElicitationActions(request) : [];
      const delivery =
        request.mode === "url"
          ? "url-completion"
          : request.delivery === "user-message"
            ? "turn-input"
            : "rpc";
      requests.push({
        kind: request.mode === "url" ? "url" : (request.kind ?? "form"),
        requestId,
        provider,
        delivery,
        state: sending ? "sending" : "pending",
        responder: actions.length ? "agent-or-user" : "user",
        agentActions: sending
          ? []
          : actions.filter(
              (action) =>
                action !== "accept" ||
                delivery !== "turn-input" ||
                this.deps.canAcceptInput(target.id, request.turnId, target),
            ),
        message,
        source,
        fields: fields.map((field) => {
          if (field.type !== "text" || !field.secret) return field;
          const { defaultValue: _defaultValue, ...publicField } = field;
          return publicField;
        }),
      });
    }
    return { turnId, requests };
  }

  /** 認可済みの親の回答を元の入力要求へ返し、RPC の受付と通常追加入力の送達を区別する。 */
  async answer(
    target: RelatedSession,
    parent: RelatedSession,
    parentTurnId: string,
    input: SessionOperationRequest<"answer_live_request">,
    assertCurrent: () => void,
  ) {
    const { turnId, requestId, response } = input;
    const settings = await this.deps.getSettings();
    assertCurrent();
    const turn = { turnId, incarnationId: target.incarnationId };
    const live = this.deps.getLiveRun(target);
    if (live?.sessionTurnId !== turnId || live.cancellationState)
      throw new SessionManagementError(
        "SESSION_TURN_UNAVAILABLE",
        "The selected WithMate Turn is no longer active.",
      );

    const question = this.deps.elicitations
      .listLiveElicitations(target.id, turn)
      .find(({ request }) => request.requestId === requestId)?.request;
    if (!question || elicitationRequiresUser(question)) {
      if (
        question ||
        this.deps.approvals.readPublishedApproval(target.id, turn)
          ?.requestId === requestId
      )
        throw new SessionManagementError(
          "SESSION_LIVE_REQUEST_REQUIRES_USER",
          "The user must handle this request in the GUI.",
        );
      throw new SessionManagementError(
        "SESSION_LIVE_REQUEST_UNAVAILABLE",
        "The input request no longer exists in this Turn.",
      );
    }
    try {
      assertProviderOrchestrationAllowed(
        settings,
        parent.provider,
        target.provider,
      );
      const sent = this.deps.elicitations.resolveLiveElicitation(
        target.id,
        requestId,
        response,
        {
          turn,
          /** 送信元・先の世代と元の Provider Turn を固定したまま、既存の Agent 入力経路で回答する。 */
          sendAsyncAnswer: async (
            nativeTurnId,
            message,
            answer,
            assertPending,
          ) => {
            const send = target.managedCaller
              ? this.deps.steerManagedQuestion?.bind(this.deps, target, parent)
              : this.deps.steerChild;
            if (!send)
              throw new LiveElicitationRejectedError(
                "SESSION_LIVE_REQUEST_NOT_SENT",
                "The original question input route is unavailable.",
              );
            const result = await send(
              { sessionId: target.id, incarnationId: target.incarnationId },
              turnId,
              message,
              {
                sessionId: parent.id,
                incarnationId: parent.incarnationId,
                turnId: parentTurnId,
              },
              () => {
                assertCurrent();
                assertPending();
              },
              { nativeTurnId, requestId, answer },
            );
            if (result.outcome === "unknown")
              throw new QuestionAnswerDeliveryUnknownError(
                "Delivery to the original Turn could not be confirmed. Do not resend this answer.",
              );
            if (result.outcome === "not-applied")
              throw new LiveElicitationRejectedError(
                "SESSION_LIVE_REQUEST_NOT_SENT",
                result.reason ?? "The answer was not sent.",
              );
          },
        },
      );
      await sent;
      const delivery = sent
        ? "confirmed"
        : question.delivery === "user-message"
          ? "not-required"
          : "unconfirmed";
      return { requestId, turnId, accepted: true as const, delivery } as const;
    } catch (error) {
      if (error instanceof LiveElicitationRejectedError)
        throw new SessionManagementError(error.code, error.message);
      if (error instanceof ProviderOrchestrationDeniedError)
        throw new SessionManagementError("SESSION_FORBIDDEN", error.message);
      if (error instanceof QuestionAnswerDeliveryUnknownError)
        throw new SessionManagementError(
          "SESSION_LIVE_REQUEST_DELIVERY_UNKNOWN",
          error.message,
          "unknown",
        );
      throw error;
    }
  }
}
