import {
  SESSION_COMMAND_CHAT_CHANGED,
  SESSION_COMMAND_CHAT_READ,
  type SessionCommandChatApi,
} from "../../src-shared/session/session-command-chat.js";
import { subscribe, type IpcRendererLike } from "./ipc.js";

/** コマンド管理権限を渡さず、会話表示の読み取りと変更購読だけを公開する。 */
export function createSessionCommandChatApi(
  ipc: IpcRendererLike,
): SessionCommandChatApi {
  return {
    /** Renderer が読み込んだ Turn 範囲の状態だけを要求する。 */
    readSessionCommandChat: (request) =>
      ipc.invoke(SESSION_COMMAND_CHAT_READ, request),
    /** IPC のイベント本体やコマンド入力を Renderer へ渡さない。 */
    onSessionCommandChatChanged: (listener) =>
      subscribe<[string]>(ipc, SESSION_COMMAND_CHAT_CHANGED, listener),
  };
}
