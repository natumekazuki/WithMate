import {
  useRef,
  type KeyboardEventHandler,
  type MouseEventHandler,
  type PointerEventHandler,
} from "react";

/** 右ペインの区切りボタンが操作対象として参照する ID。 */
export const SESSION_RIGHT_PANE_ID = "session-right-pane";
/** ファイルペインの区切りボタンが操作対象として参照する ID。 */
export const SESSION_LEFT_PANE_ID = "session-left-pane";
/** ヘッダーの開閉を行う区切りとドックを関連付ける ID。 */
export const SESSION_HEADER_DOCK_ID = "session-header-dock";
/** 下部ドックの開閉を行う区切りとドックを関連付ける ID。 */
export const SESSION_ACTION_DOCK_ID = "session-action-dock";

/** 画面の各辺で使う区切りに、開閉・サイズ変更とアクセシビリティ情報を接続する。 */
export type ChatDockSplitterProps = {
  edge: "top" | "right" | "bottom" | "left";
  className?: string;
  isActive?: boolean;
  isPanelExpanded?: boolean;
  canCollapse?: boolean;
  onActivate?: () => void;
  onPointerDown?: PointerEventHandler<HTMLButtonElement>;
  onPointerEnd?: PointerEventHandler<HTMLButtonElement>;
  onDrag?: (
    event: React.PointerEvent<HTMLButtonElement>,
    delta: { x: number; y: number },
  ) => void;
  onKeyDown?: KeyboardEventHandler<HTMLButtonElement>;
  onTogglePanel?: MouseEventHandler<HTMLButtonElement>;
  ariaLabel?: string;
  ariaControls?: string;
  ariaOrientation?: "horizontal" | "vertical";
  ariaValueNow?: number;
  title?: string;
};

/** 操作がなければ静的な区切りを描き、操作可能ならドックの開閉とドラッグを分けて扱う。 */
export function ChatDockSplitter({
  edge,
  className = "",
  isActive = false,
  isPanelExpanded = true,
  canCollapse = true,
  onActivate,
  onPointerDown,
  onPointerEnd,
  onDrag,
  onKeyDown,
  onTogglePanel,
  ariaLabel,
  ariaControls,
  ariaOrientation,
  ariaValueNow,
  title,
}: ChatDockSplitterProps) {
  const pointerStartRef = useRef<{
    x: number;
    y: number;
    pointerId: number;
  } | null>(null);
  const draggedRef = useRef(false);
  const effectiveTogglePanel =
    isPanelExpanded && !canCollapse ? undefined : onTogglePanel;
  if (!onPointerDown && !onDrag && !onTogglePanel && !onActivate) {
    return (
      <div
        className={`session-dock-splitter edge-${edge} is-static${className ? ` ${className}` : ""}`}
        aria-hidden="true"
      />
    );
  }

  const panelLabel =
    edge === "top"
      ? "Header"
      : edge === "bottom"
        ? "Action Dock"
        : edge === "left"
          ? "Left pane"
          : "Right pane";
  const resolvedAriaLabel =
    ariaLabel ??
    (effectiveTogglePanel
      ? isPanelExpanded
        ? `Collapse ${panelLabel}`
        : `Expand ${panelLabel}`
      : `Resize ${panelLabel}`);
  const resolvedTitle =
    title ??
    (effectiveTogglePanel
      ? isPanelExpanded
        ? onPointerDown
          ? `Click to collapse ${panelLabel}; drag to resize`
          : `Click to collapse ${panelLabel}`
        : `Click to expand ${panelLabel}`
      : `Drag to resize ${panelLabel}`);
  const controlledId =
    edge === "top"
      ? SESSION_HEADER_DOCK_ID
      : edge === "bottom"
        ? SESSION_ACTION_DOCK_ID
        : edge === "left"
          ? SESSION_LEFT_PANE_ID
          : SESSION_RIGHT_PANE_ID;
  const chevronDirection =
    edge === "top"
      ? isPanelExpanded
        ? "up"
        : "down"
      : edge === "bottom"
        ? isPanelExpanded
          ? "down"
          : "up"
        : edge === "left"
          ? isPanelExpanded
            ? "left"
            : "right"
          : isPanelExpanded
            ? "right"
            : "left";
  /** 主ボタンの位置を記録し、スクロールさせず区切りにフォーカスして操作を始める。 */
  const handlePointerDown: PointerEventHandler<HTMLButtonElement> = (event) => {
    if (event.button !== 0) {
      return;
    }
    pointerStartRef.current = {
      x: event.clientX,
      y: event.clientY,
      pointerId: event.pointerId,
    };
    draggedRef.current = false;
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture?.(event.pointerId);
    onActivate?.();
    onPointerDown?.(event);
  };
  /** 同じポインターが閾値を超えてから、開始位置からの差分をドラッグ操作に渡す。 */
  const handlePointerMove: PointerEventHandler<HTMLButtonElement> = (event) => {
    const start = pointerStartRef.current;
    if (!start || start.pointerId !== event.pointerId) {
      return;
    }
    const distance = Math.max(
      Math.abs(event.clientX - start.x),
      Math.abs(event.clientY - start.y),
    );
    if (distance > 4) {
      draggedRef.current = true;
    }
    if (draggedRef.current)
      onDrag?.(event, {
        x: event.clientX - start.x,
        y: event.clientY - start.y,
      });
  };
  /** サイズ変更を伴う操作だけに終了を通知し、続くクリックと区別する。 */
  const handlePointerEnd: PointerEventHandler<HTMLButtonElement> = (event) => {
    if (pointerStartRef.current?.pointerId !== event.pointerId) return;
    pointerStartRef.current = null;
    if (draggedRef.current) onPointerEnd?.(event);
  };
  /** 取消やキャプチャ喪失で追跡を解除し、既にドラッグを始めていれば終了を通知する。 */
  const handlePointerCancel: PointerEventHandler<HTMLButtonElement> = (
    event,
  ) => {
    if (pointerStartRef.current?.pointerId !== event.pointerId) return;
    const didDrag = draggedRef.current;
    pointerStartRef.current = null;
    draggedRef.current = false;
    if (didDrag) onPointerEnd?.(event);
  };
  /** 操作対象として有効にし、ドラッグ直後ではなく開閉可能な場合だけ切り替える。 */
  const handleClick: MouseEventHandler<HTMLButtonElement> = (event) => {
    onActivate?.();
    if (draggedRef.current) {
      draggedRef.current = false;
      return;
    }
    effectiveTogglePanel?.(event);
  };

  return (
    <button
      className={`session-dock-splitter edge-${edge}${className ? ` ${className}` : ""}${!onPointerDown ? " is-toggle-only" : ""}${isActive ? " is-active" : ""}${
        isPanelExpanded ? "" : " is-collapsed"
      }`}
      type="button"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={handlePointerCancel}
      onLostPointerCapture={handlePointerCancel}
      onClick={handleClick}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.defaultPrevented) onActivate?.();
      }}
      aria-label={resolvedAriaLabel}
      role={ariaValueNow === undefined ? undefined : "separator"}
      aria-orientation={ariaOrientation}
      aria-valuenow={ariaValueNow}
      aria-valuemin={ariaValueNow === undefined ? undefined : 0}
      aria-valuemax={ariaValueNow === undefined ? undefined : 100}
      aria-controls={
        ariaControls ?? (effectiveTogglePanel ? controlledId : undefined)
      }
      aria-expanded={effectiveTogglePanel ? isPanelExpanded : undefined}
      title={resolvedTitle}
    >
      {effectiveTogglePanel ? (
        <span
          className={`session-dock-splitter-chevron direction-${chevronDirection}`}
          aria-hidden="true"
        >
          <svg viewBox="0 0 12 12" focusable="false">
            <path d="M4 2.5 8 6 4 9.5" />
          </svg>
        </span>
      ) : null}
    </button>
  );
}
