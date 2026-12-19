import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import {
  openUserMentionRequestSchema,
  SESSION_USER_MENTIONS_ACK_NAVIGATION_CHANNEL,
  SESSION_USER_MENTIONS_LIST_CHANNEL,
  SESSION_USER_MENTIONS_LIST_FOR_SESSION_CHANNEL,
  SESSION_USER_MENTIONS_MARK_READ_CHANNEL,
  SESSION_USER_MENTIONS_NAVIGATE_EVENT,
  SESSION_USER_MENTIONS_OPEN_CHANNEL,
  SESSION_USER_MENTIONS_PENDING_NAVIGATION_CHANNEL,
  type HomeUnreadUserMentionItem,
  type OpenUserMentionRequest,
  type UnreadSessionUserMention,
} from "../../src-shared/session/session-user-mention.js";
import type { IpcHandleRegistrar } from "./contracts.js";

/** 未読メンション IPC が参照するウィンドウ解決・認可・状態取得・遷移の依存。 */
export type SessionUserMentionIpcDeps = {
  /** Home および独立 Monitor のウィンドウ一覧を返す。 */
  homeWindows(): BrowserWindow[];
  /** 主 Home ウィンドウを返す。未生成なら null。 */
  homeWindow(): BrowserWindow | null;
  /** IPC イベント送信元に対応するウィンドウを返す。 */
  resolveEventWindow(event: IpcMainInvokeEvent): BrowserWindow | null;
  /** 指定した親 Main Session ID を所有する Session ウィンドウを返す。 */
  resolveSessionWindow(sessionId: string): BrowserWindow | null;
  /** Auxiliary の場合は保存上の親 Main Session ID を解決する。 */
  getConversationOwnerSessionId(sessionId: string): Promise<string | null>;
  /** 登録済みの Session ウィンドウかを判定する。 */
  isSessionWindow(window: BrowserWindow): boolean;
  /** Home / 独立 Monitor 向けに現在の未読メンション一覧を解決して返す。 */
  listUnreadUserMentions(): Promise<HomeUnreadUserMentionItem[]>;
  /** 単一会話の未読メンション一覧を返す。 */
  getSessionUnreadUserMentions(
    sessionId: string,
  ): Promise<UnreadSessionUserMention[]>;
  /** 指定した会話・世代・Turn の未読メンションを 1 件既読にする。 */
  markSessionUserMentionRead(
    sessionId: string,
    incarnationId: string,
    turnId: number,
  ): boolean;
  /** 対象の存在と世代を確認して Session ウィンドウを開き、前面化したウィンドウを返す。 */
  openUserMention(request: OpenUserMentionRequest): Promise<BrowserWindow>;
};

/** 未読メンションの取得・既読・返信遷移を trusted なウィンドウ境界で登録する。 */
export function registerSessionUserMentionHandlers(
  ipc: IpcHandleRegistrar,
  deps: SessionUserMentionIpcDeps,
): void {
  const pendingNavigation = new Map<number, OpenUserMentionRequest>();
  const navigationCleanup = new WeakSet<Electron.WebContents>();

  /** Home または独立 Monitor のメインフレームからの要求だけを許可する。 */
  const requireHomeOrMonitor = (event: IpcMainInvokeEvent): BrowserWindow => {
    const senderWindow = deps.resolveEventWindow(event);
    const allowed = deps.homeWindows();
    if (
      !senderWindow ||
      senderWindow.isDestroyed() ||
      event.sender.isDestroyed() ||
      senderWindow.webContents !== event.sender ||
      event.senderFrame !== event.sender.mainFrame ||
      !allowed.includes(senderWindow)
    ) {
      throw new Error(
        "User mention list IPC requires a Home or Monitor window's main frame.",
      );
    }
    return senderWindow;
  };

  /** 主 Home ウィンドウのメインフレームからの要求だけを許可する。 */
  const requirePrimaryHome = (event: IpcMainInvokeEvent): BrowserWindow => {
    const home = deps.homeWindow();
    const senderWindow = deps.resolveEventWindow(event);
    if (
      !home ||
      home.isDestroyed() ||
      event.sender.isDestroyed() ||
      senderWindow !== home ||
      home.webContents !== event.sender ||
      event.senderFrame !== event.sender.mainFrame
    ) {
      throw new Error(
        "Opening a user mention requires the Home window's main frame.",
      );
    }
    return home;
  };

  /** 登録済み Session ウィンドウのメインフレームからの要求だけを許可する。 */
  const requireSessionWindow = (event: IpcMainInvokeEvent): BrowserWindow => {
    const senderWindow = deps.resolveEventWindow(event);
    if (
      !senderWindow ||
      senderWindow.isDestroyed() ||
      event.sender.isDestroyed() ||
      senderWindow.webContents !== event.sender ||
      event.senderFrame !== event.sender.mainFrame ||
      !deps.isSessionWindow(senderWindow)
    ) {
      throw new Error(
        "User mention navigation IPC requires a Session window's main frame.",
      );
    }
    return senderWindow;
  };

  /** 対象会話を所有する Session ウィンドウのメインフレームからの要求だけを許可する。 */
  const authorizeConversation = async (
    event: IpcMainInvokeEvent,
    sessionId: string,
  ): Promise<BrowserWindow> => {
    if (typeof sessionId !== "string" || !sessionId.trim()) {
      throw new TypeError("Session ID is invalid.");
    }
    if (event.senderFrame !== event.sender.mainFrame) {
      throw new Error(
        "User mention read IPC requires the main application frame.",
      );
    }
    const senderWindow = deps.resolveEventWindow(event);
    const ownerId =
      (await deps.getConversationOwnerSessionId(sessionId)) ?? sessionId;
    const ownerWindow = deps.resolveSessionWindow(ownerId);
    if (
      !senderWindow ||
      !ownerWindow ||
      senderWindow !== ownerWindow ||
      senderWindow.isDestroyed() ||
      event.sender.isDestroyed() ||
      senderWindow.webContents !== event.sender
    ) {
      throw new Error(
        "User mention read IPC is only available from the owning Session window.",
      );
    }
    return senderWindow;
  };

  ipc.handle(SESSION_USER_MENTIONS_LIST_CHANNEL, async (event) => {
    requireHomeOrMonitor(event);
    const items = await deps.listUnreadUserMentions();
    requireHomeOrMonitor(event);
    return items;
  });

  ipc.handle(
    SESSION_USER_MENTIONS_LIST_FOR_SESSION_CHANNEL,
    async (event, sessionId: string) => {
      await authorizeConversation(event, sessionId);
      const items = await deps.getSessionUnreadUserMentions(sessionId);
      await authorizeConversation(event, sessionId);
      return items;
    },
  );

  ipc.handle(
    SESSION_USER_MENTIONS_MARK_READ_CHANNEL,
    async (event, sessionId: string, incarnationId: string, turnId: number) => {
      if (typeof incarnationId !== "string" || !incarnationId.trim()) {
        throw new TypeError("Incarnation ID is invalid.");
      }
      if (!Number.isSafeInteger(turnId) || turnId <= 0) {
        throw new TypeError("Turn ID is invalid.");
      }
      const senderWindow = await authorizeConversation(event, sessionId);
      if (!senderWindow.isFocused()) return false;
      return deps.markSessionUserMentionRead(sessionId, incarnationId, turnId);
    },
  );

  ipc.handle(
    SESSION_USER_MENTIONS_OPEN_CHANNEL,
    async (event, rawRequest: unknown) => {
      requirePrimaryHome(event);
      const request = openUserMentionRequestSchema.parse(rawRequest);
      const sessionWindow = await deps.openUserMention(request);
      if (sessionWindow.isDestroyed()) {
        throw new Error("The target Session window is no longer available.");
      }
      const id = sessionWindow.webContents.id;
      if (!navigationCleanup.has(sessionWindow.webContents)) {
        navigationCleanup.add(sessionWindow.webContents);
        sessionWindow.webContents.once("destroyed", () =>
          pendingNavigation.delete(id),
        );
      }
      pendingNavigation.set(id, request);
      sessionWindow.webContents.send(
        SESSION_USER_MENTIONS_NAVIGATE_EVENT,
        request,
      );
    },
  );

  ipc.handle(SESSION_USER_MENTIONS_PENDING_NAVIGATION_CHANNEL, (event) => {
    const id = requireSessionWindow(event).webContents.id;
    return pendingNavigation.get(id) ?? null;
  });

  ipc.handle(
    SESSION_USER_MENTIONS_ACK_NAVIGATION_CHANNEL,
    (event, rawRequest: unknown) => {
      const id = requireSessionWindow(event).webContents.id;
      const request = openUserMentionRequestSchema.parse(rawRequest);
      if (
        JSON.stringify(pendingNavigation.get(id)) === JSON.stringify(request)
      ) {
        pendingNavigation.delete(id);
      }
    },
  );
}
