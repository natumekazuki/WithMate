import { BrowserWindow, dialog, type IpcMainInvokeEvent } from "electron";
import { isDeepStrictEqual } from "node:util";
import {
  localPrGuiInput,
  type LocalPrData,
  type LocalPrInput,
  type LocalPrOperation,
  type LocalPrResult,
  type LocalPrWindowTarget,
} from "../../src-shared/local-pr/local-pr-contract.js";
import {
  LOCAL_PR_CHANGED,
  LOCAL_PR_EXECUTE,
  LOCAL_PR_INSPECT_IMAGE,
  LOCAL_PR_OPEN_WINDOW,
  LOCAL_PR_PICK_ATTACHMENT,
  LOCAL_PR_READ_IMAGE_CHUNK,
  LOCAL_PR_SAVE_CLIPBOARD_IMAGE,
  LOCAL_PR_OPEN_ATTACHMENT,
  localPrClipboardImageInput,
  localPrImageChunkInput,
  localPrImageInput,
  openLocalPrWindowInput,
} from "../../src-shared/local-pr/local-pr-ipc.js";
import type { OpenPathResult } from "../../src-shared/window/withmate-window-types.js";
import type { MainSessionTarget } from "../../src-shared/session/session-target.js";
import { isGlobalLocalPrOperation } from "../../src-shared/local-pr/local-pr-agent-operations.js";
import { assertNotHtmlPreviewSender } from "../files/html-preview-isolation.js";
import type { SessionFileExplorerService } from "../files/session-file-explorer-service.js";
import type { IpcHandleRegistrar } from "../ipc/contracts.js";
import { failure, type LocalPrApplication } from "./local-pr-application.js";
import {
  authorizeLocalPrImage,
  importLocalPrPickedImage,
} from "./local-pr-attachments.js";

/** リポジトリの識別情報と、この PR ウィンドウが紐付くチェックアウトのパス。 */
type Repository = { repositoryId: string; workspacePath: string };
/** ウィンドウを開く時点で Main が解決した実行主体、リポジトリ、ストレージ世代。 */
type Source<Repo> = {
  actor: MainSessionTarget | { kind: "user" };
  repository: Repo | null;
  workspacePath?: string;
  generation: object;
};
/** 登録済み専用ウィンドウと、所有元およびネイティブ承認の待機状態。 */
type Entry<Repo> = {
  window: BrowserWindow;
  source: Source<Repo>;
  approvalPending: boolean;
  draftImages: Set<string>;
  commentEditor?: LocalPrData<"get_comment_editor">;
};

/** PR ウィンドウを開く可否は Main が管理する。renderer はリポジトリや実行主体を選べない。 */
export class LocalPrWindowService<Repo extends Repository> {
  private readonly entries = new Map<number, Entry<Repo>>();

  /** 保存済みの所有元の解決、専用ウィンドウの生成と添付操作への接続を受け取る。 */
  constructor(
    private readonly deps: {
      /** Main Session の保存済み識別情報から、現在のリポジトリと世代を解決する。 */
      resolveOwner(actor: MainSessionTarget): Promise<Source<Repo> | null>;
      /** Session を持たない全体表示では現在の保存先だけを確認する。 */
      getStandaloneGeneration(): object | null;
      /** 専用ウィンドウを開こうとした IPC の送信元が、実際の Session の所有ウィンドウか照合する。 */
      sessionWindow(id: string): BrowserWindow | null;
      /** PR 専用の renderer 設定で、新しいウィンドウを生成する。 */
      createWindow(commentEditor?: boolean): BrowserWindow;
      /** 専用ウィンドウへ PR 文書を読み込み、表示前に完了を待つ。 */
      loadWindow(
        window: BrowserWindow,
        commentEditor?: boolean,
        prId?: string,
      ): Promise<void>;
      application: Pick<LocalPrApplication<Repo>, "execute">;
      /** PR が既に使っているアプリ管理の添付置き場。 */
      attachmentsUserData: string;
      /** 添付の所属判定に使う保存済み説明または公開コメントを取得する。 */
      readAttachmentText(
        prId: string,
        commentId?: string,
      ): Promise<{
        text: string;
        repositoryId: string;
        authorCrewDirectory?: string;
      } | null>;
      /** 専用ウィンドウを親とし、紐付く作業ディレクトリを初期位置に添付候補を選ぶ。 */
      pickAttachment(
        window: BrowserWindow,
        workspacePath: string,
      ): Promise<string[]>;
      /** 検証済みの画像バイト列を添付の置き場へ保存し、そのパスを返す。 */
      saveClipboardImage(
        input: ReturnType<typeof localPrClipboardImageInput.parse>,
      ): Promise<string>;
      /** 添付リンクを既存のパス操作へ渡して、開けたかを結果として返す。 */
      openAttachment(target: string): Promise<OpenPathResult>;
      /** 所属を検証した後だけ、既存の画像情報・分割読み取りを行う。 */
      imageReader(): Pick<
        SessionFileExplorerService,
        "inspectImage" | "readImageChunk"
      >;
    },
  ) {}

  /** 別の renderer と明示的なメインフレーム確認を使い、必要最小限の IPC だけを登録する。 */
  register(ipc: IpcHandleRegistrar): void {
    ipc.handle(LOCAL_PR_OPEN_WINDOW, (event, raw) =>
      this.open(event, openLocalPrWindowInput.parse(raw)),
    );
    ipc.handle(LOCAL_PR_PICK_ATTACHMENT, async (event) => {
      const { entry, assertCurrent } = this.requirePrWindow(event);
      await assertCurrent();
      const paths = await this.deps.pickAttachment(
        entry.window,
        entry.source.workspacePath ?? "",
      );
      const attachments = [];
      for (const path of paths) {
        await assertCurrent();
        const imported = await importLocalPrPickedImage(
          this.deps.attachmentsUserData,
          path,
        );
        await assertCurrent();
        if (imported !== path) entry.draftImages.add(imported);
        attachments.push(imported);
      }
      return attachments;
    });
    ipc.handle(LOCAL_PR_SAVE_CLIPBOARD_IMAGE, async (event, raw) => {
      const { entry, assertCurrent } = this.requirePrWindow(event);
      const input = localPrClipboardImageInput.parse(raw);
      await assertCurrent();
      const saved = await this.deps.saveClipboardImage(input);
      await assertCurrent();
      entry.draftImages.add(saved);
      return saved;
    });
    ipc.handle(LOCAL_PR_OPEN_ATTACHMENT, async (event, raw) => {
      const { assertCurrent } = this.requirePrWindow(event);
      const target = localPrImageInput.parse({ target: raw }).target;
      await assertCurrent();
      return this.deps.openAttachment(target);
    });
    ipc.handle(LOCAL_PR_INSPECT_IMAGE, async (event, raw) => {
      const { entry, assertCurrent } = this.requirePrWindow(
        event,
        false,
        false,
      );
      const { target, prId, commentId } = localPrImageInput.parse(raw);
      const directory = await this.authorizeImage(
        entry,
        target,
        prId,
        commentId,
        assertCurrent,
      );
      const result = await this.deps.imageReader().inspectImage(
        {
          target,
          sessionId:
            entry.source.actor.kind === "main"
              ? entry.source.actor.sessionId
              : "",
        },
        directory,
      );
      await assertCurrent();
      return result;
    });
    ipc.handle(LOCAL_PR_READ_IMAGE_CHUNK, async (event, raw) => {
      const { entry, assertCurrent } = this.requirePrWindow(
        event,
        false,
        false,
      );
      const { prId, commentId, ...input } = localPrImageChunkInput.parse(raw);
      const directory = await this.authorizeImage(
        entry,
        input.target,
        prId,
        commentId,
        assertCurrent,
      );
      const result = await this.deps.imageReader().readImageChunk(
        {
          ...input,
          sessionId:
            entry.source.actor.kind === "main"
              ? entry.source.actor.sessionId
              : "",
        },
        directory,
      );
      await assertCurrent();
      return result;
    });
    ipc.handle(
      LOCAL_PR_EXECUTE,
      async (event, operation: unknown, input: unknown) => {
        if (
          typeof operation !== "string" ||
          !Object.hasOwn(localPrGuiInput, operation)
        )
          return failure(
            "PR_INVALID_REQUEST",
            "Unknown Pull Request operation.",
          );
        let owner: ReturnType<LocalPrWindowService<Repo>["requirePrWindow"]>;
        try {
          owner = this.requirePrWindow(
            event,
            true,
            !isGlobalLocalPrOperation(operation) &&
              operation !== "open_comment_session",
          );
        } catch {
          return failure(
            "PR_FORBIDDEN",
            "Use the owning Pull Requests window.",
          );
        }
        const { entry, assertCurrent } = owner;

        try {
          // コメント Window に PR の承認・変更権限を渡さず、投稿位置の書き換えも拒否する。
          if (entry.commentEditor)
            return await this.executeCommentEditor(
              entry,
              operation,
              input,
              assertCurrent,
            );
          if (operation === "open_comment_editor")
            return await this.openCommentEditor(entry, input, assertCurrent);
          if (operation === "post_comment")
            return failure("PR_FORBIDDEN", "Post from the comment window.");
          // 承認はアプリが所有するネイティブ確認画面だけで行う。
          if (operation === "approve")
            return this.approve(entry, input, assertCurrent);
          return await this.deps.application.execute(
            entry.source.repository,
            entry.source.actor,
            "gui",
            operation as LocalPrOperation,
            input,
            assertCurrent,
          );
        } catch (error) {
          return failure(
            "PR_OPERATION_FAILED",
            error instanceof Error ? error.message : String(error),
            "unknown",
          );
        }
      },
    );
  }

  /** 作成前の選択結果か、Main が読み出した保存済み説明・公開コメントの画像だけを通す。 */
  private async authorizeImage(
    entry: Entry<Repo>,
    target: string,
    prId: string | undefined,
    commentId: string | undefined,
    assertCurrent: () => Promise<void>,
  ): Promise<string | undefined> {
    await assertCurrent();
    if (commentId && !prId)
      throw new Error("Select the comment's Pull Request.");
    const saved = prId
      ? await this.deps.readAttachmentText(prId, commentId)
      : null;
    if (prId && !saved)
      throw new Error("The Pull Request attachment source is unavailable.");
    const directory = await authorizeLocalPrImage(
      this.deps.attachmentsUserData,
      target,
      saved
        ? {
            description: saved.text,
            comment: !!commentId,
            authorCrewDirectory: saved.authorCrewDirectory,
            /** 保存済みの旧ファイル参照が従来の Session / repo から読めるかを確認する。 */
            allowLegacy: async () =>
              !commentId &&
              entry.source.actor.kind === "main" &&
              (await this.deps.resolveOwner(entry.source.actor))?.repository
                ?.repositoryId === saved.repositoryId,
          }
        : { picked: entry.draftImages },
    );
    await assertCurrent();
    return directory;
  }

  /** 登録済みの PR 文書からの IPC だけを認め、処理中の差し替えを検出する再確認手段も返す。 */
  private requirePrWindow(
    event: IpcMainInvokeEvent,
    allowEditor = false,
    requireWorkspace = true,
  ) {
    const frame = event.senderFrame;
    const window = this.mainFrameWindow(event);
    const entry = this.entries.get(window.id);
    if (
      !entry ||
      entry.window !== window ||
      (!allowEditor && !!entry.commentEditor) ||
      !frame ||
      !this.isPrDocument(frame.url, !!entry.commentEditor)
    )
      throw new Error("Use the owning Pull Requests window.");
    /** 非同期の所有者解決を挟んでウィンドウを調べ、捕捉した世代・主体・リポジトリが有効か検証する。 */
    const assertCurrent = async () => {
      /** 元のウィンドウとフレームが現在の登録および専用文書と一致するか確認する。 */
      const checkWindow = () => {
        if (
          window.isDestroyed() ||
          this.entries.get(window.id) !== entry ||
          event.sender.isDestroyed() ||
          event.sender.mainFrame !== frame ||
          !this.isPrDocument(frame.url, !!entry.commentEditor)
        )
          throw new Error("The Pull Requests window is no longer current.");
      };
      checkWindow();
      if (entry.source.actor.kind === "user") {
        if (this.deps.getStandaloneGeneration() !== entry.source.generation)
          throw new Error("The Pull Request store changed.");
        return;
      }
      const current = await this.deps.resolveOwner(entry.source.actor);
      checkWindow();
      if (
        !current ||
        current.generation !== entry.source.generation ||
        !isDeepStrictEqual(current.actor, entry.source.actor) ||
        (requireWorkspace &&
          (current.repository?.repositoryId !==
            entry.source.repository?.repositoryId ||
            current.workspacePath !== entry.source.workspacePath))
      ) {
        throw new Error(
          "The Pull Requests window's Session or repository changed. Reopen it from the Session.",
        );
      }
    };
    return { entry, assertCurrent };
  }

  /** 再取得が必要になったことだけを一斉通知する。開いている各ウィンドウは引き続き認可されたリポジトリを読み取る。 */
  notify(_repositoryId: string): void {
    for (const { window } of this.entries.values()) {
      if (
        window.isDestroyed() ||
        window.webContents.isDestroyed() ||
        window.webContents.isCrashed()
      )
        continue;
      try {
        window.webContents.send(LOCAL_PR_CHANGED);
      } catch {
        /* 通知中に renderer が閉じても、正本から再読み込みできる。 */
      }
    }
  }

  /** 削除した Session のビューを閉じる。ストレージ世代が変わった場合は全ビューを閉じる。 */
  close(sessionId?: string): void {
    for (const [id, { window, source }] of this.entries) {
      if (
        sessionId &&
        (source.actor.kind !== "main" || source.actor.sessionId !== sessionId)
      )
        continue;
      this.entries.delete(id);
      if (!window.isDestroyed()) window.destroy();
    }
  }

  /** リポジトリのビューを開く前に、それを所有する保存済みの Session を解決する。 */
  private async open(
    event: IpcMainInvokeEvent,
    actor: MainSessionTarget,
  ): Promise<void> {
    const senderWindow = this.mainFrameWindow(event);
    const frame = event.senderFrame;
    if (this.deps.sessionWindow(actor.sessionId) !== senderWindow)
      throw new Error("Only the owning Session can open Pull Requests.");
    const source = await this.deps.resolveOwner(actor);
    if (
      !source ||
      senderWindow.isDestroyed() ||
      this.deps.sessionWindow(actor.sessionId) !== senderWindow ||
      event.sender.mainFrame !== frame
    ) {
      throw new Error("The Session window is no longer available.");
    }

    // 送信元が完全一致する場合だけ再利用する。同じリポジトリでも別の Session は独自のレビュー位置を持てる。
    for (const entry of this.entries.values()) {
      if (
        !entry.window.isDestroyed() &&
        !entry.commentEditor &&
        entry.source.generation === source.generation &&
        isDeepStrictEqual(entry.source.actor, actor) &&
        entry.source.repository?.repositoryId ===
          source.repository?.repositoryId &&
        entry.source.workspacePath === source.workspacePath
      ) {
        entry.window.show();
        entry.window.focus();
        return;
      }
    }
    await this.showWindow(source);
  }

  /** Home や通知の認証済み Main 側から、Session を起動せず全体表示または指定した PR を開く。 */
  async openFromApp(target?: LocalPrWindowTarget): Promise<void> {
    const generation = this.deps.getStandaloneGeneration();
    if (!generation) throw new Error("The Pull Request store is unavailable.");
    const prId = target ? localPrGuiInput.pr_get.parse(target).prId : undefined;
    await this.showWindow(
      { actor: { kind: "user" }, repository: null, generation },
      undefined,
      prId,
    );
  }

  /** 指定の位置と元の Session 所有情報をコピーして、親とは別の Window で編集する。 */
  private async openCommentEditor(
    entry: Entry<Repo>,
    raw: unknown,
    assertCurrent: () => Promise<void>,
  ): Promise<LocalPrResult<"open_comment_editor">> {
    const input = localPrGuiInput.open_comment_editor.safeParse(raw);
    if (!input.success || (input.data.draftId && input.data.replyTo))
      return failure("PR_INVALID_REQUEST", "Select a comment location.");
    const { repository, actor } = entry.source;
    if (!repository || actor.kind !== "main")
      return failure(
        "PR_FORBIDDEN",
        "Open the editor from a Session in the PR repository.",
      );
    const pr = await this.deps.application.execute(
      repository,
      actor,
      "gui",
      "pr_get",
      { prId: input.data.prId },
      assertCurrent,
    );
    if (!pr.ok) return pr;
    if (pr.data.repositoryId !== repository.repositoryId)
      return failure(
        "PR_NOT_FOUND",
        "The Local PR does not exist in this repository.",
      );
    if (!pr.data.versions.some((item) => item.version === input.data.version))
      return failure(
        "PR_VERSION_NOT_FOUND",
        "The selected submission does not exist.",
      );
    let target = input.data;
    let body = "";
    // 返信・下書き編集の位置は renderer の選択ではなく保存済みコメントから固定する。
    if (target.replyTo || target.draftId) {
      const original = pr.data.comments.find(
        (item) => item.id === (target.replyTo ?? target.draftId),
      );
      if (
        !original ||
        original.draft !== !!target.draftId ||
        original.version !== target.version
      )
        return failure(
          "PR_DISCUSSION_TARGET",
          "The selected comment is no longer available.",
        );
      target = {
        ...target,
        anchor: original.anchor ?? undefined,
        replyTo: original.draft
          ? (original.replyTo ?? undefined)
          : target.replyTo,
      };
      if (original.draft) body = original.body;
    }
    await assertCurrent();
    for (const other of this.entries.values()) {
      if (
        !other.window.isDestroyed() &&
        other.source.generation === entry.source.generation &&
        other.source.repository?.repositoryId === repository.repositoryId &&
        isDeepStrictEqual(other.source.actor, actor) &&
        isDeepStrictEqual(other.commentEditor?.target, target)
      ) {
        // 同じ位置に入力欄があれば、再操作で本文や要求 ID を失わない。
        other.window.focus();
        return { ok: true, data: {} };
      }
    }
    await this.showWindow(entry.source, { target, title: pr.data.title, body });
    return { ok: true, data: {} };
  }

  /** 固定した位置の投稿・下書き、宛先選択、編集 Window 自身の操作だけ許可する。 */
  private async executeCommentEditor(
    entry: Entry<Repo>,
    operation: string,
    raw: unknown,
    assertCurrent: () => Promise<void>,
  ): Promise<LocalPrResult<LocalPrOperation>> {
    const editor = entry.commentEditor!;
    await assertCurrent();
    if (operation === "get_comment_editor") return { ok: true, data: editor };
    if (operation === "close_comment_editor") {
      // IPC の結果を返してからネイティブ Window を閉じる。
      setImmediate(() => {
        if (!entry.window.isDestroyed()) entry.window.close();
      });
      return { ok: true, data: {} };
    }
    const { repository, actor } = entry.source;
    if (operation === "session_choices")
      return this.deps.application.execute(
        repository,
        actor,
        "gui",
        operation,
        raw,
        assertCurrent,
      );
    if (operation !== "post_comment" && operation !== "save_draft")
      return failure(
        "PR_FORBIDDEN",
        "This operation is not available in the comment window.",
      );
    const parsed = localPrGuiInput[operation].safeParse(raw);
    const fixed = editor.target;
    if (
      !parsed.success ||
      parsed.data.prId !== fixed.prId ||
      parsed.data.version !== fixed.version ||
      !isDeepStrictEqual(parsed.data.anchor, fixed.anchor) ||
      parsed.data.replyTo !== fixed.replyTo ||
      (operation === "post_comment" &&
        ("draftId" in parsed.data ? parsed.data.draftId : undefined) !==
          fixed.draftId) ||
      (operation === "save_draft" &&
        ("commentId" in parsed.data ? parsed.data.commentId : undefined) !==
          fixed.draftId)
    )
      return failure(
        "PR_INVALID_REQUEST",
        "The comment position no longer matches the editor.",
      );
    return this.deps.application.execute(
      repository,
      actor,
      "gui",
      operation,
      parsed.data,
      assertCurrent,
    );
  }

  /** 共通の preload と文書分離を使う、独立した非モーダル Window を表示する。 */
  private async showWindow(
    source: Source<Repo>,
    commentEditor?: LocalPrData<"get_comment_editor">,
    prId?: string,
  ): Promise<void> {
    const window = this.deps.createWindow(!!commentEditor);
    const entry: Entry<Repo> = {
      draftImages: new Set(),
      window,
      source,
      approvalPending: false,
      commentEditor,
    };
    this.entries.set(window.id, entry);
    window.once("closed", () => {
      this.entries.delete(window.id);
    });
    window.webContents.on("will-navigate", (navigation) =>
      navigation.preventDefault(),
    );
    window.webContents.on("will-redirect", (navigation) =>
      navigation.preventDefault(),
    );
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    try {
      await this.deps.loadWindow(window, !!commentEditor, prId);
      if (!window.isDestroyed()) window.show();
    } catch (error) {
      this.entries.delete(window.id);
      if (!window.isDestroyed()) window.destroy();
      throw error;
    }
  }

  /** 表示中の組への GUI 承認を作成できるのは、このネイティブ操作だけ。 */
  private async approve(
    entry: Entry<Repo>,
    raw: unknown,
    assertCurrent: () => Promise<void>,
  ): Promise<LocalPrResult<"approve">> {
    const parsed = localPrGuiInput.approve.safeParse(raw);
    if (!parsed.success)
      return failure(
        "PR_INVALID_REQUEST",
        "Select the submission and target to approve.",
      );
    if (entry.approvalPending)
      return failure(
        "PR_APPROVAL_PENDING",
        "An approval confirmation is already open.",
      );
    const { actor, repository } = entry.source;
    if (!repository || actor.kind !== "main")
      return failure(
        "PR_FORBIDDEN",
        "Approval requires a Session in the PR repository.",
      );
    entry.approvalPending = true;
    const input: LocalPrInput<"approve"> = parsed.data;
    let confirmed = false;
    try {
      const read = await this.deps.application.execute(
        repository,
        actor,
        "gui",
        "pr_get",
        { prId: input.prId },
        assertCurrent,
      );
      if (!read.ok) return read;
      const pr: LocalPrData<"pr_get"> = read.data;
      if (pr.repositoryId !== repository.repositoryId)
        return failure(
          "PR_NOT_FOUND",
          "The Local PR does not exist in this repository.",
        );
      const version = pr.versions.find(
        (item) => item.version === input.version,
      );
      if (
        pr.state !== "open" ||
        pr.latestVersion !== input.version ||
        pr.currentTargetCommit !== input.targetCommit ||
        version?.targetCommit !== input.targetCommit ||
        version.headCommit !== input.headCommit
      ) {
        return failure(
          "PR_APPROVAL_STALE",
          "The submission or target changed. Review the current diff before approving.",
        );
      }
      await assertCurrent();
      const response = await dialog.showMessageBox(entry.window, {
        type: "question",
        title: "Approve Pull Request",
        message: "Approve This Submission?",
        detail: `${pr.title}\nSubmission ${input.version}: ${input.headCommit}\n${pr.targetBranch}: ${input.targetCommit}`,
        buttons: ["Cancel", "Approve"],
        cancelId: 0,
        defaultId: 0,
        noLink: true,
      });
      if (response.response !== 1)
        return failure("PR_APPROVAL_CANCELED", "Approval was canceled.");
      confirmed = true;
      return await this.deps.application.execute(
        repository,
        actor,
        "gui",
        "approve",
        input,
        assertCurrent,
      );
    } catch (error) {
      return failure(
        "PR_APPROVAL_FAILED",
        error instanceof Error ? error.message : String(error),
        confirmed ? "unknown" : "none",
      );
    } finally {
      entry.approvalPending = false;
    }
  }

  /** アプリのトップレベルの送信元だけを受け付け、サブフレームや HTML プレビューのゲストは除外する。 */
  private mainFrameWindow(event: IpcMainInvokeEvent): BrowserWindow {
    assertNotHtmlPreviewSender(event);
    const wnd = BrowserWindow.fromWebContents(event.sender);
    if (
      !wnd ||
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame
    )
      throw new Error("Invalid Pull Requests window sender.");
    return wnd;
  }

  /** 制限された専用ウィンドウは、配布版または開発用の PR 文書だけを読み込む。 */
  private isPrDocument(value: string, commentEditor: boolean): boolean {
    const url = URL.parse(value);
    return (
      !!url &&
      ["file:", "http:"].includes(url.protocol) &&
      url.pathname.endsWith("/local-pr.html") &&
      (url.searchParams.get("mode") === "comment") === commentEditor
    );
  }
}
