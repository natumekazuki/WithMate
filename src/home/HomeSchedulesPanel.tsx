import { useMemo, useState } from "react";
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
  resolveEffectiveNextAt,
  schedulePromptSummary,
  sessionTargetKey,
  type ScheduleStatusFilter,
} from "../schedules/schedule-projection.js";
import {
  formatLocalDate,
  formatLocalTime,
  formatUtcDateTime,
} from "../schedules/schedule-time.js";
import {
  ScheduleDetailDialog,
  type ScheduleDialogMode,
} from "../schedules/ScheduleDetailDialog.js";
import {
  ScheduleSessionPicker,
  type ScheduleSessionPickerItem,
} from "../schedules/ScheduleSessionPicker.js";
import { useHomeSchedules } from "../schedules/use-home-schedules.js";

/** Home の Schedules パネルが受け取る検索語、対象絞り込み、および Session 起動操作。 */
export type HomeSchedulesPanelProps = {
  api?: SessionScheduleWindowApi | null;
  searchText: string;
  selectedTarget: SessionTarget | null;
  onChangeSelectedTarget: (target: SessionTarget | null) => void;
  onOpenSession: (sessionId: string, auxiliarySessionId?: string) => void;
};

/** 一覧行で使うローカル日時を1行の短い表記に整える。 */
function formatCompactScheduleMoment(iso: string): string {
  return `${formatLocalDate(iso)} ${formatLocalTime(iso)}`;
}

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

  const {
    schedules,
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
  } = useHomeSchedules(api, selectedTarget, statusFilter, true, searchText);

  /** フィルター候補へ現在の通常 Session と予約参照中の過去世代・削除済み個体を集約する。 */
  const filterTargetEntries = useMemo(() => {
    const map = new Map<
      string,
      ScheduleSessionPickerItem & { target: SessionTarget }
    >();
    for (const option of targetOptions) {
      const key = sessionTargetKey(option.target);
      const base = formatTargetDisplayName(option.target, option);
      const tags = [
        option.target.kind === "auxiliary" ? "Auxiliary" : null,
        option.isOpen ? null : "Closed",
      ].filter((tag): tag is string => Boolean(tag));
      map.set(key, {
        key,
        target: option.target,
        label: base,
        characterName: option.characterName,
        characterIconPath: option.characterIconPath,
        tags,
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
      const tags = [
        target.kind === "auxiliary" && !base.startsWith("Auxiliary (")
          ? "Auxiliary"
          : null,
        stateTag,
      ].filter((tag): tag is string => Boolean(tag));
      map.set(key, {
        key,
        target,
        label: base,
        characterName: display?.characterName || base,
        characterIconPath: display?.characterIconPath || "",
        tags,
      });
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

  const visibleSchedules = schedules ?? [];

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
        <ScheduleSessionPicker
          className="home-schedules-session-filter"
          ariaLabel="Filter By Session"
          items={filterTargetEntries}
          value={selectedTargetKey}
          allOptionLabel="All Sessions"
          emptyLabel="All Sessions"
          onChange={(value) => {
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
        />

        <select
          className="home-schedules-filter-select"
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

        <button
          type="button"
          className="launch-toggle compact home-create-button home-schedules-new-button"
          aria-label="New Schedule"
          title="New Schedule"
          disabled={!api}
          onClick={() =>
            setDialogMode({ kind: "new", initialTarget: selectedTarget })
          }
        >
          <span className="home-create-icon" aria-hidden="true">
            {renderHomePlusIcon()}
          </span>
          <span className="sr-only">New Schedule</span>
        </button>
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
              const targetStateTag =
                display && !display.exists
                  ? "Removed"
                  : display && !display.currentIncarnation
                    ? "Previous Incarnation"
                    : null;
              const targetMetaParts = [
                schedule.target.kind === "auxiliary" &&
                !targetTitle.startsWith("Auxiliary (")
                  ? "Auxiliary"
                  : null,
                targetStateTag,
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
                  <div className="home-schedule-main">
                    <button
                      type="button"
                      className="home-schedule-prompt-button"
                      title={promptLead}
                      onClick={() =>
                        setDialogMode({ kind: "detail", schedule })
                      }
                    >
                      <span className="home-schedule-prompt-text">
                        {promptLead}
                      </span>
                    </button>

                    <div className="home-schedule-meta">
                      <CharacterAvatar
                        character={{
                          name: display?.characterName || targetTitle || "W",
                          iconPath: display?.characterIconPath || "",
                        }}
                        size="tiny"
                        className="home-schedule-avatar"
                      />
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
                      {targetMetaParts.length > 0 ? (
                        <span className="home-schedule-meta-sep">
                          · {targetMetaParts.join(" · ")}
                        </span>
                      ) : null}
                      {schedule.trigger.kind === "cron" ? (
                        <span
                          className="home-schedule-meta-sep home-schedule-cron schedule-mono"
                          title={`${schedule.trigger.expression} UTC`}
                        >
                          · {schedule.trigger.expression} UTC
                        </span>
                      ) : null}
                    </div>
                  </div>

                  <div className="home-schedule-aside">
                    <div
                      className="home-schedule-next"
                      title={
                        effectiveNextAt
                          ? formatUtcDateTime(effectiveNextAt)
                          : undefined
                      }
                    >
                      {effectiveNextAt ? (
                        <>
                          <span className="home-schedule-next-time">
                            {formatCompactScheduleMoment(effectiveNextAt)}
                          </span>
                          {retrying ? (
                            <span className="home-schedule-retry-tag">
                              Retry
                            </span>
                          ) : null}
                        </>
                      ) : (
                        <span
                          className={`schedule-status-badge tone-${defState.tone}`}
                        >
                          {defState.label}
                        </span>
                      )}
                    </div>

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
                        <span className="home-schedule-run-time">
                          {formatCompactScheduleMoment(
                            schedule.latestRun.firedAt,
                          )}
                        </span>
                      </button>
                    ) : null}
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

      <span className="sr-only" role="status" aria-live="polite">
        {liveAnnouncement}
      </span>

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
