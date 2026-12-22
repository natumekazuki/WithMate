import { useEffect, useMemo, useRef, useState } from "react";
import type { SessionSchedule } from "../../src-shared/session/session-schedule.js";
import {
  scheduleActionText,
  scheduleLinkTitle,
  schedulePromptSummary,
} from "../../src-shared/session/session-schedule-label.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import { getWithMateApi } from "../app/renderer-withmate-api.js";
import { showOpenPathFeedback } from "../file-explorer/open-path-result.js";
import { sessionContextMenuTrigger } from "../ui/session-context-menu-trigger.js";
import { CommandRuns } from "../schedules/CommandRuns.js";
import { ErrorDetailsButton } from "../ui/error-details.js";
import { LoadError } from "../ui/load-error.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import {
  ScheduleActionButton,
  ScheduleSelect,
} from "../schedules/ScheduleControls.js";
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
  sessionTargetKey,
  type ScheduleStatusFilter,
} from "../schedules/schedule-projection.js";
import {
  formatLocalDateTime,
  getLocalTimeZoneName,
} from "../schedules/schedule-time.js";
import {
  ScheduleDetailDialog,
  type ScheduleBackgroundFailure,
  type ScheduleDialogMode,
} from "../schedules/ScheduleDetailDialog.js";
import {
  ScheduleSessionPicker,
  type ScheduleSessionPickerItem,
} from "../schedules/ScheduleSessionPicker.js";
import {
  useHomeSchedules,
  type HomeSchedulesApi,
} from "../schedules/use-home-schedules.js";

/** Home の Schedules パネルが受け取る検索語、対象絞り込み、および外部遷移の通知。 */
export type HomeSchedulesPanelProps = {
  api?: HomeSchedulesApi | null;
  searchText: string;
  selectedTarget: SessionTarget | null;
  executionId?: string;
  scheduleLink?: { schedule: SessionSchedule; consume: () => void };
  navigationToken?: number;
  onViewInteraction?: () => void;
  onChangeSelectedTarget: (target: SessionTarget | null) => void;
};

/** HomeRightPane から予約機能へまとめて渡す、検索語以外の表示・遷移状態。 */
export type HomeSchedulesFeatureProps = Omit<
  HomeSchedulesPanelProps,
  "api" | "searchText"
>;

/** 有効期間が設定された予約の一覧表示用ラベルとフル表記ツールチップを組み立てる。 */
function formatCompactScheduleWindow(
  startsAt: string | null,
  endsAt: string | null,
  localTimeZoneName: string,
): { label: string; title: string } | null {
  if (!startsAt && !endsAt) return null;
  if (startsAt && endsAt) {
    return {
      label: `${formatLocalDateTime(startsAt)} – ${formatLocalDateTime(endsAt)}`,
      title: `Start ${formatLocalDateTime(startsAt)} ${localTimeZoneName} · End ${formatLocalDateTime(endsAt)} ${localTimeZoneName}`,
    };
  }
  if (startsAt) {
    return {
      label: `From ${formatLocalDateTime(startsAt)}`,
      title: `Start ${formatLocalDateTime(startsAt)} ${localTimeZoneName}`,
    };
  }
  return {
    label: `Until ${formatLocalDateTime(endsAt!)}`,
    title: `End ${formatLocalDateTime(endsAt!)} ${localTimeZoneName}`,
  };
}

const BACKGROUND_OPERATION_LABELS: Record<
  ScheduleBackgroundFailure["operation"],
  string
> = {
  update: "Save",
  pause: "Pause",
  resume: "Resume",
  cancel: "Cancel",
};

/** 閉じたダイアログの操作結果から、操作種別と確定失敗・未確認を区別した短いラベルを作る。 */
function formatBackgroundFailureLabel(
  failure: Pick<ScheduleBackgroundFailure, "operation" | "effect">,
): string {
  const action = BACKGROUND_OPERATION_LABELS[failure.operation];
  return failure.effect === "unknown"
    ? `${action} Unconfirmed`
    : `${action} Failed`;
}

/** 全 Session の予約を次回実行順で一覧管理し、対象・状態絞り込みと詳細/編集モーダルを提供する。 */
export function HomeSchedulesPanel({
  api = getWithMateApi(),
  searchText,
  selectedTarget,
  executionId,
  scheduleLink,
  navigationToken = 0,
  onViewInteraction,
  onChangeSelectedTarget,
}: HomeSchedulesPanelProps) {
  const [statusFilter, setStatusFilter] = useState<ScheduleStatusFilter>("all");
  const [showCommands, setShowCommands] = useState(() =>
    Boolean(executionId && selectedTarget),
  );
  const [dialogMode, setDialogMode] = useState<ScheduleDialogMode | null>(() =>
    executionId && selectedTarget
      ? {
          kind: "command",
          target: selectedTarget,
          executionId,
          initialResult: null,
          initialWaitingPosition: null,
          returnToSchedule: null,
        }
      : null,
  );
  const [dialogSessionKey, setDialogSessionKey] = useState(0);
  const [openTargetError, setOpenTargetError] = useState("");
  const [backgroundFailure, setBackgroundFailure] =
    useState<ScheduleBackgroundFailure | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState("");
  const localTimeZoneName = useMemo(() => getLocalTimeZoneName(), []);
  const dialogDirtyRef = useRef(false);
  const dialogKindRef = useRef<ScheduleDialogMode["kind"] | null>(
    dialogMode?.kind ?? null,
  );
  dialogKindRef.current = dialogMode?.kind ?? null;
  const lastNavigationTokenRef = useRef(scheduleLink ? -1 : navigationToken);
  const showDialog = Boolean(api && dialogMode);

  /** 一覧内から開く詳細やフォームも、ユーザーの新しい画面選択として通知する。 */
  const openDialog = (mode: ScheduleDialogMode) => {
    onViewInteraction?.();
    setDialogMode(mode);
  };

  // 外部 Session からの遷移時は詳細・取消・未編集フォームを閉じて指定先へ揃え、
  // 実行 ID 付きの完了通知遷移なら共通のコマンド実行詳細を直接開く。
  // 編集中の下書きがある場合は別 Session へ引き継いだり黙って破棄したりせず維持する。
  useEffect(() => {
    if (navigationToken === lastNavigationTokenRef.current) return;
    lastNavigationTokenRef.current = navigationToken;
    setOpenTargetError("");
    const keepDirtyDraft =
      (dialogKindRef.current === "new" || dialogKindRef.current === "edit") &&
      dialogDirtyRef.current;
    if (scheduleLink) {
      scheduleLink.consume();
      if (keepDirtyDraft) {
        showOpenPathFeedback(
          "Save or discard the current edits before opening a Schedule link.",
        );
        return;
      }
      setShowCommands(false);
      setDialogSessionKey((key) => key + 1);
      setDialogMode({ kind: "detail", schedule: scheduleLink.schedule });
      return;
    }
    if (executionId && selectedTarget) {
      if (!keepDirtyDraft) {
        setShowCommands(true);
        setStatusFilter("all");
        // 外部の完了通知から別詳細へ切り替える際はダイアログを別インスタンスにし、
        // 旧実行の表示・フォーカス・進行中操作（Pause/Resume や Copy 等）の漏れ込みを防ぐ。
        setDialogSessionKey((key) => key + 1);
        setDialogMode({
          kind: "command",
          target: selectedTarget,
          executionId,
          initialResult: null,
          initialWaitingPosition: null,
          returnToSchedule: null,
        });
      }
      return;
    }
    setShowCommands(false);
    if (!keepDirtyDraft) {
      setDialogMode(null);
    }
  }, [navigationToken, executionId, selectedTarget, scheduleLink]);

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

  /** 対象 Session ウィンドウ（Auxiliary の場合は所属 Main 内の該当会話）を世代照合付きで開く。 */
  const handleOpenTargetSession = async (target: SessionTarget) => {
    if (!api) return;
    setOpenTargetError("");
    try {
      await api.openScheduleRunConversation({ target, turnId: null });
    } catch (error) {
      setOpenTargetError(
        error instanceof Error
          ? error.message
          : "Could not open the target Session.",
      );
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

  /** 作成・編集・状態変更の確定後に通知を表示して一覧を再取得する。閉じたダイアログの結果では絞り込みを切り替えない。 */
  const handleMutated = (
    saved: SessionSchedule,
    announcement: string,
    dialogOpen: boolean,
  ) => {
    setBackgroundFailure((current) =>
      current?.schedule.id === saved.id ? null : current,
    );
    setLiveAnnouncement(announcement);
    refresh();
    // 新規作成時、別 Session で絞っていたら作成した対象へ切り替えて結果を見失わないようにする。
    if (
      dialogOpen &&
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
      aria-busy={!showCommands && pending}
    >
      <div className="home-schedules-toolbar">
        {api?.executeScheduledCommand ? (
          <ScheduleSelect
            className="home-schedules-filter-select"
            aria-label="Schedules View"
            value={showCommands ? "runs" : "schedules"}
            onChange={(event) => {
              onViewInteraction?.();
              setShowCommands(event.target.value === "runs");
              if (statusFilter !== "errors" && statusFilter !== "deleted")
                setStatusFilter("all");
            }}
          >
            <option value="schedules">Schedules</option>
            <option value="runs">Command Runs</option>
          </ScheduleSelect>
        ) : null}
        <ScheduleSessionPicker
          className="home-schedules-session-filter"
          ariaLabel="Filter By Session"
          items={filterTargetEntries}
          value={selectedTargetKey}
          allOptionLabel="All Sessions"
          emptyLabel="All Sessions"
          onOpen={retryTargets}
          onChange={(value) => {
            onViewInteraction?.();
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

        <ScheduleSelect
          className="home-schedules-filter-select"
          aria-label="Filter By Status"
          value={statusFilter}
          onChange={(event) => {
            onViewInteraction?.();
            setLiveAnnouncement("");
            setStatusFilter(event.target.value as ScheduleStatusFilter);
          }}
        >
          {SCHEDULE_STATUS_FILTER_OPTIONS.filter(
            (opt) =>
              !showCommands || ["all", "errors", "deleted"].includes(opt.value),
          ).map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </ScheduleSelect>

        <span className="home-schedules-tz">{localTimeZoneName}</span>

        <button
          type="button"
          className="launch-toggle compact home-create-button home-schedules-new-button"
          aria-label="New Schedule"
          title="New Schedule"
          disabled={!api}
          onClick={() =>
            openDialog({ kind: "new", initialTarget: selectedTarget })
          }
        >
          <span className="home-create-icon" aria-hidden="true">
            {renderHomePlusIcon()}
          </span>
          <span className="sr-only">New Schedule</span>
        </button>
      </div>

      {!showCommands && pending && schedules === null ? (
        <div className="home-schedules-feedback">
          <LoadingIndicator label="Loading Schedules" />
        </div>
      ) : null}

      {!showCommands && error ? (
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

      {!showCommands && openTargetError ? (
        <div className="home-schedules-feedback">
          <div className="schedule-inline-error" role="alert">
            <span>Could not open Session.</span>
            <ErrorDetailsButton
              label="Session Open Error Details"
              message={openTargetError}
            />
          </div>
        </div>
      ) : null}

      {backgroundFailure ? (
        <div className="home-schedules-feedback">
          <div className="schedule-inline-error" role="alert">
            <span>{formatBackgroundFailureLabel(backgroundFailure)}</span>
            <button
              type="button"
              className="home-schedule-session-link"
              disabled={dialogMode !== null}
              onClick={() => {
                const latest =
                  schedules?.find(
                    (item) => item.id === backgroundFailure.schedule.id,
                  ) ?? backgroundFailure.schedule;
                openDialog({
                  kind: "detail",
                  schedule: latest,
                });
                setBackgroundFailure(null);
              }}
            >
              {schedulePromptSummary(
                scheduleActionText(backgroundFailure.schedule.input),
                80,
              )}
            </button>
            <ErrorDetailsButton
              label="Schedule Action Error Details"
              message={backgroundFailure.message}
            />
          </div>
        </div>
      ) : null}

      {showCommands && api?.executeScheduledCommand ? (
        <CommandRuns
          api={api}
          target={selectedTarget}
          search={searchText}
          unconfirmedOnly={statusFilter === "errors"}
          deletedOnly={statusFilter === "deleted"}
          targetLabel={(target) =>
            formatTargetDisplayName(
              target,
              targetDisplayMap.get(sessionTargetKey(target)) ??
                targetOptions.find((item) =>
                  isSameSessionTarget(item.target, target),
                ),
            )
          }
          onSelectCommand={({ result, waitingPosition }) =>
            openDialog({
              kind: "command",
              target: result.target,
              executionId: result.executionId,
              initialResult: result,
              initialWaitingPosition: waitingPosition,
              returnToSchedule: null,
            })
          }
        />
      ) : (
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
                const promptLead = scheduleLinkTitle(schedule);
                const share = schedule.deleted
                  ? {}
                  : sessionContextMenuTrigger((point) => {
                      const failure = "Schedule link could not be copied.";
                      void api
                        ?.showScheduleShareMenu?.({
                          target: {
                            kind: "schedule",
                            id: schedule.id,
                            target: schedule.target,
                          },
                          point,
                        })
                        .then((result) => {
                          if (result.status === "failed")
                            showOpenPathFeedback(result.message);
                        })
                        .catch(() => showOpenPathFeedback(failure));
                    });
                const windowMeta = formatCompactScheduleWindow(
                  schedule.startsAt,
                  schedule.endsAt,
                  localTimeZoneName,
                );

                return (
                  <article
                    key={schedule.id}
                    className="home-schedule-row"
                    role="listitem"
                    {...share}
                  >
                    <div className="home-schedule-main">
                      <button
                        type="button"
                        className="home-schedule-prompt-button"
                        title={promptLead}
                        onClick={() => openDialog({ kind: "detail", schedule })}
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
                              void handleOpenTargetSession(schedule.target)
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
                        {"command" in schedule.input ? (
                          <span className="home-schedule-meta-sep">
                            · Command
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
                      {windowMeta ? (
                        <div
                          className="home-schedule-window"
                          title={windowMeta.title}
                        >
                          {windowMeta.label}
                        </div>
                      ) : null}
                    </div>

                    <div className="home-schedule-aside">
                      <div
                        className="home-schedule-next"
                        title={
                          effectiveNextAt
                            ? `${formatLocalDateTime(effectiveNextAt)} ${localTimeZoneName}`
                            : undefined
                        }
                      >
                        {effectiveNextAt ? (
                          <>
                            <span className="home-schedule-next-time">
                              {formatLocalDateTime(effectiveNextAt)}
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

                      {schedule.unconfirmedRun ? (
                        <span className="schedule-status-badge tone-warning">
                          Unconfirmed Error
                        </span>
                      ) : null}
                      {schedule.latestRun && lastRunStatus ? (
                        <div className="home-schedule-last-run">
                          <span
                            className={`schedule-status-badge tone-${lastRunStatus.tone}`}
                          >
                            {lastRunStatus.label}
                          </span>
                          <span className="home-schedule-run-time">
                            {formatLocalDateTime(schedule.latestRun.firedAt)}
                          </span>
                        </div>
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
              <ScheduleActionButton
                label="Load More Schedules"
                icon="more"
                busy={loadingMore}
                onClick={loadMore}
              />
            </div>
          ) : null}
        </div>
      )}

      <span className="sr-only" role="status" aria-live="polite">
        {liveAnnouncement}
      </span>

      {api && dialogMode ? (
        <ScheduleDetailDialog
          key={dialogSessionKey}
          api={api}
          mode={dialogMode}
          targetOptions={targetOptions}
          targetDisplayMap={targetDisplayMap}
          targetsPending={targetsPending}
          targetsError={targetsError}
          onRetryTargets={retryTargets}
          onDirtyChange={(dirty) => {
            dialogDirtyRef.current = dirty;
          }}
          onChangeMode={setDialogMode}
          onMutated={handleMutated}
          onCommandQueued={(target) => {
            if (selectedTarget && !isSameSessionTarget(selectedTarget, target))
              onChangeSelectedTarget(target);
            setLiveAnnouncement("Command Queued");
            setDialogMode(null);
            dialogDirtyRef.current = false;
            setShowCommands(true);
          }}
          onBackgroundFailure={(failure) => {
            setBackgroundFailure(failure);
            refresh();
          }}
          onOpenRunConversation={handleOpenRunConversation}
          onClose={() => {
            dialogDirtyRef.current = false;
            setDialogMode(null);
          }}
        />
      ) : null}
    </section>
  );
}
