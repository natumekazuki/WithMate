import type { BrowserWindow } from "electron";
import {
  SESSION_COMMAND_CHAT_CHANGED,
  SESSION_COMMAND_CHAT_READ,
  sessionCommandChatReadSchema,
  type SessionCommandChatApi,
} from "../../src-shared/session/session-command-chat.js";
import type {
  IpcHandleRegistrar,
  MainIpcSessionQueryDeps,
} from "./contracts.js";
import { assertOwningSessionWindowSender } from "./shared.js";

/** 実行管理とは分け、会話の所有 Window だけに表示用の投影を公開する。 */
export function registerSessionCommandChatHandlers(
  ipc: IpcHandleRegistrar,
  session: Pick<
    MainIpcSessionQueryDeps,
    | "resolveEventWindow"
    | "resolveSessionWindow"
    | "getConversationOwnerSessionId"
  >,
  read: SessionCommandChatApi["readSessionCommandChat"],
): void {
  ipc.handle(SESSION_COMMAND_CHAT_READ, async (event, raw) => {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame)
      throw new Error("Command runs require the Session main frame.");
    const request = sessionCommandChatReadSchema.parse(raw);
    const { sessionId } = request.target;
    const owner =
      (await session.getConversationOwnerSessionId?.(sessionId)) ?? sessionId;
    assertOwningSessionWindowSender(event, owner, session);
    const result = await read(request);
    assertOwningSessionWindowSender(event, owner, session);
    return result;
  });
}

/** 実行データは送らず、対象の会話に保存済み状態の再取得を促す。 */
export function notifySessionCommandChatChanged(
  window: BrowserWindow | null,
  sessionId: string,
): void {
  if (!window || window.isDestroyed()) return;
  try {
    window.webContents.send(SESSION_COMMAND_CHAT_CHANGED, sessionId);
  } catch {
    // 読込中や閉じかけの Window には次回の表示時に保存状態を反映する。
  }
}
