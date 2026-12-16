import { contextBridge, ipcRenderer } from "electron";
import {
  WITHMATE_OPEN_LINK_CHANNEL,
  type WithMateOpenLinkResult,
} from "../../src-shared/window/withmate-open-link.js";

/** 専用preloadの異なる画面にも、保存対象を表示する機能だけを共通で公開する。 */
export function exposeMarkdownOpenLink(): void {
  contextBridge.exposeInMainWorld(
    "withmateOpenLink",
    (target: string): Promise<WithMateOpenLinkResult> =>
      ipcRenderer.invoke(WITHMATE_OPEN_LINK_CHANNEL, target),
  );
}
