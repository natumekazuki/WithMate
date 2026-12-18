import { useEffect, useState } from "react";

const HIDDEN_MODAL_ANCESTOR_SELECTOR =
  '[hidden], [inert], [aria-hidden="true"]';
const ACTIVE_WINDOW_MODAL_SELECTOR =
  '[role="dialog"][aria-modal="true"], dialog[open]:not([aria-modal="false"])';

/** 操作を遮る可視モーダル（LaunchDialogShell・差分モーダル・画像ライトボックス・確認 dialog 等）が開いているかを判定する。 */
export function hasActiveWindowModal(
  doc: Document | null | undefined,
): boolean {
  if (!doc) return false;
  for (const modal of doc.querySelectorAll<HTMLElement>(
    ACTIVE_WINDOW_MODAL_SELECTOR,
  )) {
    if (!modal.closest(HIDDEN_MODAL_ANCESTOR_SELECTOR)) {
      return true;
    }
  }
  return false;
}

/** ウィンドウ内のモーダル開閉を DOM 境界で監視し、状態が変わったときだけ通知する。 */
export function observeWindowModalState(
  doc: Document | null | undefined,
  onChange: (active: boolean) => void,
): () => void {
  const root = doc?.body ?? doc?.documentElement;
  const win = doc?.defaultView;
  if (!doc || !root || !win || typeof win.MutationObserver !== "function") {
    return () => {};
  }
  let active = hasActiveWindowModal(doc);
  const observer = new win.MutationObserver(() => {
    const next = hasActiveWindowModal(doc);
    if (next === active) return;
    active = next;
    onChange(next);
  });
  observer.observe(root, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [
      "open",
      "aria-modal",
      "role",
      "hidden",
      "inert",
      "aria-hidden",
    ],
  });
  return () => observer.disconnect();
}

/** 現在のウィンドウに操作を遮るモーダルが開いているかをリアクティブに購読する。 */
export function useHasActiveWindowModal(): boolean {
  const [active, setActive] = useState(() =>
    typeof document === "undefined" ? false : hasActiveWindowModal(document),
  );
  useEffect(() => {
    if (typeof document === "undefined") return;
    setActive(hasActiveWindowModal(document));
    return observeWindowModalState(document, setActive);
  }, []);
  return active;
}
