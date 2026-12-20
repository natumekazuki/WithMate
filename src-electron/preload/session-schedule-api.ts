import type { SessionScheduleChangeEvent } from "../../src-shared/session/session-schedule.js";
import { WITHMATE_SHOW_SCHEDULE_SHARE_MENU_CHANNEL } from "../../src-shared/window/session-share-menu.js";
import {
  SESSION_COMMAND_ACCEPTANCES_CHANGED,
  SESSION_COMMAND_ACCEPTANCES_READ,
  type SessionCommandChatApi,
} from "../../src-shared/session/session-command-chat.js";
import {
  SESSION_SCHEDULE_ACK_HOME_NAVIGATION_CHANNEL,
  SESSION_SCHEDULE_ACK_RUN_NAVIGATION_CHANNEL,
  SESSION_SCHEDULE_CHANGED_EVENT,
  SESSION_SCHEDULE_EXECUTE_CHANNEL,
  SESSION_SCHEDULE_COMMAND_CHANNEL,
  SESSION_SCHEDULE_LIST_TARGETS_CHANNEL,
  SESSION_SCHEDULE_NAVIGATE_HOME_EVENT,
  SESSION_SCHEDULE_NAVIGATE_RUN_CONVERSATION_EVENT,
  SESSION_SCHEDULE_OPEN_HOME_CHANNEL,
  SESSION_SCHEDULE_OPEN_RUN_CONVERSATION_CHANNEL,
  SESSION_SCHEDULE_PENDING_HOME_NAVIGATION_CHANNEL,
  SESSION_SCHEDULE_PENDING_RUN_NAVIGATION_CHANNEL,
  SESSION_SCHEDULE_RESOLVE_TARGETS_CHANNEL,
  type HomeSchedulesNavigation,
  type OpenScheduleRunConversationRequest,
  type SessionScheduleWindowApi,
} from "../../src-shared/session/session-schedule-window-contract.js";
import { subscribe, type IpcRendererLike } from "./ipc.js";

/** 予約管理の実行、対象解決、変更購読、および Home / Session 間の画面遷移を接続する。 */
export function createSessionScheduleApi(
  ipc: IpcRendererLike,
  platform = process.platform,
): SessionScheduleWindowApi & SessionCommandChatApi {
  return {
    sessionCommandShell: platform === "win32" ? "cmd.exe" : "/bin/sh",
    /** 会話の表示範囲にある受付の位置だけを読む。 */
    readSessionCommandAcceptances: (request) =>
      ipc.invoke(SESSION_COMMAND_ACCEPTANCES_READ, request),
    /** 開いている会話への受付通知を購読する。 */
    onSessionCommandAcceptancesChanged: (listener) =>
      subscribe<[string]>(ipc, SESSION_COMMAND_ACCEPTANCES_CHANGED, listener),
    /** 実行管理を、予約と同じ Home 専用の IPC へ渡す。 */
    executeScheduledCommand: (request) =>
      ipc.invoke(SESSION_SCHEDULE_COMMAND_CHANNEL, request),
    /** 操作名と入力を Main の trusted IPC へ渡し、共有契約の応答を受け取る。 */
    executeSessionSchedule: (operation, request) =>
      ipc.invoke(SESSION_SCHEDULE_EXECUTE_CHANNEL, operation, request),
    /** 閉じた Session を含む通常の Main / Auxiliary 選択候補を取得する。 */
    listSessionScheduleTargets: () =>
      ipc.invoke(SESSION_SCHEDULE_LIST_TARGETS_CHANNEL),
    /** 予約が指す対象や登録元を現在の表示メタデータへ一括解決する。 */
    resolveSessionScheduleTargets: (targets) =>
      ipc.invoke(SESSION_SCHEDULE_RESOLVE_TARGETS_CHANNEL, targets),
    /** 予約定義・試行状態の変化通知を購読する。 */
    subscribeSessionSchedulesChanged: (listener) =>
      subscribe<[SessionScheduleChangeEvent | undefined]>(
        ipc,
        SESSION_SCHEDULE_CHANGED_EVENT,
        (event) => listener(event),
      ),
    /** Home の Schedules 画面を開く。対象個体を渡すと世代込みで絞り込む。 */
    openHomeSchedules: (request) =>
      ipc.invoke(SESSION_SCHEDULE_OPEN_HOME_CHANNEL, request ?? {}),
    /** 表示中の名前ではなく、操作した予約の保存個体を Main に渡す。 */
    showScheduleShareMenu: (request) =>
      ipc.invoke(WITHMATE_SHOW_SCHEDULE_SHARE_MENU_CHANNEL, request),
    /** Home への Schedules 画面遷移を受け取り、先着イベントがなければ保留要求も回収する。 */
    subscribeOpenHomeSchedules: (listener) => {
      let live = true;
      let receivedEvent = false;
      const unsubscribe = subscribe<[HomeSchedulesNavigation]>(
        ipc,
        SESSION_SCHEDULE_NAVIGATE_HOME_EVENT,
        (request) => {
          receivedEvent = true;
          listener(request);
          void ipc
            .invoke(SESSION_SCHEDULE_ACK_HOME_NAVIGATION_CHANNEL, request)
            .catch(() => {});
        },
      );
      void ipc
        .invoke(SESSION_SCHEDULE_PENDING_HOME_NAVIGATION_CHANNEL)
        .then((request) => {
          if (live && !receivedEvent && request) {
            listener(request as HomeSchedulesNavigation);
            void ipc
              .invoke(SESSION_SCHEDULE_ACK_HOME_NAVIGATION_CHANNEL, request)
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
    /** 履歴から対応する Session ウィンドウと Turn を開く。 */
    openScheduleRunConversation: (request) =>
      ipc.invoke(SESSION_SCHEDULE_OPEN_RUN_CONVERSATION_CHANNEL, request),
    /** Session ウィンドウへの Turn 移動要求を受け取り、保留中の遷移も回収する。 */
    subscribeOpenScheduleRunConversation: (listener) => {
      let live = true;
      let receivedEvent = false;
      const unsubscribe = subscribe<[OpenScheduleRunConversationRequest]>(
        ipc,
        SESSION_SCHEDULE_NAVIGATE_RUN_CONVERSATION_EVENT,
        (request) => {
          receivedEvent = true;
          listener(request);
          void ipc
            .invoke(SESSION_SCHEDULE_ACK_RUN_NAVIGATION_CHANNEL, request)
            .catch(() => {});
        },
      );
      void ipc
        .invoke(SESSION_SCHEDULE_PENDING_RUN_NAVIGATION_CHANNEL)
        .then((request) => {
          if (live && !receivedEvent && request) {
            listener(request as OpenScheduleRunConversationRequest);
            void ipc
              .invoke(SESSION_SCHEDULE_ACK_RUN_NAVIGATION_CHANNEL, request)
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
