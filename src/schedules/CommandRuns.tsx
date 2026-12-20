import { useEffect, useState } from "react";
import type { SessionCommandResult } from "../../src-shared/session/session-command.js";
import { schedulePromptSummary } from "../../src-shared/session/session-schedule-label.js";
import type {
  SessionCommandWindowItem,
  SessionCommandWindowPage,
} from "../../src-shared/session/session-schedule-window-contract.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import { ErrorDetailsButton } from "../ui/error-details.js";
import { LoadError } from "../ui/load-error.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import {
  canStopOrCancelCommandRun,
  commandRunActionErrorLabel,
  commandRunControlLabel,
  commandRunControlOperation,
  executeCommandRunAction,
  isSessionCommandWindowPage,
  type CommandRunActionError,
  type CommandRunActionOperation,
} from "./command-run-actions.js";
import { formatLocalDateTime } from "./schedule-time.js";
import { formatCommandRunBadge } from "./schedule-projection.js";
import { ScheduleActionButton } from "./ScheduleControls.js";
import type { HomeSchedulesApi } from "./use-home-schedules.js";

/** 即時分と予約分を一覧表示し、実行管理が算出した待機順位と個別操作を提供する。 */
export function CommandRuns({
  api,
  target,
  search,
  unconfirmedOnly = false,
  deletedOnly = false,
  targetLabel,
  onSelectCommand,
}: {
  api: HomeSchedulesApi;
  target: SessionTarget | null;
  search: string;
  unconfirmedOnly?: boolean;
  deletedOnly?: boolean;
  targetLabel: (target: SessionTarget) => string;
  onSelectCommand?: (item: SessionCommandWindowItem) => void;
}) {
  const [loaded, setLoaded] = useState<{
    page: SessionCommandWindowPage;
    offset: number;
  } | null>(null);
  const [requestedPage, requestPage] = useState({ offset: 0 });
  const { page, offset = 0 } = loaded ?? {};
  const [tick, setTick] = useState(0);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState<{
    id: string;
    operation: CommandRunActionOperation;
  } | null>(null);
  const [paging, setPaging] = useState<"back" | "next" | null>(null);
  const [actionError, setActionError] = useState<CommandRunActionError | null>(
    null,
  );
  const targetKey = JSON.stringify(target);

  useEffect(() => {
    requestPage((page) => (page.offset === 0 ? page : { offset: 0 }));
    setLoaded(null);
  }, [targetKey, search, unconfirmedOnly, deletedOnly]);

  useEffect(() => {
    let active = true;
    setLoadError("");
    void api
      .executeScheduledCommand?.({
        operation: "list",
        target: target ?? undefined,
        search,
        offset: requestedPage.offset,
        ...(unconfirmedOnly ? { unconfirmedOnly } : {}),
        ...(deletedOnly ? { deletedOnly } : {}),
      })
      .then((value) => {
        if (!active) return;
        if (!value.ok) throw new Error(value.message);
        if (isSessionCommandWindowPage(value.data))
          setLoaded({ page: value.data, offset: requestedPage.offset });
      })
      .catch((error: unknown) => {
        if (active)
          setLoadError(
            error instanceof Error
              ? error.message
              : "Could not load command runs.",
          );
      })
      .finally(() => {
        if (active) setPaging(null);
      });
    return () => {
      active = false;
    };
  }, [
    api,
    targetKey,
    search,
    requestedPage,
    tick,
    unconfirmedOnly,
    deletedOnly,
  ]);

  useEffect(
    () => api.subscribeSessionSchedulesChanged(() => setTick((n) => n + 1)),
    [api],
  );
  useEffect(
    () => api.subscribeSessionInvalidation?.(() => setTick((n) => n + 1)),
    [api],
  );

  /** 状態はローカルで進めず、操作後も同じ保存結果を再取得する。 */
  const act = async (
    result: SessionCommandResult,
    operation: CommandRunActionOperation,
  ) => {
    if (busy) return;
    setBusy({ id: result.executionId, operation });
    setActionError(null);
    try {
      const outcome = await executeCommandRunAction(api, result, operation);
      if (!outcome.ok) {
        setActionError({
          id: result.executionId,
          operation,
          effect: outcome.effect,
          message: outcome.message,
        });
      }
    } finally {
      if (operation !== "reveal") setTick((n) => n + 1);
      setBusy(null);
    }
  };

  return (
    <div className="home-schedules-results" aria-busy={paging !== null}>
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
          const state = formatCommandRunBadge(result, waitingPosition);
          const commandLead = schedulePromptSummary(result.command);
          const context = `${targetLabel(result.target)} · ${formatLocalDateTime(result.acceptedAt)}`;
          const meta =
            result.checkInMinutes !== undefined
              ? `${context} · Check-in ${result.checkInMinutes}m`
              : context;
          const actionTarget = `${commandLead} · ${context}`;
          const showControl = canStopOrCancelCommandRun(result);
          const controlOperation = commandRunControlOperation(result);
          const busyOperation =
            busy?.id === result.executionId ? busy.operation : null;
          return (
            <article
              className="home-schedule-row"
              role="listitem"
              key={result.executionId}
            >
              <div className="home-schedule-main">
                {onSelectCommand ? (
                  <button
                    type="button"
                    className="home-schedule-prompt-button"
                    title={commandLead}
                    onClick={() => onSelectCommand({ result, waitingPosition })}
                  >
                    <span className="home-schedule-prompt-text">
                      {commandLead}
                    </span>
                  </button>
                ) : (
                  <div
                    className="home-schedule-prompt-text"
                    title={commandLead}
                  >
                    {commandLead}
                  </div>
                )}
                <div className="home-schedule-meta">{meta}</div>
                {result.error ? (
                  <ErrorDetailsButton
                    label="Command Error Details"
                    message={result.error}
                  />
                ) : null}
                {actionError?.id === result.executionId ? (
                  <span className="schedule-inline-error" role="alert">
                    <ErrorDetailsButton
                      label={commandRunActionErrorLabel(actionError.operation)}
                      message={actionError.message}
                    />
                  </span>
                ) : null}
              </div>
              <div className="home-schedule-aside">
                {result.unconfirmedError ? (
                  <span className="schedule-status-badge tone-warning">
                    Unconfirmed Error
                  </span>
                ) : null}
                <span className={`schedule-status-badge tone-${state.tone}`}>
                  {state.label}
                </span>
                <div className="schedule-dialog-footer-right">
                  <ScheduleActionButton
                    label={`Reveal Result in Folder: ${actionTarget}`}
                    icon="folders"
                    disabled={busy !== null}
                    busy={busyOperation === "reveal"}
                    onClick={() => void act(result, "reveal")}
                  />
                  {showControl ? (
                    <ScheduleActionButton
                      key={controlOperation}
                      label={commandRunControlLabel(result, actionTarget)}
                      icon={controlOperation === "cancel" ? "close" : "stop"}
                      danger
                      disabled={busy !== null || result.state === "stopping"}
                      busy={
                        busyOperation === "stop" || busyOperation === "cancel"
                      }
                      onClick={() => void act(result, controlOperation)}
                    />
                  ) : null}
                </div>
              </div>
            </article>
          );
        })}
      </div>
      {offset > 0 || page?.nextOffset != null ? (
        <div className="home-schedules-load-more">
          <ScheduleActionButton
            label="Previous Command Runs"
            icon="back"
            disabled={!offset || paging !== null}
            busy={paging === "back"}
            onClick={() => {
              setPaging("back");
              requestPage({ offset: Math.max(0, offset - 50) });
            }}
          />
          <ScheduleActionButton
            label="Next Command Runs"
            icon="next"
            disabled={page?.nextOffset == null || paging !== null}
            busy={paging === "next"}
            onClick={() => {
              setPaging("next");
              requestPage({ offset: page?.nextOffset ?? 0 });
            }}
          />
        </div>
      ) : null}
    </div>
  );
}
