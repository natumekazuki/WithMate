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
import { isLocalPrAgentOperation } from "../../src-shared/local-pr/local-pr-agent-operations.js";
import {
  executeLocalPrAgentOperation,
  type LocalPrAgentRuntimeDeps,
} from "../local-pr/local-pr-agent-runtime.js";

/** 認証済みの実行主体に対し、保存済みの関係と要求された操作範囲を取得する読み取り契約。 */
type ScopeReader = SessionManagementApplicationDeps["readSessionScope"];
/** V6 の Session 関係を読む Worker にアクセスできる、現在のストア所有者。 */
type ScopeReaderOwner = {
  storageWorker?: {
    stores: { session: { readSessionManagementScope: ScopeReader } };
  };
};

/** 操作範囲の取得は、保存済みの関係を取得したストアの世代にひも付ける。 */
export function createSessionManagementScopeReader(
  getActiveOwner: () => ScopeReaderOwner | null,
): ScopeReader {
  return async (actor, selection) => {
    const { owner, assertActive } = capturePersistentStoreOwner(
      getActiveOwner,
      "Session relationships",
    );
    if (!owner.storageWorker)
      throw new Error("Saved Session management requires V6 storage.");
    const scope =
      await owner.storageWorker.stores.session.readSessionManagementScope(
        actor,
        selection,
      );
    assertActive("Session relationships");
    return scope;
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
    /** PR コメントからの明示配送には、実行中の PR 権限に加えて通常送信の権限も必要。 */
    const assertEnqueueCurrent = () => {
      assertCurrent();
      const send = this.deps.bindingRegistry.resolve(
        request.bindingReference,
        sessionAgentRuntimeOperation("enqueue"),
      );
      if (
        !send.ok ||
        send.binding.bindingId !== binding.bindingId ||
        send.binding.executionGeneration !== binding.executionGeneration
      )
        throw new SessionManagementError(
          "SESSION_FORBIDDEN",
          "The bound Agent cannot send Session messages.",
        );
    };
    const isInstructions =
      operation === "get_instructions" || operation === "set_instructions";
    try {
      // 指示の読み書きでは Worker で両方の有効期間を確認する。他の操作の既存の実行許可は変えない。
      const bindingState = isInstructions
        ? this.deps.bindingRegistry.getBindingRevocationState(binding)
        : null;
      if (isInstructions && !bindingState) throw new RuntimeTurnInactiveError();
      const isLocalPr = isLocalPrAgentOperation(operation);
      /** 認証した主体と実行設定を保ったまま、Local PR または通常の Session 操作へ振り分ける。 */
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
                executionOptions: admission.handle.executionOptions,
                assertCurrent,
                /** 通常送信と同じ認可で確定した宛先だけを PR の配送に使う。 */
                prepareSessionEnqueue: (input, validateDestination) => {
                  assertEnqueueCurrent();
                  return this.deps.application.prepareEnqueue(
                    input,
                    { actor: actor.data, assertCurrent: assertEnqueueCurrent },
                    validateDestination,
                  );
                },
              },
              /** Local PR の認可に使う保存済み関係を特定の対象について読み、一覧は取得しない。 */
              readSavedScope: (target) =>
                this.deps.application.deps.readSessionScope(target, null),
            })
          : this.deps.application.execute(operation, request.body, {
              actor: actor.data,
              assertCurrent,
              actorExecution: admission.handle.executionOptions && {
                providerId: admission.handle.providerId,
                executionOptions: admission.handle.executionOptions,
              },
            });
      // 読み取りと対象範囲を限定した書き込み（指示の置換を含む）では、Worker に実行許可を引き継ぐ。
      // Coordination はコミット後にキューを起こす処理を、この送信元のスコープから切り離す。
      const result = await (isLocalPr ||
      SESSION_READ_OPERATIONS.includes(operation) ||
      isSessionOperatingPolicyOperation(operation) ||
      operation.startsWith("coordination_") ||
      operation === "add_directory" ||
      operation === "remove_directory" ||
      operation === "set_instructions"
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
          isInstructions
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
        );
      return failure(
        500,
        "SESSION_OPERATION_FAILED",
        "Session operation could not be confirmed.",
        SESSION_READ_OPERATIONS.includes(operation) ? "none" : "unknown",
      );
    }
  }
}
