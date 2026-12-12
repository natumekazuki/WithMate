import { useEffect, useState } from "react";
import type { SessionCommandResult } from "../../src-shared/session/session-command.js";
import type {
  SessionCommandWindowPage,
  SessionScheduleWindowApi,
} from "../../src-shared/session/session-schedule-window-contract.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import { ErrorDetailsButton } from "../ui/error-details.js";
import { LoadError } from "../ui/load-error.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import { formatLocalDateTime } from "./schedule-time.js";

/** 即時分と予約分を同じ順序で表示する。Session 絞り込みでも待機順位は全体のまま。 */
export function CommandRuns({
  api,
  target,
  search,
  targetLabel,
}: {
  api: SessionScheduleWindowApi;
  target: SessionTarget | null;
  search: string;
  targetLabel: (target: SessionTarget) => string;
}) {
  const [page, setPage] = useState<SessionCommandWindowPage | null>(null);
  const [offset, setOffset] = useState(0);
  const [tick, setTick] = useState(0);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{
    id: string;
    message: string;
  } | null>(null);
  const targetKey = JSON.stringify(target);

  useEffect(() => {
    setOffset(0);
    setPage(null);
  }, [targetKey, search]);

  useEffect(() => {
    let active = true;
    setLoadError("");
    void api
      .executeScheduledCommand?.({
        operation: "list",
        target: target ?? undefined,
        search,
        offset,
      })
      .then((value) => {
        if (!active) return;
        if (!value.ok) throw new Error(value.message);
        if (value.data) setPage(value.data);
      })
      .catch((error: unknown) => {
        if (active)
          setLoadError(
            error instanceof Error
              ? error.message
              : "Could not load command runs.",
          );
      });
    return () => {
      active = false;
    };
  }, [api, targetKey, search, offset, tick]);

  useEffect(
    () => api.subscribeSessionSchedulesChanged(() => setTick((n) => n + 1)),
    [api],
  );

  /** 状態はローカルで進めず、操作後も同じ保存結果を再取得する。 */
  const act = async (
    result: SessionCommandResult,
    operation: "stop" | "cancel" | "reveal",
  ) => {
    if (busy) return;
    setBusy(result.executionId);
    setActionError(null);
    try {
      const response = await api.executeScheduledCommand?.({
        operation,
        target: result.target,
        executionId: result.executionId,
      });
      if (response && !response.ok) throw new Error(response.message);
    } catch (error) {
      setActionError({
        id: result.executionId,
        message:
          error instanceof Error ? error.message : "The command action failed.",
      });
    } finally {
      if (operation !== "reveal") setTick((n) => n + 1);
      setBusy(null);
    }
  };

  return (
    <div className="home-schedules-results">
      {loadError ? (
        <LoadError message={loadError} onRetry={() => setTick((n) => n + 1)} />
      ) : null}
      {!page && !loadError ? (
        <LoadingIndicator label="Loading Command Runs" />
      ) : null}
      {page?.items.length === 0 ? (
        <p className="schedule-sub-inline">No Command Runs</p>
      ) : null}
      <div
        className="home-schedules-list"
        role="list"
        aria-label="Command Runs"
      >
        {page?.items.map(({ result, waitingPosition }) => {
          const state = COMMAND_RUN_LABELS[result.state];
          return (
            <article
              className="home-schedule-row"
              role="listitem"
              key={result.executionId}
            >
              <div className="home-schedule-main">
                <div
                  className="home-schedule-prompt-text"
                  title={result.command}
                >
                  {result.command}
                </div>
                <div className="home-schedule-meta">
                  {targetLabel(result.target)} ·{" "}
                  {formatLocalDateTime(result.acceptedAt)}
                </div>
                {result.error ? (
                  <ErrorDetailsButton
                    label="Command Error Details"
                    message={result.error}
                  />
                ) : null}
                {actionError?.id === result.executionId ? (
                  <span className="schedule-inline-error" role="alert">
                    <ErrorDetailsButton
                      label="Command Action Error Details"
                      message={actionError.message}
                    />
                  </span>
                ) : null}
              </div>
              <div className="home-schedule-aside">
                <span className={`schedule-status-badge tone-${state.tone}`}>
                  {waitingPosition !== null
                    ? `Queued #${waitingPosition}`
                    : result.state === "completed"
                      ? `Exit ${result.exitCode}`
                      : state.label}
                </span>
                <div className="schedule-dialog-footer-right">
                  <button
                    type="button"
                    className="drawer-toggle compact secondary"
                    disabled={busy !== null}
                    onClick={() => void act(result, "reveal")}
                  >
                    Show Result
                  </button>
                  {result.state === "waiting" || result.state === "running" ? (
                    <button
                      type="button"
                      className="drawer-toggle compact danger"
                      disabled={busy !== null}
                      onClick={() =>
                        void act(
                          result,
                          result.state === "waiting" ? "cancel" : "stop",
                        )
                      }
                    >
                      {result.state === "waiting" ? "Cancel" : "Stop"}
                    </button>
                  ) : null}
                </div>
              </div>
            </article>
          );
        })}
      </div>
      {offset || page?.nextOffset != null ? (
        <div className="home-schedules-load-more">
          <button
            type="button"
            className="drawer-toggle compact secondary"
            disabled={!offset}
            onClick={() => setOffset((value) => Math.max(0, value - 50))}
          >
            Previous
          </button>
          <button
            type="button"
            className="drawer-toggle compact secondary"
            disabled={page?.nextOffset == null}
            onClick={() => setOffset(page?.nextOffset ?? 0)}
          >
            Next
          </button>
        </div>
      ) : null}
    </div>
  );
}

const COMMAND_RUN_LABELS = {
  waiting: { label: "Queued", tone: "running" },
  running: { label: "Running", tone: "running" },
  stopping: { label: "Stopping", tone: "warning" },
  completed: { label: "Completed", tone: "muted" },
  canceled: { label: "Canceled", tone: "muted" },
  stopped: { label: "Stopped", tone: "muted" },
  start_failed: { label: "Start Failed", tone: "danger" },
  interrupted: { label: "Interrupted", tone: "warning" },
  unknown: { label: "Result Unconfirmed", tone: "warning" },
  save_failed: { label: "Save Failed", tone: "danger" },
} satisfies Record<
  SessionCommandResult["state"],
  { label: string; tone: string }
>;
