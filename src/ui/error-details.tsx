import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { CloseButton } from "./close-button.js";

/** アイコンボタンから状態や診断の詳細を開き、入口に沿ったポップオーバーに表示する。 */
export function ErrorDetailsButton({
  message,
  label,
  neutral = false,
  icon,
  getGroupBounds,
}: {
  message: string;
  label: string;
  neutral?: boolean;
  icon?: ReactNode;
  getGroupBounds?: (anchor: HTMLButtonElement) =>
    | {
        left: number;
        right: number;
        rowRight: number;
        rowTop: number;
        rowBottom: number;
      }
    | undefined;
}) {
  const id = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<CSSProperties>({
    visibility: "hidden",
  });
  /** 詳細を閉じ、閉じ方に応じて開閉ボタンへフォーカスを戻す。 */
  const close = (restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  };

  useLayoutEffect(() => {
    if (!open) return;
    /** 開閉ボタンの位置と空き領域から配置を調整し、ポータル先へテーマの値を引き継ぐ。 */
    const update = () => {
      const anchor = triggerRef.current!;
      const panel = panelRef.current!;
      const rect = anchor.getBoundingClientRect();
      const group = getGroupBounds?.(anchor);
      const leftEdge = Math.max(12, group?.left ?? 12);
      const rightEdge = Math.min(
        window.innerWidth - 12,
        group?.right ?? Infinity,
      );
      const sideLeft = (group?.rowRight ?? rightEdge) + 8;
      const sideWidth = Math.min(420, rightEdge - sideLeft);
      const beside = sideWidth >= 200;
      // 狭い会話列ではトリガーの上下ではなく、回復操作が並ぶ範囲全体の外へ出す。
      const top = beside ? rect.top : (group?.rowTop ?? rect.top);
      const bottom = beside ? rect.bottom : (group?.rowBottom ?? rect.bottom);
      const width = Math.min(420, rightEdge - leftEdge);
      const above = Math.max(0, top - 20);
      const below = Math.max(0, window.innerHeight - bottom - 20);
      const placeAbove =
        above >= Math.min(panel.scrollHeight, 320) || above >= below;
      const style = window.getComputedStyle(anchor);
      const sideBottom = Math.max(12, window.innerHeight - rect.bottom);
      const sideTop = Math.max(12, rect.top);
      setPosition({
        ...Object.fromEntries(
          ["--ink", "--muted", "--line", "--surface-strong", "--shadow"].map(
            (property) => [property, style.getPropertyValue(property)],
          ),
        ),
        ...(beside
          ? {
              width: sideWidth,
              left: sideLeft,
              ...(placeAbove ? { bottom: sideBottom } : { top: sideTop }),
              maxHeight: Math.min(
                320,
                window.innerHeight - (placeAbove ? sideBottom : sideTop) - 12,
              ),
            }
          : {
              width,
              left: Math.max(leftEdge, Math.min(rect.left, rightEdge - width)),
              ...(placeAbove
                ? { bottom: window.innerHeight - top + 8 }
                : { top: bottom + 8 }),
              maxHeight: Math.min(320, placeAbove ? above : below),
            }),
      });
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open, getGroupBounds]);

  useLayoutEffect(() => {
    if (open && position.visibility !== "hidden") panelRef.current?.focus();
  }, [open, position.visibility]);

  useEffect(() => {
    if (!open) return;
    /** ボタンと詳細の外で押した場合は、フォーカスを奪い返さず詳細を閉じる。 */
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (
        !panelRef.current?.contains(target) &&
        !triggerRef.current?.contains(target)
      )
        close(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  return (
    <>
      <button
        ref={triggerRef}
        className="error-details-trigger"
        data-neutral={neutral || undefined}
        type="button"
        aria-label={label}
        title={label}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-haspopup="dialog"
        onClick={() => (open ? close(true) : setOpen(true))}
      >
        {icon ?? (
          <svg
            viewBox="0 0 24 24"
            width="18"
            height="18"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            aria-hidden="true"
          >
            {neutral ? (
              <>
                <circle cx="12" cy="12" r="9" />
                <path d="M12 11v6m0-10v1" />
              </>
            ) : (
              <>
                <path d="M12 3 2 21h20L12 3Z" />
                <path d="M12 9v5m0 3v1" />
              </>
            )}
          </svg>
        )}
      </button>
      {open &&
        createPortal(
          <div
            id={id}
            ref={panelRef}
            className="error-details-popover"
            role="dialog"
            aria-label={label}
            tabIndex={-1}
            style={position}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                close(true);
              } else if (
                event.key === "Tab" &&
                (event.shiftKey || event.target !== event.currentTarget)
              ) {
                if (event.shiftKey) event.preventDefault();
                close(true);
              }
            }}
          >
            <CloseButton
              ariaLabel={neutral ? "Close Details" : "Close Error Details"}
              onClose={() => close(true)}
            />
            <p>{message}</p>
          </div>,
          document.body,
        )}
    </>
  );
}
