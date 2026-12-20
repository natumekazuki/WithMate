import type { KeyboardEventHandler, MouseEventHandler } from "react";
import type { SessionMonitorContextMenuPoint } from "../../src-shared/window/withmate-window-types.js";
import type {
  SessionShareMenuTarget,
  SessionWorkLocation,
} from "../../src-shared/window/session-share-menu.js";
import { getWithMateApi } from "../app/renderer-withmate-api.js";
import { showOpenPathFeedback } from "../file-explorer/open-path-result.js";

/** 対象を変えず、指定された名前に紐付くメニューだけを開く。 */
export type OpenSessionShareMenu = (
  target: SessionShareMenuTarget,
  point: SessionMonitorContextMenuPoint,
  onUseWorkLocation?: (location: SessionWorkLocation) => void,
) => void;

/** 会話の選択や既読を操作せず、ネイティブメニューの失敗だけを表示する。 */
export const openSessionShareMenu: OpenSessionShareMenu = (
  target,
  point,
  onUseWorkLocation,
) => {
  void getWithMateApi()
    ?.showSessionShareMenu?.({ target, point })
    .then((result) => {
      if (result.status === "failed") showOpenPathFeedback(result.message);
      if (result.status === "use-work-location")
        onUseWorkLocation?.(result.location);
    })
    .catch(() => showOpenPathFeedback("Session link could not be copied."));
};

/** 名前を変えずに付与できる、マウスとキーボードの操作。 */
type SessionContextMenuTrigger = {
  onContextMenu: MouseEventHandler<HTMLElement>;
  onKeyDown: KeyboardEventHandler<HTMLElement>;
};

/** 名前や行自身のイベントだけを受け取り、右クリックとキーボードで同じ対象を開く。 */
export function sessionContextMenuTrigger(
  open: (point: SessionMonitorContextMenuPoint) => void,
): SessionContextMenuTrigger {
  return {
    /** 既定のブラウザーメニューを抑止し、指した対象の位置で開く。 */
    onContextMenu(event) {
      if (event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      open({
        x: Math.max(0, Math.round(event.clientX)),
        y: Math.max(0, Math.round(event.clientY)),
      });
    },
    /** フォーカスがある操作要素を起点にし、他の行や入力へ伝播させない。 */
    onKeyDown(event) {
      if (
        event.defaultPrevented ||
        event.nativeEvent.isComposing ||
        (event.key !== "ContextMenu" &&
          !(event.key === "F10" && event.shiftKey))
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      const rect = event.currentTarget.getBoundingClientRect();
      open({
        x: Math.max(0, Math.round(rect.left)),
        y: Math.max(0, Math.round(rect.bottom)),
      });
    },
  };
}
