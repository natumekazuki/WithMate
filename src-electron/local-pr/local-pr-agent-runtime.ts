import { isAbsolute, parse } from "node:path";
import {
  localPrAgentInput,
  type LocalPrAgentOperation,
  type LocalPrInput,
  type LocalPrResult,
} from "../../src-shared/local-pr/local-pr-contract.js";
import type { SessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import { isGlobalLocalPrOperation } from "../../src-shared/local-pr/local-pr-agent-operations.js";
import type { SessionManagementApplication } from "../session/session-management-application.js";
import {
  matchesRelatedSession,
  type SessionManagementScope,
} from "../session/session-relationship-resolver.js";

/** 認証済みの実行主体と、従来の Session 限定操作で使う作業場所。 */
export type LocalPrAgentContext = Readonly<{
  actor: SessionTarget;
  workspacePath: string | null;
  providerId: string;
  executionOptions: SessionExecutionOptions | undefined;
  senderTitle: string;
  /** PR の保存を挟んだ後も同じ通常送信権限で配送できるようにする。 */
  prepareSessionEnqueue: (
    input: Parameters<SessionManagementApplication["prepareEnqueue"]>[0],
    validateDestination: Parameters<
      SessionManagementApplication["prepareEnqueue"]
    >[2],
  ) => ReturnType<SessionManagementApplication["prepareEnqueue"]>;
  /** 捕捉した Turn と紐付けが、非同期処理後も有効か確認する。 */
  assertCurrent(): void;
}>;

/** PR・CI の副作用と、GUI の承認を条件とするマージは共通アプリケーションが担う。 */
export type LocalPrAgentRuntimeDeps = {
  // 実行側は紐付けられたワークスペースを使い、非同期の準備後に各副作用の実行可否を確認する。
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
  binding: Omit<LocalPrAgentContext, "workspacePath" | "senderTitle"> & {
    workspacePath: unknown;
  };
  readSavedScope: (actor: SessionTarget) => Promise<SessionManagementScope>;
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
  const workspacePath = binding.workspacePath;
  if (isGlobalLocalPrOperation(operation)) {
    // 来歴は同じ認証から受け取り、保存済み Session や Workspace の状態を閲覧・作成の条件にしない。
    binding.assertCurrent();
    if (!deps)
      return {
        ok: false,
        code: "LOCAL_PR_UNAVAILABLE",
        message: "Local PR operations are unavailable.",
        effect: "none",
      };
    return deps.execute(operation, parsed.data as LocalPrInput<K>, {
      ...binding,
      workspacePath: typeof workspacePath === "string" ? workspacePath : null,
      senderTitle: "",
    });
  }
  // ワークスペースの権限がないか曖昧な場合は、プロセスの cwd や選択中のウィンドウで代用しない。
  if (
    typeof workspacePath !== "string" ||
    workspacePath.includes("\0") ||
    !isAbsolute(workspacePath) ||
    (process.platform === "win32" && parse(workspacePath).root.length <= 1)
  ) {
    return {
      ok: false,
      code: "SESSION_BINDING_INVALID",
      message: "The binding has no exact saved Session workspace.",
      effect: "none",
    };
  }
  const { actor: saved } = await input.readSavedScope(binding.actor);
  binding.assertCurrent();
  // 保存された識別情報（Auxiliary の場合は所有する Main も含む）、プロバイダー、ワークスペースが厳密に一致するか確認する。
  if (
    !saved ||
    !matchesRelatedSession(saved, binding.actor) ||
    saved.provider !== binding.providerId ||
    saved.workspacePath !== workspacePath
  ) {
    return {
      ok: false,
      code: "SESSION_BINDING_INVALID",
      message: "The bound Session, provider or workspace is no longer current.",
      effect: "none",
    };
  }
  // アプリケーションが組み立てられていなければ、PR 操作は実行できない。
  if (!deps)
    return {
      ok: false,
      code: "LOCAL_PR_UNAVAILABLE",
      message: "Local PR operations are unavailable.",
      effect: "none",
    };

  // 操作のスキーマを K で参照して、この境界でも操作と入力型の対応を維持する。
  return deps.execute(operation, parsed.data as LocalPrInput<K>, {
    ...binding,
    workspacePath,
    senderTitle: saved.title,
  });
}
