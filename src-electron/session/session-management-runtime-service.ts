import {
  sessionAgentRuntimeOperation,
  sessionRuntimeOperationByPath,
  SESSION_READ_OPERATIONS,
  sessionTargetSchema,
} from "../../src-shared/session/session-management-contract.js";
import type {
  AgentRuntimeExtensionRequest,
  AgentRuntimeExtensionResponse,
} from "../platform/agent-runtime/runtime-api.js";
import type { AgentRuntimeBindingRegistry } from "../providers/agent-runtime-binding.js";
import type { ProviderAgentRuntimeTurnCoordinator } from "../providers/provider-agent-runtime-turn-coordinator.js";
import {
  SessionManagementApplication,
  SessionManagementError,
  type SessionManagementApplicationDeps,
} from "./session-management-application.js";
import {
  runWithRuntimeTurnAdmission,
  RuntimeTurnInactiveError,
} from "../platform/agent-runtime/runtime-turn-admission.js";
import { capturePersistentStoreOwner } from "../storage/persistent-store-owner-guard.js";
import { isSessionOperatingPolicyOperation } from "../../src-shared/session/session-operating-policy.js";
import { isSessionScheduleAgentOperation } from "../../src-shared/session/session-schedule-agent-operations.js";
import { isSessionCommandOperation } from "../../src-shared/session/session-command.js";
import { isLocalPrAgentOperation } from "../../src-shared/local-pr/local-pr-agent-operations.js";
import {
  executeLocalPrAgentOperation,
  type LocalPrAgentRuntimeDeps,
} from "../local-pr/local-pr-agent-runtime.js";

/** 認証済みの実行主体に対し、保存済みの関係と要求された操作範囲を取得する読み取り契約。 */
type ScopeReader = SessionManagementApplicationDeps["readSessionScope"];
/** DB の Session 関係を読む Worker にアクセスできる、現在のストア所有者。 */
type ScopeReaderOwner = {
  storageWorker?: {
    stores: { session: { readSessionManagementScope: ScopeReader } };
  };
};

/** 保存済みの関係を読めず、担当の操作に一度も渡していない失敗。 */
class SessionScopeReadError extends Error {}

/** 操作範囲の取得は、保存済みの関係を取得したストアの世代にひも付ける。 */
export function createSessionManagementScopeReader(
  getActiveOwner: () => ScopeReaderOwner | null,
): ScopeReader {
  return async (actor, selection) => {
    try {
      const { owner, assertActive } = capturePersistentStoreOwner(
        getActiveOwner,
        "Session relationships",
      );
      if (!owner.storageWorker)
        throw new Error("Saved Session management requires SQLite storage.");
      const scope =
        await owner.storageWorker.stores.session.readSessionManagementScope(
          actor,
          selection,
        );
      assertActive("Session relationships");
      return scope;
    } catch (error) {
      if (error instanceof RuntimeTurnInactiveError) throw error;
      throw new SessionScopeReadError(
        "The saved Session scope could not be read.",
        {
          cause: error,
        },
      );
    }
  };
}

/** HTTP 側でバインディングと実行中 Turn を確認し、認可済みの操作だけを Session または Local PR へ渡す。 */
export class SessionManagementRuntimeService {
  /** 操作の送出先、参照の認証、実行中 Turn の照合に使う依存を設定する。 */
  constructor(
    readonly deps: {
      application: SessionManagementApplication;
      bindingRegistry: Pick<
        AgentRuntimeBindingRegistry,
        "resolve" | "getBindingRevocationState"
      >;
      providerAgentRuntimeTurns: ProviderAgentRuntimeTurnCoordinator;
      localPr?: LocalPrAgentRuntimeDeps;
    },
  ) {}

  /** Session 操作パスを識別して POST、主体の保存済み識別情報、実行許可を検証する。対象外のパスは null を返す。 */
  async route(
    request: AgentRuntimeExtensionRequest,
  ): Promise<AgentRuntimeExtensionResponse | null> {
    const operation = sessionRuntimeOperationByPath.get(
      new URL(request.path, "http://127.0.0.1").pathname,
    );
    if (!operation) return null;
    /** 失敗を HTTP ステータスと操作結果へ写し、変更なしと変更結果不明を区別する。 */
    const failure = (
      status: number,
      code: string,
      message: string,
      effect: "none" | "unknown" = "none",
    ): AgentRuntimeExtensionResponse => ({
      status,
      value: { ok: false, code, message, effect },
    });
    if (request.method !== "POST")
      return failure(
        405,
        "SESSION_INVALID_REQUEST",
        "Session operations require POST.",
      );
    /** バインディング参照を、要求した Session 操作に対応する操作権限で照合する。 */
    const resolve = () =>
      this.deps.bindingRegistry.resolve(
        request.bindingReference,
        sessionAgentRuntimeOperation(operation),
      );
    const resolved = resolve();
    if (!resolved.ok)
      return failure(
        resolved.code === "SESSION_BINDING_FORBIDDEN" ? 403 : 401,
        resolved.code,
        "An active normal Session binding is required.",
      );
    const binding = resolved.binding;
    const isSchedule = isSessionScheduleAgentOperation(operation);
    const isCommand = isSessionCommandOperation(operation);
    const isUserMention = operation === "set_user_mention";
    const actor = sessionTargetSchema.safeParse(
      binding.authoritySnapshot.sessionIdentity,
    );
    if (!actor.success || actor.data.sessionId !== binding.actorSessionId)
      return failure(
        401,
        "SESSION_BINDING_INVALID",
        "The binding has no exact saved Session identity.",
      );
    const admission = this.deps.providerAgentRuntimeTurns.admit({
      actorSessionId: binding.actorSessionId,
      providerId: binding.providerId,
      turnCapability: request.turnCapability,
    });
    if (!admission.ok)
      return failure(
        401,
        "SESSION_BINDING_INVALID",
        "The captured provider Turn is inactive.",
      );
    if (
      (isSchedule || isCommand || isUserMention) &&
      binding.authoritySnapshot.sessionKind !== "default"
    )
      return failure(
        403,
        "SESSION_FORBIDDEN",
        isCommand
          ? "Commands require a normal Main or Auxiliary Session."
          : isSchedule
            ? "Schedules require a normal Main or Auxiliary Session."
            : "User mentions require a normal Main or Auxiliary Session.",
      );
    /** 最初と同じバインディング世代・Turn ハンドルが有効かを確認し、異なれば操作の続行を拒否する。 */
    const assertCurrent = () => {
      const current = resolve();
      const turn = this.deps.providerAgentRuntimeTurns.admit({
        actorSessionId: binding.actorSessionId,
        providerId: binding.providerId,
        turnCapability: request.turnCapability,
      });
      if (
        !current.ok ||
        current.binding.bindingId !== binding.bindingId ||
        current.binding.executionGeneration !== binding.executionGeneration ||
        !turn.ok ||
        turn.handle !== admission.handle
      )
        throw new SessionManagementError(
          "SESSION_BINDING_INVALID",
          "The captured binding or provider Turn ended.",
        );
    };
    const requiresBoundAdmission =
      isSchedule ||
      isCommand ||
      operation === "repository_register" ||
      operation === "repository_move" ||
      operation === "set_worktree_repository" ||
      operation === "get_instructions" ||
      operation === "set_instructions" ||
      operation === "get_turn_context" ||
      isUserMention ||
      operation === "list_logs" ||
      operation === "list_crew_subagents" ||
      operation === "list_live_requests" ||
      operation === "answer_live_request" ||
      operation === "start_subagent" ||
      operation === "collect_turn_input";
    try {
      // 失効確認が必要な操作では、Worker でもバインディングと Turn の両方を確認する。
      const bindingState = requiresBoundAdmission
        ? this.deps.bindingRegistry.getBindingRevocationState(binding)
        : null;
      if (requiresBoundAdmission && !bindingState)
        throw new RuntimeTurnInactiveError();
      const isLocalPr = isLocalPrAgentOperation(operation);
      /** 認証した主体を保ったまま、Local PR または通常の Session 操作へ振り分ける。 */
      const execute = () =>
        // どちらの公開アダプターも、標準のバインディングと Turn の実行許可を確認してから PR アプリケーションに入る。
        isLocalPr
          ? executeLocalPrAgentOperation({
              deps: this.deps.localPr,
              operation,
              body: request.body,
              binding: {
                actor: actor.data,
                workspacePath: binding.authoritySnapshot.sessionWorkspacePath,
                providerId: admission.handle.providerId,
                sessionTurnId: admission.handle.sessionTurnId,
                assertCurrent,
              },
              /** 既存 PR の変更では保存済みの Session identity を再確認する。 */
              readSavedScope: (target) =>
                this.deps.application.deps.readSessionScope(target, null),
            })
          : this.deps.application.execute(operation, request.body, {
              actor: actor.data,
              assertCurrent,
              actorProvider: admission.handle.providerId,
              sessionTurnId: admission.handle.sessionTurnId,
            });
      // 読み取りと対象範囲を限定した書き込み（指示の置換を含む）では、Worker に実行許可を引き継ぐ。
      // Coordination はコミット後にキューを起こす処理を、この送信元のスコープから切り離す。
      const result = await (isLocalPr ||
      requiresBoundAdmission ||
      SESSION_READ_OPERATIONS.includes(operation) ||
      isSessionOperatingPolicyOperation(operation) ||
      operation.startsWith("coordination_") ||
      operation === "add_directory" ||
      operation === "remove_directory"
        ? runWithRuntimeTurnAdmission(
            {
              state: admission.handle.revocationState,
              ...(bindingState
                ? {
                    binding: {
                      state: bindingState,
                      expiresAtMs: binding.expiresAt
                        ? Date.parse(binding.expiresAt)
                        : null,
                    },
                  }
                : {}),
              /** 送出後も認可が現在有効かを Worker の実行許可に伝える。失効は false にする。 */
              isCurrent: () => {
                try {
                  assertCurrent();
                  return true;
                } catch {
                  return false;
                }
              },
            },
            execute,
          )
        : execute());
      // 起点のプロバイダー Turn が終わっても、コミット済みの変更は適用済みのまま。
      if (SESSION_READ_OPERATIONS.includes(operation)) assertCurrent();
      // ワークスペースや識別情報の不一致は、アプリケーションへの送出前に判定される認証失敗。
      if (!result.ok && isLocalPr && result.code === "SESSION_BINDING_INVALID")
        return { status: 401, value: result };
      return { status: result.ok ? 200 : 400, value: result };
    } catch (error) {
      if (error instanceof RuntimeTurnInactiveError)
        return failure(
          401,
          "SESSION_BINDING_INVALID",
          requiresBoundAdmission
            ? "The captured binding or provider Turn ended before the operation was applied."
            : "The captured provider Turn ended before the operation was applied.",
        );
      if (SESSION_READ_OPERATIONS.includes(operation)) {
        try {
          assertCurrent();
        } catch {
          return failure(
            401,
            "SESSION_BINDING_INVALID",
            "The captured binding or provider Turn ended before the read completed.",
          );
        }
      }
      if (error instanceof SessionManagementError)
        return failure(
          error.code === "SESSION_BINDING_INVALID"
            ? 401
            : error.code === "SESSION_FORBIDDEN"
              ? 403
              : 409,
          error.code,
          error.message,
          error.effect,
        );
      const scopeReadFailed = error instanceof SessionScopeReadError;
      return failure(
        500,
        "SESSION_OPERATION_FAILED",
        scopeReadFailed
          ? error.message
          : "Session operation could not be confirmed.",
        scopeReadFailed || SESSION_READ_OPERATIONS.includes(operation)
          ? "none"
          : "unknown",
      );
    }
  }
}
