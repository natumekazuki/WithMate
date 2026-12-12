import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import {
  localPrWindowTargetSchema,
  type LocalPrWindowTarget,
} from "../../src-shared/local-pr/local-pr-contract.js";
import {
  HOME_LOCAL_PR_CHANGED,
  HOME_LOCAL_PR_LIST,
  HOME_LOCAL_PR_OPEN,
  HOME_LOCAL_PR_ROWS,
  homeLocalPrRowsInput,
  type HomeLocalPrChange,
  type HomeLocalPrRowsInput,
  type LocalPrOverviewItem,
  type LocalPrOverviewGroup,
} from "../../src-shared/local-pr/local-pr-overview.js";
import type { IpcHandleRegistrar } from "./contracts.js";

/** Home の PR 件数と共通 PR 画面への接続に必要な Main の境界。 */
type HomeLocalPrDeps = {
  /** 現在の Home Window を取得する。 */
  homeWindow(): BrowserWindow | null;
  /** 状態別件数と対象への入口を取得する。 */
  list(): Promise<LocalPrOverviewGroup[]>;
  /** 選択したリポジトリと状態に含まれる行だけを返す。 */
  listRows(
    input: HomeLocalPrRowsInput,
    assertCurrent: () => void,
  ): Promise<LocalPrOverviewItem[]>;
  /** 元の Session を選ばず、共通 PR Window を開く。 */
  open(target?: LocalPrWindowTarget): Promise<void>;
};

/** Home のメインフレームだけに集計と画面起動を公開する。 */
export function registerHomeLocalPrHandlers(
  ipc: IpcHandleRegistrar,
  deps: HomeLocalPrDeps,
): void {
  /** 現在の Home のメインフレームに限って要求を受け付ける。 */
  function requireHome(event: IpcMainInvokeEvent) {
    const home = deps.homeWindow();
    if (
      !home ||
      home.isDestroyed() ||
      home.webContents !== event.sender ||
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame
    )
      throw new Error(
        "Home Pull Requests IPC is only available from the Home main frame.",
      );
  }
  ipc.handle(HOME_LOCAL_PR_LIST, (event) => {
    requireHome(event);
    return deps.list();
  });
  ipc.handle(HOME_LOCAL_PR_ROWS, async (event, raw) => {
    requireHome(event);
    const result = await deps.listRows(homeLocalPrRowsInput.parse(raw), () =>
      requireHome(event),
    );
    requireHome(event);
    return result;
  });
  ipc.handle(HOME_LOCAL_PR_OPEN, (event, raw) => {
    requireHome(event);
    // 対象の指定を省略した場合は、共通画面の一覧と作成操作に到達する。
    return deps.open(
      raw === undefined ? undefined : localPrWindowTargetSchema.parse(raw),
    );
  });
}

/** Home に保存状態の再取得を伝える。画面が閉じても保存結果は変えない。 */
export function notifyHomeLocalPrChanged(
  window: BrowserWindow | null,
  change?: HomeLocalPrChange,
): void {
  if (!window || window.isDestroyed()) return;
  try {
    window.webContents.send(HOME_LOCAL_PR_CHANGED, change);
  } catch {
    // 再表示時は最新ページを取得する。
  }
}
