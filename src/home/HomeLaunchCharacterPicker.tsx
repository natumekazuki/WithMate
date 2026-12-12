import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";

import type { CharacterCatalogEntry } from "../../src-shared/character/character-catalog.js";
import { LaunchDialogError } from "../launch/launch-dialog-shell.js";
import { isImeKeyboardEvent } from "../ui/ime.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import { CharacterAvatar } from "../ui/ui-utils.js";
import { renderHomeSearchIcon } from "./home-icons.js";
import type { HomeCharacterLoadStatus } from "./home-launch-state.js";

/** Character 選択ポップオーバーに表示する Random または個別 Character の候補。 */
type CharacterPickerItem =
  | { kind: "random"; key: "random" }
  | { kind: "character"; key: string; character: CharacterCatalogEntry };

/** ポップオーバーの描画位置・幅・高さとグリッド列数。 */
type PopoverLayoutState = {
  positioned: boolean;
  style: CSSProperties;
  columns: number;
};

/** Home の New Session で使う Character 選択 UI の引数。 */
export type HomeLaunchCharacterPickerProps = {
  dialogOpen: boolean;
  characterOptions: CharacterCatalogEntry[];
  selectedCharacterId: string | null;
  randomCharacterSelected: boolean;
  loadStatus: HomeCharacterLoadStatus;
  loadError?: string;
  disabled?: boolean;
  onSelectCharacter: (characterId: string) => void;
  onSelectRandomCharacter: () => void;
  onRetryLoad?: () => void;
};

/** ポップオーバー幅に応じたグリッド列数を返す。 */
function resolvePickerColumns(width: number): number {
  if (width >= 820) {
    return 3;
  }
  if (width >= 520) {
    return 2;
  }
  return 1;
}

/** Random 選択を示す装飾用のダイスアイコン。 */
function renderRandomDiceIcon() {
  return (
    <span className="home-launch-character-dice" aria-hidden="true">
      <svg viewBox="0 0 20 20" width="16" height="16" focusable="false">
        <rect
          x="3"
          y="3"
          width="14"
          height="14"
          rx="3"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
        />
        <circle cx="7" cy="7" r="1.2" fill="currentColor" />
        <circle cx="13" cy="7" r="1.2" fill="currentColor" />
        <circle cx="10" cy="10" r="1.2" fill="currentColor" />
        <circle cx="7" cy="13" r="1.2" fill="currentColor" />
        <circle cx="13" cy="13" r="1.2" fill="currentColor" />
      </svg>
    </span>
  );
}

/** トリガー右端に置く装飾用の開閉アイコン。 */
function renderDisclosureChevron(open: boolean) {
  return (
    <span
      className={`home-launch-character-chevron${open ? " is-open" : ""}`}
      aria-hidden="true"
    >
      <svg viewBox="0 0 16 16" width="14" height="14" focusable="false">
        <path
          d="M4 6l4 4 4-4"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}

/** 検索欄の入力を消去する装飾用の閉じるアイコン。 */
function renderClearSearchIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      width="14"
      height="14"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** 全幅1行のトリガーから検索付きグリッドポップオーバーで Character または Random を選ぶ。 */
export function HomeLaunchCharacterPicker({
  dialogOpen,
  characterOptions,
  selectedCharacterId,
  randomCharacterSelected,
  loadStatus,
  loadError,
  disabled = false,
  onSelectCharacter,
  onSelectRandomCharacter,
  onRetryLoad,
}: HomeLaunchCharacterPickerProps) {
  const id = useId();
  const labelId = `${id}-label`;
  const valueId = `${id}-value`;
  const listboxId = `${id}-listbox`;
  const fieldRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const initialSelectedIndexRef = useRef(0);
  const composingRef = useRef(false);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [popoverLayout, setPopoverLayout] = useState<PopoverLayoutState>({
    positioned: false,
    style: { visibility: "hidden" },
    columns: 3,
  });

  const canOpenPicker =
    dialogOpen &&
    !disabled &&
    loadStatus === "loaded" &&
    characterOptions.length > 0;
  const isOpen = open && canOpenPicker;

  const selectedCharacter = useMemo(
    () =>
      randomCharacterSelected
        ? null
        : (characterOptions.find(
            (character) => character.id === selectedCharacterId,
          ) ?? null),
    [characterOptions, randomCharacterSelected, selectedCharacterId],
  );

  const allItems = useMemo<CharacterPickerItem[]>(
    () => [
      { kind: "random", key: "random" },
      ...characterOptions.map((character) => ({
        kind: "character" as const,
        key: character.id,
        character,
      })),
    ],
    [characterOptions],
  );

  const normalizedQuery = query.trim().toLocaleLowerCase();
  const filteredItems = useMemo(() => {
    if (!normalizedQuery) {
      return allItems;
    }
    return allItems.filter((item) => {
      if (item.kind === "random") {
        return "random".includes(normalizedQuery);
      }
      const haystack =
        `${item.character.name} ${item.character.description} ${item.character.id}`.toLocaleLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }, [allItems, normalizedQuery]);

  /** ポップオーバーを閉じ、検索語をリセットして必要ならトリガーへフォーカスを戻す。 */
  const closePopover = (restoreFocus: boolean) => {
    setOpen(false);
    setQuery("");
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  };

  /** 選んだ項目を確定し、ポップオーバーを閉じてトリガーへフォーカスを戻す。 */
  const commitItem = (item: CharacterPickerItem) => {
    if (item.kind === "random") {
      onSelectRandomCharacter();
    } else {
      onSelectCharacter(item.character.id);
    }
    closePopover(true);
  };

  /** 指定した候補をアクティブにしてフォーカスし、見える位置までスクロールする。 */
  const focusOptionAt = (index: number) => {
    if (index < 0 || index >= filteredItems.length) {
      return;
    }
    setActiveIndex(index);
    const option = optionRefs.current[index];
    option?.focus();
    option?.scrollIntoView?.({ block: "nearest" });
  };

  /** トリガーの位置と可視領域から、上方向優先で検索欄の位置がぶれない配置を計算する。 */
  const updatePosition = () => {
    const trigger = triggerRef.current;
    const view = trigger?.ownerDocument.defaultView;
    if (!trigger || !view) {
      return;
    }
    const rect = trigger.getBoundingClientRect();
    const viewport = view.visualViewport;
    const viewportLeft = viewport?.offsetLeft ?? 0;
    const viewportTop = viewport?.offsetTop ?? 0;
    const viewportWidth = viewport?.width ?? view.innerWidth;
    const viewportHeight = viewport?.height ?? view.innerHeight;
    const margin = 8;
    const gap = 6;
    const maxWidth = Math.max(240, viewportWidth - margin * 2);
    const width =
      rect.width > 0 ? Math.min(rect.width, maxWidth) : Math.min(960, maxWidth);
    const left = Math.max(
      viewportLeft + margin,
      Math.min(rect.left, viewportLeft + viewportWidth - margin - width),
    );
    const spaceBelow = Math.max(
      0,
      viewportTop + viewportHeight - margin - rect.bottom - gap,
    );
    const spaceAbove = Math.max(0, rect.top - (viewportTop + margin) - gap);
    const placeAbove = spaceAbove >= 320 || spaceAbove >= spaceBelow;
    const availableHeight = placeAbove ? spaceAbove : spaceBelow;
    const height = Math.min(530, Math.max(160, availableHeight));
    const columns = resolvePickerColumns(width);

    setPopoverLayout({
      positioned: true,
      columns,
      style: {
        left: `${left}px`,
        width: `${width}px`,
        height: `${height}px`,
        maxHeight: `${height}px`,
        ...(placeAbove
          ? {
              bottom: `${Math.max(margin, view.innerHeight - rect.top + gap)}px`,
            }
          : { top: `${rect.bottom + gap}px` }),
      },
    });
  };

  useEffect(() => {
    if (!canOpenPicker && open) {
      setOpen(false);
      setQuery("");
    }
  }, [canOpenPicker, open]);

  useLayoutEffect(() => {
    if (!isOpen) {
      setPopoverLayout((current) =>
        current.positioned
          ? {
              ...current,
              positioned: false,
              style: { visibility: "hidden" },
            }
          : current,
      );
      return;
    }
    const selectedIndex = allItems.findIndex((item) =>
      item.kind === "random"
        ? randomCharacterSelected
        : !randomCharacterSelected && item.character.id === selectedCharacterId,
    );
    const initialIndex = selectedIndex >= 0 ? selectedIndex : 0;
    initialSelectedIndexRef.current = initialIndex;
    setActiveIndex(initialIndex);
    updatePosition();
  }, [isOpen]);

  useLayoutEffect(() => {
    if (!isOpen || !popoverLayout.positioned) {
      return;
    }
    // 高さと列数が DOM に反映された開き始めの1回だけ、選択中候補を一覧内へ収める。
    optionRefs.current[initialSelectedIndexRef.current]?.scrollIntoView?.({
      block: "nearest",
    });
    searchRef.current?.focus();
  }, [isOpen, popoverLayout.positioned]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const doc = triggerRef.current?.ownerDocument ?? document;
    const view = doc.defaultView;
    /** ポップオーバーとトリガーの外側を押したらフォーカスを奪わず閉じる。 */
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        !target ||
        triggerRef.current?.contains(target) ||
        popoverRef.current?.contains(target)
      ) {
        return;
      }
      closePopover(false);
    };
    /** ウィンドウのリサイズや外側コンテナのスクロールに合わせて位置を更新する。 */
    const handleReposition = (event: Event) => {
      const nodeCtor = view?.Node;
      if (
        event.type === "scroll" &&
        nodeCtor &&
        event.target instanceof nodeCtor &&
        popoverRef.current?.contains(event.target)
      ) {
        return;
      }
      updatePosition();
    };
    doc.addEventListener("pointerdown", handlePointerDown, true);
    view?.addEventListener("resize", handleReposition);
    view?.addEventListener("scroll", handleReposition, true);
    view?.visualViewport?.addEventListener("resize", handleReposition);
    view?.visualViewport?.addEventListener("scroll", handleReposition);
    return () => {
      doc.removeEventListener("pointerdown", handlePointerDown, true);
      view?.removeEventListener("resize", handleReposition);
      view?.removeEventListener("scroll", handleReposition, true);
      view?.visualViewport?.removeEventListener("resize", handleReposition);
      view?.visualViewport?.removeEventListener("scroll", handleReposition);
    };
  }, [isOpen]);

  useEffect(() => {
    setActiveIndex((current) => {
      if (filteredItems.length === 0) {
        return -1;
      }
      if (current < 0 || current >= filteredItems.length) {
        return 0;
      }
      return current;
    });
  }, [filteredItems.length]);

  /** ポップオーバー内の共通キー操作と、検索欄・グリッドそれぞれの移動を処理する。 */
  const handlePopoverKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (composingRef.current || isImeKeyboardEvent(event.nativeEvent)) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closePopover(true);
      return;
    }
    if (event.key === "Tab") {
      // ポータル外へのフォーカス離脱を防ぎ、トリガーを起点にモーダル内の Tab 順へ戻す。
      triggerRef.current?.focus();
      closePopover(false);
      return;
    }
    if (filteredItems.length === 0) {
      return;
    }

    const inSearchInput = event.target === searchRef.current;
    if (inSearchInput) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        const targetIndex =
          activeIndex >= 0 && activeIndex < filteredItems.length
            ? activeIndex
            : 0;
        focusOptionAt(targetIndex);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        focusOptionAt(filteredItems.length - 1);
        return;
      }
      if (event.key === "Enter") {
        const target = filteredItems[activeIndex];
        if (target) {
          event.preventDefault();
          event.stopPropagation();
          commitItem(target);
        }
      }
      return;
    }

    const focusedOptionIndex = optionRefs.current.findIndex(
      (node) => node === event.target,
    );
    if (focusedOptionIndex < 0) {
      return;
    }

    const columns = popoverLayout.columns;
    const count = filteredItems.length;
    if (event.key === "ArrowRight") {
      event.preventDefault();
      focusOptionAt((focusedOptionIndex + 1) % count);
      return;
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      focusOptionAt((focusedOptionIndex - 1 + count) % count);
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      const row = Math.floor(focusedOptionIndex / columns);
      const col = focusedOptionIndex % columns;
      const lastRow = Math.floor((count - 1) / columns);
      const nextIndex =
        row < lastRow
          ? Math.min(focusedOptionIndex + columns, count - 1)
          : col < count
            ? col
            : 0;
      focusOptionAt(nextIndex);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (focusedOptionIndex < columns) {
        searchRef.current?.focus();
        return;
      }
      focusOptionAt(focusedOptionIndex - columns);
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      focusOptionAt(0);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      focusOptionAt(count - 1);
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      const target = filteredItems[focusedOptionIndex];
      if (target) {
        event.preventDefault();
        event.stopPropagation();
        commitItem(target);
      }
    }
  };

  const activeOptionId =
    activeIndex >= 0 && activeIndex < filteredItems.length
      ? `${id}-option-${activeIndex}`
      : undefined;

  const portalTarget =
    triggerRef.current?.closest<HTMLElement>(".home-page") ??
    triggerRef.current?.ownerDocument.querySelector<HTMLElement>(
      ".home-page",
    ) ??
    triggerRef.current?.ownerDocument.body ??
    (typeof document !== "undefined" ? document.body : null);

  return (
    <section className="launch-section minimal home-launch-character-section">
      <div className="launch-field" ref={fieldRef} tabIndex={-1}>
        <span className="launch-field-label" id={labelId}>
          Character
        </span>
        {loadStatus === "loading" ? (
          <div className="home-launch-character-slot home-launch-character-neutral">
            <LoadingIndicator label="Loading characters" inline />
          </div>
        ) : loadStatus === "error" ? (
          <div className="home-launch-character-slot launch-provider-error">
            <LaunchDialogError
              label="Character Load Error Details"
              message={loadError || "Could not load characters."}
              announcement="Could not load characters."
            />
            {onRetryLoad ? (
              <button
                className="drawer-toggle compact secondary"
                type="button"
                onClick={() => {
                  fieldRef.current?.focus();
                  onRetryLoad();
                }}
              >
                Retry
              </button>
            ) : null}
          </div>
        ) : characterOptions.length === 0 ? (
          <div className="home-launch-character-slot home-launch-character-neutral">
            <span
              className="character-avatar tiny home-launch-character-avatar"
              aria-hidden="true"
            >
              W
            </span>
            <span className="home-launch-character-value-text">WithMate</span>
          </div>
        ) : (
          <>
            <button
              id="launch-character-trigger"
              ref={triggerRef}
              className={`home-launch-character-slot home-launch-character-trigger${isOpen ? " is-open" : ""}`}
              type="button"
              disabled={disabled}
              aria-labelledby={`${labelId} ${valueId}`}
              aria-haspopup="listbox"
              aria-expanded={isOpen}
              aria-controls={isOpen ? listboxId : undefined}
              onClick={() => {
                if (isOpen) {
                  closePopover(false);
                } else {
                  setOpen(true);
                }
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  if (!isOpen) {
                    setOpen(true);
                  }
                }
              }}
            >
              <span className="home-launch-character-trigger-main">
                {selectedCharacter ? (
                  <>
                    <CharacterAvatar
                      character={{
                        name: selectedCharacter.name,
                        iconPath: selectedCharacter.iconFilePath,
                      }}
                      size="tiny"
                      className="home-launch-character-avatar"
                    />
                    <span
                      id={valueId}
                      className="home-launch-character-value-text"
                    >
                      {selectedCharacter.name}
                    </span>
                  </>
                ) : (
                  <>
                    {renderRandomDiceIcon()}
                    <span
                      id={valueId}
                      className="home-launch-character-value-text"
                    >
                      Random
                    </span>
                  </>
                )}
              </span>
              {renderDisclosureChevron(isOpen)}
            </button>
            {isOpen && portalTarget
              ? createPortal(
                  <div
                    ref={popoverRef}
                    className="home-launch-character-popover"
                    style={popoverLayout.style}
                    onKeyDown={handlePopoverKeyDown}
                  >
                    <div className="home-launch-character-search-row">
                      <span
                        className="home-launch-character-search-icon"
                        aria-hidden="true"
                      >
                        {renderHomeSearchIcon()}
                      </span>
                      <input
                        ref={searchRef}
                        type="search"
                        role="combobox"
                        className="home-launch-character-search-input"
                        aria-label="Search Characters"
                        aria-expanded="true"
                        aria-autocomplete="list"
                        aria-controls={listboxId}
                        aria-activedescendant={activeOptionId}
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
                          if (listRef.current) {
                            listRef.current.scrollTop = 0;
                          }
                        }}
                      />
                      {query ? (
                        <button
                          type="button"
                          className="home-launch-character-search-clear"
                          aria-label="Clear Character Search"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => {
                            setQuery("");
                            setActiveIndex(0);
                            if (listRef.current) {
                              listRef.current.scrollTop = 0;
                            }
                            searchRef.current?.focus();
                          }}
                        >
                          {renderClearSearchIcon()}
                        </button>
                      ) : null}
                    </div>
                    <div
                      id={listboxId}
                      ref={listRef}
                      className="home-launch-character-popover-list"
                      role="listbox"
                      aria-label="Character"
                      style={
                        {
                          "--character-picker-columns": popoverLayout.columns,
                        } as CSSProperties
                      }
                    >
                      {filteredItems.map((item, index) => {
                        const selected =
                          item.kind === "random"
                            ? randomCharacterSelected
                            : !randomCharacterSelected &&
                              item.character.id === selectedCharacterId;
                        const active = index === activeIndex;
                        return (
                          <button
                            key={item.key}
                            id={`${id}-option-${index}`}
                            ref={(node) => {
                              optionRefs.current[index] = node;
                            }}
                            type="button"
                            role="option"
                            aria-selected={selected}
                            tabIndex={-1}
                            className={`home-launch-character-option${active ? " is-active" : ""}${selected ? " is-selected" : ""}`}
                            onMouseDown={(event) => event.preventDefault()}
                            onMouseEnter={() => setActiveIndex(index)}
                            onFocus={() => setActiveIndex(index)}
                            onClick={() => commitItem(item)}
                          >
                            <span
                              className="home-launch-character-option-check"
                              aria-hidden="true"
                            >
                              {selected ? "✓" : ""}
                            </span>
                            {item.kind === "random" ? (
                              <>
                                {renderRandomDiceIcon()}
                                <span className="home-launch-character-option-copy">
                                  <strong>Random</strong>
                                </span>
                              </>
                            ) : (
                              <>
                                <CharacterAvatar
                                  character={{
                                    name: item.character.name,
                                    iconPath: item.character.iconFilePath,
                                  }}
                                  size="tiny"
                                  className="home-launch-character-avatar"
                                />
                                <span className="home-launch-character-option-copy">
                                  <strong>{item.character.name}</strong>
                                  {item.character.description ? (
                                    <span>{item.character.description}</span>
                                  ) : null}
                                </span>
                              </>
                            )}
                          </button>
                        );
                      })}
                    </div>
                    <span className="visually-hidden" role="status">
                      {filteredItems.length === 0
                        ? "0 characters"
                        : `${filteredItems.length} characters`}
                    </span>
                  </div>,
                  portalTarget,
                )
              : null}
          </>
        )}
      </div>
    </section>
  );
}
