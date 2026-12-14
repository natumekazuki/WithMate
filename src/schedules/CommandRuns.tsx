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
import {
  formatCommandRunStatus,
  schedulePromptSummary,
} from "./schedule-projection.js";
import { ScheduleActionButton } from "./ScheduleControls.js";

/** 即時分と予約分を同じ順序で表示する。Session 絞り込みでも待機順位は全体のまま。 */
export function CommandRuns({
  api,
  target,
  executionId,
  search,
  targetLabel,
}: {
  api: SessionScheduleWindowApi;
  target: SessionTarget | null;
  executionId?: string;
  search: string;
  targetLabel: (target: SessionTarget) => string;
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
    operation: "stop" | "cancel" | "reveal";
  } | null>(null);
  const [paging, setPaging] = useState<"back" | "next" | null>(null);
  const [actionError, setActionError] = useState<{
    id: string;
    operation: "stop" | "cancel" | "reveal";
    message: string;
  } | null>(null);
  const targetKey = JSON.stringify(target);

  useEffect(() => {
    requestPage((page) => (page.offset === 0 ? page : { offset: 0 }));
    setLoaded(null);
  }, [targetKey, search]);

  useEffect(() => {
    let active = true;
    setLoadError("");
    void api
      .executeScheduledCommand?.(
        executionId && target
          ? { operation: "get", target, executionId }
          : {
              operation: "list",
              target: target ?? undefined,
              search,
              offset: requestedPage.offset,
            },
      )
      .then((value) => {
        if (!active) return;
        if (!value.ok) throw new Error(value.message);
        if (value.data)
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
  }, [api, targetKey, executionId, search, requestedPage, tick]);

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
    setBusy({ id: result.executionId, operation });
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
        operation,
        message:
          error instanceof Error ? error.message : "The command action failed.",
      });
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
        <LoadingIndicator
          label={
            executionId ? "Loading Command Result" : "Loading Command Runs"
          }
        />
      ) : null}
      {page?.items.length === 0 ? (
        <p className="schedule-sub-inline">No Command Runs</p>
      ) : null}
      <div
        className="home-schedules-list"
        role="list"
        aria-label={executionId ? "Command Result" : "Command Runs"}
      >
        {page?.items.map(({ result, waitingPosition }) => {
          const state = formatCommandRunStatus(result);
          const context = [
            targetLabel(result.target),
            formatLocalDateTime(result.acceptedAt),
            result.checkInMinutes !== undefined
              ? `Check-in ${result.checkInMinutes}m`
              : null,
          ]
            .filter(Boolean)
            .join(" · ");
          const actionTarget = `${schedulePromptSummary(result.command)} · ${context}`;
          const runningOrStopping =
            result.state === "running" || result.state === "stopping";
          const busyOperation =
            busy?.id === result.executionId ? busy.operation : null;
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
                <div className="home-schedule-meta">{context}</div>
                {result.error ? (
                  <ErrorDetailsButton
                    label="Command Error Details"
                    message={result.error}
                  />
                ) : null}
                {actionError?.id === result.executionId ? (
                  <span className="schedule-inline-error" role="alert">
                    <ErrorDetailsButton
                      label={
                        actionError.operation === "reveal"
                          ? "Result Reveal Error Details"
                          : actionError.operation === "stop"
                            ? "Command Stop Error Details"
                            : "Queued Command Cancel Error Details"
                      }
                      message={actionError.message}
                    />
                  </span>
                ) : null}
              </div>
              <div className="home-schedule-aside">
                <span className={`schedule-status-badge tone-${state.tone}`}>
                  {waitingPosition !== null
                    ? `Queued #${waitingPosition}`
                    : state.label}
                </span>
                <div className="schedule-dialog-footer-right">
                  <ScheduleActionButton
                    label={`Reveal Result in Folder: ${actionTarget}`}
                    icon="folders"
                    disabled={busy !== null}
                    busy={busyOperation === "reveal"}
                    onClick={() => void act(result, "reveal")}
                  />
                  {result.state === "waiting" || runningOrStopping ? (
                    <ScheduleActionButton
                      label={`${result.state === "waiting" ? "Cancel Queued Command" : "Stop Command"}: ${actionTarget}`}
                      icon={result.state === "waiting" ? "close" : "stop"}
                      danger
                      disabled={busy !== null || result.state === "stopping"}
                      busy={
                        busyOperation === "stop" || busyOperation === "cancel"
                      }
                      onClick={() =>
                        void act(
                          result,
                          result.state === "waiting" ? "cancel" : "stop",
                        )
                      }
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
