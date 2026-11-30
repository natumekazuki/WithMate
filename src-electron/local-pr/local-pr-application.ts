import {
  localPrAgentInput,
  localPrGuiInput,
  type LocalPrFailure,
  type LocalPrActor,
  type LocalPrInput,
  type LocalPrOperation,
  type LocalPrResult,
} from "../../src-shared/local-pr/local-pr-contract.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import type { LocalPrCoreOperation } from "./local-pr-service.js";

/** GUI と Agent で異なる許可済み操作集合を選ぶための呼び出し元。 */
export type LocalPrOrigin = "gui" | "agent";
/** 保存や画面移動の前に、呼び出し時の権限を確認する。 */
type CheckCurrent = () => void | Promise<void>;

/** PR の保存操作と、過去の宛先を開く操作を受け取る。 */
type ApplicationDependencies<Repository> = {
  /** 検証済みの操作を共通の PR サービスで実行する。 */
  core<T extends LocalPrCoreOperation>(
    repository: Repository | null,
    actor: LocalPrActor,
    origin: LocalPrOrigin,
    operation: T,
    input: LocalPrInput<T>,
  ): Promise<LocalPrResult<T>>;
  /** 名前が保存されていないコメントの、正確な作者だけを取得する。 */
  readCommentAuthorTitle(target: SessionTarget): Promise<string | null>;
  /** 過去のコメントに記録された宛先のウィンドウを開く。 */
  openDiscussionTarget(
    target: SessionTarget,
    assertCurrent: CheckCurrent,
  ): Promise<void>;
};

/** 許可済みの PR 操作と履歴の画面遷移を振り分ける。 */
export class LocalPrApplication<Repository extends { repositoryId: string }> {
  /** PR の操作と、過去コメントからの画面遷移を扱う。 */
  constructor(private readonly deps: ApplicationDependencies<Repository>) {}

  /** 呼び出し元に公開された操作だけを振り分ける。 */
  async execute<T extends LocalPrOperation>(
    repository: Repository | null,
    actor: LocalPrActor,
    origin: LocalPrOrigin,
    operation: T,
    input: unknown,
    assertCurrent: CheckCurrent,
  ): Promise<LocalPrResult<T>> {
    const operations = origin === "agent" ? localPrAgentInput : localPrGuiInput;
    if (
      !Object.hasOwn(operations, operation) ||
      (origin === "agent" && actor.kind === "user")
    )
      return failure(
        "PR_FORBIDDEN",
        "This operation is not available to the caller.",
      );
    const parsed = localPrGuiInput[operation].safeParse(input);
    if (!parsed.success)
      return failure(
        "PR_INVALID_REQUEST",
        parsed.error.issues.map((issue) => issue.message).join(" "),
      );
    await assertCurrent();
    if (operation === "open_comment_session")
      return this.openCommentSession(
        actor,
        parsed.data as LocalPrInput<"open_comment_session">,
        assertCurrent,
      ) as Promise<LocalPrResult<T>>;
    if (operation.endsWith("_comment_editor"))
      return failure("PR_FORBIDDEN", "Use the owning Pull Requests window.");
    if (origin === "gui" && operation === "pr_get") {
      const result = await this.deps.core(
        repository,
        actor,
        origin,
        "pr_get",
        parsed.data as LocalPrInput<"pr_get">,
      );
      if (!result.ok) {
        await assertCurrent();
        return result;
      }
      const titles = new Map<string, Promise<string | null>>();
      const comments = await Promise.all(
        result.data.comments.map(async (comment) => {
          const { author } = comment;
          if (comment.senderTitle || author.kind === "user") return comment;
          const key = JSON.stringify([
            author.kind,
            author.sessionId,
            author.incarnationId,
            ...(author.kind === "auxiliary"
              ? [author.mainSessionId, author.mainIncarnationId]
              : []),
          ]);
          let title = titles.get(key);
          if (!title) {
            // 作者を確認できなくても PR の表示は続ける。
            title = this.deps.readCommentAuthorTitle(author).catch(() => null);
            titles.set(key, title);
          }
          const senderTitle = await title;
          return senderTitle ? { ...comment, senderTitle } : comment;
        }),
      );
      await assertCurrent();
      return {
        ...result,
        data: { ...result.data, comments },
      } as LocalPrResult<T>;
    }
    const result = await this.deps.core(
      repository,
      actor,
      origin,
      operation as LocalPrCoreOperation,
      parsed.data as LocalPrInput<LocalPrCoreOperation>,
    );
    if (
      operation === "pr_list" ||
      operation === "pr_branches" ||
      operation === "pr_get" ||
      operation === "pr_diff"
    )
      await assertCurrent();
    return result as LocalPrResult<T>;
  }

  /** 画面から渡された Session ID ではなく、PR に保存した宛先を解決する。 */
  private async openCommentSession(
    actor: LocalPrActor,
    input: LocalPrInput<"open_comment_session">,
    assertCurrent: CheckCurrent,
  ): Promise<LocalPrResult<"open_comment_session">> {
    const pr = await this.deps.core(null, actor, "gui", "pr_get", {
      prId: input.prId,
    });
    if (!pr.ok) return pr;
    const recipient = pr.data.comments.find(
      (comment) => !comment.draft && comment.id === input.commentId,
    )?.recipient;
    if (!recipient || !("target" in recipient))
      return failure(
        "PR_DISCUSSION_TARGET",
        "No Session was recorded for this comment.",
      );
    try {
      await assertCurrent();
      await this.deps.openDiscussionTarget(recipient.target, assertCurrent);
      return { ok: true, data: {} };
    } catch (error) {
      return failure(
        "PR_DISCUSSION_TARGET",
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}

/** PR 操作の実際の失敗を返す。書き込みがロールバックされたとはみなさない。 */
export function failure(
  code: string,
  message: string,
  effect: LocalPrFailure["effect"] = "none",
): LocalPrFailure {
  return { ok: false, code, message, effect };
}
