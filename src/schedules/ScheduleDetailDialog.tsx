import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type {
  SessionSchedule,
  SessionScheduleRun,
} from "../../src-shared/session/session-schedule.js";
import { nextSessionScheduleOccurrence } from "../../src-shared/session/session-schedule-trigger.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import type {
  SessionScheduleTargetDisplay,
  SessionScheduleTargetOption,
  SessionScheduleWindowApi,
} from "../../src-shared/session/session-schedule-window-contract.js";
import { LaunchDialogShell } from "../launch/launch-dialog-shell.js";
import { useDialogA11y } from "../ui/a11y.js";
import { ButtonContent } from "../ui/button-content.js";
import { CloseButton } from "../ui/close-button.js";
import { ErrorDetailsButton } from "../ui/error-details.js";
import { LoadError } from "../ui/load-error.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import {
  formatRegistrarLabel,
  formatScheduleDefinitionState,
  formatScheduleRunStatus,
  formatTargetDisplayName,
  getActiveRetryAt,
  isScheduleFinished,
  schedulePromptSummary,
  sessionTargetKey,
} from "./schedule-projection.js";
import {
  defaultOnceLocalDateTimeInput,
  formatLocalDateTime,
  formatUtcDateTime,
  getLocalTimeZoneInfo,
  previewScheduleTrigger,
  toLocalDateTimeInputValue,
} from "./schedule-time.js";
import {
  fetchSchedulePages,
  mergeSchedulePageItems,
} from "./use-home-schedules.js";

const RUN_HISTORY_PAGE_LIMIT = 20;

/** 実行履歴の一試行を一意に識別するキーを返す。 */
function scheduleRunKey(run: SessionScheduleRun): string {
  return `${run.occurrenceAt}#${run.attempt}`;
}

/** 予約モーダルの表示モード。 */
export type ScheduleDialogMode =
  | { kind: "new"; initialTarget: SessionTarget | null }
  | { kind: "detail"; schedule: SessionSchedule }
  | { kind: "edit"; schedule: SessionSchedule }
  | { kind: "cancel"; schedule: SessionSchedule };

/** 予約詳細・作成・編集・取消モーダルの入力契約。 */
export type ScheduleDetailDialogProps = {
  api: SessionScheduleWindowApi;
  mode: ScheduleDialogMode;
  targetOptions: readonly SessionScheduleTargetOption[];
  targetDisplayMap: ReadonlyMap<string, SessionScheduleTargetDisplay>;
  targetsPending: boolean;
  targetsError: string;
  onRetryTargets: () => void;
  onChangeMode: (next: ScheduleDialogMode) => void;
  onMutated: (schedule: SessionSchedule, announcement: string) => void;
  onOpenRunConversation: (
    target: SessionTarget,
    turnId: string | null,
  ) => Promise<void>;
  onClose: () => void;
};

/** 予約の詳細確認・履歴閲覧・新規作成・編集・一時停止/再開・取消を共通ダイアログで提供する。 */
export function ScheduleDetailDialog({
  api,
  mode,
  targetOptions,
  targetDisplayMap,
  targetsPending,
  targetsError,
  onRetryTargets,
  onChangeMode,
  onMutated,
  onOpenRunConversation,
  onClose,
}: ScheduleDetailDialogProps) {
  const headingId = useId();
  const promptInputRef = useRef<HTMLTextAreaElement>(null);
  const sessionSelectRef = useRef<HTMLSelectElement>(null);
  const closeFocusRef = useRef<HTMLButtonElement>(null);
  const tzInfo = useMemo(() => getLocalTimeZoneInfo(), []);

  // フォーム編集用の下書き状態
  const [createId, setCreateId] = useState<string>(() => crypto.randomUUID());
  /** 新規作成の下書きが変更されたら別試行として新しい予約 ID を発行する。 */
  const markNewDraftChanged = () => {
    if (mode.kind === "new") setCreateId(crypto.randomUUID());
  };
  const [selectedTargetKey, setSelectedTargetKey] = useState<string>("");
  const [prompt, setPrompt] = useState("");
  const [triggerKind, setTriggerKind] = useState<"once" | "cron">("once");
  const [onceInput, setOnceInput] = useState(() =>
    defaultOnceLocalDateTimeInput(),
  );
  const [cronInput, setCronInput] = useState("0 * * * *");
  const [initialEditTrigger, setInitialEditTrigger] = useState<{
    kind: "once" | "cron";
    value: string;
  } | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string>("");

  // 実行履歴（list_runs）の取得状態
  const [runs, setRuns] = useState<SessionScheduleRun[]>([]);
  const [runsTotal, setRunsTotal] = useState(0);
  const [runsNextOffset, setRunsNextOffset] = useState<number | null>(null);
  const [runsPending, setRunsPending] = useState(false);
  const [runsError, setRunsError] = useState("");
  const [runsReloadTick, setRunsReloadTick] = useState(0);
  const [openingRunKey, setOpeningRunKey] = useState<string | null>(null);
  const [openRunError, setOpenRunError] = useState("");

  const activeSchedule = mode.kind === "new" ? null : mode.schedule;
  const activeScheduleId = activeSchedule?.id ?? null;
  const latestDetailScheduleRef = useRef<SessionSchedule | null>(null);
  latestDetailScheduleRef.current =
    mode.kind === "detail" ? mode.schedule : null;
  const onChangeModeRef = useRef(onChangeMode);
  onChangeModeRef.current = onChangeMode;
  const runsGenerationRef = useRef(0);
  const runsLoadedPagesRef = useRef(1);
  const runsLoadingMoreRef = useRef(false);
  const prevDetailIdRef = useRef<string | null>(null);

  // 新規／編集モードへ入った時に下書きを初期化する。
  useEffect(() => {
    setActionError("");
    setOpenRunError("");
    if (mode.kind === "new") {
      setCreateId(crypto.randomUUID());
      setSelectedTargetKey(
        mode.initialTarget ? sessionTargetKey(mode.initialTarget) : "",
      );
      setPrompt("");
      setTriggerKind("once");
      setOnceInput(defaultOnceLocalDateTimeInput());
      setCronInput("0 * * * *");
      setInitialEditTrigger(null);
    } else if (mode.kind === "edit") {
      const s = mode.schedule;
      setSelectedTargetKey(sessionTargetKey(s.target));
      setPrompt(s.input.userMessage);
      if (s.trigger.kind === "cron") {
        setTriggerKind("cron");
        setCronInput(s.trigger.expression);
        setOnceInput(defaultOnceLocalDateTimeInput());
        setInitialEditTrigger({ kind: "cron", value: s.trigger.expression });
      } else {
        const initialOnce = toLocalDateTimeInputValue(s.trigger.at);
        setTriggerKind("once");
        setOnceInput(initialOnce);
        setCronInput("0 * * * *");
        setInitialEditTrigger({ kind: "once", value: initialOnce });
      }
    } else {
      setInitialEditTrigger(null);
    }
  }, [
    mode.kind,
    mode.kind === "new"
      ? mode.initialTarget
        ? sessionTargetKey(mode.initialTarget)
        : ""
      : mode.schedule.id,
  ]);

  // 詳細モード時に実行履歴を取得し、同じ予約に関する変更通知では開いているページ数を保って最新化する。
  useEffect(() => {
    if (mode.kind !== "detail" || !activeScheduleId) {
      prevDetailIdRef.current = null;
      runsGenerationRef.current += 1;
      runsLoadingMoreRef.current = false;
      return;
    }

    const detailChanged = prevDetailIdRef.current !== activeScheduleId;
    if (detailChanged) {
      prevDetailIdRef.current = activeScheduleId;
      runsLoadedPagesRef.current = 1;
      setRuns([]);
      setRunsTotal(0);
      setRunsNextOffset(null);
      setRunsError("");
    }

    /** 現在の予約定義と展開済みページ数分の実行履歴を先頭から再取得する。 */
    const loadDetailRuns = (refreshDefinition: boolean) => {
      const own = ++runsGenerationRef.current;
      runsLoadingMoreRef.current = false;
      setRunsPending(true);
      setRunsError("");
      void Promise.all([
        refreshDefinition
          ? api.executeSessionSchedule("get", { id: activeScheduleId })
          : Promise.resolve(null),
        fetchSchedulePages<SessionScheduleRun>({
          pageLimit: RUN_HISTORY_PAGE_LIMIT,
          loadedPageCount: runsLoadedPagesRef.current,
          getItemKey: scheduleRunKey,
          /** 対象予約の実行履歴を指定範囲で 1 ページ取得する。 */
          fetchPage: (offset, limit) =>
            api.executeSessionSchedule("list_runs", {
              id: activeScheduleId,
              offset,
              limit,
            }),
          /** この詳細再取得が最新世代のままか判定する。 */
          isCurrent: () => runsGenerationRef.current === own,
        }),
      ])
        .then(([latestSchedule, loaded]) => {
          if (!loaded || runsGenerationRef.current !== own) return;
          runsLoadedPagesRef.current = loaded.pageCount;
          const currentSchedule = latestDetailScheduleRef.current;
          if (
            latestSchedule &&
            currentSchedule &&
            (latestSchedule.revision !== currentSchedule.revision ||
              latestSchedule.updatedAt !== currentSchedule.updatedAt ||
              latestSchedule.state !== currentSchedule.state ||
              latestSchedule.nextAt !== currentSchedule.nextAt ||
              latestSchedule.latestRun?.status !==
                currentSchedule.latestRun?.status ||
              latestSchedule.latestRun?.retryAt !==
                currentSchedule.latestRun?.retryAt)
          ) {
            onChangeModeRef.current({
              kind: "detail",
              schedule: latestSchedule,
            });
          }
          setRuns(loaded.items);
          setRunsTotal(loaded.total);
          setRunsNextOffset(loaded.nextOffset);
          setRunsPending(false);
        })
        .catch((error) => {
          if (runsGenerationRef.current !== own) return;
          setRunsPending(false);
          setRunsError(
            error instanceof Error
              ? error.message
              : "Could not load run history.",
          );
        });
    };

    const unsubscribe = api.subscribeSessionSchedulesChanged((event) => {
      if (event?.scheduleId && event.scheduleId !== activeScheduleId) {
        return;
      }
      loadDetailRuns(true);
    });
    loadDetailRuns(false);
    return () => {
      runsGenerationRef.current += 1;
      runsLoadingMoreRef.current = false;
      unsubscribe();
    };
  }, [api, mode.kind, activeScheduleId, runsReloadTick]);

  /** 実行履歴の次ページを追加で読み込む。更新や別予約への切替後に遅れた応答は破棄する。 */
  const loadMoreRuns = async () => {
    if (
      !activeScheduleId ||
      runsNextOffset === null ||
      runsPending ||
      runsLoadingMoreRef.current
    ) {
      return;
    }
    const own = ++runsGenerationRef.current;
    runsLoadingMoreRef.current = true;
    setRunsPending(true);
    setRunsError("");
    try {
      const page = await api.executeSessionSchedule("list_runs", {
        id: activeScheduleId,
        offset: runsNextOffset,
        limit: RUN_HISTORY_PAGE_LIMIT,
      });
      if (runsGenerationRef.current !== own) return;
      setRuns((current) => {
        const merged = mergeSchedulePageItems(
          current,
          page.items,
          scheduleRunKey,
        );
        runsLoadedPagesRef.current = Math.max(
          runsLoadedPagesRef.current + 1,
          Math.ceil(merged.length / RUN_HISTORY_PAGE_LIMIT),
        );
        return merged;
      });
      setRunsTotal(page.total);
      setRunsNextOffset(page.nextOffset);
    } catch (error) {
      if (runsGenerationRef.current !== own) return;
      setRunsError(
        error instanceof Error
          ? error.message
          : "Could not load more run history.",
      );
    } finally {
      if (runsGenerationRef.current === own) {
        runsLoadingMoreRef.current = false;
        setRunsPending(false);
      }
    }
  };

  const canDismiss = busyAction === null;
  const { dialogRef, handleDialogKeyDown } = useDialogA11y<HTMLElement>({
    open: true,
    /** 操作中でなければダイアログを閉じる。 */
    onClose: () => {
      if (canDismiss) onClose();
    },
    initialFocusRef:
      mode.kind === "new"
        ? sessionSelectRef
        : mode.kind === "edit"
          ? promptInputRef
          : closeFocusRef,
    closeOnEscape:
      canDismiss && (mode.kind === "detail" || mode.kind === "cancel"),
  });

  const isEditTriggerUnchanged =
    mode.kind === "edit" &&
    initialEditTrigger !== null &&
    triggerKind === initialEditTrigger.kind &&
    (triggerKind === "cron"
      ? cronInput.trim() === initialEditTrigger.value.trim()
      : onceInput === initialEditTrigger.value);

  const triggerPreview = useMemo(() => {
    if (mode.kind !== "new" && mode.kind !== "edit") return null;
    if (mode.kind === "edit" && isEditTriggerUnchanged) {
      const originalTrigger = mode.schedule.trigger;
      const next = nextSessionScheduleOccurrence(originalTrigger, new Date());
      const nextAt = next ? next.toISOString() : null;
      return {
        status: "ok" as const,
        trigger: originalTrigger,
        nextAt,
        scheduledAt:
          originalTrigger.kind === "once" ? originalTrigger.at : (nextAt ?? ""),
        isPastOnce: originalTrigger.kind === "once" && nextAt === null,
      };
    }
    return previewScheduleTrigger(triggerKind, onceInput, cronInput);
  }, [
    mode.kind,
    mode.kind === "edit" ? mode.schedule.trigger : null,
    isEditTriggerUnchanged,
    triggerKind,
    onceInput,
    cronInput,
  ]);

  const selectedOption = useMemo(
    () =>
      targetOptions.find(
        (option) => sessionTargetKey(option.target) === selectedTargetKey,
      ) ?? null,
    [targetOptions, selectedTargetKey],
  );

  /** 新規作成または編集フォームを共有契約の create / update へ送信する。 */
  const handleSave = async () => {
    if (busyAction !== null) return;
    setActionError("");
    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt) {
      setActionError("Enter the prompt to run.");
      return;
    }
    if (
      !isEditTriggerUnchanged &&
      (!triggerPreview || triggerPreview.status === "invalid")
    ) {
      setActionError(
        triggerPreview?.status === "invalid"
          ? triggerPreview.message
          : "Enter a valid schedule trigger.",
      );
      return;
    }

    if (mode.kind === "new") {
      if (!triggerPreview || triggerPreview.status !== "ok") {
        setActionError("Enter a valid schedule trigger.");
        return;
      }
      const target =
        selectedOption?.target ??
        (mode.initialTarget &&
        sessionTargetKey(mode.initialTarget) === selectedTargetKey
          ? mode.initialTarget
          : null);
      if (!target) {
        setActionError("Select the Session that will run this schedule.");
        return;
      }
      setBusyAction("save");
      try {
        const saved = await api.executeSessionSchedule("create", {
          id: createId,
          target,
          trigger: triggerPreview.trigger,
          input: { userMessage: trimmedPrompt },
        });
        onMutated(saved, "Schedule Created");
        onChangeMode({ kind: "detail", schedule: saved });
      } catch (error) {
        setActionError(
          error instanceof Error ? error.message : "Could not create schedule.",
        );
      } finally {
        setBusyAction(null);
      }
      return;
    }

    if (mode.kind === "edit") {
      setBusyAction("save");
      try {
        const saved = await api.executeSessionSchedule("update", {
          id: mode.schedule.id,
          expectedRevision: mode.schedule.revision,
          ...(!isEditTriggerUnchanged && triggerPreview?.status === "ok"
            ? { trigger: triggerPreview.trigger }
            : {}),
          input: {
            ...mode.schedule.input,
            userMessage: trimmedPrompt,
          },
        });
        onMutated(saved, "Schedule Updated");
        onChangeMode({ kind: "detail", schedule: saved });
      } catch (error) {
        setActionError(
          error instanceof Error ? error.message : "Could not update schedule.",
        );
      } finally {
        setBusyAction(null);
      }
    }
  };

  /** Cron 予約の一時停止または再開を実行する。 */
  const handleTogglePause = async (schedule: SessionSchedule) => {
    if (busyAction !== null) return;
    const operation = schedule.state === "paused" ? "resume" : "pause";
    setBusyAction(operation);
    setActionError("");
    try {
      const saved = await api.executeSessionSchedule(operation, {
        id: schedule.id,
        expectedRevision: schedule.revision,
      });
      onMutated(
        saved,
        operation === "pause"
          ? "Schedule Paused · Accepted Turns Unchanged"
          : "Schedule Resumed",
      );
      onChangeMode({ kind: "detail", schedule: saved });
    } catch (error) {
      setActionError(
        error instanceof Error
          ? error.message
          : operation === "pause"
            ? "Could not pause schedule."
            : "Could not resume schedule.",
      );
    } finally {
      setBusyAction(null);
    }
  };

  /** 予約の取消を確定する。受付済み Turn 自体は取り消さない。 */
  const handleConfirmCancel = async (schedule: SessionSchedule) => {
    if (busyAction !== null) return;
    setBusyAction("cancel");
    setActionError("");
    try {
      const saved = await api.executeSessionSchedule("cancel", {
        id: schedule.id,
        expectedRevision: schedule.revision,
      });
      onMutated(saved, "Schedule Canceled · Accepted Turns Unchanged");
      onChangeMode({ kind: "detail", schedule: saved });
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : "Could not cancel schedule.",
      );
    } finally {
      setBusyAction(null);
    }
  };

  /** 試行履歴から実際の対応 Turn・会話を開く。 */
  const handleOpenRun = async (
    target: SessionTarget,
    run: SessionScheduleRun,
  ) => {
    const key = `${run.occurrenceAt}:${run.attempt}`;
    if (openingRunKey !== null) return;
    setOpeningRunKey(key);
    setOpenRunError("");
    try {
      await onOpenRunConversation(target, run.turnId);
    } catch (error) {
      setOpenRunError(
        error instanceof Error
          ? error.message
          : "Could not open the target Session conversation.",
      );
    } finally {
      setOpeningRunKey(null);
    }
  };

  /** 予約詳細と実行履歴の本文・フッターを組み立てる。 */
  const renderDetail = (schedule: SessionSchedule) => {
    const targetDisplay = targetDisplayMap.get(
      sessionTargetKey(schedule.target),
    );
    const targetName = formatTargetDisplayName(schedule.target, targetDisplay);
    const targetKindLabel =
      schedule.target.kind === "auxiliary" ? "Auxiliary" : "Main";
    const targetAvailabilityNote =
      targetDisplay && !targetDisplay.exists
        ? "Removed Session"
        : targetDisplay && !targetDisplay.currentIncarnation
          ? "Previous Session Incarnation"
          : null;
    const defState = formatScheduleDefinitionState(schedule);
    const activeRetryAt = getActiveRetryAt(schedule);
    const finished = isScheduleFinished(schedule);
    const canManage = schedule.state !== "canceled" && !finished;
    const canPauseOrResume =
      schedule.trigger.kind === "cron" && schedule.state !== "canceled";
    const latestRunActive =
      schedule.latestRun &&
      (schedule.latestRun.status === "queued" ||
        schedule.latestRun.status === "running");

    return {
      title: "Schedule Details",
      subtitle: `${targetName} · ${targetKindLabel}${targetAvailabilityNote ? ` · ${targetAvailabilityNote}` : ""}`,
      body: (
        <div className="schedule-dialog-body">
          <section className="schedule-dialog-section">
            <span className="schedule-field-label">Prompt</span>
            <p className="schedule-prompt-full">{schedule.input.userMessage}</p>
          </section>

          <section className="schedule-meta-grid">
            <div>
              <span className="schedule-field-label">Trigger</span>
              {schedule.trigger.kind === "cron" ? (
                <p className="schedule-mono">
                  {schedule.trigger.expression} · UTC
                </p>
              ) : (
                <div>
                  <p>{formatLocalDateTime(schedule.trigger.at)}</p>
                  <p className="schedule-sub schedule-mono">
                    {formatUtcDateTime(schedule.trigger.at)}
                  </p>
                </div>
              )}
            </div>
            <div>
              <span className="schedule-field-label">
                {activeRetryAt ? "Next Retry" : "Next Run"}
              </span>
              {activeRetryAt ? (
                <div>
                  <p>{formatLocalDateTime(activeRetryAt)}</p>
                  <p className="schedule-sub schedule-mono">
                    {formatUtcDateTime(activeRetryAt)}
                  </p>
                  {schedule.nextAt && schedule.nextAt !== activeRetryAt ? (
                    <p className="schedule-sub">
                      Regular Schedule: {formatLocalDateTime(schedule.nextAt)}
                    </p>
                  ) : null}
                </div>
              ) : schedule.state === "active" && schedule.nextAt ? (
                <div>
                  <p>{formatLocalDateTime(schedule.nextAt)}</p>
                  <p className="schedule-sub schedule-mono">
                    {formatUtcDateTime(schedule.nextAt)}
                  </p>
                </div>
              ) : (
                <p className="schedule-muted">—</p>
              )}
            </div>
            <div>
              <span className="schedule-field-label">Schedule Status</span>
              <p>
                <span className={`schedule-status-badge tone-${defState.tone}`}>
                  {defState.label}
                </span>
              </p>
            </div>
            <div>
              <span className="schedule-field-label">Created By</span>
              <p className="schedule-wrap-text">
                {formatRegistrarLabel(schedule.registrar, targetDisplayMap)}
              </p>
            </div>
          </section>

          {schedule.pauseReason ? (
            <div className="schedule-notice tone-warning" role="status">
              <strong>Paused By WithMate:</strong> {schedule.pauseReason}
            </div>
          ) : null}

          {schedule.state !== "active" && latestRunActive ? (
            <div className="schedule-notice tone-info" role="status">
              An already accepted turn (
              {schedule.latestRun?.turnId
                ? `Turn ${schedule.latestRun.turnId}`
                : "Queued"}
              ) is still {schedule.latestRun?.status}. Manage that turn inside
              the Session window.
            </div>
          ) : null}

          <section className="schedule-dialog-section">
            <div className="schedule-section-head">
              <h3>Run History</h3>
              <span className="schedule-sub">
                {runsTotal.toLocaleString("en-US")} Runs
              </span>
            </div>
            {runsPending && runs.length === 0 ? (
              <LoadingIndicator label="Loading Run History" inline />
            ) : null}
            {runsError ? (
              <LoadError
                message={runsError}
                onRetry={() => setRunsReloadTick((tick) => tick + 1)}
              />
            ) : null}
            {openRunError ? (
              <div className="schedule-inline-error" role="alert">
                <span>Could not open conversation.</span>
                <ErrorDetailsButton
                  label="Conversation Open Error Details"
                  message={openRunError}
                />
              </div>
            ) : null}
            {runs.length > 0 ? (
              <ul className="schedule-run-list">
                {runs.map((run) => {
                  const runKey = `${run.occurrenceAt}:${run.attempt}`;
                  const statusInfo = formatScheduleRunStatus(run, {
                    allowRetrying: schedule.state === "active",
                  });
                  const isOpening = openingRunKey === runKey;
                  const canOpenConversation =
                    run.turnId !== null &&
                    (!targetDisplay ||
                      (targetDisplay.exists &&
                        targetDisplay.currentIncarnation));
                  return (
                    <li key={runKey} className="schedule-run-item">
                      <div className="schedule-run-main">
                        <div className="schedule-run-header">
                          <span
                            className={`schedule-status-badge tone-${statusInfo.tone}`}
                          >
                            {statusInfo.label}
                          </span>
                          {run.attempt > 1 ? (
                            <span className="schedule-attempt-tag">
                              Attempt {run.attempt}
                            </span>
                          ) : null}
                          {run.turnId ? (
                            <span className="schedule-sub schedule-mono">
                              Turn {run.turnId}
                            </span>
                          ) : (
                            <span className="schedule-sub">Not Started</span>
                          )}
                        </div>
                        <div className="schedule-run-times">
                          <span>{formatLocalDateTime(run.firedAt)}</span>
                          <span className="schedule-sub schedule-mono">
                            {formatUtcDateTime(run.firedAt)}
                          </span>
                        </div>
                        {run.reason ? (
                          <p className="schedule-run-reason">{run.reason}</p>
                        ) : null}
                        {schedule.state === "active" && run.retryAt ? (
                          <p className="schedule-run-retry">
                            Next Attempt: {formatLocalDateTime(run.retryAt)} (
                            <span className="schedule-mono">
                              {formatUtcDateTime(run.retryAt)}
                            </span>
                            )
                          </p>
                        ) : null}
                      </div>
                      {canOpenConversation ? (
                        <button
                          type="button"
                          className="drawer-toggle compact secondary schedule-run-open-button"
                          disabled={openingRunKey !== null}
                          aria-busy={isOpening || undefined}
                          onClick={() =>
                            void handleOpenRun(schedule.target, run)
                          }
                        >
                          <ButtonContent
                            busy={isOpening}
                            busyLabel="Opening Conversation"
                          >
                            View Turn
                          </ButtonContent>
                        </button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            ) : null}
            {runsNextOffset !== null ? (
              <div className="schedule-run-more">
                <button
                  type="button"
                  className="drawer-toggle compact secondary"
                  disabled={runsPending}
                  aria-busy={runsPending || undefined}
                  onClick={() => void loadMoreRuns()}
                >
                  <ButtonContent busy={runsPending}>Load More</ButtonContent>
                </button>
              </div>
            ) : null}
          </section>
        </div>
      ),
      footer: (
        <div className="schedule-dialog-footer">
          <div className="schedule-dialog-footer-left">
            {canManage ? (
              <button
                type="button"
                className="drawer-toggle compact danger"
                disabled={busyAction !== null}
                onClick={() => {
                  setActionError("");
                  onChangeMode({ kind: "cancel", schedule });
                }}
              >
                Cancel Schedule
              </button>
            ) : null}
            {actionError ? (
              <div className="schedule-inline-error" role="alert">
                <span>Action Failed</span>
                <ErrorDetailsButton
                  label="Schedule Action Error Details"
                  message={actionError}
                />
              </div>
            ) : null}
          </div>
          <div className="schedule-dialog-footer-right">
            {canPauseOrResume ? (
              <button
                type="button"
                className="drawer-toggle compact secondary"
                disabled={busyAction !== null}
                aria-busy={
                  busyAction === "pause" || busyAction === "resume" || undefined
                }
                onClick={() => void handleTogglePause(schedule)}
              >
                <ButtonContent
                  busy={busyAction === "pause" || busyAction === "resume"}
                >
                  {schedule.state === "paused" ? "Resume" : "Pause"}
                </ButtonContent>
              </button>
            ) : null}
            {canManage ? (
              <button
                type="button"
                className="start-session-button"
                disabled={busyAction !== null}
                onClick={() => {
                  setActionError("");
                  onChangeMode({ kind: "edit", schedule });
                }}
              >
                Edit
              </button>
            ) : (
              <button
                ref={closeFocusRef}
                type="button"
                className="drawer-toggle compact secondary"
                onClick={onClose}
              >
                Close
              </button>
            )}
          </div>
        </div>
      ),
    };
  };

  /** 新規作成または編集フォームの本文・フッターを組み立てる。 */
  const renderForm = (editing: boolean) => {
    const editTargetDisplay =
      editing && activeSchedule
        ? targetDisplayMap.get(sessionTargetKey(activeSchedule.target))
        : undefined;
    const editTargetLabel =
      editing && activeSchedule
        ? `${formatTargetDisplayName(activeSchedule.target, editTargetDisplay)} · ${activeSchedule.target.kind === "auxiliary" ? "Auxiliary" : "Main"}`
        : "";
    const initialTargetInOptions =
      mode.kind === "new" &&
      mode.initialTarget &&
      targetOptions.some(
        (opt) =>
          sessionTargetKey(opt.target) ===
          sessionTargetKey(mode.initialTarget!),
      );
    const initialTargetFallbackDisplay =
      mode.kind === "new" && mode.initialTarget && !initialTargetInOptions
        ? targetDisplayMap.get(sessionTargetKey(mode.initialTarget))
        : undefined;

    return {
      title: editing ? "Edit Schedule" : "New Schedule",
      subtitle: editing
        ? editTargetLabel
        : `Times Shown In ${tzInfo.displayLabel}`,
      body: (
        <form
          id="schedule-editor-form"
          className="schedule-dialog-body schedule-form"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSave();
          }}
        >
          <div className="schedule-field">
            <label
              className="schedule-field-label"
              htmlFor="schedule-form-session"
            >
              Session
            </label>
            {editing ? (
              <p className="schedule-static-value">{editTargetLabel}</p>
            ) : (
              <>
                <select
                  id="schedule-form-session"
                  ref={sessionSelectRef}
                  className="launch-field-input schedule-select"
                  aria-label="Schedule Session"
                  value={selectedTargetKey}
                  disabled={busyAction !== null}
                  onChange={(event) => {
                    markNewDraftChanged();
                    setSelectedTargetKey(event.target.value);
                    setActionError("");
                  }}
                >
                  <option value="">Select Session</option>
                  {mode.kind === "new" &&
                  mode.initialTarget &&
                  !initialTargetInOptions ? (
                    <option value={sessionTargetKey(mode.initialTarget)}>
                      {formatTargetDisplayName(
                        mode.initialTarget,
                        initialTargetFallbackDisplay,
                      )}
                      {mode.initialTarget.kind === "auxiliary"
                        ? " · Auxiliary"
                        : ""}
                    </option>
                  ) : null}
                  {targetOptions.map((option) => {
                    const key = sessionTargetKey(option.target);
                    const label = formatTargetDisplayName(
                      option.target,
                      option,
                    );
                    const suffixParts = [
                      option.target.kind === "auxiliary" ? "Auxiliary" : "Main",
                      option.characterName || null,
                      option.isOpen ? null : "Closed",
                    ].filter(Boolean);
                    return (
                      <option key={key} value={key}>
                        {label} · {suffixParts.join(" · ")}
                      </option>
                    );
                  })}
                </select>
                {targetsPending && targetOptions.length === 0 ? (
                  <LoadingIndicator label="Loading Sessions" inline />
                ) : null}
                {targetsError ? (
                  <LoadError message={targetsError} onRetry={onRetryTargets} />
                ) : null}
              </>
            )}
          </div>

          <div className="schedule-field">
            <label
              className="schedule-field-label"
              htmlFor="schedule-form-prompt"
            >
              Prompt
            </label>
            <textarea
              id="schedule-form-prompt"
              ref={promptInputRef}
              className="launch-field-input schedule-textarea"
              aria-label="Schedule Prompt"
              rows={5}
              value={prompt}
              disabled={busyAction !== null}
              onChange={(event) => {
                markNewDraftChanged();
                setPrompt(event.target.value);
                setActionError("");
              }}
            />
          </div>

          <div className="schedule-field">
            <span className="schedule-field-label">Trigger</span>
            <div
              className="schedule-trigger-toggle"
              role="group"
              aria-label="Trigger Type"
            >
              <button
                type="button"
                aria-pressed={triggerKind === "once"}
                disabled={busyAction !== null}
                onClick={() => {
                  markNewDraftChanged();
                  setTriggerKind("once");
                  setActionError("");
                }}
              >
                Once
              </button>
              <button
                type="button"
                aria-pressed={triggerKind === "cron"}
                disabled={busyAction !== null}
                onClick={() => {
                  markNewDraftChanged();
                  setTriggerKind("cron");
                  setActionError("");
                }}
              >
                Cron (UTC)
              </button>
            </div>
          </div>

          {triggerKind === "once" ? (
            <div className="schedule-field">
              <label
                className="schedule-field-label"
                htmlFor="schedule-form-once"
              >
                Run At · {tzInfo.displayLabel}
              </label>
              <input
                id="schedule-form-once"
                type="datetime-local"
                className="launch-field-input"
                aria-label={`Run At In ${tzInfo.timeZone}`}
                value={onceInput}
                disabled={busyAction !== null}
                onChange={(event) => {
                  markNewDraftChanged();
                  setOnceInput(event.target.value);
                  setActionError("");
                }}
              />
            </div>
          ) : (
            <div className="schedule-field">
              <label
                className="schedule-field-label"
                htmlFor="schedule-form-cron"
              >
                Cron Expression (UTC)
              </label>
              <input
                id="schedule-form-cron"
                type="text"
                className="launch-field-input schedule-mono"
                aria-label="Cron Expression In UTC"
                spellCheck={false}
                value={cronInput}
                disabled={busyAction !== null}
                onChange={(event) => {
                  markNewDraftChanged();
                  setCronInput(event.target.value);
                  setActionError("");
                }}
              />
              <span className="schedule-sub">
                Minute · Hour · Day · Month · Weekday (Evaluated In UTC)
              </span>
            </div>
          )}

          <div className="schedule-next-preview">
            <span className="schedule-field-label">Next Run</span>
            {triggerPreview?.status === "ok" ? (
              triggerPreview.nextAt ? (
                <div className="schedule-next-preview-values">
                  <span>{formatLocalDateTime(triggerPreview.nextAt)}</span>
                  <span className="schedule-sub schedule-mono">
                    {formatUtcDateTime(triggerPreview.nextAt)}
                  </span>
                </div>
              ) : (
                <div className="schedule-next-preview-values">
                  <span>{formatLocalDateTime(triggerPreview.scheduledAt)}</span>
                  <span className="schedule-sub schedule-mono">
                    {formatUtcDateTime(triggerPreview.scheduledAt)}
                  </span>
                  <span className="schedule-sub">
                    Selected time is in the past.
                  </span>
                </div>
              )
            ) : triggerPreview?.status === "invalid" ? (
              <span className="schedule-preview-error" role="status">
                {triggerPreview.message}
              </span>
            ) : null}
          </div>

          {editing ? (
            <p className="schedule-note">
              Changes apply to future runs. Already queued or running turns keep
              their accepted input.
            </p>
          ) : null}
        </form>
      ),
      footer: (
        <div className="schedule-dialog-footer">
          <div className="schedule-dialog-footer-left">
            <button
              type="button"
              className="drawer-toggle compact secondary"
              disabled={busyAction !== null}
              onClick={() => {
                if (editing && activeSchedule) {
                  onChangeMode({ kind: "detail", schedule: activeSchedule });
                } else {
                  onClose();
                }
              }}
            >
              Cancel
            </button>
            {actionError ? (
              <div className="schedule-inline-error" role="alert">
                <span>Save Failed</span>
                <ErrorDetailsButton
                  label="Schedule Save Error Details"
                  message={actionError}
                />
              </div>
            ) : null}
          </div>
          <div className="schedule-dialog-footer-right">
            <button
              type="submit"
              form="schedule-editor-form"
              className="start-session-button"
              disabled={busyAction !== null}
              aria-busy={busyAction === "save" || undefined}
            >
              <ButtonContent busy={busyAction === "save"}>
                {editing ? "Save Changes" : "Create Schedule"}
              </ButtonContent>
            </button>
          </div>
        </div>
      ),
    };
  };

  /** 予約取消の確認画面の本文・フッターを組み立てる。 */
  const renderCancel = (schedule: SessionSchedule) => {
    const targetDisplay = targetDisplayMap.get(
      sessionTargetKey(schedule.target),
    );
    const targetName = formatTargetDisplayName(schedule.target, targetDisplay);
    return {
      title: "Cancel Schedule",
      subtitle: targetName,
      body: (
        <div className="schedule-dialog-body">
          <p className="schedule-prompt-full">
            {schedulePromptSummary(schedule.input.userMessage)}
          </p>
          <p className="schedule-note">
            Future runs and pending retries will be canceled. Already queued or
            running turns will continue and can be managed in the Session
            window.
          </p>
        </div>
      ),
      footer: (
        <div className="schedule-dialog-footer">
          <div className="schedule-dialog-footer-left">
            <button
              ref={closeFocusRef}
              type="button"
              className="drawer-toggle compact secondary"
              disabled={busyAction !== null}
              onClick={() => onChangeMode({ kind: "detail", schedule })}
            >
              Keep Schedule
            </button>
            {actionError ? (
              <div className="schedule-inline-error" role="alert">
                <span>Cancel Failed</span>
                <ErrorDetailsButton
                  label="Schedule Cancel Error Details"
                  message={actionError}
                />
              </div>
            ) : null}
          </div>
          <div className="schedule-dialog-footer-right">
            <button
              type="button"
              className="drawer-toggle compact danger"
              disabled={busyAction !== null}
              aria-busy={busyAction === "cancel" || undefined}
              onClick={() => void handleConfirmCancel(schedule)}
            >
              <ButtonContent busy={busyAction === "cancel"}>
                Cancel Schedule
              </ButtonContent>
            </button>
          </div>
        </div>
      ),
    };
  };

  const view =
    mode.kind === "detail"
      ? renderDetail(mode.schedule)
      : mode.kind === "cancel"
        ? renderCancel(mode.schedule)
        : renderForm(mode.kind === "edit");

  const portalTarget =
    document.querySelector<HTMLElement>(".home-page") ?? document.body;

  return createPortal(
    <LaunchDialogShell
      dialogRef={dialogRef}
      dialogTabIndex={-1}
      className="launch-modal schedule-dialog-modal"
      dialogClassName="schedule-dialog"
      ariaLabelledBy={headingId}
      closeOnBackdropClick={false}
      onClose={() => {
        if (canDismiss) onClose();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (!event.nativeEvent.isComposing) handleDialogKeyDown(event);
      }}
      footer={view.footer}
    >
      <header className="schedule-dialog-head">
        <div className="schedule-dialog-head-copy">
          <h2 id={headingId}>{view.title}</h2>
          <p className="schedule-dialog-subtitle">{view.subtitle}</p>
        </div>
        <CloseButton
          ariaLabel="Close Schedule Dialog"
          onClose={() => {
            if (canDismiss) onClose();
          }}
        />
      </header>
      {view.body}
    </LaunchDialogShell>,
    portalTarget,
  );
}
