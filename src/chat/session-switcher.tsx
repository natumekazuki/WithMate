import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";
import {
  sessionContextMenuTrigger,
  type OpenSessionShareMenu,
} from "../ui/session-context-menu-trigger.js";
import type { SessionShareMenuTarget } from "../../src-shared/window/session-share-menu.js";
import type { RelatedSessionRole } from "../../src-shared/session/session-role.js";
import { SessionRoleIcon } from "../ui/session-role-icon.js";

/** 切り替え候補の識別子と、表示・検索・処理中や未読の状態に使う情報。 */
export type SessionSwitcherOption = {
  sessionRole?: RelatedSessionRole;
  id: string;
  label: string;
  selectedLabel?: string;
  icon?: ReactNode;
  preview?: string;
  searchText?: string;
  isProcessing?: boolean;
  hasUnreadResult?: boolean;
  trailing?: ReactNode;
  status?: string;
  shareTarget?: SessionShareMenuTarget;
};

/** 現在の候補と、一覧からの選択または前後への移動を呼び出し側と接続する。 */
export type SessionSwitcherProps = {
  ariaLabel: string;
  options: readonly SessionSwitcherOption[];
  selectedId: string;
  onSelect: (id: string) => void;
  onMove: (direction: -1 | 1) => void;
  searchable?: boolean;
  className?: string;
  currentAction?: ReactNode;
  emptyLabel?: string;
  iconTrigger?: ReactNode;
  listFeedback?: ReactNode;
  onListOpen?: () => void;
  onOptionContextMenu?: OpenSessionShareMenu;
};

/** 会話切替と呼出元への復帰で同じ矢印コントロールを使う。 */
export function SessionSwitcherArrowButton({
  ref,
  direction,
  label,
  title,
  disabled,
  onClick,
}: {
  ref?: Ref<HTMLButtonElement>;
  direction: -1 | 1;
  label: string;
  title?: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      ref={ref}
      type="button"
      className="session-switcher-button"
      aria-label={label}
      title={title}
      disabled={disabled}
      onClick={onClick}
    >
      {direction === -1 ? "‹" : "›"}
    </button>
  );
}

/** 描画済みの候補のうち、一覧内の指定位置にあるボタンへフォーカスを移す。 */
function focusOption(list: HTMLElement | null, index: number) {
  list?.querySelectorAll<HTMLButtonElement>('[role="option"]')[index]?.focus();
}

/** アイコンがある候補に限り、処理中なら装飾用のリングを重ねる。 */
function SwitcherVisuals({
  icon,
  isProcessing,
}: Pick<SessionSwitcherOption, "icon" | "isProcessing">) {
  if (!icon) return null;
  return (
    <span className="session-switcher-icon" aria-hidden="true">
      {icon}
      {isProcessing ? (
        <span className="session-switcher-processing-ring" />
      ) : null}
    </span>
  );
}

/** 処理中と未読の状態を読み上げ用にまとめ、どちらもなければ説明を省く。 */
function switcherStatus(
  option: SessionSwitcherOption | undefined,
): string | undefined {
  if (option?.status) return option.status;
  if (option?.isProcessing)
    return option.hasUnreadResult ? "Processing; Unread Result" : "Processing";
  return option?.hasUnreadResult ? "Unread Result" : undefined;
}

/** コンテキストペインと Auxiliary ペインが共有する、矢印と開閉ボタンを備えた小型の切り替え UI。 */
export function SessionSwitcher({
  ariaLabel,
  options,
  selectedId,
  onSelect,
  onMove,
  searchable = false,
  className = "",
  currentAction,
  emptyLabel,
  iconTrigger,
  listFeedback,
  onListOpen,
  onOptionContextMenu,
}: SessionSwitcherProps) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const listId = useId();
  const exactSelection = options.find((option) => option.id === selectedId);
  const selectedOption = exactSelection ?? options[0];
  /** 一覧の候補で対象を決める。表示だけの先頭候補を選択済みの個体として扱わない。 */
  const menuForOption = (option: SessionSwitcherOption | undefined) => {
    const target = option?.shareTarget;
    return target && onOptionContextMenu
      ? sessionContextMenuTrigger((point) => onOptionContextMenu(target, point))
      : undefined;
  };
  const selectedMenu = menuForOption(exactSelection);
  const normalizedQuery = searchQuery.trim().toLocaleLowerCase();
  const filteredOptions = normalizedQuery
    ? options.filter((option) =>
        (option.searchText ?? `${option.label}\n${option.preview ?? ""}`)
          .toLocaleLowerCase()
          .includes(normalizedQuery),
      )
    : options;
  const canMove = options.length > 1;
  const canOpen = Boolean(iconTrigger) || options.length > 0;

  const close = useCallback((restoreFocus = true) => {
    setIsOpen(false);
    setSearchQuery("");
    if (restoreFocus) {
      requestAnimationFrame(() => triggerRef.current?.focus());
    }
  }, []);

  useEffect(() => {
    if (!canOpen && isOpen) {
      setIsOpen(false);
      setSearchQuery("");
    }
  }, [canOpen, isOpen]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    if (!searchable) {
      requestAnimationFrame(() => {
        if (listRef.current?.querySelector('[role="option"]'))
          focusOption(listRef.current, 0);
        else listRef.current?.focus();
      });
    }
    /** 一覧とトリガーの外を操作したときは、移動先のフォーカスを奪わず閉じる。 */
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      const list = listRef.current;
      if (list?.contains(target) || triggerRef.current?.contains(target))
        return;
      // 一覧が開いた詳細ダイアログは、portal でも一覧内の操作として扱う。
      const details = list?.querySelectorAll<HTMLButtonElement>(
        '[aria-haspopup="dialog"][aria-expanded="true"][aria-controls]',
      );
      if (
        details &&
        Array.from(details).some((entry) =>
          document
            .getElementById(entry.getAttribute("aria-controls")!)
            ?.contains(target),
        )
      )
        return;
      close(false);
    };
    /** IME 変換中の Escape は奪わず、通常の Escape で一覧を閉じる。 */
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) {
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        close();
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [close, isOpen, searchable]);

  /** 表示中の候補間を上下に循環し、Enter でフォーカス中の候補を選ぶ。 */
  const handleListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) {
      return;
    }
    const optionElements = [
      ...(listRef.current?.querySelectorAll<HTMLButtonElement>(
        '[role="option"]',
      ) ?? []),
    ];
    const currentIndex = optionElements.indexOf(
      document.activeElement as HTMLButtonElement,
    );
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (optionElements.length === 0) return;
      event.preventDefault();
      const direction = event.key === "ArrowDown" ? 1 : -1;
      focusOption(
        listRef.current,
        (currentIndex + direction + optionElements.length) %
          optionElements.length,
      );
      return;
    }
    if (event.key === "Enter" && currentIndex >= 0) {
      event.preventDefault();
      optionElements[currentIndex]?.click();
    }
  };

  const currentLabel =
    exactSelection?.selectedLabel ?? selectedOption?.label ?? emptyLabel ?? "";
  const currentLabelText = currentLabel.trim();
  const currentPreviewText = selectedOption?.preview?.trim() ?? "";
  const currentAccessibleLabel =
    currentLabelText || currentPreviewText || ariaLabel;
  const currentButton = (
    <button
      ref={triggerRef}
      type="button"
      className="session-switcher-current"
      disabled={!canOpen}
      aria-haspopup="listbox"
      aria-expanded={canOpen && isOpen}
      aria-controls={canOpen ? listId : undefined}
      aria-label={
        currentLabelText || currentPreviewText
          ? undefined
          : currentAccessibleLabel
      }
      aria-description={switcherStatus(selectedOption)}
      onContextMenu={selectedMenu?.onContextMenu}
      aria-keyshortcuts={selectedMenu ? "Shift+F10" : undefined}
      onClick={() => {
        if (canOpen) {
          if (!isOpen) onListOpen?.();
          setIsOpen((current) => !current);
        }
      }}
      onKeyDown={(event) => {
        selectedMenu?.onKeyDown(event);
        if (event.defaultPrevented) return;
        if (event.nativeEvent.isComposing) {
          return;
        }
        if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
          event.preventDefault();
          onMove(event.key === "ArrowLeft" ? -1 : 1);
        }
      }}
    >
      <SwitcherVisuals
        icon={selectedOption?.icon}
        isProcessing={selectedOption?.isProcessing}
      />
      <span
        className={`session-switcher-label${selectedOption?.hasUnreadResult && currentLabelText ? " has-unread-result" : ""}`}
      >
        <SessionRoleIcon role={selectedOption?.sessionRole} inline />
        {currentLabel}
      </span>
      {selectedOption?.preview ? (
        <span
          className={`session-switcher-preview${selectedOption.hasUnreadResult && !currentLabelText ? " has-unread-result" : ""}`}
        >
          {selectedOption.preview}
        </span>
      ) : null}
    </button>
  );
  return (
    <div
      className={`session-switcher${className ? ` ${className}` : ""}`}
      aria-label={iconTrigger ? undefined : ariaLabel}
      onKeyDown={(event) => {
        if (!isOpen || event.key !== "Escape" || event.nativeEvent.isComposing)
          return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
    >
      {iconTrigger ? (
        <button
          ref={triggerRef}
          type="button"
          className="session-switcher-button"
          aria-label={ariaLabel}
          title={ariaLabel}
          aria-expanded={isOpen}
          aria-controls={isOpen ? listId : undefined}
          onClick={() => {
            if (isOpen) close();
            else {
              onListOpen?.();
              setIsOpen(true);
            }
          }}
        >
          {iconTrigger}
        </button>
      ) : (
        <>
          <SessionSwitcherArrowButton
            direction={-1}
            onClick={() => onMove(-1)}
            disabled={!canMove}
            label="Previous"
          />
          {currentAction ? (
            <div className="session-switcher-current-group">
              {currentButton}
              <div className="session-switcher-current-action">
                {currentAction}
              </div>
            </div>
          ) : (
            currentButton
          )}
          <SessionSwitcherArrowButton
            direction={1}
            onClick={() => onMove(1)}
            disabled={!canMove}
            label="Next"
          />
        </>
      )}
      {canOpen && isOpen ? (
        <div
          ref={listRef}
          id={listId}
          className="session-switcher-popover"
          role="listbox"
          tabIndex={-1}
          aria-label={`${ariaLabel} list`}
          onKeyDown={handleListKeyDown}
        >
          {searchable ? (
            <input
              autoFocus
              type="search"
              className="session-switcher-search"
              value={searchQuery}
              onInput={(event) => setSearchQuery(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) {
                  return;
                }
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  event.stopPropagation();
                  focusOption(listRef.current, 0);
                }
              }}
              aria-label="Search list"
            />
          ) : null}
          {listFeedback}
          <div className="session-switcher-options">
            {filteredOptions.length > 0
              ? filteredOptions.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    role="option"
                    aria-selected={option.id === selectedId}
                    className="session-switcher-option"
                    aria-label={
                      option.label.trim() || option.preview?.trim()
                        ? undefined
                        : ariaLabel
                    }
                    aria-description={switcherStatus(option)}
                    title={option.isProcessing ? "Processing" : undefined}
                    {...menuForOption(option)}
                    onClick={() => {
                      onSelect(option.id);
                      close(!iconTrigger);
                    }}
                  >
                    <SwitcherVisuals
                      icon={option.icon}
                      isProcessing={option.isProcessing}
                    />
                    <span className="session-switcher-option-copy">
                      <span
                        className={`session-switcher-option-label${option.hasUnreadResult && option.label.trim() ? " has-unread-result" : ""}`}
                      >
                        <SessionRoleIcon role={option.sessionRole} inline />
                        {option.label}
                      </span>
                      {option.preview ? (
                        <span
                          className={`session-switcher-option-preview${option.hasUnreadResult && !option.label.trim() ? " has-unread-result" : ""}`}
                        >
                          {option.preview}
                        </span>
                      ) : null}
                    </span>
                    {option.trailing}
                  </button>
                ))
              : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
