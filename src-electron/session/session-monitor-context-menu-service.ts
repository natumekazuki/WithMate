import type { BrowserWindow, Menu, MenuItemConstructorOptions } from "electron";
import {
  getSessionIncarnationId,
  type SessionSummary,
} from "../../src-shared/session/session-state.js";

import type {
  SessionMonitorContextMenuRequest,
  SessionMonitorContextMenuResult,
} from "../../src-shared/window/withmate-window-types.js";
import { formatSessionMarkdownLink } from "../../src-shared/window/withmate-open-link.js";
import {
  COPY_SESSION_MARKDOWN_LINK_LABEL,
  sessionShareMenuHeading,
} from "./session-share-menu.js";

/** 実際のメニュー表示に使うネイティブ popup だけを必要とする部分インターフェース。 */
type SessionMonitorContextMenu = Pick<Menu, "popup">;

/** 現在の Window と保存タイトルの確認、閉じる操作、クリップボード、メニュー表示を担う依存。 */
export type SessionMonitorContextMenuServiceDeps = {
  /** Window の通常閉鎖か、Window のない待機中 Session の監視解除を要求する。 */
  closeMonitorSession(sessionId: string): Promise<boolean>;
  /** 選択された Session のピン留め状態を保存する。 */
  setSessionPinned(sessionId: string, isPinned: boolean): Promise<unknown>;
  /** 選択した Session の最新の保存タイトルを返す。取得できなければ null。 */
  readSessionTitle(sessionId: string): Promise<string | null>;
  /** 保存済みの世代が表示行と一致するときだけコピーする。 */
  readSessionMarkdownLink?(
    sessionId: string,
    incarnationId: string,
  ): Promise<string | null>;
  /** 選択された文字列をシステムのクリップボードへ書く。 */
  writeText(value: string): void;
  /** 操作に対応する項目からネイティブメニューを組み立てる。 */
  buildMenu(template: MenuItemConstructorOptions[]): SessionMonitorContextMenu;
};

const MENU_FAILED_MESSAGE = "Session Monitor menu could not be opened.";

/** 表示時とコピー時に共通で照合する、保存 Session の種別・識別情報。 */
type MonitorLinkSession = Pick<
  SessionSummary,
  "id" | "incarnationId" | "sessionKind"
>;

/** メニューの表示と選択時の再照会で、共有できる通常 Session の同じ個体だけを認める。 */
export function matchesMonitorMarkdownLink(
  session: MonitorLinkSession | null | undefined,
  sessionId: string,
  incarnationId: string | undefined,
): boolean {
  return (
    session?.sessionKind === "default" &&
    session.id === sessionId &&
    Boolean(incarnationId) &&
    getSessionIncarnationId(session) === incarnationId
  );
}

/** Session モニターの操作をメニューで受け付け、利用者が選んだ操作と実際の結果を対応付ける。 */
export class SessionMonitorContextMenuService {
  /** Window の照会・操作とネイティブメニューの生成を、それぞれ依存として取得する。 */
  constructor(private readonly deps: SessionMonitorContextMenuServiceDeps) {}

  /** 指定 Window の座標にメニューを開き、一つの操作結果または閉じただけの結果を返す。 */
  showContextMenu(
    window: BrowserWindow | null,
    request: SessionMonitorContextMenuRequest,
    isPinned: boolean,
    displayedSession?: MonitorLinkSession & Pick<SessionSummary, "taskTitle">,
  ): Promise<SessionMonitorContextMenuResult> {
    if (!window) {
      return Promise.resolve({
        status: "failed",
        message: MENU_FAILED_MESSAGE,
      });
    }

    return new Promise((resolve) => {
      let settled = false;
      let selectionStarted = false;
      /** 選択・dismiss・失敗が競合しても、先に確定した一件だけを呼び出し元へ返す。 */
      const settle = (result: SessionMonitorContextMenuResult) => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(result);
      };
      /** 他の操作が始まっていなければコピーを試み、読み込みや書き込みの失敗を結果へ反映する。 */
      const copyText = async (
        readText: () => string | Promise<string | null>,
        failureMessage: string,
      ) => {
        if (settled || selectionStarted) {
          return;
        }
        selectionStarted = true;
        try {
          const text = await readText();
          if (text === null) {
            settle({ status: "failed", message: failureMessage });
            return;
          }
          this.deps.writeText(text);
          settle({ status: "copied" });
        } catch {
          settle({ status: "failed", message: failureMessage });
        }
      };
      const template: MenuItemConstructorOptions[] = [
        {
          label: "Close",
          /** 閉じる操作を一件だけ開始し、実際に閉じなかった場合はキャンセルと同じ結果にする。 */
          click: () => {
            if (settled || selectionStarted) {
              return;
            }
            selectionStarted = true;
            void Promise.resolve()
              .then(() => this.deps.closeMonitorSession(request.sessionId))
              .then((closed) => {
                settle(
                  closed === false
                    ? { status: "dismissed" }
                    : { status: "closed" },
                );
              })
              .catch(() =>
                settle({ status: "failed", message: MENU_FAILED_MESSAGE }),
              );
          },
        },
        {
          label: isPinned ? "Unpin" : "Pin",
          /** 選択した Session のピン留めを切り替える。 */
          click: () => {
            if (settled || selectionStarted) return;
            selectionStarted = true;
            void this.deps
              .setSessionPinned(request.sessionId, !isPinned)
              .then(() => settle({ status: "pinned" }))
              .catch(() =>
                settle({ status: "failed", message: "Could not update pin." }),
              );
          },
        },
        { type: "separator" },
        {
          label: "Copy Session ID",
          /** 選択された Session の ID をそのままコピーする。 */
          click: () => {
            void copyText(
              () => request.sessionId,
              "Session ID could not be copied.",
            );
          },
        },
        {
          label: "Copy Session Title",
          /** 選択された Session のタイトルをクリック時に取得してコピーする。 */
          click: () => {
            void copyText(
              () => this.deps.readSessionTitle(request.sessionId),
              "Session title could not be copied.",
            );
          },
        },
      ];
      const { incarnationId, sessionId } = request;
      const readLink = this.deps.readSessionMarkdownLink;
      if (
        displayedSession &&
        incarnationId &&
        readLink &&
        matchesMonitorMarkdownLink(displayedSession, sessionId, incarnationId)
      ) {
        const title = displayedSession.taskTitle;
        const markdown = formatSessionMarkdownLink(
          title,
          "main",
          sessionId,
          incarnationId,
        );
        template.unshift(sessionShareMenuHeading("main", title, sessionId), {
          type: "separator",
        });
        template.push({
          label: COPY_SESSION_MARKDOWN_LINK_LABEL,
          /** メニューを出した行の世代にだけ対応するリンクをコピーする。 */
          click: () => {
            void copyText(
              async () =>
                (await readLink(sessionId, incarnationId)) === markdown
                  ? markdown
                  : null,
              "Session link could not be copied.",
            );
          },
        });
      }

      try {
        const menu = this.deps.buildMenu(template);
        menu.popup({
          window,
          x: request.point.x,
          y: request.point.y,
          /** 利用者が項目を選ばず閉じた場合だけ dismissed を返し、進行中の操作結果を上書きしない。 */
          callback: () => {
            if (!selectionStarted) {
              settle({ status: "dismissed" });
            }
          },
        });
      } catch {
        settle({ status: "failed", message: MENU_FAILED_MESSAGE });
      }
    });
  }
}
