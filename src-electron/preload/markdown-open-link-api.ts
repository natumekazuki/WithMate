import { contextBridge, ipcRenderer } from "electron";
import {
  WITHMATE_OPEN_PATH_CHANNEL,
  WITHMATE_SHOW_MARKDOWN_LINK_CONTEXT_MENU_CHANNEL,
} from "../../src-shared/ipc/withmate-ipc-channels.js";
import type { OpenPathResult } from "../../src-shared/window/withmate-window-types.js";
import type {
  MarkdownLinkContextMenuRequest,
  MarkdownLinkContextMenuResult,
} from "../../src-shared/window/markdown-link-context-menu.js";
import {
  WITHMATE_OPEN_LINK_CHANNEL,
  type WithMateOpenLinkResult,
} from "../../src-shared/window/withmate-open-link.js";

/** 専用preloadの異なる画面にも、保存対象を表示する機能だけを共通で公開する。 */
export function exposeMarkdownOpenLink(
  openPathChannel = WITHMATE_OPEN_PATH_CHANNEL,
): void {
  contextBridge.exposeInMainWorld(
    "withmateOpenLink",
    (target: string): Promise<WithMateOpenLinkResult> =>
      ipcRenderer.invoke(WITHMATE_OPEN_LINK_CHANNEL, target),
  );
  contextBridge.exposeInMainWorld(
    "withmateMarkdownLinkContextMenu",
    (
      request: MarkdownLinkContextMenuRequest,
    ): Promise<MarkdownLinkContextMenuResult> =>
      ipcRenderer.invoke(
        WITHMATE_SHOW_MARKDOWN_LINK_CONTEXT_MENU_CHANNEL,
        request,
      ),
  );
  contextBridge.exposeInMainWorld(
    "withmateOpenMarkdownPath",
    (target: string): Promise<OpenPathResult> =>
      ipcRenderer.invoke(openPathChannel, target),
  );
}
