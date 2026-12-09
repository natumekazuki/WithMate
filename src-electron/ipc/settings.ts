import { isChatLayoutPreferenceUpdate } from "../../src-shared/settings/chat-layout-preference.js";

import {
  WITHMATE_GET_APP_DATABASE_DIAGNOSTICS_CHANNEL,
  WITHMATE_GET_APP_VERSION_CHANNEL,
  WITHMATE_GET_APP_SETTINGS_CHANNEL,
  WITHMATE_MAINTAIN_SESSION_STORAGE_CHANNEL,
  WITHMATE_RESET_APP_DATABASE_CHANNEL,
  WITHMATE_UPDATE_APP_SETTINGS_CHANNEL,
  WITHMATE_UPDATE_CHAT_LAYOUT_PREFERENCE_CHANNEL,
} from "../../src-shared/ipc/withmate-ipc-channels.js";
import { type ResetAppDatabaseRequest } from "../../src-shared/window/withmate-window-types.js";
import type { SessionStorageMaintenanceRequest } from "../../src-shared/session/session-storage-maintenance.js";

import type {
  IpcHandleRegistrar,
  MainIpcEventWindowDeps,
  MainIpcHomeWindowDeps,
  MainIpcSettingsDeps,
  MainIpcSettingsWindowDeps,
} from "./contracts.js";
import { assertSettingsWindowSender } from "./shared.js";

/** ウィンドウ解決の共通依存を除いた、設定とストレージ保守のサービス側の依存。 */
export type MainIpcSettingsServiceDeps = Omit<
  MainIpcSettingsDeps,
  | keyof MainIpcEventWindowDeps
  | keyof MainIpcHomeWindowDeps
  | keyof MainIpcSettingsWindowDeps
>;

/** 設定サービスと送信元ウィンドウの判定に使う共通依存を束ねる。 */
export function createSettingsIpcDeps(
  services: MainIpcSettingsServiceDeps,
  context: MainIpcEventWindowDeps &
    MainIpcHomeWindowDeps &
    MainIpcSettingsWindowDeps,
): MainIpcSettingsDeps {
  return { ...context, ...services };
}

/** アプリ設定と保守処理の IPC を登録する。バージョン取得、Session Folder 整理と DB リセットは Settings ウィンドウに限る。 */
export function registerSettingsHandlers(
  ipcMain: IpcHandleRegistrar,
  deps: MainIpcSettingsDeps,
): void {
  ipcMain.handle(WITHMATE_GET_APP_VERSION_CHANNEL, (event) => {
    assertSettingsWindowSender(event, deps);
    return deps.getAppVersion();
  });
  ipcMain.handle(
    WITHMATE_MAINTAIN_SESSION_STORAGE_CHANNEL,
    (event, request: Partial<SessionStorageMaintenanceRequest> | null) => {
      assertSettingsWindowSender(event, deps);
      if (request?.action === "delete-orphaned-folders") {
        return deps.maintainSessionStorage({ action: request.action });
      }
      if (
        (request?.action !== "clean" && request?.action !== "delete") ||
        typeof request.cutoffDate !== "string"
      ) {
        throw new TypeError("Invalid Session storage maintenance request.");
      }
      return deps.maintainSessionStorage({
        action: request.action,
        cutoffDate: request.cutoffDate,
      });
    },
  );
  ipcMain.handle(WITHMATE_GET_APP_SETTINGS_CHANNEL, () =>
    deps.getAppSettings(),
  );
  ipcMain.handle(WITHMATE_UPDATE_APP_SETTINGS_CHANNEL, (_event, settings) =>
    deps.updateAppSettings(settings),
  );
  ipcMain.handle(
    WITHMATE_UPDATE_CHAT_LAYOUT_PREFERENCE_CHANNEL,
    (_event, update) => {
      if (!isChatLayoutPreferenceUpdate(update)) {
        throw new TypeError("Invalid chat layout preference update.");
      }
      return deps.updateChatLayoutPreference(update);
    },
  );
  ipcMain.handle(WITHMATE_GET_APP_DATABASE_DIAGNOSTICS_CHANNEL, () =>
    deps.getAppDatabaseDiagnostics(),
  );
  ipcMain.handle(
    WITHMATE_RESET_APP_DATABASE_CHANNEL,
    (event, request: ResetAppDatabaseRequest | null | undefined) => {
      assertSettingsWindowSender(event, deps);
      return deps.resetAppDatabase(request);
    },
  );
}
