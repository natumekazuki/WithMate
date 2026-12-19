import {
  SESSION_USER_MENTIONS_ACK_NAVIGATION_CHANNEL,
  SESSION_USER_MENTIONS_CHANGED_EVENT,
  SESSION_USER_MENTIONS_LIST_CHANNEL,
  SESSION_USER_MENTIONS_LIST_FOR_SESSION_CHANNEL,
  SESSION_USER_MENTIONS_MARK_READ_CHANNEL,
  SESSION_USER_MENTIONS_NAVIGATE_EVENT,
  SESSION_USER_MENTIONS_OPEN_CHANNEL,
  SESSION_USER_MENTIONS_PENDING_NAVIGATION_CHANNEL,
  type OpenUserMentionRequest,
  type SessionUserMentionWindowApi,
  type UserMentionsChangedEvent,
} from "../../src-shared/session/session-user-mention.js";
import { subscribe, type IpcRendererLike } from "./ipc.js";

/** 未読メンションの一覧取得・既読通知・変化購読・返信遷移を preload 境界で接続する。 */
export function createSessionUserMentionApi(
  ipc: IpcRendererLike,
): SessionUserMentionWindowApi {
  return {
    /** Home と独立 Monitor 向けに現在の未読メンション一覧を取得する。 */
    listUnreadUserMentions: () =>
      ipc.invoke(SESSION_USER_MENTIONS_LIST_CHANNEL),
    /** 単一会話内の未読メンション一覧を取得する。 */
    getSessionUnreadUserMentions: (sessionId) =>
      ipc.invoke(SESSION_USER_MENTIONS_LIST_FOR_SESSION_CHANNEL, sessionId),
    /** フォーカス中の画面で確認したメンション回答を既読として通知する。 */
    markSessionUserMentionRead: (sessionId, incarnationId, turnId) =>
      ipc.invoke(
        SESSION_USER_MENTIONS_MARK_READ_CHANNEL,
        sessionId,
        incarnationId,
        turnId,
      ),
    /** Home の Mentions 一覧から対象の会話と返信位置を開く。 */
    openUserMention: (request) =>
      ipc.invoke(SESSION_USER_MENTIONS_OPEN_CHANNEL, request),
    /** 未読メンション一覧の増減通知を購読する。 */
    subscribeUserMentionsChanged: (listener) =>
      subscribe<[UserMentionsChangedEvent | undefined]>(
        ipc,
        SESSION_USER_MENTIONS_CHANGED_EVENT,
        (event) => listener(event),
      ),
    /** Session ウィンドウへの返信移動要求を受け取り、保留中の遷移も回収する。 */
    subscribeOpenUserMention: (listener) => {
      let live = true;
      let receivedEvent = false;
      const unsubscribe = subscribe<[OpenUserMentionRequest]>(
        ipc,
        SESSION_USER_MENTIONS_NAVIGATE_EVENT,
        (request) => {
          receivedEvent = true;
          listener(request);
          void ipc
            .invoke(SESSION_USER_MENTIONS_ACK_NAVIGATION_CHANNEL, request)
            .catch(() => {});
        },
      );
      void ipc
        .invoke(SESSION_USER_MENTIONS_PENDING_NAVIGATION_CHANNEL)
        .then((request) => {
          if (live && !receivedEvent && request) {
            listener(request as OpenUserMentionRequest);
            void ipc
              .invoke(SESSION_USER_MENTIONS_ACK_NAVIGATION_CHANNEL, request)
              .catch(() => {});
          }
        })
        .catch(() => {
          // 遷移失敗は開く要求側で報告される。
        });
      return () => {
        live = false;
        unsubscribe();
      };
    },
  };
}
