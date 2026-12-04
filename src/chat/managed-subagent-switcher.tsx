import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AuxiliarySessionSummary } from "../../src-shared/auxiliary/auxiliary-session-state.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import type { LiveSessionRunStatus } from "../../src-shared/session/live-session-run-status.js";
import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import { BackNavigationButton } from "../ui/back-navigation-button.js";

/** 呼出元の会話列に置く子一覧の入口。 */
export function ManagedSubagentSwitcher({
  api,
  caller,
  child,
  onSelect,
}: {
  api: WithMateWindowApi;
  caller: SessionTarget;
  child: AuxiliarySessionSummary | null;
  /** 子の閲覧を始めるか終了する。 */
  onSelect(child: AuxiliarySessionSummary | null): void;
}) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<AuxiliarySessionSummary[] | null>(null);
  const [error, setError] = useState("");
  const [revision, retry] = useState(0);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const viewingChild = child !== null;
  const listVisible = open && !viewingChild;
  const restoreCallerFocus = useRef(false);
  const parentId =
    caller.kind === "main" ? caller.sessionId : caller.mainSessionId;
  useEffect(() => {
    if (!listVisible) return;
    let active = true;
    let readRevision = 0;
    const statuses = new Map<string, LiveSessionRunStatus | null>();
    /** 一覧取得中に届いた入力待ちの状態も反映する。 */
    const applyStatus = (item: AuxiliarySessionSummary) => {
      if (!statuses.has(item.id)) return item;
      const approvalPending = !!statuses.get(item.id)?.approvalPending;
      return !!item.approvalPending === approvalPending
        ? item
        : { ...item, approvalPending };
    };
    /** 呼出元の保存された子を再取得する。 */
    const refresh = () => {
      const read = ++readRevision;
      setError("");
      void api.listAuxiliarySessions(parentId, caller).then(
        (rows) => {
          if (active && read === readRevision) setItems(rows.map(applyStatus));
        },
        (reason: unknown) => {
          if (active && read === readRevision)
            setError(reason instanceof Error ? reason.message : String(reason));
        },
      );
    };
    refresh();
    const unsubscribe = api.subscribeSessionInvalidation((event) => {
      if (event.scope === "all" || event.sessionIds.includes(parentId)) {
        refresh();
      }
    });
    const unsubscribeStatus = api.subscribeLiveSessionRunStatus(
      (id, status) => {
        statuses.set(id, status);
        setItems((current) =>
          current?.some((item) => item.id === id)
            ? current.map(applyStatus)
            : current,
        );
      },
    );
    return () => {
      active = false;
      unsubscribe();
      unsubscribeStatus();
    };
  }, [api, caller, listVisible, parentId, revision]);
  useEffect(() => {
    if (listVisible) panel.current?.focus();
  }, [listVisible]);
  useLayoutEffect(() => {
    if (viewingChild || restoreCallerFocus.current) button.current?.focus();
    if (viewingChild) setOpen(false);
    restoreCallerFocus.current = false;
  }, [viewingChild]);
  /** この列で戻る操作をしたときだけ、一覧の入口へフォーカスを戻す。 */
  const backToCaller = () => {
    restoreCallerFocus.current = true;
    onSelect(null);
  };
  return (
    <div
      className="managed-subagent-switcher"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || (!open && !child)) return;
        event.stopPropagation();
        if (child) backToCaller();
        else {
          setOpen(false);
          button.current?.focus();
        }
      }}
    >
      {child ? (
        <>
          <BackNavigationButton
            ref={button}
            label="Back to Caller"
            onBack={backToCaller}
          />
          <h2 className="managed-subagent-title">{child.title}</h2>
        </>
      ) : (
        <button
          ref={button}
          type="button"
          className="drawer-toggle compact secondary"
          aria-label="Subagents"
          title="Subagents"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <svg
            viewBox="0 0 16 16"
            width="16"
            height="16"
            fill="none"
            stroke="currentColor"
            aria-hidden="true"
          >
            <path d="M4 4v8m0-4h5l3-4" />
            <circle cx="4" cy="3" r="1.5" />
            <circle cx="4" cy="13" r="1.5" />
            <circle cx="12" cy="3" r="1.5" />
          </svg>
        </button>
      )}
      {listVisible ? (
        <div className="managed-subagent-list" ref={panel} tabIndex={-1}>
          {error ? (
            <>
              <span role="alert">{error}</span>
              <button
                type="button"
                className="drawer-toggle compact secondary"
                onClick={() => retry(revision + 1)}
              >
                Retry
              </button>
            </>
          ) : items === null ? (
            <span role="status">Loading</span>
          ) : items.length === 0 ? (
            <span>No Subagents</span>
          ) : (
            items.map((item) => (
              <button
                type="button"
                className="drawer-toggle secondary"
                key={item.id}
                onClick={() => {
                  onSelect(item);
                  setOpen(false);
                }}
              >
                <span className="managed-subagent-list-label">
                  {item.title}
                  {item.initialRequestExcerpt ? (
                    <span className="managed-subagent-list-excerpt">
                      {item.initialRequestExcerpt}
                    </span>
                  ) : null}
                </span>
                <small>
                  {item.approvalPending
                    ? "Needs Input"
                    : item.runState === "running"
                      ? "Running"
                      : item.runState === "error"
                        ? "Failed"
                        : "Stopped"}
                </small>
              </button>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}
