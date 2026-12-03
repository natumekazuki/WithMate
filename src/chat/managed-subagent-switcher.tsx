import { useEffect, useRef, useState } from "react";
import type { AuxiliarySessionSummary } from "../../src-shared/auxiliary/auxiliary-session-state.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";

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
  const parentId =
    caller.kind === "main" ? caller.sessionId : caller.mainSessionId;
  useEffect(() => {
    if (!open) return;
    let active = true;
    setError("");
    void api.listAuxiliarySessions(parentId, caller).then(
      (rows) => {
        if (active) setItems(rows);
      },
      (reason: unknown) => {
        if (active)
          setError(reason instanceof Error ? reason.message : String(reason));
      },
    );
    return () => {
      active = false;
    };
  }, [api, caller, open, parentId, revision]);
  useEffect(() => {
    if (open) panel.current?.focus();
  }, [open]);
  return (
    <div
      className="managed-subagent-switcher"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || (!open && !child)) return;
        event.stopPropagation();
        if (child) onSelect(null);
        else setOpen(false);
        button.current?.focus();
      }}
    >
      {child ? (
        <span className="managed-subagent-title">{child.title}</span>
      ) : null}
      <button
        ref={button}
        type="button"
        className="drawer-toggle compact secondary"
        aria-label={child ? "Back to Caller" : "Subagents"}
        title={child ? "Back to Caller" : "Subagents"}
        aria-expanded={child ? undefined : open}
        onClick={() => {
          if (child) onSelect(null);
          else setOpen(!open);
        }}
      >
        <svg
          viewBox="0 0 16 16"
          width="16"
          height="16"
          fill="none"
          stroke="currentColor"
          aria-hidden="true"
        >
          {child ? (
            <path d="m8 3-5 5 5 5m-5-5h10" />
          ) : (
            <>
              <path d="M4 4v8m0-4h5l3-4" />
              <circle cx="4" cy="3" r="1.5" />
              <circle cx="4" cy="13" r="1.5" />
              <circle cx="12" cy="3" r="1.5" />
            </>
          )}
        </svg>
      </button>
      {open && !child ? (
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
                  button.current?.focus();
                }}
              >
                <span>{item.title}</span>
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
