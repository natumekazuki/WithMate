import { projectCharacterPublicProfile } from "../../src-shared/character/character-participant.js";
import {
  sessionOperationRequestSchemas,
  type SavedCrewSubagent,
  type SessionOperation,
  type SessionOperationRequest,
  type SessionOperationResult,
  type SessionTarget,
} from "../../src-shared/session/session-management-contract.js";
import { projectLiveSessionRunStatus } from "../../src-shared/session/live-session-run-status.js";
import type { LiveSessionRunState } from "../../src-shared/session/runtime-state.js";
import {
  assertDirectChildSessionControl,
  assertDirectSessionSend,
  matchesRelatedSession,
  type RelatedSession,
  type SessionManagementScope,
  type SessionManagementSelection,
} from "./session-relationship-resolver.js";
import type {
  ExecutionReadOperation,
  ExecutionReadRequest,
} from "../../src-shared/session/session-execution-read.js";
import {
  coordinationRequestSchema,
  type CoordinationRequest,
  type CoordinationResult,
} from "../../src-shared/coordination/coordination-contract.js";
import {
  assertChildSessionRole,
  normalizeSessionRelationship,
} from "../../src-shared/session/session-role.js";
import {
  getSessionIncarnationId,
  type Session,
} from "../../src-shared/session/session-state.js";
import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import { codexReviewerOptions } from "../../src-shared/settings/codex-reviewer.js";
import {
  getApprovalOptionsForProvider,
  getSandboxOptionsForProvider,
} from "../../src-shared/settings/provider-runtime-options.js";
import type { ModelCatalogSnapshot } from "../../src-shared/settings/model-catalog.js";
import { getCodexSpeedOptions } from "../../src-shared/settings/codex-speed.js";
import type { SessionSteerResult } from "../../src-shared/session/session-turn-queue.js";
import {
  isSessionOperatingPolicyOperation,
  type SessionOperatingPolicyOperation,
} from "../../src-shared/session/session-operating-policy.js";
import {
  isSessionScheduleAgentOperation,
  sessionScheduleOperation,
} from "../../src-shared/session/session-schedule-agent-operations.js";
import type {
  SessionScheduleActor,
  SessionScheduleOperation,
  SessionScheduleRequest,
  SessionScheduleResponse,
} from "../../src-shared/session/session-schedule.js";
import { validateSessionInstructions } from "../../src-shared/session/session-instructions.js";
import type { LocalPrAgentOperation } from "../../src-shared/local-pr/local-pr-contract.js";
import type { Awaitable } from "../storage/persistent-store-lifecycle-service.js";
import { QueuedInputPreDispatchError } from "./session-runtime-storage-contract.js";
import { RuntimeTurnInactiveError } from "../platform/agent-runtime/runtime-turn-admission.js";
import type { SessionLiveRequestManagement } from "./session-live-request-management.js";
import { isSessionScheduleRejection } from "./session-schedule-errors.js";
import { scheduleLinkTitle } from "../../src-shared/session/session-schedule-label.js";
import { formatWithMateMarkdownLink } from "../../src-shared/window/withmate-open-link.js";
import { isSessionCommandRejection } from "./session-command-errors.js";
import {
  isSessionCommandOperation,
  type SessionCommandSource,
  type SessionCommandOperation,
  type SessionCommandRequest,
  type SessionCommandResponse,
} from "../../src-shared/session/session-command.js";
import {
  StorageWorkerGenerationError,
  StorageWorkerRemoteError,
  StorageWorkerUnknownOutcomeError,
} from "../storage/storage-worker-client.js";
import { formatSessionMarkdownLink } from "../../src-shared/window/withmate-open-link.js";
import { withCoordinationMarkdownLink } from "../../src-shared/coordination/coordination-markdown-link.js";

/** 既に照会できる Session の説明にだけ、同じ表示名と保存世代の共有リンクを加える。 */
function describeSessionLink({
  characterAuthoring,
  ...session
}: RelatedSession) {
  if (characterAuthoring) return session;
  return {
    ...session,
    markdownLink: formatSessionMarkdownLink(
      session.title,
      session.managedCaller ? "managed" : session.kind,
      session.id,
      session.incarnationId,
    ),
  };
}

/** 現在の WithMate Turn の ID と、それに対応する受付・保存された起点。該当情報がなければ null。 */
export type SessionCurrentTurn = {
  turnId: string | null;
  receipt: unknown | null;
  origin: unknown | null;
};
/** 公開アダプターが認証した主体と、その Turn が現在も有効かを確認するための境界。 */
export type SessionManagementContext = {
  actor: SessionTarget;
  /** バインディングと同じ Turn が引き続き有効かを確認し、失効していれば操作を止める。 */
  assertCurrent(): void;
  actorProvider?: string;
  sessionTurnId?: string;
};
/** Session 操作が利用する、保存関係・実行状態・履歴・永続化の境界。 */
export type SessionManagementApplicationDeps = {
  /** 認証した個体のコマンド受付、参照、取消と停止を同じ実行サービスに渡す。 */
  command?<K extends SessionCommandOperation>(
    actor: SessionCommandSource,
    operation: K,
    request: SessionCommandRequest<K>,
  ): Promise<SessionCommandResponse<K>>;
  /** 認証した自己個体の予約を、GUI と同じサービスへ渡す。 */
  schedule?<K extends SessionScheduleOperation>(
    actor: Exclude<SessionScheduleActor, { kind: "user" }>,
    operation: K,
    request: SessionScheduleRequest<K>,
  ): Promise<SessionScheduleResponse<K>>;
  /** 管理下の子の開始と、実呼出元ごとの一覧。 */
  managedSubagents?(
    actor: RelatedSession,
    context: SessionManagementContext,
    operation: "start_subagent" | "list_subagents",
    input?: SessionOperationRequest<"start_subagent">,
  ): Promise<SessionOperationResult>;
  /** Crew 内の保存済み管理子に、同じ世代の Monitor 状態を重ねる。 */
  crewSubagents?: {
    /** 保存済みの実行主体が現存する Crew に属さなければ null を返す。 */
    list(actor: SessionTarget): Promise<SavedCrewSubagent[] | null>;
    /** Monitor と同じライブ状態を取得する。 */
    getLiveRun(sessionId: string): LiveSessionRunState | null;
  };
  /** 実行主体の作業場所を基準に、選定方針・利用枠・Worktree の照会や設定を扱う。 */
  operatingPolicy(
    actor: RelatedSession,
    operation: SessionOperatingPolicyOperation,
    request: unknown,
    assertCurrent: () => void,
  ): Promise<SessionOperationResult>;
  /** 保存済みの実行主体と選択された対象またはページを同じ読み取りで取得する。 */
  readSessionScope(
    actor: SessionTarget,
    selection: SessionManagementSelection,
  ): Promise<SessionManagementScope>;
  /** 指定の実行主体に対応する現在の Turn と、利用できる受付・起点を読み出す。 */
  currentTurn(actor: RelatedSession): Promise<SessionCurrentTurn>;
  /** 実行中の自己 Turn の宛先を置き換える。対象 Turn が終了済みなら false を返す。 */
  setUserMention?(
    actor: RelatedSession,
    turnId: string,
    enabled: boolean,
  ): boolean;
  /** Agent のライブ要求操作を、実行中の要求を所有するサービスへ渡す。 */
  liveRequests?: Pick<SessionLiveRequestManagement, "list" | "answer">;
  /** 実行中の主体へ、固定指示を含まない Turn Context を取得する。 */
  getTurnContext?(
    actor: RelatedSession,
    turnId: string,
    assertCurrent: () => void,
  ): Promise<
    import("../../src-shared/session/session-turn-context.js").SessionTurnContext
  >;
  /** 一件の受付を同じ実行中の Turn に回収し、新規保存だけを結果の再照会前に通知する。 */
  collectTurnInput?(
    actor: RelatedSession,
    turnId: string,
    receiptId: string,
    assertCurrent: () => void,
    onCollected: () => void,
  ): Promise<
    import("../../src-shared/session/session-turn-context.js").CollectedTurnInput
  >;
  /** バインディングに対応する実行主体の本文だけを読み取る。Auxiliary から Main へのフォールバックはしない。 */
  getInstructions(target: SessionTarget): Awaitable<string>;
  /** バインディングに対応する実行主体の本文だけを置き換える。不正な入力は書き込む前に拒否する。 */
  setInstructions(
    target: SessionTarget,
    body: string,
  ): Awaitable<{ byteLength: number }>;
  /** 保存済みの Crew 所属から Crew Folder の根とパスを取得する。 */
  crewFolder(
    actor: RelatedSession,
  ): Promise<{ rootSessionId: string; path: string }>;
  /** 同じ所有世代のディレクトリを照会し、変更が要求された場合だけ追加パスを更新する。 */
  directories(
    target: RelatedSession,
    change: { operation: "add" | "remove"; directoryPath: string } | null,
    assertCurrent: () => void,
  ): Promise<{
    workspacePath: string;
    sessionFolderPath: string;
    crewFolder: { rootSessionId: string; path: string };
    additionalDirectories: string[];
  }>;
  /** 実行主体自身のメタデータを更新し、更新時の認可を再確認する。 */
  updateMetadata(
    actor: RelatedSession,
    patch: SessionOperationRequest<"update_metadata">,
    assertCurrent: () => void,
  ): Promise<unknown>;
  /** 実際の送信元とその Turn を来歴として、宛先の新しい入力をキューに受け付ける。 */
  enqueue(
    target: RelatedSession,
    input: SessionOperationRequest<"enqueue">,
    actor: RelatedSession,
    turnId: string,
    assertCurrent: () => void,
  ): Promise<unknown>;
  /** 指定宛先と送信キーに対応する受付を読み、申告された送信元ではなく保存済みの来歴を返す。 */
  getReceipt(
    target: RelatedSession,
    requestId: string,
  ): Promise<{
    accepted?: {
      origin?: {
        kind: string;
        actorKind?: "main" | "auxiliary";
        actorSessionId?: string;
        actorIncarnationId?: string;
        targetSessionId: string;
        targetIncarnationId: string;
        operation: string;
      };
    } | null;
  } | null>;
  /** 宛先の指定された受付を取り消す。すでに開始した Turn の停止は含まない。 */
  cancelReceipt(
    target: RelatedSession,
    receiptId: string,
    assertCurrent: () => void,
  ): Promise<unknown>;
  /** 宛先の指定された実行中 Turn に停止を要求する。最新の別 Turn には置き換えない。 */
  stopTurn(
    target: RelatedSession,
    turnId: string,
    assertCurrent: () => void,
  ): Promise<unknown>;
  /** 指定の子の実行中 Turn に、起点 Turn が有効な状態で追加指示を送る。 */
  steer(
    target: RelatedSession,
    input: SessionOperationRequest<"steer">,
    actor: RelatedSession,
    turnId: string,
    assertCurrent: () => void,
  ): Promise<SessionSteerResult>;
  /** 確認済みの対象について、指定の履歴または実行記録を読み取る。 */
  readExecution(
    target: RelatedSession,
    operation: ExecutionReadOperation,
    request: ExecutionReadRequest,
    assertCurrent: () => void,
  ): Promise<SessionOperationResult>;
  /** Crew 内の保存ログを、要求元から解決した範囲で読み取る。 */
  listLogs?(
    actor: SessionTarget,
    request: SessionOperationRequest<"list_logs">,
    assertCurrent: () => void,
  ): Promise<SessionOperationResult>;
  /** 実行主体の Coordination 要求を処理し、変更時には起点 Turn をひも付ける。 */
  coordinate(
    actor: RelatedSession,
    turnId: string | null,
    request: CoordinationRequest,
    assertCurrent: () => void,
  ): Promise<CoordinationResult>;
  /** 実行主体と作成条件から通常の子 Session を作る。 */
  createChild(
    actor: RelatedSession,
    request: SessionOperationRequest<"create_child">,
    assertCurrent: () => void,
    actorProvider?: string,
  ): Promise<Session>;
  /** 実行主体から照会できる作業場所・提供元のモデルカタログを取得する。 */
  catalog(
    actor: RelatedSession,
    request: SessionOperationRequest<"get_catalog">,
  ): Promise<
    ModelCatalogSnapshot & {
      orchestration?: {
        actorAllowed: boolean;
        providers: Record<string, boolean>;
      };
    }
  >;
};
/** 予期できる操作拒否を、公開境界で判定できるエラーコード付きで伝える。 */
export class SessionManagementError extends Error {
  /** 失敗の分類コードと、利用者に返す説明を保持する。 */
  constructor(
    readonly code: string,
    message: string,
    readonly effect: "none" | "unknown" = "none",
  ) {
    super(message);
  }
}

/** 書き込みは保存済みの関係に基づいて認可する。公開の保存済みメタデータは Crew をまたいで読み取れる。 */
export class SessionManagementApplication {
  /** 保存済みの関係と現在の実行を使う依存を受け取る。公開入力ごとの処理は execute で分ける。 */
  constructor(readonly deps: SessionManagementApplicationDeps) {}

  /** 他の保存処理を挟む送信でも、開始前と配送直前に同じ通常送信の条件を適用する。 */
  async prepareEnqueue(
    input: Omit<SessionOperationRequest<"enqueue">, "message">,
    context: SessionManagementContext,
    validateDestination: (target: RelatedSession) => Promise<void>,
  ): Promise<{
    title: string;
    /** 当初と同じ宛先・起点で通常のキューに受け付ける。 */
    send(message: string): Promise<unknown>;
  }> {
    /** 現行の保存主体・対象・実行を読み、必要な機能固有の境界も確認する。 */
    const resolve = async () => {
      const { actor, target } = await this.deps.readSessionScope(
        context.actor,
        { target: input.target },
      );
      context.assertCurrent();
      if (!actor || !matchesRelatedSession(actor, context.actor))
        throw new SessionManagementError(
          "SESSION_ACTOR_UNAVAILABLE",
          "The bound actor no longer exists.",
        );
      if (!target || !matchesRelatedSession(target, input.target))
        throw new SessionManagementError(
          "SESSION_REPLACED",
          "The exact target Session is unavailable.",
        );
      const turnId = await this.authorizeEnqueue(
        actor,
        target,
        input,
        context.assertCurrent,
      );
      await validateDestination(target);
      context.assertCurrent();
      return { actor, target, turnId };
    };
    const first = await resolve();
    return {
      title: first.target.title,
      /** 別の Turn へ付け替えず、認可済みの投稿を通常の受付所有者へ渡す。 */
      send: async (message) => {
        const { actor, target, turnId } = await resolve();
        if (turnId !== first.turnId)
          throw new SessionManagementError(
            "SESSION_TURN_UNAVAILABLE",
            "The initiating WithMate Turn changed.",
          );
        return this.deps.enqueue(
          target,
          { ...input, message },
          actor,
          turnId,
          context.assertCurrent,
        );
      },
    };
  }

  /** 通常送信を直接の親子と現行の実行に限定し、子宛ての実行設定を要求する。 */
  private async authorizeEnqueue(
    actor: RelatedSession,
    destination: RelatedSession,
    input: Pick<
      SessionOperationRequest<"enqueue">,
      "model" | "reasoningEffort"
    >,
    assertCurrent: () => void,
  ): Promise<string> {
    try {
      if (destination.managedCaller) {
        if (!matchesRelatedSession(actor, destination.managedCaller))
          throw new Error();
      } else {
        assertDirectSessionSend(actor, destination);
      }
    } catch {
      throw new SessionManagementError(
        "SESSION_FORBIDDEN",
        "Messages require actual direct parent-child Sessions.",
      );
    }
    if (
      (destination.parentSessionId === actor.id || destination.managedCaller) &&
      (input.model === undefined || input.reasoningEffort === undefined)
    ) {
      throw new SessionManagementError(
        "SESSION_INVALID_REQUEST",
        "Parent-to-child messages require model and reasoningEffort (use an empty string for no Depth).",
      );
    }
    const current = await this.deps.currentTurn(actor);
    assertCurrent();
    if (!current.turnId)
      throw new SessionManagementError(
        "SESSION_TURN_UNAVAILABLE",
        "The actor has no current saved WithMate Turn.",
      );
    return current.turnId;
  }

  /** 公開入力を検証して保存済みの主体と対象を照合し、操作別の関係・現在性を確認してから担当処理へ渡す。 */
  async execute(
    operation: Exclude<SessionOperation, LocalPrAgentOperation>,
    body: unknown,
    context: SessionManagementContext,
  ): Promise<SessionOperationResult> {
    const parsed = sessionOperationRequestSchemas[operation].safeParse(body);
    if (!parsed.success)
      return {
        ok: false,
        code: "SESSION_INVALID_REQUEST",
        effect: "none",
        message: parsed.error.message,
      };
    if (operation === "list_logs") {
      if (!this.deps.listLogs)
        throw new SessionManagementError(
          "SESSION_REJECTED",
          "Saved Session log storage is unavailable.",
        );
      context.assertCurrent();
      const result = await this.deps.listLogs(
        context.actor,
        parsed.data as SessionOperationRequest<"list_logs">,
        context.assertCurrent,
      );
      context.assertCurrent();
      return result;
    }
    if (operation === "list_crew_subagents") {
      const reader = this.deps.crewSubagents;
      if (!reader)
        throw new SessionManagementError(
          "SESSION_REJECTED",
          "Managed Subagent status is unavailable.",
        );
      context.assertCurrent();
      const children = await reader.list(context.actor);
      context.assertCurrent();
      if (!children)
        throw new SessionManagementError(
          "SESSION_ACTOR_UNAVAILABLE",
          "The bound actor no longer exists in a saved Crew.",
        );
      return {
        ok: true,
        children: children.map((child) => {
          const live = reader.getLiveRun(child.target.sessionId);
          const status = projectLiveSessionRunStatus(
            live?.sessionIncarnationId === child.target.incarnationId
              ? live
              : null,
          );
          const runState = status?.runState;
          return {
            ...child,
            runState:
              runState === "running" ||
              runState === "idle" ||
              runState === "error"
                ? runState
                : child.runState,
            waitingForInput: status?.approvalPending ?? false,
            ...(status?.cancellationState
              ? { cancellationState: status.cancellationState }
              : {}),
          };
        }),
      };
    }
    const selection =
      operation === "list"
        ? { query: parsed.data as SessionOperationRequest<"list"> }
        : "target" in parsed.data && parsed.data.target
          ? { target: parsed.data.target }
          : null;
    const {
      actor,
      target: savedTarget,
      page,
    } = await this.deps.readSessionScope(context.actor, selection);
    context.assertCurrent();
    if (!actor || !matchesRelatedSession(actor, context.actor))
      throw new SessionManagementError(
        "SESSION_ACTOR_UNAVAILABLE",
        "The bound actor no longer exists.",
      );
    if (operation === "set_user_mention") {
      if (actor.managedCaller)
        throw new SessionManagementError(
          "SESSION_FORBIDDEN",
          "User mentions require a Main or normal Auxiliary Session.",
        );
      const { enabled } =
        parsed.data as SessionOperationRequest<"set_user_mention">;
      const turnId = context.sessionTurnId;
      if (!turnId || !this.deps.setUserMention?.(actor, turnId, enabled))
        throw new SessionManagementError(
          "SESSION_TURN_UNAVAILABLE",
          "The bound actor has no current saved WithMate Turn.",
        );
      return { ok: true, turnId, enabled };
    }
    if (isSessionCommandOperation(operation)) {
      if (actor.managedCaller)
        throw new SessionManagementError(
          "SESSION_FORBIDDEN",
          "Managed Subagents cannot use commands.",
        );
      if (!context.sessionTurnId)
        throw new SessionManagementError(
          "SESSION_TURN_UNAVAILABLE",
          "The bound actor has no current saved WithMate Turn.",
        );
      if (!this.deps.command)
        throw new SessionManagementError(
          "SESSION_REJECTED",
          "Session commands are unavailable.",
        );
      try {
        const result = await this.deps.command(
          { target: context.actor, turnId: context.sessionTurnId },
          operation,
          parsed.data as SessionCommandRequest<SessionCommandOperation>,
        );
        return { ok: true, result };
      } catch (error) {
        if (isSessionCommandRejection(error))
          throw new SessionManagementError(error.code, error.message);
        if (
          error instanceof StorageWorkerUnknownOutcomeError &&
          operation !== "command_get" &&
          operation !== "command_list"
        )
          throw new SessionManagementError(
            "SESSION_COMMAND_UNCONFIRMED",
            "The command operation was not confirmed. Use command_get with the original executionId (the requestId for command_run or command_retry). Do not resend with a new ID.",
            "unknown",
          );
        if (
          error instanceof StorageWorkerGenerationError ||
          (error instanceof StorageWorkerRemoteError &&
            error.outcome === "not-executed")
        )
          throw new SessionManagementError(
            "SESSION_COMMAND_REJECTED",
            "The command operation did not run.",
          );
        throw error;
      }
    }
    if (isSessionScheduleAgentOperation(operation)) {
      if (actor.managedCaller)
        throw new SessionManagementError(
          "SESSION_FORBIDDEN",
          "Managed Subagents cannot use schedules.",
        );
      if (!context.sessionTurnId)
        throw new SessionManagementError(
          "SESSION_TURN_UNAVAILABLE",
          "The bound actor has no current saved WithMate Turn.",
        );
      if (!this.deps.schedule)
        throw new SessionManagementError(
          "SESSION_REJECTED",
          "Session schedules are unavailable.",
        );
      const request = (
        operation === "schedule_create"
          ? { ...parsed.data, target: context.actor }
          : parsed.data
      ) as SessionScheduleRequest<SessionScheduleOperation>;
      try {
        /** 削除済みの履歴には開ける定義のリンクを付けない。 */
        const withLink = (schedule: SessionScheduleResponse<"get">) =>
          schedule.deleted
            ? schedule
            : {
                ...schedule,
                markdownLink: formatWithMateMarkdownLink(
                  scheduleLinkTitle(schedule),
                  {
                    kind: "schedule",
                    id: schedule.id,
                    target: schedule.target,
                  },
                ),
              };
        const scheduleActor = {
          ...context.actor,
          turnId: context.sessionTurnId,
        };
        if (operation === "schedule_get") {
          return {
            ok: true,
            result: withLink(
              await this.deps.schedule(
                scheduleActor,
                "get",
                request as SessionScheduleRequest<"get">,
              ),
            ),
          };
        }
        if (operation === "schedule_list") {
          const page = await this.deps.schedule(
            scheduleActor,
            "list",
            request as SessionScheduleRequest<"list">,
          );
          return {
            ok: true,
            result: { ...page, items: page.items.map(withLink) },
          };
        }
        return {
          ok: true,
          result: await this.deps.schedule(
            scheduleActor,
            sessionScheduleOperation(operation),
            request,
          ),
        };
      } catch (error) {
        if (isSessionScheduleRejection(error))
          throw new SessionManagementError(error.code, error.message);
        throw error;
      }
    }
    if (isSessionOperatingPolicyOperation(operation)) {
      return this.deps.operatingPolicy(
        actor,
        operation,
        parsed.data,
        context.assertCurrent,
      );
    }
    /** 保存済みの対象がない場合と、指定の世代と異なる対象に置き換わった場合を区別する。 */
    const target = (reference: SessionTarget): RelatedSession => {
      const found = savedTarget;
      if (!found)
        throw new SessionManagementError(
          "SESSION_NOT_FOUND",
          "The target Session does not exist.",
        );
      if (!matchesRelatedSession(found, reference))
        throw new SessionManagementError(
          "SESSION_REPLACED",
          "The target Session incarnation changed.",
        );
      return found;
    };
    switch (operation) {
      case "start_subagent":
      case "list_subagents": {
        if (!this.deps.managedSubagents)
          throw new SessionManagementError(
            "SESSION_REJECTED",
            "Managed Subagents are unavailable.",
          );
        if (operation === "start_subagent" && actor.managedCaller)
          throw new SessionManagementError(
            "SESSION_FORBIDDEN",
            "A managed Subagent cannot create another Subagent.",
          );
        return this.deps.managedSubagents(
          actor,
          context,
          operation,
          operation === "start_subagent"
            ? (parsed.data as SessionOperationRequest<"start_subagent">)
            : undefined,
        );
      }
      case "list_live_requests":
      case "answer_live_request": {
        const input = parsed.data as SessionOperationRequest<typeof operation>;
        const destination = target(input.target);
        const own = matchesRelatedSession(actor, input.target);
        if (operation === "answer_live_request" || !own) {
          try {
            if (destination.managedCaller) {
              if (!matchesRelatedSession(actor, destination.managedCaller))
                throw new Error();
            } else {
              assertDirectChildSessionControl(actor, destination);
            }
          } catch {
            throw new SessionManagementError(
              "SESSION_FORBIDDEN",
              "Only the saved direct parent or the saved caller of a managed Subagent can answer live requests. Listing is also available for your own Session.",
            );
          }
        }
        const management = this.deps.liveRequests;
        if (!management)
          throw new SessionManagementError(
            "SESSION_REJECTED",
            "Live requests are unavailable.",
          );
        if (operation === "list_live_requests")
          return {
            ok: true,
            target: input.target,
            ...(await management.list(
              destination,
              own ? null : actor,
              context.assertCurrent,
            )),
          };

        const { turnId } = await this.deps.currentTurn(actor);
        context.assertCurrent();
        if (!turnId)
          throw new SessionManagementError(
            "SESSION_TURN_UNAVAILABLE",
            "The actor has no current saved WithMate Turn.",
          );
        return {
          ok: true,
          ...(await management.answer(
            destination,
            actor,
            turnId,
            input as SessionOperationRequest<"answer_live_request">,
            context.assertCurrent,
          )),
        };
      }
      case "get_turn_context":
      case "collect_turn_input": {
        const { turnId } = await this.deps.currentTurn(actor);
        context.assertCurrent();
        if (
          !turnId ||
          (operation === "collect_turn_input" &&
            (parsed.data as SessionOperationRequest<"collect_turn_input">)
              .turnId !== turnId)
        )
          throw new SessionManagementError(
            "SESSION_TURN_UNAVAILABLE",
            "The selected WithMate Turn is no longer active.",
          );
        if (operation === "get_turn_context" && this.deps.getTurnContext)
          return {
            ok: true,
            turnId,
            context: await this.deps.getTurnContext(
              actor,
              turnId,
              context.assertCurrent,
            ),
          };
        if (operation === "collect_turn_input" && this.deps.collectTurnInput) {
          const { receiptId } =
            parsed.data as SessionOperationRequest<"collect_turn_input">;
          let collected = false;
          /** 同じ呼び出しで保存した場合だけ、後続の失効を結果未確認として返す。 */
          const onCollected = () => {
            collected = true;
          };
          try {
            const input = await this.deps.collectTurnInput(
              actor,
              turnId,
              receiptId,
              context.assertCurrent,
              onCollected,
            );
            context.assertCurrent();
            return { ok: true, input };
          } catch (error) {
            if (collected) {
              const code =
                error instanceof RuntimeTurnInactiveError
                  ? "SESSION_BINDING_INVALID"
                  : error instanceof SessionManagementError
                    ? error.code
                    : "SESSION_OPERATION_FAILED";
              throw new SessionManagementError(
                code,
                "The Turn input was saved, but the collection response could not be confirmed.",
                "unknown",
              );
            }
            if (error instanceof QueuedInputPreDispatchError)
              throw new SessionManagementError(
                "SESSION_REJECTED",
                error.message,
              );
            throw error;
          }
        }
        throw new SessionManagementError(
          "SESSION_TURN_UNAVAILABLE",
          "Turn context is unavailable.",
        );
      }
      case "get_catalog": {
        const { orchestration, ...catalog } = await this.deps.catalog(
          actor,
          parsed.data as SessionOperationRequest<"get_catalog">,
        );
        context.assertCurrent();
        return {
          ok: true,
          catalog: {
            ...catalog,
            ...(orchestration
              ? { actorOrchestrationAllowed: orchestration.actorAllowed }
              : {}),
            providers: catalog.providers.map((provider) => ({
              ...provider,
              ...(orchestration
                ? { orchestrationAllowed: orchestration.providers[provider.id] }
                : {}),
              models: provider.models.map((model) => ({
                ...model,
                speeds: getCodexSpeedOptions(provider.id, model).map(
                  ({ value }) => value,
                ),
              })),
            })),
          },
          options: catalog.providers.map((provider) => ({
            provider: provider.id,
            approvalModes: getApprovalOptionsForProvider(provider.id).filter(
              ({ value }) => value !== "untrusted",
            ),
            sandboxModes: getSandboxOptionsForProvider(
              provider.id,
              process.platform === "win32",
            ),
            reviewers: provider.id === "codex" ? [...codexReviewerOptions] : [],
          })),
        };
      }
      case "create_child": {
        const request = parsed.data as SessionOperationRequest<"create_child">;
        try {
          if (actor.kind !== "main") throw new Error();
          assertChildSessionRole(actor.sessionRole, request.role);
        } catch {
          throw new SessionManagementError(
            "SESSION_FORBIDDEN",
            "This actual Session Role cannot create the requested child.",
          );
        }
        context.assertCurrent();
        const created = await this.deps.createChild(
          actor,
          request,
          context.assertCurrent,
          context.actorProvider,
        );
        const relationship = normalizeSessionRelationship(created);
        const incarnationId = getSessionIncarnationId(created);
        return {
          ok: true,
          session: describeSessionLink({
            ...relationship,
            id: created.id,
            incarnationId,
            kind: "main",
            role: relationship.sessionRole,
            mainSessionId: created.id,
            mainIncarnationId: incarnationId,
            title: created.taskTitle,
            description: created.description ?? "",
            runState: created.runState,
            provider: created.provider,
            workspacePath: created.workspacePath,
            character: projectCharacterPublicProfile(created),
          }),
          character: projectCharacterPublicProfile(created),
          provider: created.provider,
          workspacePath: created.workspacePath,
          executionOptions: captureSessionExecutionOptions(created),
        };
      }
      case "coordination_list":
      case "coordination_get":
      case "coordination_create":
      case "coordination_deliver":
      case "coordination_escalate":
      case "coordination_answer":
      case "coordination_withdraw":
      case "coordination_resolve":
      case "coordination_consume":
      case "coordination_correct": {
        const request = coordinationRequestSchema.parse({
          ...parsed.data,
          operation: operation.slice("coordination_".length),
        });
        const read =
          request.operation === "list" || request.operation === "get";
        const turnId = read
          ? null
          : (await this.deps.currentTurn(actor)).turnId;
        context.assertCurrent();
        if (!read && !turnId)
          throw new SessionManagementError(
            "SESSION_TURN_UNAVAILABLE",
            "The actor has no current saved WithMate Turn.",
          );
        const result = await this.deps.coordinate(
          actor,
          turnId,
          request,
          context.assertCurrent,
        );
        return "record" in result
          ? {
              ok: true,
              ...result,
              record: withCoordinationMarkdownLink(result.record),
            }
          : {
              ok: true,
              ...result,
              items: result.items.map(withCoordinationMarkdownLink),
            };
      }
      case "list_issued_coordinations":
      case "list_sent_deliveries":
      case "list_sent_steers":
      case "list_executions":
      case "list_messages":
      case "get_message":
      case "list_operations":
      case "get_operation_detail":
      case "get_execution":
      case "list_execution_inputs":
      case "get_execution_input":
      case "list_execution_outputs":
      case "get_execution_output":
      case "list_execution_operations":
      case "get_execution_operation_detail": {
        const request = parsed.data as ExecutionReadRequest;
        const destination = target(request.target);
        context.assertCurrent();
        const result = await this.deps.readExecution(
          destination,
          operation,
          request,
          context.assertCurrent,
        );
        context.assertCurrent();
        return result;
      }
      case "self":
        return {
          ok: true,
          session: describeSessionLink(actor),
          currentTurn: await this.deps.currentTurn(actor),
          crewFolder: await this.deps.crewFolder(actor),
        };
      case "list":
        if (!page) throw new Error("The saved Session page is unavailable.");
        return {
          ok: true,
          ...page,
          entries: page.entries.map(describeSessionLink),
        };
      case "get": {
        const destination = target(
          (parsed.data as SessionOperationRequest<"get">).target,
        );
        return {
          ok: true,
          session: describeSessionLink(destination),
          currentTurn: await this.deps.currentTurn(destination),
          crewFolder: await this.deps.crewFolder(destination),
        };
      }
      case "list_directories":
      case "add_directory":
      case "remove_directory": {
        const request = parsed.data as
          | SessionOperationRequest<"list_directories">
          | SessionOperationRequest<"add_directory">
          | SessionOperationRequest<"remove_directory">;
        const destination = target(request.target);
        const self =
          actor.kind === destination.kind &&
          actor.id === destination.id &&
          actor.incarnationId === destination.incarnationId;
        if (!self) {
          try {
            assertDirectChildSessionControl(actor, destination);
          } catch {
            throw new SessionManagementError(
              "SESSION_FORBIDDEN",
              "Directory management requires the actual Session or its direct child.",
            );
          }
        }
        context.assertCurrent();
        const change =
          operation === "list_directories"
            ? null
            : {
                operation:
                  operation === "add_directory"
                    ? ("add" as const)
                    : ("remove" as const),
                directoryPath: (
                  request as SessionOperationRequest<"add_directory">
                ).directoryPath,
              };
        return {
          ok: true,
          directories: await this.deps.directories(
            destination,
            change,
            context.assertCurrent,
          ),
        };
      }
      case "get_instructions": {
        // 上で保存済みの実行主体と認証済みバインディングの一致を確認済み。リクエストには対象の指定がない。
        const body = await this.deps.getInstructions(context.actor);
        context.assertCurrent();
        return { ok: true, body };
      }
      case "set_instructions": {
        // 不正なバイト列は処理を送出する前に拒否し、このエラーでは書き込みがないと確定できるようにする。
        let instructions: string;
        try {
          instructions = validateSessionInstructions(
            (parsed.data as SessionOperationRequest<"set_instructions">).body,
          );
        } catch (error) {
          // 何も変更していないと保証できるのは、既知の検証エラーの場合だけ。
          if (error instanceof TypeError || error instanceof RangeError) {
            return {
              ok: false,
              code: "SESSION_INVALID_REQUEST",
              effect: "none",
              message: error.message,
            };
          }
          throw error;
        }
        const { byteLength } = await this.deps.setInstructions(
          context.actor,
          instructions,
        );
        return { ok: true, byteLength };
      }
      case "update_metadata": {
        context.assertCurrent();
        return {
          ok: true,
          metadata: await this.deps.updateMetadata(
            actor,
            parsed.data as SessionOperationRequest<"update_metadata">,
            context.assertCurrent,
          ),
        };
      }
      case "enqueue": {
        const input = parsed.data as SessionOperationRequest<"enqueue">;
        const destination = target(input.target);
        const turnId = await this.authorizeEnqueue(
          actor,
          destination,
          input,
          context.assertCurrent,
        );
        return {
          ok: true,
          receipt: await this.deps.enqueue(
            destination,
            input,
            actor,
            turnId,
            context.assertCurrent,
          ),
        };
      }
      case "steer": {
        const input = parsed.data as SessionOperationRequest<"steer">;
        const destination = target(input.target);
        try {
          assertDirectChildSessionControl(actor, destination);
        } catch {
          throw new SessionManagementError(
            "SESSION_FORBIDDEN",
            "Only an actual direct parent may Steer this normal child.",
          );
        }
        const current = await this.deps.currentTurn(actor);
        context.assertCurrent();
        if (!current.turnId)
          throw new SessionManagementError(
            "SESSION_TURN_UNAVAILABLE",
            "The actor has no current saved WithMate Turn.",
          );
        const result = await this.deps.steer(
          destination,
          input,
          actor,
          current.turnId,
          context.assertCurrent,
        );
        return result.outcome === "unknown"
          ? {
              ok: false,
              code: "SESSION_STEER_UNKNOWN",
              effect: "unknown",
              message: result.reason,
              result,
            }
          : { ok: true, result };
      }
      case "get_receipt": {
        const input = parsed.data as SessionOperationRequest<"get_receipt">;
        const destination = target(input.target);
        const receipt = await this.deps.getReceipt(
          destination,
          input.requestId,
        );
        context.assertCurrent();
        const origin = receipt?.accepted?.origin;
        if (
          receipt &&
          (!origin ||
            origin.kind !== "session" ||
            origin.actorKind !== actor.kind ||
            origin.actorSessionId !== actor.id ||
            origin.actorIncarnationId !== actor.incarnationId ||
            origin.operation !== "send" ||
            origin.targetSessionId !== destination.id ||
            origin.targetIncarnationId !== destination.incarnationId)
        )
          throw new SessionManagementError(
            "SESSION_FORBIDDEN",
            "Request-key recovery is limited to the actual sender and target.",
          );
        return { ok: true, receipt };
      }
      case "cancel_receipt":
      case "stop_turn": {
        const input = parsed.data as
          | SessionOperationRequest<"cancel_receipt">
          | SessionOperationRequest<"stop_turn">;
        const destination = target(input.target);
        try {
          if (destination.managedCaller) {
            if (!matchesRelatedSession(actor, destination.managedCaller))
              throw new Error();
          } else {
            assertDirectChildSessionControl(actor, destination);
          }
        } catch {
          throw new SessionManagementError(
            "SESSION_FORBIDDEN",
            "Only an actual direct parent may control this Session.",
          );
        }
        context.assertCurrent();
        return {
          ok: true,
          result:
            operation === "cancel_receipt"
              ? await this.deps.cancelReceipt(
                  destination,
                  (input as SessionOperationRequest<"cancel_receipt">)
                    .receiptId,
                  context.assertCurrent,
                )
              : await this.deps.stopTurn(
                  destination,
                  (input as SessionOperationRequest<"stop_turn">).turnId,
                  context.assertCurrent,
                ),
        };
      }
    }
  }
}
