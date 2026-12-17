import {
  localPrAgentInput,
  type LocalPrAgentOperation,
  type LocalPrInput,
  type LocalPrResult,
} from "../../src-shared/local-pr/local-pr-contract.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import {
  matchesRelatedSession,
  type SessionManagementScope,
} from "../session/session-relationship-resolver.js";

/** 認証した主体と、新規作成・ブランチ一覧の既定として使う作業場所。 */
export type LocalPrAgentContext = Readonly<{
  actor: SessionTarget;
  sessionTurnId?: string;
  workspacePath: string | null;
  /** 捕捉した Turn と紐付けが、非同期処理後も有効か確認する。 */
  assertCurrent(): void;
}>;

/** PR の副作用と、GUI の承認を条件とするマージは共通アプリケーションが担う。 */
export type LocalPrAgentRuntimeDeps = {
  /** 認可済みの実行コンテキストで、操作ごとの検証済み入力を Local PR に渡す。 */
  execute<K extends LocalPrAgentOperation>(
    operation: K,
    input: LocalPrInput<K>,
    context: LocalPrAgentContext,
  ): Promise<LocalPrResult<K>>;
};

/** ランタイムへの直接要求を検証し、その権限を確定してからアプリケーションに渡す。 */
export async function executeLocalPrAgentOperation<
  K extends LocalPrAgentOperation,
>(input: {
  deps?: LocalPrAgentRuntimeDeps;
  operation: K;
  body: unknown;
  binding: Omit<LocalPrAgentContext, "workspacePath"> & {
    workspacePath: unknown;
    providerId: string;
  };
  readSavedScope: (
    actor: SessionTarget,
    target: SessionTarget | null,
  ) => Promise<SessionManagementScope>;
}): Promise<LocalPrResult<K>> {
  const { deps, operation, body, binding } = input;
  const parsed = localPrAgentInput[operation].safeParse(body);
  // 直接やり取りするクライアントにも、MCP や CLI と同じ厳密なスキーマを適用する。
  if (!parsed.success)
    return {
      ok: false,
      code: "SESSION_INVALID_REQUEST",
      message: parsed.error.message,
      effect: "none",
    };
  binding.assertCurrent();
  if (
    operation === "pr_submit" ||
    operation === "pr_request_approval" ||
    operation === "pr_set_review_contact" ||
    operation === "pr_update_description" ||
    operation === "pr_close" ||
    operation === "pr_reopen" ||
    operation === "pr_comment" ||
    operation === "pr_repository_condition_update" ||
    operation === "pr_condition_update" ||
    operation === "pr_merge" ||
    operation === "pr_ci_run" ||
    operation === "pr_ci_cancel"
  ) {
    const contact =
      operation === "pr_set_review_contact"
        ? (parsed.data as LocalPrInput<"pr_set_review_contact">).contact
        : null;
    const { actor: saved, target } = await input.readSavedScope(
      binding.actor,
      contact,
    );
    binding.assertCurrent();
    if (
      !saved ||
      !matchesRelatedSession(saved, binding.actor) ||
      saved.provider !== binding.providerId
    )
      return {
        ok: false,
        code: "SESSION_BINDING_INVALID",
        message: "The bound Session or provider is no longer current.",
        effect: "none",
      };
    if (
      contact &&
      (!target ||
        !matchesRelatedSession(target, contact) ||
        target.rootSessionId !== saved.rootSessionId ||
        target.managedCaller)
    )
      return {
        ok: false,
        code: "SESSION_NOT_FOUND",
        message: "Select a current normal Session in the same Crew.",
        effect: "none",
      };
  }
  if (!deps)
    return {
      ok: false,
      code: "LOCAL_PR_UNAVAILABLE",
      message: "Local PR operations are unavailable.",
      effect: "none",
    };
  return deps.execute(operation, parsed.data as LocalPrInput<K>, {
    ...binding,
    workspacePath:
      typeof binding.workspacePath === "string" ? binding.workspacePath : null,
  });
}
