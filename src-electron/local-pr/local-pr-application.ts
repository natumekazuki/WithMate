import {
  localPrAgentInput,
  localPrGuiInput,
  type LocalPrFailure,
  type LocalPrActor,
  type LocalPrInput,
  type LocalPrOperation,
  type LocalPrParticipant,
  type LocalPrResult,
} from "../../src-shared/local-pr/local-pr-contract.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import {
  checkLocalPrInput,
  type CheckedInput,
  type LocalPrOrigin,
} from "./local-pr-input.js";
import type { LocalPrCoreOperation } from "./local-pr-service.js";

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
    input: CheckedInput<T> | LocalPrInput<T>,
    sessionTurnId?: string,
    assertCurrent?: CheckCurrent,
  ): Promise<LocalPrResult<T>>;
  /** 保存された正確な Session の表示情報だけを取得する。 */
  readParticipant(target: SessionTarget): Promise<LocalPrParticipant | null>;
  /** 保存された Session のウィンドウを開く。 */
  openDiscussionTarget(
    target: SessionTarget,
    assertCurrent: CheckCurrent,
  ): Promise<void>;
};

/** 許可済みの PR 操作と履歴の画面遷移を振り分ける。 */
export class LocalPrApplication<Repository> {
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
    sessionTurnId?: string,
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
    const parsed = checkLocalPrInput(origin, operation, input);
    if (!parsed.success)
      return failure(
        "PR_INVALID_REQUEST",
        parsed.error.issues.map((issue) => issue.message).join(" "),
      );
    await assertCurrent();
    if (
      operation === "open_comment_session" ||
      operation === "open_participant_session"
    )
      return this.openRecordedSession(
        actor,
        operation,
        parsed.data.value as LocalPrInput<"open_participant_session">,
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
        parsed.data as CheckedInput<"pr_get">,
      );
      if (!result.ok) {
        await assertCurrent();
        return result;
      }
      const participants = new Map<
        string,
        Promise<LocalPrParticipant | null>
      >();
      /** 同じ投稿者が繰り返し出る場合も、保存された対象ごとに一度だけ読む。 */
      const readParticipant = (author: LocalPrActor) => {
        if (author.kind === "user") return null;
        const key = JSON.stringify([
          author.kind,
          author.sessionId,
          author.incarnationId,
          ...(author.kind === "auxiliary"
            ? [author.mainSessionId, author.mainIncarnationId]
            : []),
        ]);
        let participant = participants.get(key);
        if (!participant) {
          // 作者を確認できなくても PR の表示は続ける。
          participant = this.deps.readParticipant(author).catch(() => null);
          participants.set(key, participant);
        }
        return participant;
      };
      const [creator, comments] = await Promise.all([
        readParticipant(result.data.createdBy),
        Promise.all(
          result.data.comments.map(async (comment) => {
            const participant = await readParticipant(comment.author);
            return participant ? { ...comment, participant } : comment;
          }),
        ),
      ]);
      await assertCurrent();
      return {
        ...result,
        data: { ...result.data, ...(creator ? { creator } : {}), comments },
      } as LocalPrResult<T>;
    }
    const result = await this.deps.core(
      repository,
      actor,
      origin,
      operation as LocalPrCoreOperation,
      parsed.data as CheckedInput<LocalPrCoreOperation>,
      sessionTurnId,
      assertCurrent,
    );
    if (
      operation === "pr_list" ||
      operation === "review_prs" ||
      operation === "pr_branches" ||
      operation === "pr_get" ||
      operation === "pr_diff"
    )
      await assertCurrent();
    return result as LocalPrResult<T>;
  }

  /** 画面から渡された Session ID ではなく、保存済みの作成者・投稿者・配送先を解決する。 */
  private async openRecordedSession(
    actor: LocalPrActor,
    operation: "open_comment_session" | "open_participant_session",
    input: LocalPrInput<"open_participant_session">,
    assertCurrent: CheckCurrent,
  ): Promise<LocalPrResult<"open_participant_session">> {
    const pr = await this.deps.core(null, actor, "gui", "pr_get", {
      prId: input.prId,
      reviewMode: "history",
    });
    if (!pr.ok) return pr;
    const comment = pr.data.comments.find(
      (comment) => !comment.draft && comment.id === input.commentId,
    );
    let target: LocalPrActor | undefined;
    if (operation === "open_comment_session") {
      const recipient = comment?.recipient;
      target =
        recipient && "target" in recipient ? recipient.target : undefined;
    } else {
      target = input.commentId ? comment?.author : pr.data.createdBy;
    }
    if (!target || target.kind === "user")
      return failure(
        "PR_DISCUSSION_TARGET",
        operation === "open_comment_session"
          ? "No Session was recorded for this comment."
          : "No Session was recorded for this author.",
      );
    try {
      await assertCurrent();
      await this.deps.openDiscussionTarget(target, assertCurrent);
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
