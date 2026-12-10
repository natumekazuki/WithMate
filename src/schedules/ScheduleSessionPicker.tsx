import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { CharacterAvatar } from "../ui/ui-utils.js";

/** Session 選択ピッカーで表示する1候補の識別情報と表示メタデータ。 */
export type ScheduleSessionPickerItem = {
  key: string;
  label: string;
  characterName: string;
  characterIconPath: string;
  tags: string[];
  searchText?: string;
};

/** 予約一覧フィルターおよび新規予約作成で共用する Session 選択 UI の引数。 */
export type ScheduleSessionPickerProps = {
  id?: string;
  className?: string;
  ariaLabel: string;
  items: readonly ScheduleSessionPickerItem[];
  value: string;
  allOptionLabel?: string;
  emptyLabel: string;
  disabled?: boolean;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  onOpen?: () => void;
  onChange: (key: string) => void;
};

/** ポップオーバーの描画位置と幅。 */
type PopoverRect = {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
};

/** Character アバター・種別・検索付きで Session を選べる共通ポップオーバー選択 UI。 */
export function ScheduleSessionPicker({
  id,
  className,
  ariaLabel,
  items,
  value,
  allOptionLabel,
  emptyLabel,
  disabled = false,
  triggerRef,
  onOpen,
  onChange,
}: ScheduleSessionPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [rect, setRect] = useState<PopoverRect | null>(null);
  const internalTriggerRef = useRef<HTMLButtonElement | null>(null);
  const buttonRef = triggerRef ?? internalTriggerRef;
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const composingRef = useRef(false);
  const listboxId = useId();

  const normalizedQuery = query.trim().toLocaleLowerCase();

  const allOptions = useMemo(() => {
    const base: Array<ScheduleSessionPickerItem & { isAll?: boolean }> = [];
    if (allOptionLabel) {
      base.push({
        key: "all",
        label: allOptionLabel,
        characterName: "",
        characterIconPath: "",
        tags: [],
        searchText: allOptionLabel,
        isAll: true,
      });
    }
    for (const item of items) {
      base.push(item);
    }
    return base;
  }, [allOptionLabel, items]);

  const filteredOptions = useMemo(() => {
    if (!normalizedQuery) return allOptions;
    return allOptions.filter((option) => {
      const haystack =
        `${option.label} ${option.characterName} ${option.tags.join(" ")} ${option.searchText ?? ""}`.toLocaleLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [allOptions, normalizedQuery]);

  const selectedOption = useMemo(
    () => allOptions.find((option) => option.key === value) ?? null,
    [allOptions, value],
  );

  /** ポップオーバーを閉じ、必要ならトリガーボタンへフォーカスを戻す。 */
  const closePopover = (restoreFocus: boolean) => {
    setOpen(false);
    setQuery("");
    if (restoreFocus) {
      buttonRef.current?.focus();
    }
  };

  /** 候補を選択してポップオーバーを閉じる。 */
  const selectKey = (key: string) => {
    onChange(key);
    closePopover(true);
  };

  /** トリガーボタンの位置に合わせてポップオーバー座標を計算する。 */
  const updatePosition = () => {
    const trigger = buttonRef.current;
    const view = trigger?.ownerDocument.defaultView;
    if (!trigger || !view) return;
    const bounds = trigger.getBoundingClientRect();
    const width = Math.min(Math.max(bounds.width, 280), view.innerWidth - 16);
    const left = Math.max(
      8,
      Math.min(bounds.left, view.innerWidth - width - 8),
    );
    const spaceBelow = view.innerHeight - bounds.bottom;
    const preferAbove = spaceBelow < 280 && bounds.top > spaceBelow;
    if (preferAbove) {
      setRect({
        left,
        width,
        bottom: Math.max(8, view.innerHeight - bounds.top + 6),
      });
    } else {
      setRect({
        left,
        width,
        top: bounds.bottom + 6,
      });
    }
  };

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const selectedIdx = filteredOptions.findIndex(
      (option) => option.key === value,
    );
    setActiveIndex(selectedIdx >= 0 ? selectedIdx : 0);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    searchRef.current?.focus();
    const doc = buttonRef.current?.ownerDocument ?? document;
    const view = doc.defaultView;
    /** 外側クリックでポップオーバーを閉じる。 */
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        !target ||
        buttonRef.current?.contains(target) ||
        popoverRef.current?.contains(target)
      ) {
        return;
      }
      closePopover(false);
    };
    /** リサイズやスクロール時にポップオーバー位置を追従する。 */
    const handleReposition = () => updatePosition();
    doc.addEventListener("pointerdown", handlePointerDown, true);
    view?.addEventListener("resize", handleReposition);
    view?.addEventListener("scroll", handleReposition, true);
    return () => {
      doc.removeEventListener("pointerdown", handlePointerDown, true);
      view?.removeEventListener("resize", handleReposition);
      view?.removeEventListener("scroll", handleReposition, true);
    };
  }, [open]);

  useEffect(() => {
    if (disabled && open) {
      setOpen(false);
    }
  }, [disabled, open]);

  useEffect(() => {
    setActiveIndex((prev) =>
      filteredOptions.length === 0
        ? 0
        : Math.min(prev, filteredOptions.length - 1),
    );
  }, [filteredOptions.length]);

  /** ポップオーバー内の矢印・Enter・Escape キー操作を処理する。 */
  const handlePopoverKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    const isComposing =
      composingRef.current ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229;
    if (isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closePopover(true);
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (filteredOptions.length > 0) {
        const nextIndex = (activeIndex + 1) % filteredOptions.length;
        setActiveIndex(nextIndex);
        if (event.target !== searchRef.current) {
          optionRefs.current[nextIndex]?.focus();
        }
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (filteredOptions.length > 0) {
        const nextIndex =
          (activeIndex - 1 + filteredOptions.length) % filteredOptions.length;
        setActiveIndex(nextIndex);
        if (event.target !== searchRef.current) {
          optionRefs.current[nextIndex]?.focus();
        }
      }
      return;
    }
    if (event.key === "Enter" && event.target === searchRef.current) {
      const active = filteredOptions[activeIndex];
      if (active) {
        event.preventDefault();
        selectKey(active.key);
      }
    }
  };

  const portalTarget =
    buttonRef.current?.closest<HTMLElement>(".home-page") ??
    buttonRef.current?.ownerDocument.querySelector<HTMLElement>(".home-page") ??
    buttonRef.current?.ownerDocument.body ??
    (typeof document !== "undefined" ? document.body : null);

  return (
    <>
      <button
        id={id}
        ref={buttonRef}
        type="button"
        className={`schedule-session-picker-trigger${className ? ` ${className}` : ""}`}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        disabled={disabled}
        onClick={() => {
          if (open) {
            closePopover(false);
          } else {
            onOpen?.();
            setOpen(true);
          }
        }}
      >
        <span className="schedule-session-picker-value">
          {selectedOption && !selectedOption.isAll ? (
            <CharacterAvatar
              character={{
                name: selectedOption.characterName || selectedOption.label,
                iconPath: selectedOption.characterIconPath,
              }}
              size="tiny"
              className="schedule-session-picker-avatar"
            />
          ) : null}
          <span
            className={`schedule-session-picker-label${selectedOption ? "" : " is-placeholder"}`}
          >
            {selectedOption ? selectedOption.label : emptyLabel}
          </span>
          {selectedOption && selectedOption.tags.length > 0 ? (
            <span className="schedule-session-picker-tag">
              {selectedOption.tags.join(" · ")}
            </span>
          ) : null}
        </span>
        <span className="schedule-session-picker-chevron" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="14" height="14">
            <path
              d="M4 6l4 4 4-4"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
      </button>

      {open && portalTarget
        ? createPortal(
            <div
              ref={popoverRef}
              className="schedule-session-picker-popover"
              style={
                rect
                  ? {
                      left: `${rect.left}px`,
                      width: `${rect.width}px`,
                      ...(rect.top !== undefined
                        ? { top: `${rect.top}px` }
                        : {}),
                      ...(rect.bottom !== undefined
                        ? { bottom: `${rect.bottom}px` }
                        : {}),
                    }
                  : undefined
              }
              onKeyDown={handlePopoverKeyDown}
            >
              <div className="schedule-session-picker-search">
                <input
                  ref={searchRef}
                  type="search"
                  aria-label="Filter Sessions"
                  value={query}
                  onCompositionStart={() => {
                    composingRef.current = true;
                  }}
                  onCompositionEnd={() => {
                    composingRef.current = false;
                  }}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setActiveIndex(0);
                  }}
                />
              </div>
              <div
                id={listboxId}
                className="schedule-session-picker-list"
                role="listbox"
                aria-label={ariaLabel}
              >
                {filteredOptions.map((option, index) => {
                  const selected = option.key === value;
                  const active = index === activeIndex;
                  return (
                    <button
                      key={option.key}
                      ref={(node) => {
                        optionRefs.current[index] = node;
                      }}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={`schedule-session-picker-option${active ? " is-active" : ""}${selected ? " is-selected" : ""}`}
                      onFocus={() => setActiveIndex(index)}
                      onMouseEnter={() => setActiveIndex(index)}
                      onClick={() => selectKey(option.key)}
                    >
                      <span
                        className="schedule-session-picker-check"
                        aria-hidden="true"
                      >
                        {selected ? "✓" : ""}
                      </span>
                      {!option.isAll ? (
                        <CharacterAvatar
                          character={{
                            name: option.characterName || option.label,
                            iconPath: option.characterIconPath,
                          }}
                          size="tiny"
                          className="schedule-session-picker-avatar"
                        />
                      ) : null}
                      <span className="schedule-session-picker-option-label">
                        {option.label}
                      </span>
                      {option.tags.length > 0 ? (
                        <span className="schedule-session-picker-tag">
                          {option.tags.join(" · ")}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>,
            portalTarget,
          )
        : null}
    </>
  );
}
