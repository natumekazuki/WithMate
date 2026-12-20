import { useId, useLayoutEffect, useRef, useState } from "react";
import type { HomeLaunchDraft } from "./home-launch-state.js";

/** 引き継いだパスは最初から見せ、追加・編集のための一覧だけを展開する。 */
export function HomeLaunchAdditionalDirectories({
  directories,
  readOnly,
  onAdd,
  onBrowse,
  onEdit,
}: {
  directories: HomeLaunchDraft["additionalDirectories"];
  readOnly: boolean;
  onAdd?: () => void;
  onBrowse?: () => Promise<void>;
  onEdit?: (id: number, value: string | null) => void;
}) {
  const labelId = useId();
  const listId = useId();
  const [expanded, setExpanded] = useState(directories.length > 0);
  const listRef = useRef<HTMLDivElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const lastInputRef = useRef<HTMLInputElement>(null);
  const focusAddedRef = useRef(false);
  const revealAddedRef = useRef(false);
  const previousLengthRef = useRef(directories.length);
  const count = directories.filter(({ path }) => path.trim()).length;
  const isExpanded = expanded && directories.length > 0;

  useLayoutEffect(() => {
    if (directories.length > previousLengthRef.current) {
      revealAddedRef.current = true;
      setExpanded(true);
    }
    previousLengthRef.current = directories.length;
    const list = listRef.current;
    if (!isExpanded || !list || !revealAddedRef.current) return;
    revealAddedRef.current = false;
    // 追加直後は一覧内だけを移動し、起動欄全体の位置は変えない。
    list.scrollTop = list.scrollHeight;
    if (focusAddedRef.current)
      lastInputRef.current?.focus({ preventScroll: true });
    focusAddedRef.current = false;
  }, [directories.length, isExpanded]);

  return (
    <section className="launch-section launch-field" aria-labelledby={labelId}>
      <div className="launch-field-heading launch-field-heading-has-actions">
        <button
          className="home-launch-directory-toggle launch-field-label"
          id={labelId}
          type="button"
          aria-expanded={isExpanded}
          aria-controls={listId}
          disabled={directories.length === 0}
          onClick={() => setExpanded((current) => !current)}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <path
              d="m6 4 4 4-4 4"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          Additional Directories <span aria-hidden="true">·</span> {count}
        </button>
        <div className="workspace-picker-actions">
          <button
            className="browse-button compact"
            type="button"
            aria-label="Browse for an Additional Directory"
            disabled={readOnly || !onBrowse}
            onClick={() => void onBrowse?.()}
          >
            Browse
          </button>
          <button
            ref={addButtonRef}
            className="browse-button compact"
            type="button"
            disabled={readOnly || !onAdd}
            onClick={() => {
              focusAddedRef.current = true;
              onAdd?.();
            }}
          >
            Add Path
          </button>
        </div>
      </div>
      <div
        ref={listRef}
        id={listId}
        className="home-launch-directory-list"
        hidden={!isExpanded}
      >
        {isExpanded &&
          directories.map(({ id, path }, index) => (
            <div className="home-launch-directory-row" key={id}>
              <input
                ref={
                  index === directories.length - 1 ? lastInputRef : undefined
                }
                className="launch-field-input"
                type="text"
                aria-label={`Additional Directory ${index + 1}`}
                value={path}
                readOnly={readOnly}
                onChange={(event) => onEdit?.(id, event.target.value)}
              />
              <button
                className="surface-close-button"
                type="button"
                aria-label={`Remove Additional Directory ${index + 1}`}
                disabled={readOnly}
                onClick={(event) => {
                  const row = event.currentTarget.parentElement;
                  const next =
                    row?.nextElementSibling?.querySelector("input") ??
                    row?.previousElementSibling?.querySelector("input") ??
                    addButtonRef.current;
                  onEdit?.(id, null);
                  next?.focus();
                }}
              >
                <span aria-hidden="true">×</span>
              </button>
            </div>
          ))}
      </div>
    </section>
  );
}
