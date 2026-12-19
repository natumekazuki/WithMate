import type {
  BrowserWindow,
  IpcMainInvokeEvent,
  Menu,
  MenuItemConstructorOptions,
} from "electron";
import {
  sessionShareMenuRequestSchema,
  WITHMATE_SHOW_SESSION_SHARE_MENU_CHANNEL,
} from "../../src-shared/window/session-share-menu.js";
import {
  formatWithMateMarkdownLink,
  type SessionOpenLinkTarget,
} from "../../src-shared/window/withmate-open-link.js";
import type { SessionMonitorContextMenuResult } from "../../src-shared/window/withmate-window-types.js";
import { assertNotHtmlPreviewSender } from "../files/html-preview-isolation.js";
import type { IpcHandleRegistrar } from "../ipc/contracts.js";

const sessionLabels = {
  main: "Main",
  auxiliary: "Auxiliary",
  managed: "Managed Subagent",
} satisfies Record<SessionOpenLinkTarget["sessionKind"], string>;

/** Session の個体を共有する項目は、どのネイティブメニューでも同じ名前にする。 */
export const COPY_SESSION_MARKDOWN_LINK_LABEL = "Copy Markdown Link";
const failure = {
  status: "failed",
  message: "Session link could not be copied.",
} as const;

/** ネイティブメニューの非操作項目で、同名の別種会話とも区別できる対象名を示す。 */
export function sessionShareMenuHeading(
  kind: SessionOpenLinkTarget["sessionKind"],
  title: string,
  sessionId: string,
): MenuItemConstructorOptions {
  const label = (title || sessionId)
    .replace(/[\r\n]+/g, " ")
    .replace(/&/g, "&&");
  return { label: `${sessionLabels[kind]} · ${label}`, enabled: false };
}

/** メニュー表示とコピーを実行する前に、同じ文書と保存済み対象を照合する。 */
export function registerSessionShareMenuHandler(
  ipc: IpcHandleRegistrar,
  deps: {
    /** 要求元のアプリ文書に対応する Window を返す。 */
    authorizeWindow(event: IpcMainInvokeEvent): BrowserWindow;
    /** 要求元に表示できる同じ保存個体のタイトルを返す。 */
    readTitle(
      window: BrowserWindow,
      target: SessionOpenLinkTarget,
    ): Promise<string | null>;
    /** 項目から呼出元 Window に開くネイティブメニューを作る。 */
    buildMenu(template: MenuItemConstructorOptions[]): Pick<Menu, "popup">;
    /** 選ばれた Session を表す Markdown をシステムのクリップボードへ書く。 */
    writeText(text: string): void;
  },
): void {
  ipc.handle(WITHMATE_SHOW_SESSION_SHARE_MENU_CHANNEL, async (event, input) => {
    try {
      assertNotHtmlPreviewSender(event);
      const { target, point } = sessionShareMenuRequestSchema.parse(input);
      const frame = event.senderFrame;
      const url = frame?.url;
      const window = deps.authorizeWindow(event);
      /** 照会中に要求元が閉じた場合や別文書へ遷移した場合は処理を続けない。 */
      const assertCurrent = () => {
        if (
          !frame ||
          frame !== event.sender.mainFrame ||
          frame.url !== url ||
          deps.authorizeWindow(event) !== window
        )
          throw new Error(
            "The Session menu requires the current app document.",
          );
      };
      assertCurrent();
      const title = await deps.readTitle(window, target);
      assertCurrent();
      if (title === null) return failure;
      return await new Promise<SessionMonitorContextMenuResult>((resolve) => {
        let active = true;
        const menu = deps.buildMenu([
          sessionShareMenuHeading(target.sessionKind, title, target.sessionId),
          { type: "separator" },
          {
            label: COPY_SESSION_MARKDOWN_LINK_LABEL,
            /** 選んだ項目を別世代や、ヘッダーと異なる保存名のリンクに差し替えない。 */
            click: async () => {
              if (!active) return;
              active = false;
              try {
                const latest = await deps.readTitle(window, target);
                assertCurrent();
                if (latest !== title) return resolve(failure);
                deps.writeText(formatWithMateMarkdownLink(title, target));
                resolve({ status: "copied" });
              } catch {
                resolve(failure);
              }
            },
          },
        ]);
        menu.popup({
          window,
          ...point,
          /** 操作なしで閉じた場合はクリップボードに触れない。 */
          callback: () => {
            if (!active) return;
            active = false;
            resolve({ status: "dismissed" });
          },
        });
      });
    } catch {
      return failure;
    }
  });
}
