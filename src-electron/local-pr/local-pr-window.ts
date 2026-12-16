import { BrowserWindow, screen, type IpcMainInvokeEvent } from "electron";
import { isDeepStrictEqual } from "node:util";
import {
  localPrGuiInput,
  type LocalPrData,
  type LocalPrOperation,
  type LocalPrResult,
  type LocalPrWindowChange,
  type LocalPrWindowTarget,
} from "../../src-shared/local-pr/local-pr-contract.js";
import {
  LOCAL_PR_APPROVAL_REVIEW,
  LOCAL_PR_APPROVAL_ACK,
  LOCAL_PR_APPROVAL_LAYOUT,
  LOCAL_PR_APPROVAL_LAYOUT_FAILED,
  localPrApprovalSize,
  LOCAL_PR_CHANGED,
  LOCAL_PR_CI_CHANGED,
  LOCAL_PR_OPEN,
  LOCAL_PR_EXECUTE,
  LOCAL_PR_INSPECT_IMAGE,
  LOCAL_PR_PICK_ATTACHMENT,
  LOCAL_PR_READ_IMAGE_CHUNK,
  LOCAL_PR_SAVE_CLIPBOARD_IMAGE,
  LOCAL_PR_OPEN_ATTACHMENT,
  localPrClipboardImageInput,
  localPrImageChunkInput,
  localPrImageInput,
  type LocalPrApprovalReview,
  type LocalPrWindowMode,
} from "../../src-shared/local-pr/local-pr-ipc.js";
import type { OpenPathResult } from "../../src-shared/window/withmate-window-types.js";
import { assertNotHtmlPreviewSender } from "../files/html-preview-isolation.js";
import type { SessionFileExplorerService } from "../files/session-file-explorer-service.js";
import type { IpcHandleRegistrar } from "../ipc/contracts.js";
import { repositoryPathKey } from "../repository/repository-path.js";
import { failure, type LocalPrApplication } from "./local-pr-application.js";
import { sameLocalPrApproval } from "./local-pr-review.js";
import {
  authorizeLocalPrImage,
  importLocalPrPickedImage,
} from "./local-pr-attachments.js";

/** 登録済みウィンドウの世代、添付と承認確認の状態を保持する。 */
type Entry = {
  window: BrowserWindow;
  generation: object;
  approvalPending: boolean;
  draftImages: Set<string>;
  ready?: Promise<void>;
  commentEditor?: LocalPrData<"get_comment_editor">;
};

/** PR ウィンドウを開く可否は Main が管理する。renderer はリポジトリや実行主体を選べない。 */
export class LocalPrWindowService {
  private readonly entries = new Map<number, Entry>();

  /** 専用ウィンドウの生成、ストレージ世代と添付操作への接続を受け取る。 */
  constructor(
    private readonly deps: {
      /** 正規の PR ウィンドウが使う現在のストレージ世代。 */
      getGeneration(): object | null;
      /** PR 専用の renderer 設定で、新しいウィンドウを生成する。 */
      createWindow(commentEditor?: boolean): BrowserWindow;
      /** PR 窓の操作を止め、確認文書だけを表示する子ウィンドウを生成する。 */
      createApprovalWindow(parent: BrowserWindow): BrowserWindow;
      /** 専用ウィンドウへ PR 文書を読み込み、表示前に完了を待つ。 */
      loadWindow(
        window: BrowserWindow,
        mode?: LocalPrWindowMode,
        prId?: string,
      ): Promise<void>;
      application: Pick<LocalPrApplication<never>, "execute">;
      /** PR が既に使っているアプリ管理の添付置き場。 */
      attachmentsUserData: string;
      /** 添付の所属判定に使う保存済み説明またはコメントを取得する。 */
      readAttachmentText(
        prId: string,
        commentId?: string,
      ): Promise<{ text: string } | null>;
      /** 専用ウィンドウを親とするファイル選択画面で添付候補を選ぶ。 */
      pickAttachment(window: BrowserWindow): Promise<string[]>;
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
    ipc.handle(LOCAL_PR_PICK_ATTACHMENT, async (event) => {
      const { entry, assertCurrent } = this.requirePrWindow(event);
      await assertCurrent();
      const paths = await this.deps.pickAttachment(entry.window);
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
      const { entry, assertCurrent } = this.requirePrWindow(event);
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
          sessionId: "",
        },
        directory,
      );
      await assertCurrent();
      return result;
    });
    ipc.handle(LOCAL_PR_READ_IMAGE_CHUNK, async (event, raw) => {
      const { entry, assertCurrent } = this.requirePrWindow(event);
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
          sessionId: "",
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
        let owner: ReturnType<LocalPrWindowService["requirePrWindow"]>;
        try {
          owner = this.requirePrWindow(event, true);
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
          // PR の本文を表示する窓は、承認の確定を送れない。
          if (operation === "approve")
            return this.approve(entry, input, assertCurrent);
          return await this.executeGui(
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

  /** 作成前の選択結果か、Main が読み出した保存済み説明・コメントの画像だけを通す。 */
  private async authorizeImage(
    entry: Entry,
    target: string,
    prId: string | undefined,
    commentId: string | undefined,
    assertCurrent: () => Promise<void>,
  ): Promise<string | null> {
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
          }
        : { picked: entry.draftImages },
    );
    await assertCurrent();
    return directory;
  }

  /** 登録済みの PR 文書からの IPC だけを認め、処理中の差し替えを検出する再確認手段も返す。 */
  private requirePrWindow(event: IpcMainInvokeEvent, allowEditor = false) {
    const frame = event.senderFrame;
    const window = this.mainFrameWindow(event);
    const entry = this.entries.get(window.id);
    if (
      !entry ||
      entry.window !== window ||
      (!allowEditor && !!entry.commentEditor) ||
      !frame ||
      !this.isPrDocument(frame.url, entry.commentEditor ? "comment" : null)
    )
      throw new Error("Use the owning Pull Requests window.");
    /** 操作中も同じ文書と保存世代を使っているか確認する。 */
    const assertCurrent = async () => {
      /** 元のウィンドウとフレームが現在の登録および専用文書と一致するか確認する。 */
      const checkWindow = () => {
        if (
          window.isDestroyed() ||
          this.entries.get(window.id) !== entry ||
          event.sender.isDestroyed() ||
          event.sender.mainFrame !== frame ||
          !this.isPrDocument(frame.url, entry.commentEditor ? "comment" : null)
        )
          throw new Error("The Pull Requests window is no longer current.");
      };
      checkWindow();
      if (this.deps.getGeneration() !== entry.generation)
        throw new Error("The Pull Request store changed.");
    };
    return { entry, assertCurrent };
  }

  /** 本文とコメントのMarkdownから開くときも、登録と保存世代の照合を省略しない。 */
  authorizeMarkdownOpenLink(event: IpcMainInvokeEvent): Promise<void> {
    return this.requirePrWindow(event, true).assertCurrent();
  }

  /** 開いている PR ウィンドウへ再取得が必要になったことを通知する。 */
  notify(change: LocalPrWindowChange): void {
    this.broadcast(LOCAL_PR_CHANGED, change);
  }

  /** CI の許可や実行状態の変化を、開いているビューに反映する。 */
  notifyCi(): void {
    this.broadcast(LOCAL_PR_CI_CHANGED);
  }

  /** 通知中に renderer が閉じた窓は、次回の取得時に正本へ追いつく。 */
  private broadcast(channel: string, change?: LocalPrWindowChange): void {
    for (const { window } of this.entries.values()) {
      if (
        window.isDestroyed() ||
        window.webContents.isDestroyed() ||
        window.webContents.isCrashed()
      )
        continue;
      try {
        window.webContents.send(channel, change);
      } catch {
        /* 通知中に renderer が閉じても、正本から再読み込みできる。 */
      }
    }
  }

  /** ストレージ世代が変わった場合は全ビューを閉じる。 */
  close(): void {
    for (const [id, { window }] of this.entries) {
      this.entries.delete(id);
      if (!window.isDestroyed()) window.destroy();
    }
  }

  /** 一覧 Window を再利用し、明示された PR があればその詳細を開く。 */
  async openFromApp(target?: LocalPrWindowTarget): Promise<void> {
    const generation = this.deps.getGeneration();
    if (!generation) throw new Error("The Pull Request store is unavailable.");
    const prId = target ? localPrGuiInput.pr_get.parse(target).prId : undefined;
    const existing = [...this.entries.values()].find(
      (entry) =>
        !entry.commentEditor &&
        entry.generation === generation &&
        !entry.window.isDestroyed(),
    );
    if (existing) {
      await existing.ready;
      const { window } = existing;
      if (window.isDestroyed()) return;
      if (prId) window.webContents.send(LOCAL_PR_OPEN, prId);
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      return;
    }
    await this.showWindow(generation, undefined, prId);
  }

  /** 指定した PR と位置を固定し、親とは別の Window で編集する。 */
  private async openCommentEditor(
    entry: Entry,
    raw: unknown,
    assertCurrent: () => Promise<void>,
  ): Promise<LocalPrResult<"open_comment_editor">> {
    const input = localPrGuiInput.open_comment_editor.safeParse(raw);
    if (!input.success || (input.data.draftId && input.data.replyTo))
      return failure("PR_INVALID_REQUEST", "Select a comment location.");
    const pr = await this.executeGui(
      "pr_get",
      { prId: input.data.prId, reviewMode: "history" },
      assertCurrent,
    );
    if (!pr.ok) return pr;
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
        other.generation === entry.generation &&
        isDeepStrictEqual(other.commentEditor?.target, target)
      ) {
        // 同じ位置に入力欄があれば、再操作で本文や要求 ID を失わない。
        other.window.focus();
        return { ok: true, data: {} };
      }
    }
    await this.showWindow(entry.generation, {
      target,
      title: pr.data.title,
      body,
    });
    return { ok: true, data: {} };
  }

  /** 固定した位置の投稿・下書きと、編集 Window 自身の操作だけ許可する。 */
  private async executeCommentEditor(
    entry: Entry,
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
    return this.executeGui(operation, parsed.data, assertCurrent);
  }

  /** 共通の preload と文書分離を使う、独立した非モーダル Window を表示する。 */
  private async showWindow(
    generation: object,
    commentEditor?: LocalPrData<"get_comment_editor">,
    prId?: string,
  ): Promise<void> {
    const window = this.deps.createWindow(!!commentEditor);
    const entry: Entry = {
      draftImages: new Set(),
      window,
      generation,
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
      entry.ready = this.deps.loadWindow(
        window,
        commentEditor ? "comment" : undefined,
        prId,
      );
      await entry.ready;
      if (!window.isDestroyed()) window.show();
    } catch (error) {
      this.entries.delete(window.id);
      if (!window.isDestroyed()) window.destroy();
      throw error;
    }
  }

  /** Main が照合した組だけを確認に出し、確定後も保存処理に同じ組を渡す。 */
  private async approve(
    entry: Entry,
    raw: unknown,
    assertCurrent: () => Promise<void>,
  ): Promise<LocalPrResult<"approve">> {
    const parsed = localPrGuiInput.approve
      .required({ expectedRepositoryPath: true })
      .safeParse(raw);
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
    entry.approvalPending = true;
    const input = parsed.data;
    let saving = false;
    try {
      const read = await this.executeGui(
        "pr_get",
        { prId: input.prId, reviewMode: "display" },
        assertCurrent,
      );
      if (!read.ok) return read;
      const pr: LocalPrData<"pr_get"> = read.data;
      if (
        repositoryPathKey(input.expectedRepositoryPath) !==
        repositoryPathKey(pr.repositoryPath)
      )
        return failure(
          "PR_APPROVAL_STALE",
          "The repository location changed. Review the current diff before approving.",
        );
      if (
        pr.state !== "open" ||
        !sameLocalPrApproval(pr.review?.approvalTarget, input)
      ) {
        return failure(
          "PR_APPROVAL_STALE",
          "The submission or target changed. Review the current diff before approving.",
        );
      }
      await assertCurrent();
      const confirmed = await this.confirmApproval(entry.window, {
        title: pr.title,
        version: input.version,
        repositoryPath: pr.repositoryPath,
        sourceBranch: pr.sourceBranch,
        targetBranch: pr.targetBranch,
        headCommit: input.headCommit,
        targetCommit: input.targetCommit,
        targetAdvanced: pr.review?.state === "target-advanced",
      });
      if (!confirmed)
        return failure("PR_APPROVAL_CANCELED", "Approval was canceled.");
      await assertCurrent();
      saving = true;
      return await this.executeGui(
        "approve",
        { ...input, expectedRepositoryPath: pr.repositoryPath },
        assertCurrent,
      );
    } catch (error) {
      return failure(
        "PR_APPROVAL_FAILED",
        error instanceof Error ? error.message : String(error),
        saving ? "unknown" : "none",
      );
    } finally {
      entry.approvalPending = false;
    }
  }

  /** 判定を受け取る IPC は、Main が作った確認窓の文書だけに登録する。 */
  private async confirmApproval(
    parent: BrowserWindow,
    review: LocalPrApprovalReview,
  ): Promise<boolean> {
    const window = this.deps.createApprovalWindow(parent);
    try {
      return await new Promise<boolean>((resolve, reject) => {
        const contents = window.webContents;
        let decision: boolean | undefined;
        let layoutDone = false;
        window.once("closed", () => resolve(false));
        contents.once("render-process-gone", () =>
          reject(
            new Error("The approval confirmation window stopped responding."),
          ),
        );
        contents.on("will-navigate", (event) => event.preventDefault());
        contents.on("will-redirect", (event) => event.preventDefault());
        contents.setWindowOpenHandler(() => ({ action: "deny" }));
        contents.ipc.handle(
          LOCAL_PR_APPROVAL_LAYOUT,
          (event, size?: unknown) => {
            if (
              this.mainFrameWindow(event) !== window ||
              !this.isPrDocument(event.senderFrame?.url ?? "", "approval")
            )
              throw new Error("Use the approval confirmation window.");
            if (layoutDone)
              throw new Error("The confirmation window is already displayed.");
            const area = screen.getDisplayMatching(parent.getBounds()).workArea;
            const [minWidth, minHeight] = window.getMinimumSize();
            window.setMinimumSize(
              Math.min(minWidth, area.width),
              Math.min(minHeight, area.height),
            );
            const bounds = window.getBounds();
            const content = window.getContentBounds();
            const frameWidth = bounds.width - content.width;
            const frameHeight = bounds.height - content.height;
            const zoom = contents.getZoomFactor();
            const maxWidth = (area.width - frameWidth) / zoom;
            const maxHeight = (area.height - frameHeight) / zoom;
            if (size === undefined) {
              const [minimumWidth] = window.getMinimumSize();
              return {
                minWidth: Math.min(
                  (minimumWidth - frameWidth) / zoom,
                  maxWidth,
                ),
                maxWidth,
                maxHeight,
              };
            }
            const parsed = localPrApprovalSize.parse(size);
            window.setContentSize(
              Math.min(area.width - frameWidth, Math.ceil(parsed.width * zoom)),
              Math.min(
                area.height - frameHeight,
                Math.ceil(parsed.height * zoom),
              ),
            );
            const next = window.getBounds();
            const parentBounds = parent.getBounds();
            window.setPosition(
              Math.max(
                area.x,
                Math.min(
                  area.x + area.width - next.width,
                  parentBounds.x +
                    Math.round((parentBounds.width - next.width) / 2),
                ),
              ),
              Math.max(
                area.y,
                Math.min(
                  area.y + area.height - next.height,
                  parentBounds.y +
                    Math.round((parentBounds.height - next.height) / 2),
                ),
              ),
            );
            window.show();
            layoutDone = true;
          },
        );
        contents.ipc.on(
          LOCAL_PR_APPROVAL_LAYOUT_FAILED,
          (event, message: string) => {
            if (
              event.sender === contents &&
              !layoutDone &&
              event.senderFrame &&
              event.senderFrame === contents.mainFrame &&
              this.isPrDocument(event.senderFrame.url, "approval")
            )
              reject(new Error(message));
          },
        );
        contents.ipc.handle(
          LOCAL_PR_APPROVAL_REVIEW,
          (event, confirmed: unknown) => {
            if (
              this.mainFrameWindow(event) !== window ||
              !this.isPrDocument(event.senderFrame?.url ?? "", "approval")
            )
              throw new Error("Use the approval confirmation window.");
            if (confirmed === undefined) return review;
            if (typeof confirmed !== "boolean")
              throw new Error("Invalid approval decision.");
            if (decision !== undefined) return false;
            decision = confirmed;
            return true;
          },
        );
        contents.ipc.on(LOCAL_PR_APPROVAL_ACK, (event) => {
          if (
            event.sender === contents &&
            event.senderFrame &&
            event.senderFrame === contents.mainFrame &&
            this.isPrDocument(event.senderFrame.url, "approval") &&
            decision !== undefined
          )
            resolve(decision);
        });
        void this.deps.loadWindow(window, "approval").catch(reject);
      });
    } finally {
      if (!window.isDestroyed()) window.destroy();
    }
  }

  /** PR 専用ウィンドウの操作を、Session を持たない GUI ユーザーとして実行する。 */
  private executeGui<T extends LocalPrOperation>(
    operation: T,
    input: unknown,
    assertCurrent: () => Promise<void>,
  ): Promise<LocalPrResult<T>> {
    return this.deps.application.execute(
      null,
      { kind: "user" },
      "gui",
      operation,
      input,
      assertCurrent,
    );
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
  private isPrDocument(value: string, mode: LocalPrWindowMode | null): boolean {
    const url = URL.parse(value);
    return (
      !!url &&
      ["file:", "http:"].includes(url.protocol) &&
      url.pathname.endsWith("/local-pr.html") &&
      url.searchParams.get("mode") === mode
    );
  }
}
