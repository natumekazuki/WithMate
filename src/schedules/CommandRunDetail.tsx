import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  isSessionCommandFailure,
  type SessionCommandResult,
} from "../../src-shared/session/session-command.js";
import type {
  SessionCommandWindowItem,
  SessionScheduleTargetDisplay,
  SessionScheduleTargetOption,
  SessionScheduleWindowApi,
} from "../../src-shared/session/session-schedule-window-contract.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import { ErrorDetailsButton } from "../ui/error-details.js";
import { LoadError } from "../ui/load-error.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import {
  canStopOrCancelCommandRun,
  commandRunActionErrorLabel,
  commandRunActionFailureHeading,
  commandRunControlLabel,
  commandRunControlOperation,
  executeCommandRunAction,
  isSessionCommandWindowItem,
  isUnconfirmedCommandActionResolved,
  type CommandRunActionError,
  type CommandRunActionOperation,
} from "./command-run-actions.js";
import { ScheduleActionButton } from "./ScheduleControls.js";
import {
  COMMAND_RESUME_LABELS,
  formatCommandRunBadge,
  formatTargetDisplayName,
  isSameSessionTarget,
  sessionTargetKey,
} from "./schedule-projection.js";
import { formatLocalDateTime } from "./schedule-time.js";

/** コマンド実行詳細の入力。対象個体と実行 ID を必須とし、既知のスナップショットがあれば先に表示する。 */
export type CommandRunDetailRequest = {
  target: SessionTarget;
  executionId: string;
  initialResult?: SessionCommandResult | null;
  initialWaitingPosition?: number | null;
};

/** 共通ダイアログ枠へ渡すコマンド実行詳細の表示構成。 */
export type CommandRunDetailView = {
  title: string;
  statusBadge: {
    label: string;
    tone: "running" | "success" | "warning" | "danger" | "muted";
  } | null;
  subtitle: string;
  body: ReactNode;
  footer: ReactNode;
  busy: boolean;
};

/** ダイアログ内でキーボード操作・Escape を受け取れる有効なフォーカス状態か判定する。 */
function isUsableDialogFocus(
  dialog: HTMLElement,
  element: Element | null,
): boolean {
  if (!element || !dialog.contains(element)) return false;
  if (element === dialog) return true;
  if (
    element instanceof HTMLElement &&
    "disabled" in element &&
    Boolean((element as HTMLButtonElement).disabled)
  ) {
    return false;
  }
  return true;
}

/** 単件コマンド実行の読取・変更通知購読・個別操作・コピーと詳細表示を組み立てる。 */
export function useCommandRunDetailView({
  api,
  request,
  targetOptions,
  targetDisplayMap,
  dialogRef,
  fallbackFocusRef,
  onBusyChange,
  onRetryAccepted,
}: {
  api: SessionScheduleWindowApi;
  request: CommandRunDetailRequest | null;
  targetOptions: readonly SessionScheduleTargetOption[];
  targetDisplayMap: ReadonlyMap<string, SessionScheduleTargetDisplay>;
  dialogRef: RefObject<HTMLElement | null>;
  fallbackFocusRef: RefObject<HTMLButtonElement | null>;
  onBusyChange?: (busy: boolean) => void;
  onRetryAccepted: (executionId: string) => void;
}): CommandRunDetailView | null {
  const target = request?.target ?? null;
  const executionId = request?.executionId ?? null;
  const targetKey = target ? sessionTargetKey(target) : "";
  const requestKey = request ? `${targetKey}:${request.executionId}` : "";

  const [itemState, setItemState] = useState<{
    key: string;
    value: SessionCommandWindowItem;
  } | null>(() =>
    request?.initialResult
      ? {
          key: requestKey,
          value: {
            result: request.initialResult,
            waitingPosition: request.initialWaitingPosition ?? null,
          },
        }
      : null,
  );
  const item = itemState?.key === requestKey ? itemState.value : null;
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [reloadTick, setReloadTick] = useState(0);
  const [busy, setBusy] = useState<CommandRunActionOperation | null>(null);
  const [actionError, setActionError] = useState<CommandRunActionError | null>(
    null,
  );
  const [copying, setCopying] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState("");
  const [copyAnnouncement, setCopyAnnouncement] = useState("");
  const [resolvedDisplay, setResolvedDisplay] =
    useState<SessionScheduleTargetDisplay | null>(null);

  const generationRef = useRef(0);
  const actionGenerationRef = useRef(0);
  const copyInFlightRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);
  const actionTriggerRef = useRef<HTMLButtonElement | null>(null);
  const wasInteractingRef = useRef(false);
  const prevRequestKeyRef = useRef(requestKey);
  const prevResultRef = useRef<SessionCommandResult | null>(null);
  const prevHadLoadErrorRef = useRef(false);
  const prevStaleTargetRef = useRef(false);

  const knownDisplay = target ? targetDisplayMap.get(targetKey) : undefined;
  const knownOption = target
    ? targetOptions.find((option) => isSameSessionTarget(option.target, target))
    : undefined;
  const effectiveDisplay =
    knownDisplay ??
    (resolvedDisplay &&
    target &&
    isSameSessionTarget(resolvedDisplay.target, target)
      ? resolvedDisplay
      : undefined);

  const isStaleTarget = Boolean(
    effectiveDisplay &&
    (!effectiveDisplay.exists || !effectiveDisplay.currentIncarnation),
  );
  const currentResult = item?.result ?? null;
  const isStaleTerminal = Boolean(
    isStaleTarget && currentResult && !canStopOrCancelCommandRun(currentResult),
  );

  useLayoutEffect(() => {
    actionGenerationRef.current += 1;
    return () => {
      actionGenerationRef.current += 1;
    };
  }, [requestKey]);

  // 表示対象の実行が切り替わったら、既知スナップショットから状態を初期化し旧操作の世代を無効化する。
  useEffect(() => {
    copyInFlightRef.current = false;
    setItemState(
      request?.initialResult
        ? {
            key: requestKey,
            value: {
              result: request.initialResult,
              waitingPosition: request.initialWaitingPosition ?? null,
            },
          }
        : null,
    );
    setLoadError("");
    setActionError(null);
    setBusy(null);
    setCopying(false);
    setCopyError("");
    setCopied(false);
    setCopyAnnouncement("");
    setResolvedDisplay(null);
    actionTriggerRef.current = null;
    wasInteractingRef.current = false;
    prevResultRef.current = request?.initialResult ?? null;
    prevHadLoadErrorRef.current = false;
    prevStaleTargetRef.current = false;
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, [requestKey]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  // 予約一覧・現行候補に存在しない対象（削除済み・旧世代など）は表示メタデータを補完解決する。
  useEffect(() => {
    if (!target || knownDisplay || knownOption) return;
    let active = true;
    void api
      .resolveSessionScheduleTargets([target])
      .then((displays) => {
        if (!active) return;
        const matched = displays.find((entry) =>
          isSameSessionTarget(entry.target, target),
        );
        if (matched) setResolvedDisplay(matched);
      })
      .catch(() => {
        // 補完解決に失敗してもフォールバック名で表示を継続する。
      });
    return () => {
      active = false;
    };
  }, [api, targetKey, Boolean(knownDisplay), Boolean(knownOption)]);

  // 既存の予約・コマンド変更通知を購読して最新の実行状態と待機順位へ更新する。
  useEffect(() => {
    if (!request || isStaleTerminal) return;
    return api.subscribeSessionSchedulesChanged(() => {
      setReloadTick((tick) => tick + 1);
    });
  }, [api, Boolean(request), isStaleTerminal]);

  // Home 限定の単件取得経路から最新の実行内容・状態・待機順位を取得する。
  useEffect(() => {
    if (!target || !executionId) {
      generationRef.current += 1;
      setLoading(false);
      return;
    }
    if (isStaleTerminal) {
      generationRef.current += 1;
      setLoading(false);
      setLoadError("");
      return;
    }
    if (!api.executeScheduledCommand) {
      setLoading(false);
      setLoadError("Command management is unavailable.");
      return;
    }
    const own = ++generationRef.current;
    setLoading(true);
    setLoadError("");
    void api
      .executeScheduledCommand({
        operation: "get",
        target,
        executionId,
      })
      .then((response) => {
        if (generationRef.current !== own) return;
        if (!response.ok) {
          throw new Error(response.message);
        }
        if (!isSessionCommandWindowItem(response.data)) {
          throw new Error("Could not load command run details.");
        }
        const loaded = response.data;
        setItemState({ key: requestKey, value: loaded });
        setActionError((current) =>
          current && isUnconfirmedCommandActionResolved(current, loaded.result)
            ? null
            : current,
        );
      })
      .catch((error: unknown) => {
        if (generationRef.current !== own) return;
        setLoadError(
          error instanceof Error
            ? error.message
            : "Could not load command run details.",
        );
      })
      .finally(() => {
        if (generationRef.current === own) {
          setLoading(false);
        }
      });
    return () => {
      generationRef.current += 1;
    };
  }, [api, targetKey, executionId, reloadTick, isStaleTerminal]);

  useEffect(() => {
    onBusyChange?.(Boolean(request) && busy !== null && busy !== "retry");
    return () => {
      onBusyChange?.(false);
    };
  }, [Boolean(request), busy, onBusyChange]);

  // 操作ボタンが処理中・無効化・消滅でフォーカスを失っても、モーダル内へ戻して Escape とキーボード操作を維持する。
  useLayoutEffect(() => {
    if (!request) return;
    const interacting = busy !== null || copying;
    const wasInteracting = wasInteractingRef.current;
    wasInteractingRef.current = interacting;

    const requestChanged = prevRequestKeyRef.current !== requestKey;
    prevRequestKeyRef.current = requestKey;

    const previous = prevResultRef.current;
    const controlStateChanged =
      previous !== null &&
      (previous.state !== currentResult?.state ||
        previous.unconfirmedError !== currentResult?.unconfirmedError ||
        previous.deleted !== currentResult?.deleted);
    prevResultRef.current = currentResult;

    const hasLoadError = Boolean(loadError);
    const loadErrorCleared = prevHadLoadErrorRef.current && !hasLoadError;
    prevHadLoadErrorRef.current = hasLoadError;

    const staleChanged = prevStaleTargetRef.current !== isStaleTarget;
    prevStaleTargetRef.current = isStaleTarget;

    const dialog = dialogRef.current;
    if (!dialog) return;

    const active = document.activeElement;

    if (requestChanged) {
      if (!isUsableDialogFocus(dialog, active)) {
        (fallbackFocusRef.current ?? dialog).focus();
      }
      return;
    }

    if (interacting) {
      if (!isUsableDialogFocus(dialog, active)) {
        dialog.focus();
      }
      return;
    }

    if (wasInteracting) {
      const savedTrigger = actionTriggerRef.current;
      actionTriggerRef.current = null;
      const focusedOtherControl =
        active !== dialog && isUsableDialogFocus(dialog, active);
      if (!focusedOtherControl) {
        if (
          savedTrigger &&
          dialog.contains(savedTrigger) &&
          !savedTrigger.disabled
        ) {
          savedTrigger.focus();
        } else {
          (fallbackFocusRef.current ?? dialog).focus();
        }
      }
      return;
    }

    const focusedDisabledInDialog =
      active !== null &&
      active !== dialog &&
      dialog.contains(active) &&
      !isUsableDialogFocus(dialog, active);
    if (
      focusedDisabledInDialog ||
      ((controlStateChanged || loadErrorCleared || staleChanged) &&
        !isUsableDialogFocus(dialog, active))
    ) {
      (fallbackFocusRef.current ?? dialog).focus();
    }
  }, [
    Boolean(request),
    requestKey,
    busy,
    copying,
    loadError,
    currentResult,
    isStaleTarget,
    dialogRef,
    fallbackFocusRef,
  ]);

  if (!request || !target) return null;

  const result = currentResult;
  const waitingPosition = item?.waitingPosition ?? null;
  const targetName = formatTargetDisplayName(
    target,
    effectiveDisplay ?? knownOption,
  );
  const subtitleParts = [
    targetName,
    target.kind === "auxiliary" ? "Auxiliary" : "Main",
    effectiveDisplay && !effectiveDisplay.exists
      ? "Removed Session"
      : effectiveDisplay && !effectiveDisplay.currentIncarnation
        ? "Previous Session Incarnation"
        : null,
  ].filter(Boolean);

  /** 操作開始時のフォーカス中ボタンを記憶し、disabled 化で body へ落ちないようダイアログへ退避する。 */
  const captureActionTrigger = () => {
    const dialog = dialogRef.current;
    const active = document.activeElement;
    if (
      dialog &&
      active instanceof HTMLElement &&
      active.tagName === "BUTTON" &&
      dialog.contains(active)
    ) {
      actionTriggerRef.current = active as HTMLButtonElement;
      dialog.focus();
    } else {
      actionTriggerRef.current = null;
    }
  };

  /** コマンド本文の全文をクリップボードへコピーする。 */
  const handleCopyCommand = async (command: string) => {
    if (copyInFlightRef.current) return;
    const ownAction = actionGenerationRef.current;
    captureActionTrigger();
    copyInFlightRef.current = true;
    setCopying(true);
    setCopyError("");
    setCopyAnnouncement("");
    try {
      const writeText = navigator.clipboard?.writeText?.bind(
        navigator.clipboard,
      );
      if (!writeText) {
        throw new Error("Clipboard API is unavailable.");
      }
      await writeText(command);
      if (actionGenerationRef.current !== ownAction) return;
      setCopied(true);
      setCopyAnnouncement("Command copied.");
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        if (actionGenerationRef.current !== ownAction) return;
        setCopied(false);
        copyTimerRef.current = null;
      }, 1800);
    } catch (error) {
      if (actionGenerationRef.current !== ownAction) return;
      setCopied(false);
      setCopyError(
        error instanceof Error ? error.message : "Could not copy command.",
      );
    } finally {
      if (actionGenerationRef.current === ownAction) {
        copyInFlightRef.current = false;
        setCopying(false);
      }
    }
  };

  /** 選択中の 1 実行に対して結果フォルダ表示・取消・停止を実行する。 */
  const handleAction = async (operation: CommandRunActionOperation) => {
    if (!result || busy !== null) return;
    if (
      operation === "delete" &&
      !window.confirm(
        `Remove "${result.command}" from Command Runs? Its saved result and logs will remain available.`,
      )
    )
      return;
    const ownAction = actionGenerationRef.current;
    captureActionTrigger();
    setBusy(operation);
    setActionError(null);
    try {
      const outcome = await executeCommandRunAction(api, result, operation);
      if (actionGenerationRef.current !== ownAction) return;
      if (!outcome.ok) {
        setActionError({
          id: result.executionId,
          operation,
          effect: outcome.effect,
          message: outcome.message,
        });
      } else if (outcome.retryExecutionId) {
        onRetryAccepted(outcome.retryExecutionId);
      }
    } finally {
      if (actionGenerationRef.current === ownAction) {
        if (operation !== "reveal") {
          setReloadTick((tick) => tick + 1);
        }
        setBusy(null);
      }
    }
  };

  const controlOperation = result ? commandRunControlOperation(result) : null;
  const showControl = result ? canStopOrCancelCommandRun(result) : false;
  const canRetry =
    result &&
    !result.deleted &&
    !isStaleTarget &&
    isSessionCommandFailure(result);

  return {
    title: "Command Run",
    statusBadge: result ? formatCommandRunBadge(result, waitingPosition) : null,
    subtitle: subtitleParts.join(" · "),
    busy: busy !== null,
    body: (
      <div className="schedule-dialog-body" aria-busy={loading || undefined}>
        {loadError ? (
          <LoadError
            message={loadError}
            onRetry={() => {
              const dialog = dialogRef.current;
              if (
                dialog &&
                document.activeElement !== null &&
                dialog.contains(document.activeElement)
              ) {
                (fallbackFocusRef.current ?? dialog).focus();
              }
              setReloadTick((tick) => tick + 1);
            }}
          />
        ) : null}
        {!result && loading ? (
          <LoadingIndicator label="Loading Command Run" />
        ) : null}
        {result ? (
          <>
            <div className="schedule-prop-block">
              <div className="schedule-prop-block-head">
                <span className="schedule-prop-key">Command</span>
                <div className="schedule-prop-block-actions">
                  {copyError ? (
                    <span className="schedule-inline-error" role="alert">
                      <ErrorDetailsButton
                        label="Command Copy Error Details"
                        message={copyError}
                      />
                    </span>
                  ) : null}
                  <ScheduleActionButton
                    label={copied ? "Command Copied" : "Copy Command"}
                    icon={copied ? "submit" : "copy"}
                    busy={copying}
                    onClick={() => void handleCopyCommand(result.command)}
                  />
                </div>
              </div>
              <div className="schedule-prompt-full schedule-mono">
                {result.command}
              </div>
              <span className="sr-only" role="status" aria-live="polite">
                {copyAnnouncement}
              </span>
            </div>

            <dl className="schedule-props">
              <div className="schedule-prop-row">
                <dt>Working Directory</dt>
                <dd className="schedule-mono schedule-wrap-text">
                  {result.cwd}
                </dd>
              </div>
              {result.checkInMinutes !== undefined ? (
                <div className="schedule-prop-row">
                  <dt>Check-In</dt>
                  <dd>Every {result.checkInMinutes} min</dd>
                </div>
              ) : null}
              <div className="schedule-prop-row">
                <dt>Resume Session</dt>
                <dd>{COMMAND_RESUME_LABELS[result.resume]}</dd>
              </div>
              {result.exitCode !== null ? (
                <div className="schedule-prop-row">
                  <dt>Exit Code</dt>
                  <dd className="schedule-mono">{result.exitCode}</dd>
                </div>
              ) : null}
              <div className="schedule-prop-row">
                <dt>Accepted</dt>
                <dd>{formatLocalDateTime(result.acceptedAt)}</dd>
              </div>
              {result.startedAt ? (
                <div className="schedule-prop-row">
                  <dt>Started</dt>
                  <dd>{formatLocalDateTime(result.startedAt)}</dd>
                </div>
              ) : null}
              {result.finishedAt ? (
                <div className="schedule-prop-row">
                  <dt>Finished</dt>
                  <dd>{formatLocalDateTime(result.finishedAt)}</dd>
                </div>
              ) : null}
              {result.error ? (
                <div className="schedule-prop-row">
                  <dt>Error</dt>
                  <dd className="schedule-prop-error" role="status">
                    {result.error}
                  </dd>
                </div>
              ) : null}
            </dl>
          </>
        ) : null}
      </div>
    ),
    footer: result ? (
      <div className="schedule-dialog-footer">
        <div className="schedule-dialog-footer-left">
          {!showControl && !result.deleted ? (
            <ScheduleActionButton
              label="Delete Command Run"
              icon="trash"
              danger
              disabled={busy !== null || isStaleTarget || !result.finishedAt}
              busy={busy === "delete"}
              onClick={() => void handleAction("delete")}
            />
          ) : null}
          {showControl && controlOperation && !isStaleTarget ? (
            <ScheduleActionButton
              key={`${result.executionId}:${controlOperation}`}
              label={commandRunControlLabel(result)}
              icon={controlOperation === "cancel" ? "close" : "stop"}
              danger
              disabled={busy !== null || result.state === "stopping"}
              busy={busy === "stop" || busy === "cancel"}
              onClick={() => void handleAction(controlOperation)}
            />
          ) : null}
          {actionError?.id === result.executionId ? (
            <div className="schedule-inline-error" role="alert">
              <span>
                {commandRunActionFailureHeading(
                  actionError.operation,
                  actionError.effect,
                )}
              </span>
              <ErrorDetailsButton
                label={commandRunActionErrorLabel(actionError.operation)}
                message={actionError.message}
              />
            </div>
          ) : null}
        </div>
        <div className="schedule-dialog-footer-right">
          {result.unconfirmedError ? (
            <ScheduleActionButton
              label="Mark as Acknowledged"
              icon="submit"
              disabled={busy !== null || isStaleTarget}
              busy={busy === "acknowledge"}
              onClick={() => void handleAction("acknowledge")}
            />
          ) : null}
          {canRetry ? (
            <ScheduleActionButton
              label="Retry Command"
              icon="resend"
              disabled={busy !== null}
              busy={busy === "retry"}
              onClick={() => void handleAction("retry")}
            />
          ) : null}
          <ScheduleActionButton
            label="Reveal Result in Folder"
            icon="folders"
            disabled={busy !== null || (isStaleTarget && !isStaleTerminal)}
            busy={busy === "reveal"}
            onClick={() => void handleAction("reveal")}
          />
        </div>
      </div>
    ) : null,
  };
}
