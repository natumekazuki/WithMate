import {
  localPrAgentInput,
  localPrGuiInput,
  type LocalPrFailure,
  type LocalPrActor,
  type LocalPrInput,
  type LocalPrOperation,
  type LocalPrResult,
} from "../../src-shared/local-pr/local-pr-contract.js";
import { isGlobalLocalPrOperation } from "../../src-shared/local-pr/local-pr-agent-operations.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import type { SessionTurnQueueReceipt } from "../../src-shared/session/session-turn-queue.js";
import { isDeepStrictEqual } from "node:util";
import { buildLocalPrDiscussionMessage } from "./local-pr-discussion.js";
import type {
  LocalPrDiscussionReceipt,
  LocalPrDiscussionTarget,
} from "./local-pr-session-bridge.js";
import type { LocalPrCommentDispatch } from "./local-pr-service.js";

/** Session の候補選び、相談送信を除いた PR の操作。 */
type CoreOperation = Exclude<
  LocalPrOperation,
  | "session_choices"
  | "open_comment_session"
  | `${"open" | "get" | "close"}_comment_editor`
>;
/** GUI と Agent で異なる許可済み操作集合を選ぶための呼び出し元。 */
export type LocalPrOrigin = "gui" | "agent";
/** 保存や配送の直前に、呼び出し時の権限が失効していないか検証する。 */
type CheckCurrent = () => void | Promise<void>;

/** リポジトリと実行主体を明示して、PR の操作に対応した入力と出力を扱う。 */
type CoreExecutor<Repository> = <T extends CoreOperation>(
  repository: Repository | null,
  actor: LocalPrActor,
  origin: LocalPrOrigin,
  operation: T,
  input: LocalPrInput<T>,
  commentDispatch?: LocalPrCommentDispatch,
) => Promise<LocalPrResult<T>>;

/** Agent が明示した Session の宛先と、通常送信に引き継ぐ選択。 */
type AgentSessionRecipient = Extract<
  LocalPrInput<"pr_comment">["recipient"],
  { kind: "session" }
>;

/** 実行中の Agent の認可を、明示的に要求された配送だけに供給する。 */
export type LocalPrAgentCommentContext = {
  senderTitle: string;
  /** PR を保存する前に通常送信を認可し、同じ宛先と要求 ID に対する送信だけを返す。 */
  prepareDelivery(
    recipient: AgentSessionRecipient,
    requestId: string,
  ): Promise<{
    title: string;
    /** 既存の通常送信で受け付ける。判定済みの失敗以外は呼び出し側へ伝える。 */
    send(message: string): Promise<LocalPrFailure | null>;
  }>;
};

/** PR の永続操作と既存 Session への相談送信を組み立てる依存関係。 */
type ApplicationDependencies<Repository> = {
  core: CoreExecutor<Repository>;
  /** PR に保存された Git ディレクトリを、GUI 操作用に検証して取得する。 */
  resolveRepository(repositoryId: string): Promise<Repository>;
  /** 名前が保存されていないコメントの、正確な作者だけを取得する。 */
  readCommentAuthorTitle(target: SessionTarget): Promise<string | null>;
  /** 同じリポジトリの議論を送れる Session の候補を取得する。 */
  sessionChoices(
    repository: Repository,
    input: LocalPrInput<"session_choices">,
  ): Promise<LocalPrResult<"session_choices">>;
  /** 選択した宛先が同じリポジトリを扱えるか確認し、その時点の表示名を返す。 */
  assertDiscussionTarget(
    target: SessionTarget,
    repository: Repository,
  ): Promise<string>;
  /** 投稿内容を確認した後だけ、当時の受付を正確な宛先と要求 ID で調べる。 */
  readDiscussionReceipt(
    input: LocalPrDiscussionTarget,
  ): Promise<SessionTurnQueueReceipt | null>;
  /** 認可を再確認しながら、組み立てた議論を通常の Turn キューへ渡す。 */
  sendDiscussion(
    input: LocalPrDiscussionTarget,
    message: string,
    assertCurrent: CheckCurrent,
  ): Promise<LocalPrDiscussionReceipt>;
  /** 保存した正確な宛先のウィンドウを、リンクの操作時だけ開く。 */
  openDiscussionTarget(
    target: SessionTarget,
    assertCurrent: CheckCurrent,
  ): Promise<void>;
};

/** 通信経路での受付、PR の状態、既存の Session キューを分離する。 */
export class LocalPrApplication<Repository extends { repositoryId: string }> {
  /** PR と Session がそれぞれ所有する操作への接続を保持する。 */
  constructor(private readonly deps: ApplicationDependencies<Repository>) {}

  /** 検証済みの呼び出し元に許された操作だけを振り分ける。 */
  async execute<T extends LocalPrOperation>(
    repository: Repository | null,
    actor: LocalPrActor,
    origin: LocalPrOrigin,
    operation: T,
    input: unknown,
    assertCurrent: CheckCurrent,
    agent?: LocalPrAgentCommentContext,
  ): Promise<LocalPrResult<T>> {
    const operations = origin === "agent" ? localPrAgentInput : localPrGuiInput;
    if (!Object.hasOwn(operations, operation))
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
    if (operation === "open_comment_session") {
      return this.openCommentSession(
        actor,
        parsed.data as LocalPrInput<"open_comment_session">,
        assertCurrent,
      ) as Promise<LocalPrResult<T>>;
    }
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
    if (isGlobalLocalPrOperation(operation)) {
      const result = await this.deps.core(
        repository,
        actor,
        origin,
        operation,
        parsed.data as LocalPrInput<typeof operation>,
      );
      if (operation !== "pr_create") await assertCurrent();
      return result as LocalPrResult<T>;
    }
    if (origin === "gui" && parsed.data && "prId" in parsed.data) {
      const pr = await this.deps.core(null, actor, "gui", "pr_get", {
        prId: parsed.data.prId,
      });
      if (!pr.ok) return pr;
      try {
        repository = await this.deps.resolveRepository(pr.data.repositoryId);
      } catch (error) {
        return failure(
          "PR_REPOSITORY_UNAVAILABLE",
          error instanceof Error ? error.message : String(error),
        );
      }
      if (repository.repositoryId !== pr.data.repositoryId)
        return failure(
          "PR_REPOSITORY_UNAVAILABLE",
          "The saved Git repository no longer matches this Pull Request.",
        );
      await assertCurrent();
    }
    if (!repository || (origin === "agent" && actor.kind === "user"))
      return failure(
        "PR_FORBIDDEN",
        origin === "agent"
          ? "This operation requires a Session in the PR repository."
          : "Select a saved Pull Request.",
      );

    // Session の選択と送信はユーザーが行う操作であり、PR コメントの書き込みとは別。
    if (operation === "session_choices") {
      return this.deps.sessionChoices(
        repository,
        parsed.data as LocalPrInput<"session_choices">,
      ) as Promise<LocalPrResult<T>>;
    }
    if (operation === "post_comment") {
      return this.postComment(
        repository,
        actor,
        parsed.data as LocalPrInput<"post_comment">,
        assertCurrent,
      ) as Promise<LocalPrResult<T>>;
    }
    if (operation === "pr_comment") {
      const comment = parsed.data as LocalPrInput<"pr_comment">;
      if (comment.recipient) {
        if (origin !== "agent" || actor.kind === "user" || !agent)
          return failure(
            "PR_FORBIDDEN",
            "Explicit Agent recipients require a bound Agent turn.",
          );
        return this.agentComment(
          repository,
          actor,
          comment,
          assertCurrent,
          agent,
        ) as Promise<LocalPrResult<T>>;
      }
      // 互換形式の新規返信は PR 内のユーザー宛て。通常送信の準備はしない。
      if (origin === "agent" && comment.replyTo && agent)
        return this.deps.core(
          repository,
          actor,
          origin,
          "pr_comment",
          comment,
          {
            recipient: { kind: "user" },
            senderTitle: agent.senderTitle,
          },
        ) as Promise<LocalPrResult<T>>;
    }
    if (operation.endsWith("_comment_editor"))
      return failure("PR_FORBIDDEN", "Use the owning Pull Requests window.");
    return this.deps.core(
      repository,
      actor,
      origin,
      operation as CoreOperation,
      parsed.data as LocalPrInput<CoreOperation>,
    ) as Promise<LocalPrResult<T>>;
  }

  /** GUI の投稿だけが、1件の PR コメント保存と通常の Session 受付を行う。 */
  private async postComment(
    repository: Repository,
    actor: LocalPrActor,
    input: LocalPrInput<"post_comment">,
    assertCurrent: CheckCurrent,
  ): Promise<LocalPrResult<"post_comment">> {
    const recovery = await this.recoverDiscussion(
      repository,
      actor,
      "gui",
      "post_comment",
      input,
      input,
      assertCurrent,
    );
    if (recovery.result) return recovery.result;
    let title: string;
    try {
      title = await this.deps.assertDiscussionTarget(input.target, repository);
    } catch (error) {
      return failure(
        recovery.posted ? "PR_DISCUSSION_TARGET" : "PR_POST_TARGET_NOT_SAVED",
        `${recovery.posted ? "Comment was posted. " : ""}${error instanceof Error ? error.message : String(error)}`,
        recovery.posted ? "unknown" : "none",
      );
    }

    await assertCurrent();
    const saved = await this.deps.core(
      repository,
      actor,
      "gui",
      "post_comment",
      input,
      {
        recipient: { target: input.target, title },
      },
    );
    if (!saved.ok) return saved;

    // PR 保存と受付は別の処理。受付の失敗をコメント保存の取消や成功に読み替えない。
    try {
      const receipt = await this.deps.sendDiscussion(
        input,
        buildLocalPrDiscussionMessage(input.prId, saved.data),
        async () => {
          await assertCurrent();
          await this.deps.assertDiscussionTarget(input.target, repository);
        },
      );
      return receipt.ok
        ? saved
        : {
            ...receipt,
            effect: "unknown",
            message: `Comment was posted. ${receipt.message}`,
          };
    } catch (error) {
      return failure(
        "PR_DISCUSSION_UNKNOWN",
        `Comment was posted. Session acceptance could not be confirmed. ${error instanceof Error ? error.message : String(error)}`,
        "unknown",
      );
    }
  }

  /** ユーザー宛ては PR 内だけ。Session 宛てだけを、認可済みの Agent 通常入力として送る。 */
  private async agentComment(
    repository: Repository,
    actor: LocalPrActor,
    input: LocalPrInput<"pr_comment">,
    assertCurrent: CheckCurrent,
    agent: LocalPrAgentCommentContext,
  ): Promise<LocalPrResult<"pr_comment">> {
    const { recipient, requestId } = input;
    if (!recipient || !requestId)
      return failure(
        "PR_INVALID_REQUEST",
        "An explicit recipient requires a requestId.",
      );
    let prepared: Awaited<ReturnType<typeof agent.prepareDelivery>> | undefined;
    // 返信の参照先とは無関係に、宛先を明示した場合だけ配送権限を確認する。
    if (recipient.kind === "session") {
      const recovery = await this.recoverDiscussion(
        repository,
        actor,
        "agent",
        "pr_comment",
        input,
        { target: recipient.target, requestId },
        assertCurrent,
        recipient,
      );
      if (recovery.result) return recovery.result;
      try {
        prepared = await agent.prepareDelivery(recipient, requestId);
      } catch (error) {
        return failure(
          "PR_DISCUSSION_TARGET",
          `${recovery.posted ? "Comment was posted. " : ""}${error instanceof Error ? error.message : String(error)}`,
          recovery.posted ? "unknown" : "none",
        );
      }
    }
    await assertCurrent();
    const saved = await this.deps.core(
      repository,
      actor,
      "agent",
      "pr_comment",
      input,
      {
        senderTitle: agent.senderTitle,
        recipient:
          recipient.kind === "session" && prepared
            ? { target: recipient.target, title: prepared.title }
            : { kind: "user" },
      },
    );
    if (!saved.ok || !prepared) return saved;
    try {
      const rejected = await prepared.send(
        buildLocalPrDiscussionMessage(input.prId, saved.data),
      );
      return rejected
        ? {
            ...rejected,
            effect: "unknown",
            message: `Comment was posted. ${rejected.message}`,
          }
        : saved;
    } catch (error) {
      return failure(
        "PR_DISCUSSION_UNKNOWN",
        `Comment was posted. Session acceptance could not be confirmed. ${error instanceof Error ? error.message : String(error)}`,
        "unknown",
      );
    }
  }

  /** 保存と受付の両方が一致した場合だけ、現在の宛先を再認可せず元の成功を返す。 */
  private async recoverDiscussion<T extends "post_comment" | "pr_comment">(
    repository: Repository,
    actor: LocalPrActor,
    origin: LocalPrOrigin,
    operation: T,
    input: LocalPrInput<T>,
    target: LocalPrDiscussionTarget,
    assertCurrent: CheckCurrent,
    recipient?: AgentSessionRecipient,
  ): Promise<{ posted: boolean; result?: LocalPrResult<T> }> {
    const saved = await this.deps.core(
      repository,
      actor,
      origin,
      operation,
      input,
      {
        recipient: { target: target.target, title: "" },
        recoverOnly: true,
      },
    );
    if (!saved.ok)
      return saved.code === "PR_POST_NOT_FOUND"
        ? { posted: false }
        : { posted: false, result: saved };
    try {
      const receipt = await this.deps.readDiscussionReceipt(target);
      await assertCurrent();
      if (!receipt) return { posted: true };
      const accepted = receipt.accepted;
      const sender = accepted?.origin;
      const requested = {
        ...(recipient?.model === undefined ? {} : { model: recipient.model }),
        ...(recipient?.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: recipient.reasoningEffort }),
      };
      if (
        accepted?.request.userMessage ===
          buildLocalPrDiscussionMessage(input.prId, saved.data).trim() &&
        (origin === "gui"
          ? sender?.kind === "gui"
          : actor.kind !== "user" &&
            sender?.kind === "session" &&
            sender.actorKind === actor.kind &&
            sender.actorSessionId === actor.sessionId &&
            sender.actorIncarnationId === actor.incarnationId &&
            isDeepStrictEqual(
              sender.requestedExecutionOptions ?? {},
              requested,
            ))
      )
        return { posted: true, result: saved };
      return {
        posted: true,
        result: failure(
          "PR_DISCUSSION_REQUEST_CONFLICT",
          "Comment was posted. That request ID belongs to a different Session message.",
          "unknown",
        ),
      };
    } catch {
      return {
        posted: true,
        result: failure(
          "PR_DISCUSSION_UNKNOWN",
          "Comment was posted. Session acceptance could not be confirmed. Retry the same request to check its receipt.",
          "unknown",
        ),
      };
    }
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
