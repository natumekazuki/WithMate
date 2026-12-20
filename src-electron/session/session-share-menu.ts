import type {
  BrowserWindow,
  IpcMainInvokeEvent,
  Menu,
  MenuItemConstructorOptions,
} from "electron";
import {
  coordinationShareMenuRequestSchema,
  scheduleShareMenuRequestSchema,
  sessionShareMenuRequestSchema,
  WITHMATE_SHOW_COORDINATION_SHARE_MENU_CHANNEL,
  WITHMATE_SHOW_SCHEDULE_SHARE_MENU_CHANNEL,
  WITHMATE_SHOW_SESSION_SHARE_MENU_CHANNEL,
  type SessionShareMenuResult,
  type SessionShareMenuTarget,
  type SessionWorkLocation,
} from "../../src-shared/window/session-share-menu.js";
import {
  formatWithMateMarkdownLink,
  type CoordinationOpenLinkTarget,
  type ScheduleOpenLinkTarget,
  type WithMateOpenLinkTarget,
} from "../../src-shared/window/withmate-open-link.js";
import type { SessionMonitorContextMenuResult } from "../../src-shared/window/withmate-window-types.js";
import { assertNotHtmlPreviewSender } from "../files/html-preview-isolation.js";
import type { IpcHandleRegistrar } from "../ipc/contracts.js";

const sessionLabels = {
  main: "Main",
  auxiliary: "Auxiliary",
  managed: "Managed Subagent",
} satisfies Record<SessionShareMenuTarget["sessionKind"], string>;

/** Session の個体を共有する項目は、どのネイティブメニューでも同じ名前にする。 */
export const COPY_SESSION_MARKDOWN_LINK_LABEL = "Copy Markdown Link";

/** ネイティブメニューの非操作項目で、同名の別種会話とも区別できる対象名を示す。 */
export function sessionShareMenuHeading(
  kind: SessionShareMenuTarget["sessionKind"],
  title: string,
  sessionId: string,
): MenuItemConstructorOptions {
  const label = (title || sessionId)
    .replace(/[\r\n]+/g, " ")
    .replace(/&/g, "&&");
  return { label: `${sessionLabels[kind]} · ${label}`, enabled: false };
}

/** メニュー表示とコピーを実行する前に、同じ文書と保存済み対象を照合する。 */
function registerSavedMarkdownShareMenu<
  T extends WithMateOpenLinkTarget,
  ActionResult = never,
>(
  ipc: IpcHandleRegistrar,
  channel: string,
  parse: (input: unknown) => { target: T; point: { x: number; y: number } },
  heading: (target: T, title: string) => MenuItemConstructorOptions,
  failureMessage: string,
  deps: ShareMenuDeps<T>,
  prepareAction?: (
    window: BrowserWindow,
    target: T,
  ) => Promise<{
    label: string;
    failureMessage: string;
    select: () => Promise<ActionResult | null>;
  } | null>,
): void {
  const failure = { status: "failed", message: failureMessage } as const;
  ipc.handle(channel, async (event, input) => {
    try {
      assertNotHtmlPreviewSender(event);
      const { target, point } = parse(input);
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
          throw new Error("The share menu requires the current app document.");
      };
      assertCurrent();
      const title = await deps.readTitle(window, target);
      assertCurrent();
      if (title === null) return failure;
      const action = await prepareAction?.(window, target);
      assertCurrent();
      return await new Promise<SessionMonitorContextMenuResult | ActionResult>(
        (resolve) => {
          let active = true;
          const items: MenuItemConstructorOptions[] = [
            heading(target, title),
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
          ];
          if (action)
            items.push({
              label: action.label,
              /** 選択後にも同じアプリ文書であることを確認してから結果を返す。 */
              click: async () => {
                if (!active) return;
                active = false;
                try {
                  assertCurrent();
                  const result = await action.select();
                  assertCurrent();
                  if (result !== null) return resolve(result);
                } catch {
                  // 選択中に対象または要求元が失われたら、同じ失敗として返す。
                }
                resolve({ status: "failed", message: action.failureMessage });
              },
            });
          const menu = deps.buildMenu(items);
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
        },
      );
    } catch {
      return failure;
    }
  });
}

/** 保存済み個体を共有するネイティブメニューの境界。 */
type ShareMenuDeps<T> = {
  /** 要求元のアプリ文書に対応する Window を返す。 */
  authorizeWindow(event: IpcMainInvokeEvent): BrowserWindow;
  /** 要求元に表示できる同じ保存個体のタイトルを返す。 */
  readTitle(window: BrowserWindow, target: T): Promise<string | null>;
  /** 項目から呼出元 Window に開くネイティブメニューを作る。 */
  buildMenu(template: MenuItemConstructorOptions[]): Pick<Menu, "popup">;
  /** 選ばれた Session を表す Markdown をシステムのクリップボードへ書く。 */
  writeText(text: string): void;
};

/** Session 名の共有操作を登録する。 */
export function registerSessionShareMenuHandler(
  ipc: IpcHandleRegistrar,
  deps: ShareMenuDeps<SessionShareMenuTarget> & {
    readWorkLocation?: (
      window: BrowserWindow,
      target: SessionShareMenuTarget,
    ) => Promise<SessionWorkLocation | null>;
  },
): void {
  registerSavedMarkdownShareMenu<
    SessionShareMenuTarget,
    Extract<SessionShareMenuResult, { status: "use-work-location" }>
  >(
    ipc,
    WITHMATE_SHOW_SESSION_SHARE_MENU_CHANNEL,
    sessionShareMenuRequestSchema.parse,
    (target, title) =>
      sessionShareMenuHeading(target.sessionKind, title, target.sessionId),
    "Session link could not be copied.",
    deps,
    async (window, target) => {
      if (
        target.sessionKind !== "main" ||
        !(await deps.readWorkLocation?.(window, target))
      )
        return null;
      return {
        label: "New Session With Work Location",
        failureMessage: "The Session work location could not be loaded.",
        /** メニュー表示後に更新された場合は、同じ個体の最新の登録を使う。 */
        select: async () => {
          const location = await deps.readWorkLocation?.(window, target);
          return location ? { status: "use-work-location", location } : null;
        },
      };
    },
  );
}

/** 保存済み相談の名前に紐づく共有操作を登録する。 */
export function registerCoordinationShareMenuHandler(
  ipc: IpcHandleRegistrar,
  deps: ShareMenuDeps<CoordinationOpenLinkTarget>,
): void {
  registerSavedMarkdownShareMenu(
    ipc,
    WITHMATE_SHOW_COORDINATION_SHARE_MENU_CHANNEL,
    coordinationShareMenuRequestSchema.parse,
    savedTitleHeading,
    "Consultation link could not be copied.",
    deps,
  );
}

/** 予約名・行の共有を、既存のネイティブメニューに接続する。 */
export function registerScheduleShareMenuHandler(
  ipc: IpcHandleRegistrar,
  deps: ShareMenuDeps<ScheduleOpenLinkTarget>,
): void {
  registerSavedMarkdownShareMenu(
    ipc,
    WITHMATE_SHOW_SCHEDULE_SHARE_MENU_CHANNEL,
    scheduleShareMenuRequestSchema.parse,
    savedTitleHeading,
    "Schedule link could not be copied.",
    deps,
  );
}

/** 保存名のアンパサンドは Windows のメニューのアクセスキーにしない。 */
function savedTitleHeading(
  _target: WithMateOpenLinkTarget,
  title: string,
): MenuItemConstructorOptions {
  return { label: title.replace(/&/g, "&&"), enabled: false };
}
