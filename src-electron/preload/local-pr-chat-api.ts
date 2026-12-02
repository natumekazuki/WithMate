import {
  SESSION_LOCAL_PR_CHANGED,
  SESSION_LOCAL_PR_LINKS,
  SESSION_LOCAL_PR_OPEN,
  type LocalPrChatApi,
} from "../../src-shared/local-pr/local-pr-chat.js";
import type { IpcRendererLike } from "./ipc.js";

/** チャットの PR リンクを、Session Window 用の IPC に接続する。 */
export function createLocalPrChatApi(ipc: IpcRendererLike): LocalPrChatApi {
  return {
    /** 認可は Main に任せ、会話と表示範囲を送る。 */
    readSessionLocalPrLinks: (request) =>
      ipc.invoke(SESSION_LOCAL_PR_LINKS, request),
    /** Home の入口を使わず、指定した PR を開く。 */
    openSessionLocalPr: (owner, prId) =>
      ipc.invoke(SESSION_LOCAL_PR_OPEN, owner, prId),
    /** 保存通知のペイロードだけを renderer に渡す。 */
    onSessionLocalPrChanged: (listener) => {
      /** Electron のイベントは preload で止める。 */
      const handle = (_event: unknown, sessionId: string) =>
        listener(sessionId);
      ipc.on(SESSION_LOCAL_PR_CHANGED, handle);
      return () => ipc.removeListener(SESSION_LOCAL_PR_CHANGED, handle);
    },
  };
}
