import { useEffect, useMemo, useState } from "react";
import type { SessionSchedule } from "../../src-shared/session/session-schedule.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import type { SessionScheduleWindowApi } from "../../src-shared/session/session-schedule-window-contract.js";
import { getWithMateApi } from "../app/renderer-withmate-api.js";
import { LoadError } from "../ui/load-error.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import { ButtonContent } from "../ui/button-content.js";
import { CharacterAvatar } from "../ui/ui-utils.js";
import { renderHomePlusIcon } from "./home-icons.js";
import {
  SCHEDULE_STATUS_FILTER_OPTIONS,
  formatScheduleDefinitionState,
  formatScheduleRunStatus,
  formatTargetDisplayName,
  getActiveRetryAt,
  isSameSessionTarget,
  matchesScheduleSearch,
  resolveEffectiveNextAt,
  schedulePromptSummary,
  sessionTargetKey,
  type ScheduleStatusFilter,
} from "../schedules/schedule-projection.js";
import {
  formatLocalDate,
  formatLocalDateTime,
  formatLocalTime,
  formatUtcDateTime,
  getLocalTimeZoneInfo,
} from "../schedules/schedule-time.js";
import {
  ScheduleDetailDialog,
  type ScheduleDialogMode,
} from "../schedules/ScheduleDetailDialog.js";
import { useHomeSchedules } from "../schedules/use-home-schedules.js";

/** Home の Schedules パネルが受け取る検索語、対象絞り込み、および Session 起動操作。 */
export type HomeSchedulesPanelProps = {
  api?: SessionScheduleWindowApi | null;
  searchText: string;
  selectedTarget: SessionTarget | null;
  onChangeSelectedTarget: (target: SessionTarget | null) => void;
  onOpenSession: (sessionId: string, auxiliarySessionId?: string) => void;
};

/** 全 Session の予約を次回実行順で一覧管理し、対象・状態絞り込みと詳細/編集モーダルを提供する。 */
export function HomeSchedulesPanel({
  api = getWithMateApi(),
  searchText,
  selectedTarget,
  onChangeSelectedTarget,
  onOpenSession,
}: HomeSchedulesPanelProps) {
  const [statusFilter, setStatusFilter] = useState<ScheduleStatusFilter>("all");
  const [dialogMode, setDialogMode] = useState<ScheduleDialogMode | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState("");
  const tzInfo = useMemo(() => getLocalTimeZoneInfo(), []);

  const {
    schedules,
    total,
    nextOffset,
    loadingMore,
    loadMoreError,
    targetOptions,
    targetDisplayMap,
    pending,
    error,
    targetsPending,
    targetsError,
    refresh,
    loadMore,
    retryTargets,
  } = useHomeSchedules(api, selectedTarget, statusFilter, true);

  // 詳細モーダル表示中に一覧が再取得されたら、表示中の予約最新スナップショットへ追従する。
  useEffect(() => {
    if (!schedules || !dialogMode || dialogMode.kind !== "detail") return;
    const updated = schedules.find(
      (item) => item.id === dialogMode.schedule.id,
    );
    if (
      updated &&
      (updated.revision !== dialogMode.schedule.revision ||
        updated.updatedAt !== dialogMode.schedule.updatedAt ||
        updated.state !== dialogMode.schedule.state ||
        updated.nextAt !== dialogMode.schedule.nextAt ||
        updated.latestRun?.status !== dialogMode.schedule.latestRun?.status ||
        updated.latestRun?.retryAt !== dialogMode.schedule.latestRun?.retryAt)
    ) {
      setDialogMode({ kind: "detail", schedule: updated });
    }
  }, [schedules, dialogMode]);

  /** フィルター候補へ現在の通常 Session と予約参照中の過去世代・削除済み個体を集約する。 */
  const filterTargetEntries = useMemo(() => {
    const map = new Map<
      string,
      {
        key: string;
        target: SessionTarget;
        label: string;
      }
    >();
    for (const option of targetOptions) {
      const key = sessionTargetKey(option.target);
      const base = formatTargetDisplayName(option.target, option);
      const suffix = [
        option.target.kind === "auxiliary" ? "Auxiliary" : "Main",
        option.isOpen ? null : "Closed",
      ]
        .filter(Boolean)
        .join(" · ");
      map.set(key, {
        key,
        target: option.target,
        label: `${base} · ${suffix}`,
      });
    }
    /** 選択中または予約参照中の個体が候補一覧になければ、解除可能な項目として補う。 */
    const ensureTarget = (target: SessionTarget) => {
      const key = sessionTargetKey(target);
      if (map.has(key)) return;
      const display = targetDisplayMap.get(key);
      const base = formatTargetDisplayName(target, display);
      const stateTag =
        display && !display.exists
          ? "Removed"
          : display && !display.currentIncarnation
            ? "Previous Incarnation"
            : null;
      const suffix = [
        target.kind === "auxiliary" ? "Auxiliary" : "Main",
        stateTag,
      ]
        .filter(Boolean)
        .join(" · ");
      map.set(key, { key, target, label: `${base} · ${suffix}` });
    };
    if (selectedTarget) ensureTarget(selectedTarget);
    for (const schedule of schedules ?? []) {
      ensureTarget(schedule.target);
    }
    return [...map.values()];
  }, [targetOptions, targetDisplayMap, selectedTarget, schedules]);

  const selectedTargetKey = selectedTarget
    ? sessionTargetKey(selectedTarget)
    : "all";

  const visibleSchedules = useMemo(() => {
    const source = schedules ?? [];
    if (!searchText.trim()) return source;
    return source.filter((schedule) => {
      const display = targetDisplayMap.get(sessionTargetKey(schedule.target));
      return matchesScheduleSearch(schedule, searchText, display);
    });
  }, [schedules, searchText, targetDisplayMap]);
  const displayedTotal = searchText.trim() ? visibleSchedules.length : total;

  /** 対象 Session ウィンドウ（Auxiliary の場合は所属 Main 内の該当会話）を開く。 */
  const handleOpenTargetSession = (target: SessionTarget) => {
    if (target.kind === "auxiliary") {
      onOpenSession(target.mainSessionId, target.sessionId);
    } else {
      onOpenSession(target.sessionId);
    }
  };

  /** 予約履歴の試行から対応する Session 会話・Turn を開く。 */
  const handleOpenRunConversation = async (
    target: SessionTarget,
    turnId: string | null,
  ) => {
    if (!api) return;
    await api.openScheduleRunConversation({ target, turnId });
  };

  /** 作成・編集・状態変更の確定後に通知を表示して一覧を再取得する。 */
  const handleMutated = (saved: SessionSchedule, announcement: string) => {
    setLiveAnnouncement(announcement);
    refresh();
    // 新規作成時、別 Session で絞っていたら作成した対象へ切り替えて結果を見失わないようにする。
    if (
      dialogMode?.kind === "new" &&
      selectedTarget &&
      !isSameSessionTarget(selectedTarget, saved.target)
    ) {
      onChangeSelectedTarget(saved.target);
    }
  };

  return (
    <section
      id="home-panel-schedules"
      className="home-schedules-panel"
      role="tabpanel"
      aria-label="Schedules"
      aria-busy={pending}
    >
      <div className="home-schedules-toolbar">
        <div className="home-schedules-heading">
          <h2>Schedules</h2>
          <span className="home-schedules-count">
            {displayedTotal.toLocaleString("en-US")}
          </span>
        </div>
        <button
          type="button"
          className="start-session-button home-schedules-new-button"
          disabled={!api}
          onClick={() =>
            setDialogMode({ kind: "new", initialTarget: selectedTarget })
          }
        >
          <span className="home-schedules-new-icon" aria-hidden="true">
            {renderHomePlusIcon()}
          </span>
          <span>New Schedule</span>
        </button>
      </div>

      <div className="home-schedules-filters">
        <label className="home-schedules-filter-field home-schedules-session-filter">
          <span>Session</span>
          <select
            aria-label="Filter By Session"
            value={selectedTargetKey}
            onChange={(event) => {
              const value = event.target.value;
              setLiveAnnouncement("");
              if (value === "all") {
                onChangeSelectedTarget(null);
                return;
              }
              const entry = filterTargetEntries.find(
                (item) => item.key === value,
              );
              onChangeSelectedTarget(entry?.target ?? null);
            }}
          >
            <option value="all">All Sessions</option>
            {filterTargetEntries.map((entry) => (
              <option key={entry.key} value={entry.key}>
                {entry.label}
              </option>
            ))}
          </select>
        </label>

        <label className="home-schedules-filter-field">
          <span>Status</span>
          <select
            aria-label="Filter By Status"
            value={statusFilter}
            onChange={(event) => {
              setLiveAnnouncement("");
              setStatusFilter(event.target.value as ScheduleStatusFilter);
            }}
          >
            {SCHEDULE_STATUS_FILTER_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>

        {selectedTarget ? (
          <button
            type="button"
            className="drawer-toggle compact secondary home-schedules-all-sessions-button"
            onClick={() => {
              setLiveAnnouncement("");
              onChangeSelectedTarget(null);
            }}
          >
            All Sessions
          </button>
        ) : null}

        <span className="home-schedules-timezone">
          Times In {tzInfo.displayLabel}
        </span>
      </div>

      {pending && schedules === null ? (
        <div className="home-schedules-feedback">
          <LoadingIndicator label="Loading Schedules" />
        </div>
      ) : null}

      {error ? (
        <div className="home-schedules-feedback">
          <LoadError
            message={
              schedules
                ? "Could not refresh schedules."
                : "Could not load schedules."
            }
            onRetry={refresh}
          />
        </div>
      ) : null}

      <div className="home-schedules-list-head" aria-hidden="true">
        <span>Session</span>
        <span>Prompt</span>
        <span>Next Run</span>
        <span>Last Run</span>
      </div>

      <div className="home-schedules-results">
        {visibleSchedules.length > 0 ? (
          <div
            className="home-schedules-list"
            role="list"
            aria-label="Schedules"
          >
            {visibleSchedules.map((schedule) => {
              const targetKey = sessionTargetKey(schedule.target);
              const display = targetDisplayMap.get(targetKey);
              const targetTitle = formatTargetDisplayName(
                schedule.target,
                display,
              );
              const canOpenTarget =
                !display || (display.exists && display.currentIncarnation);
              const targetSubParts = [
                schedule.target.kind === "auxiliary"
                  ? "Auxiliary"
                  : display?.characterName || "Main",
                display && !display.exists
                  ? "Removed"
                  : display && !display.currentIncarnation
                    ? "Previous Incarnation"
                    : null,
              ].filter(Boolean);
              const effectiveNextAt = resolveEffectiveNextAt(schedule);
              const retrying = getActiveRetryAt(schedule) !== null;
              const defState = formatScheduleDefinitionState(schedule);
              const lastRunStatus = schedule.latestRun
                ? formatScheduleRunStatus(schedule.latestRun, {
                    allowRetrying: schedule.state === "active",
                  })
                : null;
              const promptLead = schedulePromptSummary(
                schedule.input.userMessage,
              );

              return (
                <article
                  key={schedule.id}
                  className="home-schedule-row"
                  role="listitem"
                >
                  <div className="home-schedule-session-cell">
                    <CharacterAvatar
                      character={{
                        name: display?.characterName || targetTitle || "W",
                        iconPath: display?.characterIconPath || "",
                      }}
                      size="tiny"
                      className="home-schedule-avatar"
                    />
                    <div className="home-schedule-session-copy">
                      {canOpenTarget ? (
                        <button
                          type="button"
                          className="home-schedule-session-link"
                          title={targetTitle}
                          onClick={() =>
                            handleOpenTargetSession(schedule.target)
                          }
                        >
                          {targetTitle}
                        </button>
                      ) : (
                        <span
                          className="home-schedule-session-static"
                          title={targetTitle}
                        >
                          {targetTitle}
                        </span>
                      )}
                      <span className="home-schedule-sub">
                        {targetSubParts.join(" · ")}
                      </span>
                    </div>
                  </div>

                  <div className="home-schedule-prompt-cell">
                    <button
                      type="button"
                      className="home-schedule-prompt-button"
                      onClick={() =>
                        setDialogMode({ kind: "detail", schedule })
                      }
                    >
                      <span className="home-schedule-prompt-text">
                        {promptLead}
                      </span>
                      <span className="home-schedule-sub schedule-mono">
                        {schedule.trigger.kind === "cron"
                          ? `${schedule.trigger.expression} · UTC`
                          : "Once"}
                      </span>
                    </button>
                  </div>

                  <div
                    className="home-schedule-next-cell"
                    title={
                      effectiveNextAt
                        ? formatUtcDateTime(effectiveNextAt)
                        : undefined
                    }
                  >
                    {effectiveNextAt ? (
                      <>
                        <span className="home-schedule-next-time">
                          {formatLocalTime(effectiveNextAt)}
                        </span>
                        <span className="home-schedule-sub">
                          {formatLocalDate(effectiveNextAt)}
                          {retrying ? " · Retry" : ""}
                        </span>
                      </>
                    ) : (
                      <span
                        className={`schedule-status-badge tone-${defState.tone}`}
                      >
                        {defState.label}
                      </span>
                    )}
                  </div>

                  <div className="home-schedule-last-cell">
                    {schedule.latestRun && lastRunStatus ? (
                      <button
                        type="button"
                        className="home-schedule-run-button"
                        aria-label={`View Run Details: ${promptLead}`}
                        title={formatUtcDateTime(schedule.latestRun.firedAt)}
                        onClick={() =>
                          setDialogMode({ kind: "detail", schedule })
                        }
                      >
                        <span
                          className={`schedule-status-badge tone-${lastRunStatus.tone}`}
                        >
                          {lastRunStatus.label}
                        </span>
                        <span className="home-schedule-sub">
                          {formatLocalDateTime(schedule.latestRun.firedAt)}
                        </span>
                      </button>
                    ) : (
                      <span className="home-schedule-sub">—</span>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        ) : null}
        {loadMoreError ? (
          <div className="home-schedules-feedback">
            <LoadError message={loadMoreError} onRetry={loadMore} />
          </div>
        ) : null}
        {nextOffset !== null ? (
          <div className="home-schedules-load-more">
            <button
              type="button"
              className="drawer-toggle compact secondary"
              disabled={loadingMore}
              aria-busy={loadingMore || undefined}
              onClick={loadMore}
            >
              <ButtonContent busy={loadingMore}>Load More</ButtonContent>
            </button>
          </div>
        ) : null}
      </div>

      <footer className="home-schedules-footer">
        <span>
          {displayedTotal.toLocaleString("en-US")} Schedules · Next Run Order
        </span>
        <span className="home-schedules-live" role="status" aria-live="polite">
          {liveAnnouncement}
        </span>
      </footer>

      {api && dialogMode ? (
        <ScheduleDetailDialog
          api={api}
          mode={dialogMode}
          targetOptions={targetOptions}
          targetDisplayMap={targetDisplayMap}
          targetsPending={targetsPending}
          targetsError={targetsError}
          onRetryTargets={retryTargets}
          onChangeMode={setDialogMode}
          onMutated={handleMutated}
          onOpenRunConversation={handleOpenRunConversation}
          onClose={() => setDialogMode(null)}
        />
      ) : null}
    </section>
  );
}
