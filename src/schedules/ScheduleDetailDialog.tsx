import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { scheduleActionText } from "../../src-shared/session/session-schedule-label.js";
import type {
  SessionSchedule,
  SessionScheduleInput,
  SessionScheduleAction,
  SessionScheduleRun,
  StoredSessionScheduleAction,
} from "../../src-shared/session/session-schedule.js";
import {
  DEFAULT_SESSION_COMMAND_RESUME,
  SESSION_COMMAND_CHECK_IN_MAX_MINUTES,
  SESSION_COMMAND_CHECK_IN_MIN_MINUTES,
  sessionCommandCheckInMinutesSchema,
  type SessionCommandInput,
  type SessionCommandResult,
} from "../../src-shared/session/session-command.js";
import {
  nextSessionScheduleOccurrence,
  type SessionScheduleTrigger,
} from "../../src-shared/session/session-schedule-trigger.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import {
  SESSION_SCHEDULE_WINDOW_NOT_FOUND_CODE,
  type SessionScheduleTargetDisplay,
  type SessionScheduleTargetOption,
  type SessionScheduleWindowApi,
} from "../../src-shared/session/session-schedule-window-contract.js";
import { LaunchDialogShell } from "../launch/launch-dialog-shell.js";
import { useDialogA11y } from "../ui/a11y.js";
import { ButtonContent } from "../ui/button-content.js";
import { ScheduleActionButton, ScheduleSelect } from "./ScheduleControls.js";
import { ErrorDetailsButton } from "../ui/error-details.js";
import { LoadError } from "../ui/load-error.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import {
  COMMAND_RESUME_LABELS,
  formatRegistrarLabel,
  formatScheduleDefinitionState,
  formatScheduleRunStatus,
  formatTargetDisplayName,
  getActiveRetryAt,
  isSameSessionTarget,
  sessionTargetKey,
} from "./schedule-projection.js";
import { useCommandRunDetailView } from "./CommandRunDetail.js";
import {
  ScheduleSessionPicker,
  type ScheduleSessionPickerItem,
} from "./ScheduleSessionPicker.js";
import {
  defaultOnceLocalDateTimeInput,
  formatLocalDateTime,
  formatLocalTimeZoneForDate,
  formatLocalUtcOffset,
  getLocalDateTimeInputStep,
  isSameLocalDateTimeInputValue,
  previewScheduleTrigger,
  previewScheduleWindow,
  toLocalDateTimeInputValue,
} from "./schedule-time.js";
import {
  fetchSchedulePages,
  invokeScheduleOperation,
  mergeSchedulePageItems,
  type HomeSchedulesApi,
} from "./use-home-schedules.js";

const RUN_HISTORY_PAGE_LIMIT = 20;
const DEFAULT_CRON_INPUT = "0 * * * *";
// 同じ Home ウィンドウでは、ダイアログや Schedules タブを閉じても未確認の ID を保持する。
const unconfirmedCommandAttempts = new WeakMap<
  SessionScheduleWindowApi,
  Map<string, string>
>();

/** 定期確認間隔の入力文字列を検証し、5〜30 の整数分だけを返す。 */
function parseCommandCheckInMinutesInput(
  raw: string,
  badInput = false,
): number | null {
  if (badInput) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return null;
  const parsed = sessionCommandCheckInMinutesSchema.safeParse(Number(trimmed));
  return parsed.success ? parsed.data : null;
}

/** 操作の失敗内容と、未変更が確定しているか結果不明かを保持する。 */
type ScheduleActionFailure = {
  message: string;
  effect: "none" | "unknown";
};
const unconfirmedScheduleRetries = new WeakMap<
  SessionScheduleWindowApi,
  Map<string, string>
>();

/** 操作元ダイアログが閉じた後に失敗・結果不明となった既存予約への操作。 */
export type ScheduleBackgroundFailure = ScheduleActionFailure & {
  schedule: SessionSchedule;
  operation: "update" | "pause" | "resume" | "cancel";
};

/** 結果不明となった新規作成の入力と ID を保持し、再送時の照合に使う。 */
type PendingCreateAttempt = {
  id: string;
  target: SessionTarget;
  trigger: SessionScheduleTrigger;
  startsAt: string | null;
  endsAt: string | null;
  input: SessionScheduleAction;
};

/** 実行履歴の一試行を一意に識別するキーを返す。 */
function scheduleRunKey(run: SessionScheduleRun): string {
  return `${run.occurrenceAt}#${run.attempt}`;
}

/** 定義を編集した後も、既に受け付けた実行は元の種別と状態で案内する。 */
function ActiveScheduleRun({ run }: { run: SessionScheduleRun | null }) {
  if (!run || (run.status !== "queued" && run.status !== "running"))
    return null;
  const { label } = formatScheduleRunStatus(run, { allowRetrying: false });
  return (
    <div className="schedule-prop-row">
      <dt>{run.executionId ? "Active Command" : "Active Turn"}</dt>
      <dd className="schedule-prop-info" role="status">
        {run.turnId ? `Turn ${run.turnId} · ${label}` : label}
      </dd>
    </div>
  );
}

/** 予約に保存された実行設定オーバーライドを要約文字列へ整形する。未指定なら空文字を返す。 */
function formatScheduleExecutionOptions(
  options: SessionScheduleInput["executionOptions"],
): string {
  if (!options) return "";
  const parts = [
    options.model ? `model: ${options.model}` : null,
    options.reasoningEffort !== undefined
      ? `depth: ${options.reasoningEffort || "default"}`
      : null,
    options.codexSpeed ? `speed: ${options.codexSpeed}` : null,
  ].filter((part): part is string => Boolean(part));
  return parts.join(" · ");
}

/** 2つの起動条件が種別・値ともに一致するか判定する。 */
function isSameScheduleTrigger(
  left: SessionScheduleTrigger,
  right: SessionScheduleTrigger,
): boolean {
  if (left.kind !== right.kind) return false;
  return left.kind === "cron"
    ? right.kind === "cron" && left.expression === right.expression
    : right.kind === "once" && left.at === right.at;
}

/** 2つの送信入力が本文と実行設定の全項目まで一致するか判定する。 */
function isSameScheduleInput(
  left: SessionScheduleAction | StoredSessionScheduleAction,
  right: SessionScheduleAction | StoredSessionScheduleAction,
): boolean {
  if ("command" in left || "command" in right)
    return (
      "command" in left &&
      "command" in right &&
      left.command === right.command &&
      left.cwd === right.cwd &&
      left.resume === right.resume &&
      left.checkInMinutes === right.checkInMinutes
    );
  if (left.userMessage !== right.userMessage) return false;
  const leftOpt = left.executionOptions ?? {};
  const rightOpt = right.executionOptions ?? {};
  const keys = new Set([...Object.keys(leftOpt), ...Object.keys(rightOpt)]);
  for (const key of keys) {
    if (
      (leftOpt as Record<string, unknown>)[key] !==
      (rightOpt as Record<string, unknown>)[key]
    ) {
      return false;
    }
  }
  return true;
}

/** 読み返した予約が、自分が送出した新規作成の定義全体と一致するか判定する。 */
function matchesCreatedSchedule(
  saved: SessionSchedule,
  attempt: PendingCreateAttempt,
): boolean {
  return (
    saved.id === attempt.id &&
    saved.registrar.kind === "user" &&
    sessionTargetKey(saved.target) === sessionTargetKey(attempt.target) &&
    isSameScheduleTrigger(saved.trigger, attempt.trigger) &&
    saved.startsAt === attempt.startsAt &&
    saved.endsAt === attempt.endsAt &&
    isSameScheduleInput(saved.input, attempt.input)
  );
}

/** 読み返した予約が、自分の編集操作ちょうど 1 件の適用結果か判定する。 */
function matchesUpdatedSchedule(
  saved: SessionSchedule,
  base: SessionSchedule,
  sentTrigger: SessionScheduleTrigger | undefined,
  sentStartsAt: string | null | undefined,
  sentEndsAt: string | null | undefined,
  sentInput: SessionScheduleAction,
): boolean {
  return (
    saved.revision === base.revision + 1 &&
    saved.state === base.state &&
    saved.pauseReason === base.pauseReason &&
    isSameScheduleTrigger(saved.trigger, sentTrigger ?? base.trigger) &&
    saved.startsAt ===
      (sentStartsAt !== undefined ? sentStartsAt : base.startsAt) &&
    saved.endsAt === (sentEndsAt !== undefined ? sentEndsAt : base.endsAt) &&
    isSameScheduleInput(saved.input, sentInput)
  );
}

/** 予約モーダルの表示モード。 */
export type ScheduleDialogMode =
  | { kind: "new"; initialTarget: SessionTarget | null }
  | { kind: "detail"; schedule: SessionSchedule }
  | { kind: "edit"; schedule: SessionSchedule }
  | { kind: "cancel"; schedule: SessionSchedule }
  | {
      kind: "command";
      target: SessionTarget;
      executionId: string;
      initialResult?: SessionCommandResult | null;
      initialWaitingPosition?: number | null;
      returnToSchedule?: SessionSchedule | null;
    };

/** 予約詳細・作成・編集・取消モーダルの入力契約。 */
export type ScheduleDetailDialogProps = {
  api: HomeSchedulesApi;
  mode: ScheduleDialogMode;
  targetOptions: readonly SessionScheduleTargetOption[];
  targetDisplayMap: ReadonlyMap<string, SessionScheduleTargetDisplay>;
  targetsPending: boolean;
  targetsError: string;
  onRetryTargets: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  /** 即時受付後に既存一覧の実行ビューへ切り替える。 */
  onCommandQueued?: (target: SessionTarget) => void;
  onChangeMode: (next: ScheduleDialogMode) => void;
  onMutated: (
    schedule: SessionSchedule,
    announcement: string,
    dialogOpen: boolean,
  ) => void;
  onBackgroundFailure?: (failure: ScheduleBackgroundFailure) => void;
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
  onDirtyChange,
  onCommandQueued,
  onChangeMode,
  onMutated,
  onBackgroundFailure,
  onOpenRunConversation,
  onClose,
}: ScheduleDetailDialogProps) {
  const headingId = useId();
  const promptInputRef = useRef<HTMLTextAreaElement>(null);
  const sessionSelectRef = useRef<HTMLButtonElement>(null);
  const closeFocusRef = useRef<HTMLButtonElement>(null);
  const backFocusRef = useRef<HTMLButtonElement>(null);
  const returnRunFocusRef = useRef<HTMLButtonElement>(null);

  // フォーム編集用の下書き状態
  const [createId, setCreateId] = useState<string>(() => crypto.randomUUID());
  const [pendingCreateAttempt, setPendingCreateAttempt] =
    useState<PendingCreateAttempt | null>(null);
  const [selectedTargetKey, setSelectedTargetKey] = useState<string>("");
  const [prompt, setPrompt] = useState("");
  const [inputKind, setInputKind] = useState<"turn" | "command">("turn");
  const [commandText, setCommandText] = useState("");
  const [cwd, setCwd] = useState("");
  const [resume, setResume] = useState<SessionCommandInput["resume"]>(
    DEFAULT_SESSION_COMMAND_RESUME,
  );
  const [checkInInput, setCheckInInput] = useState("");
  const [checkInBadInput, setCheckInBadInput] = useState(false);
  const [runNow, setRunNow] = useState(false);
  const commandMode = inputKind === "command";
  const immediate = mode.kind === "new" && commandMode && runNow;
  const parsedCheckInMinutes = parseCommandCheckInMinutesInput(
    checkInInput,
    checkInBadInput,
  );
  const [triggerKind, setTriggerKind] = useState<"once" | "cron">("once");
  const [onceInput, setOnceInput] = useState(() =>
    defaultOnceLocalDateTimeInput(),
  );
  const [onceBadInput, setOnceBadInput] = useState(false);
  const [cronInput, setCronInput] = useState(DEFAULT_CRON_INPUT);
  const [startsAtInput, setStartsAtInput] = useState("");
  const [startsAtBadInput, setStartsAtBadInput] = useState(false);
  const [startsAtResetKey, setStartsAtResetKey] = useState(0);
  const [endsAtInput, setEndsAtInput] = useState("");
  const [endsAtBadInput, setEndsAtBadInput] = useState(false);
  const [endsAtResetKey, setEndsAtResetKey] = useState(0);
  const [clearExecutionOptions, setClearExecutionOptions] = useState(false);
  const [initialEditTrigger, setInitialEditTrigger] = useState<{
    kind: "once" | "cron";
    value: string;
  } | null>(null);
  const [initialEditWindow, setInitialEditWindow] = useState<{
    startsAt: string;
    endsAt: string;
  } | null>(null);
  const [initialNewDraft, setInitialNewDraft] = useState<{
    targetKey: string;
    onceInput: string;
  } | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionFailure, setActionFailure] =
    useState<ScheduleActionFailure | null>(null);

  // 詳細モード時の予約定義再取得と実行履歴（list_runs）取得を独立して管理する。
  const [definitionError, setDefinitionError] = useState("");
  const [definitionReloadTick, setDefinitionReloadTick] = useState(0);
  const [runs, setRuns] = useState<SessionScheduleRun[]>([]);
  const [runsNextOffset, setRunsNextOffset] = useState<number | null>(null);
  const [runsPending, setRunsPending] = useState(false);
  const [runsError, setRunsError] = useState("");
  const [runsReloadTick, setRunsReloadTick] = useState(0);
  const [openingRunKey, setOpeningRunKey] = useState<string | null>(null);
  const [returnFocusRunKey, setReturnFocusRunKey] = useState<string | null>(
    null,
  );
  const [commandDetailBusy, setCommandDetailBusy] = useState(false);
  const [openRunError, setOpenRunError] = useState<{
    kind: "result" | "conversation";
    message: string;
  } | null>(null);

  const activeSchedule =
    mode.kind === "new" || mode.kind === "command" ? null : mode.schedule;
  const activeScheduleId = activeSchedule?.id ?? null;
  const detailTarget =
    activeSchedule?.target ??
    (mode.kind === "command" ? (mode.returnToSchedule?.target ?? null) : null);
  const detailTargetKey = detailTarget ? sessionTargetKey(detailTarget) : null;
  const [resolvedTarget, setResolvedTarget] =
    useState<SessionScheduleTargetDisplay | null>(null);
  const detailTargetDisplay =
    detailTarget &&
    resolvedTarget &&
    isSameSessionTarget(resolvedTarget.target, detailTarget)
      ? resolvedTarget
      : null;
  const preservedScheduleId =
    mode.kind === "detail"
      ? mode.schedule.id
      : mode.kind === "command" && mode.returnToSchedule
        ? mode.returnToSchedule.id
        : null;
  const displayedScheduleRef = useRef<SessionSchedule | null>(null);
  displayedScheduleRef.current =
    mode.kind === "detail" || mode.kind === "cancel" ? mode.schedule : null;
  const onChangeModeRef = useRef(onChangeMode);
  onChangeModeRef.current = onChangeMode;
  const definitionGenerationRef = useRef(0);
  const runsGenerationRef = useRef(0);
  const runsLoadedPagesRef = useRef(1);
  const runsLoadingMoreRef = useRef(false);
  const prevDetailIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  // 外部遷移で閉じられた後に完了した書き込みが、別の画面へ遷移を持ち込まないよう表示中かを保持する。
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 新規／編集モードへ入った時に下書きを初期化する。
  useEffect(() => {
    setActionFailure(null);
    setOpenRunError(null);
    setClearExecutionOptions(false);
    setRunNow(false);
    setOnceBadInput(false);
    setCheckInBadInput(false);
    setStartsAtBadInput(false);
    setEndsAtBadInput(false);
    if (mode.kind === "new") {
      const initialTargetKey = mode.initialTarget
        ? sessionTargetKey(mode.initialTarget)
        : "";
      const initialOnce = defaultOnceLocalDateTimeInput();
      setCreateId(crypto.randomUUID());
      setPendingCreateAttempt(null);
      setSelectedTargetKey(initialTargetKey);
      setPrompt("");
      setInputKind("turn");
      setCommandText("");
      setCwd("");
      setResume(DEFAULT_SESSION_COMMAND_RESUME);
      setCheckInInput("");
      setTriggerKind("once");
      setOnceInput(initialOnce);
      setCronInput(DEFAULT_CRON_INPUT);
      setStartsAtInput("");
      setEndsAtInput("");
      setInitialNewDraft({
        targetKey: initialTargetKey,
        onceInput: initialOnce,
      });
      setInitialEditTrigger(null);
      setInitialEditWindow(null);
    } else if (mode.kind === "edit") {
      setPendingCreateAttempt(null);
      const s = mode.schedule;
      const initialStartsAt = s.startsAt
        ? toLocalDateTimeInputValue(s.startsAt)
        : "";
      const initialEndsAt = s.endsAt ? toLocalDateTimeInputValue(s.endsAt) : "";
      setSelectedTargetKey(sessionTargetKey(s.target));
      const command = "command" in s.input ? s.input : null;
      setInputKind(command ? "command" : "turn");
      setCommandText(command?.command ?? "");
      setCwd(command?.cwd ?? "");
      setResume(command?.resume ?? DEFAULT_SESSION_COMMAND_RESUME);
      setCheckInInput(
        command?.checkInMinutes !== undefined
          ? String(command.checkInMinutes)
          : "",
      );
      setPrompt("userMessage" in s.input ? s.input.userMessage : "");
      setStartsAtInput(initialStartsAt);
      setEndsAtInput(initialEndsAt);
      setInitialEditWindow({
        startsAt: initialStartsAt,
        endsAt: initialEndsAt,
      });
      if (s.trigger.kind === "cron") {
        setTriggerKind("cron");
        setCronInput(s.trigger.expression);
        setOnceInput(defaultOnceLocalDateTimeInput());
        setInitialEditTrigger({ kind: "cron", value: s.trigger.expression });
      } else {
        const initialOnce = toLocalDateTimeInputValue(s.trigger.at);
        setTriggerKind("once");
        setOnceInput(initialOnce);
        setCronInput(DEFAULT_CRON_INPUT);
        setInitialEditTrigger({ kind: "once", value: initialOnce });
      }
      setInitialNewDraft(null);
    } else {
      setPendingCreateAttempt(null);
      setInitialEditTrigger(null);
      setInitialEditWindow(null);
      setInitialNewDraft(null);
    }
  }, [
    mode.kind,
    mode.kind === "new"
      ? mode.initialTarget
        ? sessionTargetKey(mode.initialTarget)
        : ""
      : mode.kind === "command"
        ? `${sessionTargetKey(mode.target)}:${mode.executionId}`
        : mode.schedule.id,
  ]);

  // 詳細モードの対象予約が変わったら、定義エラーと履歴ページ状態を初期化する。同じ予約の実行詳細との往復は維持する。
  useEffect(() => {
    if (!preservedScheduleId) {
      prevDetailIdRef.current = null;
      setDefinitionError("");
      setReturnFocusRunKey(null);
      return;
    }
    if (prevDetailIdRef.current !== preservedScheduleId) {
      prevDetailIdRef.current = preservedScheduleId;
      runsLoadedPagesRef.current = 1;
      setDefinitionError("");
      setRuns([]);
      setRunsNextOffset(null);
      setRunsError("");
      setReturnFocusRunKey(null);
    }
  }, [preservedScheduleId]);

  // 一覧のフィルターから消えても、表示中の予約が指す個体を所属 Main の世代まで照合する。
  useEffect(() => {
    if (!detailTarget) return;
    let generation = 0;
    /** 取得中・失敗・対象不明では、前回の解決結果を操作の根拠にしない。 */
    const resolve = () => {
      const own = ++generation;
      setResolvedTarget(null);
      void api.resolveSessionScheduleTargets([detailTarget]).then(
        (displays) => {
          if (generation !== own) return;
          setResolvedTarget(
            displays.find(({ target }) =>
              isSameSessionTarget(target, detailTarget),
            ) ?? null,
          );
        },
        () => {},
      );
    };
    const unsubscribe = api.subscribeSessionInvalidation?.((event) => {
      if (
        event.scope === "all" ||
        event.sessionIds.includes(detailTarget.sessionId) ||
        (detailTarget.kind === "auxiliary" &&
          event.sessionIds.includes(detailTarget.mainSessionId))
      )
        resolve();
    });
    resolve();
    return () => {
      generation += 1;
      unsubscribe?.();
    };
  }, [api, detailTargetKey]);

  // 取消確認中も実行は続くので、定義と履歴に使う既存の変更通知で最新状態を読む。
  useEffect(() => {
    if ((mode.kind !== "detail" && mode.kind !== "cancel") || !activeScheduleId)
      return;
    return api.subscribeSessionSchedulesChanged((event) => {
      if (event?.scheduleId && event.scheduleId !== activeScheduleId) {
        return;
      }
      setDefinitionReloadTick((tick) => tick + 1);
      if (mode.kind === "detail") setRunsReloadTick((tick) => tick + 1);
    });
  }, [api, mode.kind, activeScheduleId]);

  // 定義と履歴は独立して読む。取消確認は実行状態だけを更新し、操作対象の版は固定する。
  useEffect(() => {
    if (
      (mode.kind !== "detail" && mode.kind !== "cancel") ||
      !activeScheduleId
    ) {
      definitionGenerationRef.current += 1;
      return;
    }
    const ownDef = ++definitionGenerationRef.current;
    setDefinitionError("");
    void invokeScheduleOperation(api, "get", { id: activeScheduleId })
      .then((latestResult) => {
        if (definitionGenerationRef.current !== ownDef) return;
        if (!latestResult.ok) {
          setDefinitionError(latestResult.message);
          return;
        }
        const latestSchedule = latestResult.data;
        const currentSchedule = displayedScheduleRef.current;
        if (!currentSchedule) return;
        const runChanged =
          JSON.stringify(latestSchedule.latestRun) !==
          JSON.stringify(currentSchedule.latestRun);
        if (mode.kind === "cancel") {
          if (runChanged)
            onChangeModeRef.current({
              kind: "cancel",
              schedule: {
                ...currentSchedule,
                latestRun: latestSchedule.latestRun,
              },
            });
          return;
        }
        if (
          latestSchedule.revision !== currentSchedule.revision ||
          latestSchedule.updatedAt !== currentSchedule.updatedAt ||
          latestSchedule.state !== currentSchedule.state ||
          latestSchedule.startsAt !== currentSchedule.startsAt ||
          latestSchedule.endsAt !== currentSchedule.endsAt ||
          latestSchedule.deleted !== currentSchedule.deleted ||
          latestSchedule.nextAt !== currentSchedule.nextAt ||
          latestSchedule.nextRetryAt !== currentSchedule.nextRetryAt ||
          JSON.stringify(latestSchedule.unconfirmedRun) !==
            JSON.stringify(currentSchedule.unconfirmedRun) ||
          runChanged
        ) {
          onChangeModeRef.current({
            kind: "detail",
            schedule: latestSchedule,
          });
        }
      })
      .catch((error) => {
        if (definitionGenerationRef.current !== ownDef) return;
        setDefinitionError(
          error instanceof Error
            ? error.message
            : "Could not refresh schedule details.",
        );
      });
    return () => {
      definitionGenerationRef.current += 1;
    };
  }, [api, mode.kind, activeScheduleId, definitionReloadTick]);

  // 詳細モード時に展開済みページ数分の実行履歴を独立して最新化する。
  useEffect(() => {
    if (mode.kind !== "detail" || !activeScheduleId) {
      runsGenerationRef.current += 1;
      runsLoadingMoreRef.current = false;
      return;
    }
    const ownRuns = ++runsGenerationRef.current;
    runsLoadingMoreRef.current = false;
    setRunsPending(true);
    setRunsError("");
    void fetchSchedulePages<SessionScheduleRun>({
      pageLimit: RUN_HISTORY_PAGE_LIMIT,
      loadedPageCount: runsLoadedPagesRef.current,
      getItemKey: scheduleRunKey,
      /** 対象予約の実行履歴を指定範囲で 1 ページ取得する。 */
      fetchPage: async (offset, limit) => {
        const result = await invokeScheduleOperation(api, "list_runs", {
          id: activeScheduleId,
          offset,
          limit,
        });
        if (!result.ok) {
          throw new Error(result.message);
        }
        return result.data;
      },
      /** この履歴取得が最新世代のままか判定する。 */
      isCurrent: () => runsGenerationRef.current === ownRuns,
    })
      .then((loaded) => {
        if (!loaded || runsGenerationRef.current !== ownRuns) return;
        runsLoadedPagesRef.current = loaded.pageCount;
        setRuns(loaded.items);
        setRunsNextOffset(loaded.nextOffset);
        setRunsPending(false);
      })
      .catch((error) => {
        if (runsGenerationRef.current !== ownRuns) return;
        setRunsPending(false);
        setRunsError(
          error instanceof Error
            ? error.message
            : "Could not load run history.",
        );
      });
    return () => {
      runsGenerationRef.current += 1;
      runsLoadingMoreRef.current = false;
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
      const result = await invokeScheduleOperation(api, "list_runs", {
        id: activeScheduleId,
        offset: runsNextOffset,
        limit: RUN_HISTORY_PAGE_LIMIT,
      });
      if (runsGenerationRef.current !== own) return;
      if (!result.ok) {
        throw new Error(result.message);
      }
      const page = result.data;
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

  const canDismiss = busyAction === null && !commandDetailBusy;
  const returnsToDetail =
    mode.kind === "edit" ||
    mode.kind === "cancel" ||
    (mode.kind === "command" && Boolean(mode.returnToSchedule));
  /** ヘッダーと Escape で同じ経路へ戻し、確認・編集中や履歴からのコマンド詳細では予約詳細を残す。 */
  const dismiss = () => {
    if (!canDismiss) return;
    if (mode.kind === "edit" || mode.kind === "cancel")
      onChangeMode({ kind: "detail", schedule: mode.schedule });
    else if (mode.kind === "command" && mode.returnToSchedule)
      onChangeMode({ kind: "detail", schedule: mode.returnToSchedule });
    else onClose();
  };
  const { dialogRef, handleDialogKeyDown } = useDialogA11y<HTMLElement>({
    open: true,
    onClose: dismiss,
    initialFocusRef:
      mode.kind === "new"
        ? sessionSelectRef
        : mode.kind === "edit"
          ? promptInputRef
          : returnsToDetail
            ? backFocusRef
            : mode.kind === "detail" && returnFocusRunKey
              ? returnRunFocusRef
              : closeFocusRef,
    closeOnEscape: canDismiss,
  });

  // 受付直後または再読込でフォーカス中の操作が消えても、Escape を受ける要素を残す。
  useLayoutEffect(() => {
    if (mode.kind !== "detail") return;
    const dialog = dialogRef.current;
    const active = document.activeElement;
    if (!dialog) return;
    if (
      active === document.body ||
      (dialog.contains(active) && active?.matches(":disabled"))
    )
      (busyAction ? dialog : (closeFocusRef.current ?? dialog)).focus();
  }, [
    mode.kind,
    activeSchedule,
    runs,
    busyAction,
    detailTargetDisplay,
    dialogRef,
  ]);

  const commandDetailView = useCommandRunDetailView({
    api,
    request:
      mode.kind === "command"
        ? {
            target: mode.target,
            executionId: mode.executionId,
            initialResult: mode.initialResult,
            initialWaitingPosition: mode.initialWaitingPosition,
          }
        : null,
    targetOptions,
    targetDisplayMap,
    dialogRef,
    fallbackFocusRef: returnsToDetail ? backFocusRef : closeFocusRef,
    onBusyChange: setCommandDetailBusy,
    /** 選択中の詳細だけを新しい受付へ進め、予約履歴への戻り先はそのままにする。 */
    onRetryAccepted: (executionId) => {
      if (mode.kind === "command")
        onChangeMode({
          kind: "command",
          target: mode.target,
          executionId,
          returnToSchedule: mode.returnToSchedule,
        });
    },
  });

  const isEditTriggerUnchanged =
    mode.kind === "edit" &&
    initialEditTrigger !== null &&
    triggerKind === initialEditTrigger.kind &&
    (triggerKind === "cron"
      ? cronInput.trim() === initialEditTrigger.value.trim()
      : !onceBadInput &&
        isSameLocalDateTimeInputValue(onceInput, initialEditTrigger.value));

  const isEditStartsAtUnchanged =
    mode.kind === "edit" &&
    initialEditWindow !== null &&
    !startsAtBadInput &&
    isSameLocalDateTimeInputValue(startsAtInput, initialEditWindow.startsAt);

  const isEditEndsAtUnchanged =
    mode.kind === "edit" &&
    initialEditWindow !== null &&
    !endsAtBadInput &&
    isSameLocalDateTimeInputValue(endsAtInput, initialEditWindow.endsAt);

  // 未保存の下書きや送信中操作があるかを親へ通知し、外部 Session 遷移時の保護に使う。
  useEffect(() => {
    const dirty =
      busyAction !== null ||
      (mode.kind === "new" &&
        (pendingCreateAttempt !== null ||
          initialNewDraft === null ||
          prompt !== "" ||
          commandMode ||
          commandText !== "" ||
          cwd !== "" ||
          resume !== DEFAULT_SESSION_COMMAND_RESUME ||
          checkInInput !== "" ||
          checkInBadInput ||
          selectedTargetKey !== initialNewDraft.targetKey ||
          triggerKind !== "once" ||
          onceBadInput ||
          !isSameLocalDateTimeInputValue(
            onceInput,
            initialNewDraft.onceInput,
          ) ||
          cronInput !== DEFAULT_CRON_INPUT ||
          startsAtInput !== "" ||
          startsAtBadInput ||
          endsAtInput !== "" ||
          endsAtBadInput)) ||
      (mode.kind === "edit" &&
        (!isSameScheduleInput(
          commandMode
            ? {
                command: commandText,
                cwd,
                resume,
                checkInMinutes: parsedCheckInMinutes ?? undefined,
              }
            : {
                userMessage: prompt,
                executionOptions:
                  "userMessage" in mode.schedule.input
                    ? mode.schedule.input.executionOptions
                    : undefined,
              },
          mode.schedule.input,
        ) ||
          (commandMode &&
            (checkInBadInput ||
              checkInInput.trim() !==
                ("command" in mode.schedule.input &&
                mode.schedule.input.checkInMinutes !== undefined
                  ? String(mode.schedule.input.checkInMinutes)
                  : ""))) ||
          !isEditTriggerUnchanged ||
          !isEditStartsAtUnchanged ||
          !isEditEndsAtUnchanged ||
          clearExecutionOptions));
    onDirtyChange?.(dirty);
    return () => {
      onDirtyChange?.(false);
    };
  }, [
    busyAction,
    clearExecutionOptions,
    cronInput,
    endsAtBadInput,
    endsAtInput,
    initialNewDraft,
    isEditEndsAtUnchanged,
    isEditStartsAtUnchanged,
    isEditTriggerUnchanged,
    mode,
    onceBadInput,
    onceInput,
    onDirtyChange,
    pendingCreateAttempt,
    prompt,
    commandMode,
    commandText,
    cwd,
    resume,
    checkInInput,
    checkInBadInput,
    parsedCheckInMinutes,
    selectedTargetKey,
    startsAtBadInput,
    startsAtInput,
    triggerKind,
  ]);

  const windowPreview = useMemo(() => {
    if (mode.kind !== "new" && mode.kind !== "edit") return null;
    const preserved =
      mode.kind === "edit"
        ? {
            ...(isEditStartsAtUnchanged
              ? { startsAt: mode.schedule.startsAt }
              : {}),
            ...(isEditEndsAtUnchanged ? { endsAt: mode.schedule.endsAt } : {}),
          }
        : undefined;
    return previewScheduleWindow(startsAtInput, endsAtInput, preserved, {
      startsAt: startsAtBadInput,
      endsAt: endsAtBadInput,
    });
  }, [
    mode.kind,
    mode.kind === "edit" ? mode.schedule.startsAt : null,
    mode.kind === "edit" ? mode.schedule.endsAt : null,
    isEditStartsAtUnchanged,
    isEditEndsAtUnchanged,
    startsAtInput,
    endsAtInput,
    startsAtBadInput,
    endsAtBadInput,
  ]);

  const triggerPreview = useMemo(() => {
    if (mode.kind !== "new" && mode.kind !== "edit") return null;
    if (triggerKind === "once" && onceBadInput) {
      return {
        status: "invalid" as const,
        message: "Enter a valid date and time.",
      };
    }
    if (mode.kind === "edit" && isEditTriggerUnchanged) {
      const originalTrigger = mode.schedule.trigger;
      const now = new Date();
      const isPastOnce =
        originalTrigger.kind === "once" &&
        Date.parse(originalTrigger.at) <= now.getTime();
      const windowValid = windowPreview?.status === "ok";
      const next = windowValid
        ? nextSessionScheduleOccurrence(originalTrigger, now, {
            startsAt: windowPreview.startsAt,
            endsAt: windowPreview.endsAt,
          })
        : null;
      const nextAt = next ? next.toISOString() : null;
      return {
        status: "ok" as const,
        trigger: originalTrigger,
        nextAt,
        scheduledAt:
          originalTrigger.kind === "once" ? originalTrigger.at : (nextAt ?? ""),
        isPastOnce,
        isOutsideWindow: windowValid && !isPastOnce && nextAt === null,
      };
    }
    return previewScheduleTrigger(
      triggerKind,
      onceInput,
      cronInput,
      new Date(),
      windowPreview,
    );
  }, [
    mode.kind,
    mode.kind === "edit" ? mode.schedule.trigger : null,
    isEditTriggerUnchanged,
    triggerKind,
    onceBadInput,
    onceInput,
    cronInput,
    windowPreview,
  ]);

  const selectedOption = useMemo(
    () =>
      targetOptions.find(
        (option) => sessionTargetKey(option.target) === selectedTargetKey,
      ) ?? null,
    [targetOptions, selectedTargetKey],
  );

  /** 確定した保存結果を親の一覧へ反映し、このダイアログが表示中のときだけ詳細画面へ遷移する。 */
  const applyConfirmedMutation = (
    saved: SessionSchedule,
    announcement: string,
  ) => {
    const dialogOpen = mountedRef.current;
    onMutated(saved, announcement, dialogOpen);
    if (!dialogOpen) return;
    definitionGenerationRef.current += 1;
    setActionFailure(null);
    setPendingCreateAttempt(null);
    onChangeMode({ kind: "detail", schedule: saved });
  };

  /** 既存予約への操作の失敗を、表示中ならこのダイアログ、閉じた後なら親パネルへ伝える。 */
  const reportFailure = (
    failure: ScheduleActionFailure,
    schedule: SessionSchedule,
    operation: ScheduleBackgroundFailure["operation"],
  ) => {
    if (mountedRef.current) {
      setActionFailure(failure);
      return;
    }
    onBackgroundFailure?.({ ...failure, schedule, operation });
  };

  /** 新規作成の結果不明時に同じ ID を読み返して保存状態を照合する。 */
  const reconcilePendingCreate = async (
    attempt: PendingCreateAttempt,
    fallbackMessage: string,
  ): Promise<"confirmed" | "not_saved" | "unknown"> => {
    const check = await invokeScheduleOperation(api, "get", { id: attempt.id });
    if (check.ok) {
      if (matchesCreatedSchedule(check.data, attempt)) {
        applyConfirmedMutation(check.data, "Schedule Created");
        return "confirmed";
      }
      setActionFailure({
        effect: "unknown",
        message:
          "A different schedule exists for this creation ID. Check the schedule list before trying again.",
      });
      return "unknown";
    }
    if (
      check.effect === "none" &&
      check.code === SESSION_SCHEDULE_WINDOW_NOT_FOUND_CODE
    ) {
      setPendingCreateAttempt(null);
      return "not_saved";
    }
    setActionFailure({
      effect: "unknown",
      message: fallbackMessage || check.message,
    });
    return "unknown";
  };

  /** 既存予約の変更が結果不明となったとき、同じ ID を読み返して自分の変更か未変更か競合かを照合する。 */
  const reconcileExistingMutation = async (
    base: SessionSchedule,
    operation: ScheduleBackgroundFailure["operation"],
    matches: (saved: SessionSchedule) => boolean,
    announcement: string,
    fallbackMessage: string,
    syncDetailOnConflict: boolean,
  ) => {
    const check = await invokeScheduleOperation(api, "get", { id: base.id });
    if (check.ok) {
      if (matches(check.data)) {
        applyConfirmedMutation(check.data, announcement);
        return;
      }
      if (check.data.revision === base.revision) {
        reportFailure(
          { effect: "none", message: fallbackMessage },
          base,
          operation,
        );
        return;
      }
      if (syncDetailOnConflict && mountedRef.current) {
        definitionGenerationRef.current += 1;
        onChangeMode({ kind: "detail", schedule: check.data });
      }
      reportFailure(
        {
          effect: "unknown",
          message:
            "The schedule changed concurrently, so this operation could not be confirmed.",
        },
        check.data,
        operation,
      );
      return;
    }
    reportFailure(
      { effect: "unknown", message: fallbackMessage || check.message },
      base,
      operation,
    );
  };

  /** 新規作成または編集フォームを共有契約の create / update へ送信する。 */
  const handleSave = async () => {
    if (busyAction !== null) return;
    setActionFailure(null);
    const trimmedPrompt = prompt.trim();
    if (commandMode ? !commandText.trim() || !cwd.trim() : !trimmedPrompt) {
      setActionFailure({
        effect: "none",
        message: commandMode
          ? "Enter a command and working directory."
          : "Enter the prompt to run.",
      });
      return;
    }
    let commandInput: SessionCommandInput | null = null;
    if (commandMode) {
      if (parsedCheckInMinutes === null) {
        setActionFailure({
          effect: "none",
          message: `Enter a whole number between ${SESSION_COMMAND_CHECK_IN_MIN_MINUTES} and ${SESSION_COMMAND_CHECK_IN_MAX_MINUTES} minutes for Check-In.`,
        });
        return;
      }
      commandInput = {
        command: commandText,
        cwd,
        resume,
        checkInMinutes: parsedCheckInMinutes,
      };
    }
    if (immediate) {
      if (!selectedOption || !api.executeScheduledCommand || !commandInput) {
        setActionFailure({
          effect: "none",
          message: "Select the Session that will run this command.",
        });
        return;
      }
      const target = selectedOption.target;
      const fingerprint = JSON.stringify([
        sessionTargetKey(target),
        commandInput,
      ]);
      let attempts = unconfirmedCommandAttempts.get(api);
      if (!attempts) {
        attempts = new Map();
        unconfirmedCommandAttempts.set(api, attempts);
      }
      const previous = attempts.get(fingerprint);
      const requestId = previous ?? crypto.randomUUID();
      attempts.set(fingerprint, requestId);
      setBusyAction("save");
      try {
        const result = await api.executeScheduledCommand({
          operation: "run",
          target,
          requestId,
          ...commandInput,
        });
        if (!result.ok) {
          if (!previous && result.effect === "none")
            attempts.delete(fingerprint);
          // 再送の拒否は、その前の要求が未受付だった証拠にはならない。
          setActionFailure(
            previous ? { ...result, effect: "unknown" } : result,
          );
          return;
        }
        attempts.delete(fingerprint);
        if (mountedRef.current) onCommandQueued?.(target);
      } catch (error) {
        setActionFailure({
          effect: "unknown",
          message:
            error instanceof Error
              ? error.message
              : "Command acceptance could not be confirmed.",
        });
      } finally {
        setBusyAction(null);
      }
      return;
    }
    if (
      !isEditTriggerUnchanged &&
      (!triggerPreview || triggerPreview.status === "invalid")
    ) {
      setActionFailure({
        effect: "none",
        message:
          triggerPreview?.status === "invalid"
            ? triggerPreview.message
            : "Enter a valid schedule trigger.",
      });
      return;
    }
    if (!windowPreview || windowPreview.status === "invalid") {
      setActionFailure({
        effect: "none",
        message:
          windowPreview?.status === "invalid"
            ? windowPreview.message
            : "Enter a valid active window.",
      });
      return;
    }

    if (mode.kind === "new") {
      if (!triggerPreview || triggerPreview.status !== "ok") {
        setActionFailure({
          effect: "none",
          message: "Enter a valid schedule trigger.",
        });
        return;
      }
      const target =
        selectedOption?.target ??
        (mode.initialTarget &&
        sessionTargetKey(mode.initialTarget) === selectedTargetKey
          ? mode.initialTarget
          : null);
      if (!target) {
        setActionFailure({
          effect: "none",
          message: "Select the Session that will run this schedule.",
        });
        return;
      }
      setBusyAction("save");
      try {
        if (pendingCreateAttempt) {
          const status = await reconcilePendingCreate(
            pendingCreateAttempt,
            "Could not confirm whether the previous schedule creation was saved.",
          );
          if (status !== "not_saved") return;
        }
        const attempt: PendingCreateAttempt = {
          id: createId,
          target,
          trigger: triggerPreview.trigger,
          startsAt: windowPreview.startsAt,
          endsAt: windowPreview.endsAt,
          input: commandInput ?? { userMessage: trimmedPrompt },
        };
        setPendingCreateAttempt(attempt);
        const result = await invokeScheduleOperation(api, "create", {
          id: attempt.id,
          target: attempt.target,
          trigger: attempt.trigger,
          ...(attempt.startsAt !== null ? { startsAt: attempt.startsAt } : {}),
          ...(attempt.endsAt !== null ? { endsAt: attempt.endsAt } : {}),
          input: attempt.input,
        });
        if (result.ok) {
          applyConfirmedMutation(result.data, "Schedule Created");
          return;
        }
        if (result.effect === "none") {
          setPendingCreateAttempt(null);
          setActionFailure({ effect: "none", message: result.message });
          return;
        }
        const reconciled = await reconcilePendingCreate(
          attempt,
          result.message,
        );
        if (reconciled === "not_saved") {
          setActionFailure({ effect: "none", message: result.message });
        }
      } finally {
        setBusyAction(null);
      }
      return;
    }

    if (mode.kind === "edit") {
      setBusyAction("save");
      try {
        const sentTrigger =
          !isEditTriggerUnchanged && triggerPreview?.status === "ok"
            ? triggerPreview.trigger
            : undefined;
        const sentStartsAt = isEditStartsAtUnchanged
          ? undefined
          : windowPreview.startsAt;
        const sentEndsAt = isEditEndsAtUnchanged
          ? undefined
          : windowPreview.endsAt;
        const sentInput: SessionScheduleAction = commandInput
          ? commandInput
          : clearExecutionOptions || "command" in mode.schedule.input
            ? { userMessage: trimmedPrompt }
            : {
                ...mode.schedule.input,
                userMessage: trimmedPrompt,
              };
        const result = await invokeScheduleOperation(api, "update", {
          id: mode.schedule.id,
          expectedRevision: mode.schedule.revision,
          ...(sentTrigger ? { trigger: sentTrigger } : {}),
          ...(sentStartsAt !== undefined ? { startsAt: sentStartsAt } : {}),
          ...(sentEndsAt !== undefined ? { endsAt: sentEndsAt } : {}),
          input: sentInput,
        });
        if (result.ok) {
          applyConfirmedMutation(result.data, "Schedule Updated");
          return;
        }
        if (result.effect === "none") {
          reportFailure(
            { effect: "none", message: result.message },
            mode.schedule,
            "update",
          );
          return;
        }
        await reconcileExistingMutation(
          mode.schedule,
          "update",
          (saved) =>
            matchesUpdatedSchedule(
              saved,
              mode.schedule,
              sentTrigger,
              sentStartsAt,
              sentEndsAt,
              sentInput,
            ),
          "Schedule Updated",
          result.message,
          false,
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
    const announcement =
      operation === "pause"
        ? "Schedule Paused · Accepted Runs Unchanged"
        : "Schedule Resumed";
    const expectedState = operation === "pause" ? "paused" : "active";
    setBusyAction(operation);
    setActionFailure(null);
    try {
      const result = await invokeScheduleOperation(api, operation, {
        id: schedule.id,
        expectedRevision: schedule.revision,
      });
      if (result.ok) {
        applyConfirmedMutation(result.data, announcement);
        return;
      }
      if (result.effect === "none") {
        reportFailure(
          { effect: "none", message: result.message },
          schedule,
          operation,
        );
        return;
      }
      await reconcileExistingMutation(
        schedule,
        operation,
        (saved) =>
          saved.revision === schedule.revision + 1 &&
          saved.state === expectedState &&
          saved.pauseReason === null &&
          isSameScheduleTrigger(saved.trigger, schedule.trigger) &&
          saved.startsAt === schedule.startsAt &&
          saved.endsAt === schedule.endsAt &&
          isSameScheduleInput(saved.input, schedule.input),
        announcement,
        result.message,
        true,
      );
    } finally {
      setBusyAction(null);
    }
  };

  /** 予約の取消を確定する。受付済みの実行自体は取り消さない。 */
  const handleConfirmCancel = async (schedule: SessionSchedule) => {
    if (busyAction !== null) return;
    const announcement = "Schedule Canceled · Accepted Runs Unchanged";
    setBusyAction("cancel");
    setActionFailure(null);
    try {
      const result = await invokeScheduleOperation(api, "cancel", {
        id: schedule.id,
        expectedRevision: schedule.revision,
      });
      if (result.ok) {
        applyConfirmedMutation(result.data, announcement);
        return;
      }
      if (result.effect === "none") {
        reportFailure(
          { effect: "none", message: result.message },
          schedule,
          "cancel",
        );
        return;
      }
      await reconcileExistingMutation(
        schedule,
        "cancel",
        (saved) =>
          saved.revision === schedule.revision + 1 &&
          saved.state === "canceled" &&
          saved.pauseReason === schedule.pauseReason &&
          isSameScheduleTrigger(saved.trigger, schedule.trigger) &&
          saved.startsAt === schedule.startsAt &&
          saved.endsAt === schedule.endsAt &&
          isSameScheduleInput(saved.input, schedule.input),
        announcement,
        result.message,
        false,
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
    setOpenRunError(null);
    try {
      if (run.executionId) {
        const result = await api.executeScheduledCommand?.({
          operation: "reveal",
          target,
          executionId: run.executionId,
        });
        if (!result?.ok)
          throw new Error(result?.message ?? "Could not reveal the result.");
      } else await onOpenRunConversation(target, run.turnId);
    } catch (error) {
      setOpenRunError({
        kind: run.executionId ? "result" : "conversation",
        message:
          error instanceof Error
            ? error.message
            : run.executionId
              ? "Could not reveal the result."
              : "Could not open the target Session conversation.",
      });
    } finally {
      setOpeningRunKey(null);
    }
  };

  /** 予約詳細と実行履歴の本文・フッターを組み立てる。 */
  const handleErrorAction = async (
    schedule: SessionSchedule,
    action:
      | { kind: "acknowledge"; run: SessionScheduleRun }
      | { kind: "retry" | "delete" },
  ) => {
    if (busyAction !== null) return;
    if (
      action.kind === "delete" &&
      !window.confirm(
        `Remove "${scheduleActionText(schedule.input)}" from Schedules? Future firings will stop; accepted runs and history will remain.`,
      )
    )
      return;
    setBusyAction(
      action.kind === "acknowledge" ? scheduleRunKey(action.run) : action.kind,
    );
    setActionFailure(null);
    try {
      let requests = unconfirmedScheduleRetries.get(api);
      if (!requests) {
        requests = new Map();
        unconfirmedScheduleRetries.set(api, requests);
      }
      const existing = requests.get(schedule.id);
      const requestId = existing ?? crypto.randomUUID();
      if (action.kind === "retry") requests.set(schedule.id, requestId);
      const response =
        action.kind === "acknowledge"
          ? await invokeScheduleOperation(api, action.kind, {
              id: schedule.id,
              occurrenceAt: action.run.occurrenceAt,
              attempt: action.run.attempt,
            })
          : action.kind === "delete"
            ? await invokeScheduleOperation(api, action.kind, {
                id: schedule.id,
                expectedRevision: schedule.revision,
              })
            : await invokeScheduleOperation(api, action.kind, {
                id: schedule.id,
                requestId,
                expectedRevision: schedule.revision,
              });
      if (
        action.kind === "retry" &&
        (response.ok || (response.effect === "none" && !existing))
      )
        requests.delete(schedule.id);
      if (!response.ok) setActionFailure(response);
      setDefinitionReloadTick((tick) => tick + 1);
      setRunsReloadTick((tick) => tick + 1);
    } finally {
      setBusyAction(null);
    }
  };

  /** 予約の状態と試行ごとのエラーを別々に表示する。 */
  const renderDetail = (schedule: SessionSchedule) => {
    const targetDisplay =
      detailTargetDisplay ??
      targetDisplayMap.get(sessionTargetKey(schedule.target));
    const targetName = formatTargetDisplayName(schedule.target, targetDisplay);
    const targetSubtitleParts = [
      schedule.target.kind === "auxiliary" ? "Auxiliary" : null,
      targetDisplay && !targetDisplay.exists
        ? "Removed Session"
        : targetDisplay && !targetDisplay.currentIncarnation
          ? "Previous Session Incarnation"
          : null,
    ].filter(Boolean);
    const defState = formatScheduleDefinitionState(schedule);
    const activeRetryAt = getActiveRetryAt(schedule);
    const canManage = schedule.state !== "canceled";
    const canManageErrors =
      !schedule.deleted &&
      detailTargetDisplay?.exists &&
      detailTargetDisplay.currentIncarnation;
    const executionSummary = formatScheduleExecutionOptions(
      "userMessage" in schedule.input
        ? schedule.input.executionOptions
        : undefined,
    );
    const canPauseOrResume =
      schedule.trigger.kind === "cron" && schedule.state !== "canceled";
    const showHistorySection =
      runs.length > 0 ||
      runsPending ||
      Boolean(runsError) ||
      Boolean(openRunError);

    return {
      title: targetName,
      statusBadge: defState,
      subtitle: targetSubtitleParts.join(" · "),
      body: (
        <div className="schedule-dialog-body">
          {definitionError ? (
            <LoadError
              message={definitionError}
              onRetry={() => setDefinitionReloadTick((tick) => tick + 1)}
            />
          ) : null}
          <div className="schedule-prop-block">
            <span className="schedule-prop-key">
              {"command" in schedule.input ? "Command" : "Turn"}
            </span>
            <div className="schedule-prompt-full">
              {scheduleActionText(schedule.input)}
            </div>
          </div>

          <dl className="schedule-props">
            {"command" in schedule.input ? (
              <>
                <div className="schedule-prop-row">
                  <dt>Working Directory</dt>
                  <dd className="schedule-wrap-text">{schedule.input.cwd}</dd>
                </div>
                {schedule.input.checkInMinutes !== undefined ? (
                  <div className="schedule-prop-row">
                    <dt>Check-In</dt>
                    <dd>Every {schedule.input.checkInMinutes} min</dd>
                  </div>
                ) : null}
                <div className="schedule-prop-row">
                  <dt>Resume Session</dt>
                  <dd>{COMMAND_RESUME_LABELS[schedule.input.resume]}</dd>
                </div>
              </>
            ) : null}
            <div className="schedule-prop-row">
              <dt>{schedule.trigger.kind === "cron" ? "Cron" : "Run At"}</dt>
              <dd>
                {schedule.trigger.kind === "cron" ? (
                  <span className="schedule-mono">
                    {schedule.trigger.expression} UTC
                  </span>
                ) : (
                  <span>{formatLocalDateTime(schedule.trigger.at)}</span>
                )}
              </dd>
            </div>

            {schedule.startsAt ? (
              <div className="schedule-prop-row">
                <dt>Start At</dt>
                <dd>
                  <span>{formatLocalDateTime(schedule.startsAt)}</span>
                </dd>
              </div>
            ) : null}

            {schedule.endsAt ? (
              <div className="schedule-prop-row">
                <dt>End At</dt>
                <dd>
                  <span>{formatLocalDateTime(schedule.endsAt)}</span>
                </dd>
              </div>
            ) : null}

            {activeRetryAt ? (
              <div className="schedule-prop-row">
                <dt>Next Retry</dt>
                <dd>
                  <span>{formatLocalDateTime(activeRetryAt)}</span>
                </dd>
              </div>
            ) : schedule.trigger.kind === "cron" &&
              schedule.state === "active" &&
              schedule.nextAt ? (
              <div className="schedule-prop-row">
                <dt>Next Run</dt>
                <dd>
                  <span>{formatLocalDateTime(schedule.nextAt)}</span>
                </dd>
              </div>
            ) : null}

            {activeRetryAt &&
            schedule.trigger.kind === "cron" &&
            schedule.nextAt &&
            Date.parse(schedule.nextAt) > Date.parse(activeRetryAt) ? (
              <div className="schedule-prop-row">
                <dt>Regular</dt>
                <dd>
                  <span>{formatLocalDateTime(schedule.nextAt)}</span>
                </dd>
              </div>
            ) : null}

            {executionSummary ? (
              <div className="schedule-prop-row">
                <dt>Execution</dt>
                <dd className="schedule-mono schedule-wrap-text">
                  {executionSummary}
                </dd>
              </div>
            ) : null}

            {schedule.registrar.kind !== "user" ? (
              <div className="schedule-prop-row">
                <dt>Registrar</dt>
                <dd className="schedule-wrap-text">
                  {formatRegistrarLabel(schedule.registrar, targetDisplayMap)}
                </dd>
              </div>
            ) : null}

            {schedule.pauseReason ? (
              <div className="schedule-prop-row">
                <dt>Pause Reason</dt>
                <dd className="schedule-prop-warning" role="status">
                  {schedule.pauseReason}
                </dd>
              </div>
            ) : null}

            {schedule.state !== "active" ? (
              <ActiveScheduleRun run={schedule.latestRun} />
            ) : null}
          </dl>

          {showHistorySection ? (
            <section className="schedule-history-section">
              <h3 className="schedule-prop-key">History</h3>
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
                  <span>
                    {openRunError.kind === "result"
                      ? "Could not reveal result."
                      : "Could not open conversation."}
                  </span>
                  <ErrorDetailsButton
                    label={
                      openRunError.kind === "result"
                        ? "Result Reveal Error Details"
                        : "Conversation Open Error Details"
                    }
                    message={openRunError.message}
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
                        <div className="schedule-run-line">
                          <div className="schedule-run-summary">
                            <span
                              className={`schedule-status-badge tone-${statusInfo.tone}`}
                            >
                              {statusInfo.label}
                            </span>
                            {run.attempt > 1 ? (
                              <span className="schedule-attempt-tag">
                                #{run.attempt}
                              </span>
                            ) : null}
                            <span className="schedule-run-time">
                              {formatLocalDateTime(run.firedAt)}
                            </span>
                            {run.turnId ? (
                              <span className="schedule-sub-inline schedule-mono">
                                Turn {run.turnId}
                              </span>
                            ) : null}
                            {run.unconfirmedError && canManageErrors ? (
                              <span className="schedule-status-badge tone-warning">
                                Unconfirmed Error
                              </span>
                            ) : null}
                          </div>
                          <div className="schedule-run-actions">
                            {run.unconfirmedError && canManageErrors ? (
                              <ScheduleActionButton
                                label={`Mark as Acknowledged: ${formatLocalDateTime(run.firedAt)} #${run.attempt}`}
                                icon="submit"
                                disabled={busyAction !== null}
                                busy={busyAction === scheduleRunKey(run)}
                                onClick={() =>
                                  void handleErrorAction(schedule, {
                                    kind: "acknowledge",
                                    run,
                                  })
                                }
                              />
                            ) : null}
                            {run.executionId && api.executeScheduledCommand ? (
                              <>
                                <ScheduleActionButton
                                  buttonRef={
                                    runKey === returnFocusRunKey
                                      ? returnRunFocusRef
                                      : undefined
                                  }
                                  label={`View Command Run: ${formatLocalDateTime(run.firedAt)}${run.attempt > 1 ? ` #${run.attempt}` : ""}`}
                                  icon="preview"
                                  disabled={
                                    openingRunKey !== null ||
                                    busyAction !== null
                                  }
                                  onClick={() => {
                                    setReturnFocusRunKey(runKey);
                                    onChangeMode({
                                      kind: "command",
                                      target: schedule.target,
                                      executionId: run.executionId!,
                                      initialResult: run.commandResult ?? null,
                                      initialWaitingPosition: null,
                                      returnToSchedule: schedule,
                                    });
                                  }}
                                />
                                <ScheduleActionButton
                                  label={`Reveal Result in Folder: ${formatLocalDateTime(run.firedAt)}${run.attempt > 1 ? ` #${run.attempt}` : ""}`}
                                  icon="folders"
                                  disabled={openingRunKey !== null}
                                  busy={isOpening}
                                  onClick={() =>
                                    void handleOpenRun(schedule.target, run)
                                  }
                                />
                              </>
                            ) : canOpenConversation ? (
                              <ScheduleActionButton
                                label={`View Turn ${run.turnId}`}
                                icon="preview"
                                disabled={openingRunKey !== null}
                                busy={isOpening}
                                onClick={() =>
                                  void handleOpenRun(schedule.target, run)
                                }
                              />
                            ) : null}
                          </div>
                        </div>
                        {run.reason ? (
                          <p className="schedule-run-reason">{run.reason}</p>
                        ) : null}
                        {schedule.state === "active" && run.retryAt ? (
                          <p className="schedule-run-retry">
                            Retry {formatLocalDateTime(run.retryAt)}
                          </p>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              ) : null}
              {runsNextOffset !== null ? (
                <div className="schedule-run-more">
                  <ScheduleActionButton
                    label="Load More Run History"
                    icon="more"
                    busy={runsPending}
                    onClick={() => void loadMoreRuns()}
                  />
                </div>
              ) : null}
            </section>
          ) : null}
        </div>
      ),
      footer:
        !schedule.deleted || actionFailure ? (
          <div className="schedule-dialog-footer">
            <div className="schedule-dialog-footer-left">
              {canManage ? (
                <ScheduleActionButton
                  label="Cancel Schedule"
                  icon="close"
                  danger
                  disabled={busyAction !== null}
                  onClick={() => {
                    setActionFailure(null);
                    onChangeMode({ kind: "cancel", schedule });
                  }}
                />
              ) : null}
              {canManageErrors ? (
                <ScheduleActionButton
                  label="Delete Schedule"
                  icon="trash"
                  danger
                  disabled={busyAction !== null}
                  busy={busyAction === "delete"}
                  onClick={() =>
                    void handleErrorAction(schedule, { kind: "delete" })
                  }
                />
              ) : null}
              {actionFailure ? (
                <div className="schedule-inline-error" role="alert">
                  <span>
                    {actionFailure.effect === "unknown"
                      ? "Result Unconfirmed"
                      : "Action Failed"}
                  </span>
                  <ErrorDetailsButton
                    label="Schedule Action Error Details"
                    message={actionFailure.message}
                  />
                </div>
              ) : null}
            </div>
            <div className="schedule-dialog-footer-right">
              {canManageErrors ? (
                <ScheduleActionButton
                  label="Run Schedule Once"
                  icon="resend"
                  disabled={busyAction !== null}
                  busy={busyAction === "retry"}
                  onClick={() =>
                    void handleErrorAction(schedule, { kind: "retry" })
                  }
                />
              ) : null}
              {canPauseOrResume ? (
                <ScheduleActionButton
                  label={
                    schedule.state === "paused"
                      ? "Resume Schedule"
                      : "Pause Schedule"
                  }
                  icon={schedule.state === "paused" ? "play" : "pause"}
                  disabled={busyAction !== null}
                  busy={busyAction === "pause" || busyAction === "resume"}
                  onClick={() => void handleTogglePause(schedule)}
                />
              ) : null}
              {canManage ? (
                <ScheduleActionButton
                  label="Edit Schedule"
                  icon="edit"
                  disabled={busyAction !== null}
                  onClick={() => {
                    setActionFailure(null);
                    onChangeMode({ kind: "edit", schedule });
                  }}
                />
              ) : null}
            </div>
          </div>
        ) : null,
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
        ? `${formatTargetDisplayName(activeSchedule.target, editTargetDisplay)}${activeSchedule.target.kind === "auxiliary" ? " · Auxiliary" : ""}`
        : "";
    const editExecutionSummary =
      !commandMode && editing && activeSchedule
        ? formatScheduleExecutionOptions(
            "userMessage" in activeSchedule.input
              ? activeSchedule.input.executionOptions
              : undefined,
          )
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

    const onceDate =
      triggerPreview?.status === "ok" && triggerPreview.trigger.kind === "once"
        ? triggerPreview.scheduledAt
        : null;
    const onceInputStep = getLocalDateTimeInputStep(
      onceInput,
      initialEditTrigger?.kind === "once" ? initialEditTrigger.value : null,
    );
    const effectiveStartsAt =
      windowPreview?.status === "ok" ? windowPreview.startsAt : null;
    const effectiveEndsAt =
      windowPreview?.status === "ok" ? windowPreview.endsAt : null;
    const referenceDate =
      onceDate ??
      effectiveStartsAt ??
      effectiveEndsAt ??
      (triggerPreview?.status === "ok" ? triggerPreview.nextAt : null);
    const timeZoneLabel = formatLocalTimeZoneForDate(referenceDate);
    const referenceOffset = referenceDate
      ? formatLocalUtcOffset(new Date(referenceDate))
      : null;
    /** 共通の時差と異なる日時にだけ、その日時での UTC オフセットを併記する。 */
    const offsetSuffix = (date: Date | string | null) => {
      if (!date) return "";
      const offset = formatLocalUtcOffset(new Date(date));
      return offset === referenceOffset ? "" : ` · ${offset}`;
    };
    const startsAtInputStep = getLocalDateTimeInputStep(
      startsAtInput,
      initialEditWindow?.startsAt,
    );
    const endsAtInputStep = getLocalDateTimeInputStep(
      endsAtInput,
      initialEditWindow?.endsAt,
    );

    const formSessionItems: ScheduleSessionPickerItem[] = [];
    if (mode.kind === "new" && mode.initialTarget && !initialTargetInOptions) {
      const fallbackLabel = formatTargetDisplayName(
        mode.initialTarget,
        initialTargetFallbackDisplay,
      );
      formSessionItems.push({
        key: sessionTargetKey(mode.initialTarget),
        label: fallbackLabel,
        characterName:
          initialTargetFallbackDisplay?.characterName || fallbackLabel,
        characterIconPath:
          initialTargetFallbackDisplay?.characterIconPath || "",
        tags:
          mode.initialTarget.kind === "auxiliary" &&
          !fallbackLabel.startsWith("Auxiliary (")
            ? ["Auxiliary"]
            : [],
      });
    }
    for (const option of targetOptions) {
      formSessionItems.push({
        key: sessionTargetKey(option.target),
        label: formatTargetDisplayName(option.target, option),
        characterName: option.characterName,
        characterIconPath: option.characterIconPath,
        tags: [
          option.target.kind === "auxiliary" ? "Auxiliary" : null,
          option.isOpen ? null : "Closed",
        ].filter((tag): tag is string => Boolean(tag)),
      });
    }

    return {
      title: editing ? "Edit Schedule" : "New Schedule",
      statusBadge: null,
      subtitle: editing ? editTargetLabel : "",
      body: (
        <form
          id="schedule-editor-form"
          className="schedule-dialog-body schedule-form"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void handleSave();
          }}
        >
          {!editing ? (
            <div className="schedule-field">
              <ScheduleSessionPicker
                id="schedule-form-session"
                triggerRef={sessionSelectRef}
                ariaLabel="Schedule Session"
                items={formSessionItems}
                value={selectedTargetKey}
                emptyLabel="Select Session"
                disabled={busyAction !== null}
                onOpen={onRetryTargets}
                onChange={(nextKey) => {
                  setSelectedTargetKey(nextKey);
                  if (actionFailure?.effect === "none") {
                    setActionFailure(null);
                  }
                }}
              />
              {targetsPending && targetOptions.length === 0 ? (
                <LoadingIndicator label="Loading Sessions" inline />
              ) : null}
              {targetsError ? (
                <LoadError message={targetsError} onRetry={onRetryTargets} />
              ) : null}
            </div>
          ) : null}

          {api.executeScheduledCommand || commandMode ? (
            <div className="schedule-trigger-head">
              {api.executeScheduledCommand ? (
                <div
                  className="schedule-trigger-toggle"
                  role="group"
                  aria-label="Input Type"
                >
                  <button
                    type="button"
                    aria-pressed={!commandMode}
                    disabled={busyAction !== null}
                    onClick={() => setInputKind("turn")}
                  >
                    Turn
                  </button>
                  <button
                    type="button"
                    aria-pressed={commandMode}
                    disabled={busyAction !== null}
                    onClick={() => setInputKind("command")}
                  >
                    Command
                  </button>
                </div>
              ) : null}
              {commandMode ? (
                <span
                  id="schedule-command-environment"
                  className="schedule-sub-inline"
                >
                  {api.sessionCommandShell ?? "Shell"} · OS User
                </span>
              ) : null}
            </div>
          ) : null}
          <div className="schedule-field">
            <textarea
              id="schedule-form-prompt"
              ref={promptInputRef}
              className={`launch-field-input schedule-textarea${commandMode ? " is-command" : ""}`}
              aria-label={commandMode ? "Command" : "Schedule Prompt"}
              aria-describedby={
                commandMode ? "schedule-command-environment" : undefined
              }
              rows={commandMode ? 4 : 10}
              value={commandMode ? commandText : prompt}
              disabled={busyAction !== null}
              onChange={(event) => {
                if (commandMode) setCommandText(event.target.value);
                else setPrompt(event.target.value);
                if (actionFailure?.effect === "none") {
                  setActionFailure(null);
                }
              }}
            />
          </div>

          {commandMode ? (
            <>
              <div className="schedule-field">
                <label
                  className="schedule-field-label"
                  htmlFor="schedule-command-cwd"
                >
                  Working Directory
                </label>
                <textarea
                  id="schedule-command-cwd"
                  className="launch-field-input schedule-command-cwd"
                  rows={2}
                  value={cwd}
                  disabled={busyAction !== null}
                  onChange={(event) => setCwd(event.target.value)}
                />
              </div>
              <div className="schedule-window-grid">
                <div className="schedule-field">
                  <label
                    className="schedule-field-label"
                    htmlFor="schedule-command-check-in"
                  >
                    Check-In (5–30 Min)
                  </label>
                  <input
                    id="schedule-command-check-in"
                    type="number"
                    inputMode="numeric"
                    min={SESSION_COMMAND_CHECK_IN_MIN_MINUTES}
                    max={SESSION_COMMAND_CHECK_IN_MAX_MINUTES}
                    step={1}
                    required
                    className="launch-field-input"
                    value={checkInInput}
                    disabled={busyAction !== null}
                    onInput={(event) => {
                      const target = event.currentTarget;
                      setCheckInInput(target.value);
                      setCheckInBadInput(Boolean(target.validity?.badInput));
                      if (actionFailure?.effect === "none") {
                        setActionFailure(null);
                      }
                    }}
                    onChange={(event) => {
                      const target = event.currentTarget;
                      setCheckInInput(target.value);
                      setCheckInBadInput(Boolean(target.validity?.badInput));
                      if (actionFailure?.effect === "none") {
                        setActionFailure(null);
                      }
                    }}
                  />
                </div>
                <div className="schedule-field">
                  <label
                    className="schedule-field-label"
                    htmlFor="schedule-command-resume"
                  >
                    Resume Session
                  </label>
                  <ScheduleSelect
                    id="schedule-command-resume"
                    className="launch-field-input"
                    value={resume}
                    disabled={busyAction !== null}
                    onChange={(event) =>
                      setResume(
                        event.target.value as SessionCommandInput["resume"],
                      )
                    }
                  >
                    {Object.entries(COMMAND_RESUME_LABELS).map(
                      ([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ),
                    )}
                  </ScheduleSelect>
                </div>
              </div>
            </>
          ) : null}

          <div className="schedule-field">
            <div className="schedule-trigger-head">
              <div
                className="schedule-trigger-toggle"
                role="group"
                aria-label="Trigger Type"
              >
                {mode.kind === "new" && commandMode ? (
                  <button
                    type="button"
                    aria-pressed={immediate}
                    disabled={busyAction !== null}
                    onClick={() => setRunNow(true)}
                  >
                    Now
                  </button>
                ) : null}
                <button
                  type="button"
                  aria-pressed={!immediate && triggerKind === "once"}
                  disabled={busyAction !== null}
                  onClick={() => {
                    setTriggerKind("once");
                    setRunNow(false);
                    setOnceBadInput(false);
                    if (actionFailure?.effect === "none") {
                      setActionFailure(null);
                    }
                  }}
                >
                  Once
                </button>
                <button
                  type="button"
                  aria-pressed={!immediate && triggerKind === "cron"}
                  disabled={busyAction !== null}
                  onClick={() => {
                    setTriggerKind("cron");
                    setRunNow(false);
                    setOnceBadInput(false);
                    if (actionFailure?.effect === "none") {
                      setActionFailure(null);
                    }
                  }}
                >
                  Cron
                </button>
              </div>
              {!immediate ? (
                <span
                  id="schedule-form-time-zone"
                  className="schedule-sub-inline"
                >
                  {timeZoneLabel}
                </span>
              ) : null}
            </div>

            {!immediate &&
              (triggerKind === "once" ? (
                <>
                  <label
                    className="schedule-field-label"
                    htmlFor="schedule-form-once"
                  >
                    Run At{offsetSuffix(onceDate)}
                  </label>
                  <input
                    id="schedule-form-once"
                    type="datetime-local"
                    step={onceInputStep}
                    className="launch-field-input"
                    aria-describedby="schedule-form-time-zone"
                    value={onceInput}
                    disabled={busyAction !== null}
                    onInput={(event) => {
                      const target = event.currentTarget;
                      setOnceInput(target.value);
                      setOnceBadInput(Boolean(target.validity?.badInput));
                      if (actionFailure?.effect === "none") {
                        setActionFailure(null);
                      }
                    }}
                    onChange={(event) => {
                      const target = event.currentTarget;
                      setOnceInput(target.value);
                      setOnceBadInput(Boolean(target.validity?.badInput));
                      if (actionFailure?.effect === "none") {
                        setActionFailure(null);
                      }
                    }}
                    onKeyUp={(event) => {
                      setOnceBadInput(
                        Boolean(event.currentTarget.validity?.badInput),
                      );
                    }}
                    onBlur={(event) => {
                      setOnceBadInput(
                        Boolean(event.currentTarget.validity?.badInput),
                      );
                    }}
                  />
                </>
              ) : (
                <>
                  <label
                    className="schedule-field-label"
                    htmlFor="schedule-form-cron"
                  >
                    UTC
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
                      setCronInput(event.target.value);
                      if (actionFailure?.effect === "none") {
                        setActionFailure(null);
                      }
                    }}
                  />
                </>
              ))}

            <div className="schedule-next-preview">
              {immediate ? null : triggerPreview?.status === "ok" ? (
                triggerKind === "once" ? (
                  triggerPreview.isPastOnce ? (
                    <span className="schedule-preview-error">
                      Time is in the past.
                    </span>
                  ) : triggerPreview.isOutsideWindow ? (
                    <span className="schedule-sub-inline">
                      No upcoming run in this window.
                    </span>
                  ) : null
                ) : triggerPreview.nextAt ? (
                  <span className="schedule-sub-inline">
                    Next {formatLocalDateTime(triggerPreview.nextAt)}
                    {offsetSuffix(triggerPreview.nextAt)}
                  </span>
                ) : triggerPreview.isOutsideWindow ? (
                  <span className="schedule-sub-inline">
                    No upcoming run in this window.
                  </span>
                ) : null
              ) : triggerPreview?.status === "invalid" ? (
                <span className="schedule-preview-error" role="status">
                  {triggerPreview.message}
                </span>
              ) : null}
            </div>
          </div>

          {!immediate && (
            <div className="schedule-window-block">
              <div className="schedule-window-grid">
                <div className="schedule-field">
                  <label
                    className="schedule-field-label"
                    htmlFor="schedule-form-starts-at"
                  >
                    Start At{offsetSuffix(effectiveStartsAt)}
                  </label>
                  <div className="schedule-datetime-row">
                    <input
                      key={startsAtResetKey}
                      id="schedule-form-starts-at"
                      type="datetime-local"
                      step={startsAtInputStep}
                      className="launch-field-input"
                      aria-describedby="schedule-form-time-zone"
                      value={startsAtInput}
                      disabled={busyAction !== null}
                      onInput={(event) => {
                        const target = event.currentTarget;
                        setStartsAtInput(target.value);
                        setStartsAtBadInput(Boolean(target.validity?.badInput));
                        if (actionFailure?.effect === "none") {
                          setActionFailure(null);
                        }
                      }}
                      onChange={(event) => {
                        const target = event.currentTarget;
                        setStartsAtInput(target.value);
                        setStartsAtBadInput(Boolean(target.validity?.badInput));
                        if (actionFailure?.effect === "none") {
                          setActionFailure(null);
                        }
                      }}
                      onKeyUp={(event) => {
                        setStartsAtBadInput(
                          Boolean(event.currentTarget.validity?.badInput),
                        );
                      }}
                      onBlur={(event) => {
                        setStartsAtBadInput(
                          Boolean(event.currentTarget.validity?.badInput),
                        );
                      }}
                    />
                    <ScheduleActionButton
                      icon="close"
                      label="Clear Start At"
                      disabled={
                        busyAction !== null ||
                        (startsAtInput === "" && !startsAtBadInput)
                      }
                      onClick={() => {
                        setStartsAtInput("");
                        setStartsAtBadInput(false);
                        setStartsAtResetKey((current) => current + 1);
                        if (actionFailure?.effect === "none") {
                          setActionFailure(null);
                        }
                      }}
                    />
                  </div>
                </div>

                <div className="schedule-field">
                  <label
                    className="schedule-field-label"
                    htmlFor="schedule-form-ends-at"
                  >
                    End At{offsetSuffix(effectiveEndsAt)}
                  </label>
                  <div className="schedule-datetime-row">
                    <input
                      key={endsAtResetKey}
                      id="schedule-form-ends-at"
                      type="datetime-local"
                      step={endsAtInputStep}
                      className="launch-field-input"
                      aria-describedby="schedule-form-time-zone"
                      value={endsAtInput}
                      disabled={busyAction !== null}
                      onInput={(event) => {
                        const target = event.currentTarget;
                        setEndsAtInput(target.value);
                        setEndsAtBadInput(Boolean(target.validity?.badInput));
                        if (actionFailure?.effect === "none") {
                          setActionFailure(null);
                        }
                      }}
                      onChange={(event) => {
                        const target = event.currentTarget;
                        setEndsAtInput(target.value);
                        setEndsAtBadInput(Boolean(target.validity?.badInput));
                        if (actionFailure?.effect === "none") {
                          setActionFailure(null);
                        }
                      }}
                      onKeyUp={(event) => {
                        setEndsAtBadInput(
                          Boolean(event.currentTarget.validity?.badInput),
                        );
                      }}
                      onBlur={(event) => {
                        setEndsAtBadInput(
                          Boolean(event.currentTarget.validity?.badInput),
                        );
                      }}
                    />
                    <ScheduleActionButton
                      icon="close"
                      label="Clear End At"
                      disabled={
                        busyAction !== null ||
                        (endsAtInput === "" && !endsAtBadInput)
                      }
                      onClick={() => {
                        setEndsAtInput("");
                        setEndsAtBadInput(false);
                        setEndsAtResetKey((current) => current + 1);
                        if (actionFailure?.effect === "none") {
                          setActionFailure(null);
                        }
                      }}
                    />
                  </div>
                </div>
              </div>

              {windowPreview?.status === "invalid" ? (
                <div className="schedule-next-preview">
                  <span className="schedule-preview-error" role="status">
                    {windowPreview.message}
                  </span>
                </div>
              ) : null}
            </div>
          )}

          {editing && editExecutionSummary ? (
            <div className="schedule-field">
              <span className="schedule-field-label">Execution Override</span>
              <span className="schedule-sub-inline schedule-mono schedule-wrap-text">
                {editExecutionSummary}
              </span>
              <label className="schedule-checkbox-row">
                <input
                  type="checkbox"
                  checked={clearExecutionOptions}
                  disabled={busyAction !== null}
                  onChange={(event) => {
                    setClearExecutionOptions(event.target.checked);
                    if (actionFailure?.effect === "none") {
                      setActionFailure(null);
                    }
                  }}
                />
                <span>Use Session Default Settings</span>
              </label>
            </div>
          ) : null}
        </form>
      ),
      footer: (
        <div className="schedule-dialog-footer">
          <div className="schedule-dialog-footer-left">
            {actionFailure ? (
              <div className="schedule-inline-error" role="alert">
                <span>
                  {actionFailure.effect === "unknown"
                    ? "Result Unconfirmed"
                    : "Save Failed"}
                </span>
                <ErrorDetailsButton
                  label="Schedule Save Error Details"
                  message={actionFailure.message}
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
                {editing ? "Save" : immediate ? "Run" : "Create"}
              </ButtonContent>
            </button>
          </div>
        </div>
      ),
    };
  };

  /** 予約取消の確認画面の本文・フッターを組み立てる。 */
  const renderCancel = (schedule: SessionSchedule) => {
    const targetDisplay =
      detailTargetDisplay ??
      targetDisplayMap.get(sessionTargetKey(schedule.target));
    const targetName = formatTargetDisplayName(schedule.target, targetDisplay);
    const commandSchedule = "command" in schedule.input;
    return {
      title: "Cancel Schedule",
      statusBadge: null,
      subtitle: targetName,
      body: (
        <div className="schedule-dialog-body">
          <div className="schedule-prop-block">
            <span className="schedule-prop-key">
              {commandSchedule ? "Command" : "Turn"}
            </span>
            <div className="schedule-prompt-full is-compact">
              {scheduleActionText(schedule.input)}
            </div>
          </div>
          {schedule.latestRun?.status === "queued" ||
          schedule.latestRun?.status === "running" ? (
            <dl className="schedule-props">
              <ActiveScheduleRun run={schedule.latestRun} />
            </dl>
          ) : null}
        </div>
      ),
      footer: (
        <div className="schedule-dialog-footer">
          <div className="schedule-dialog-footer-left">
            {actionFailure ? (
              <div className="schedule-inline-error" role="alert">
                <span>
                  {actionFailure.effect === "unknown"
                    ? "Result Unconfirmed"
                    : "Cancel Failed"}
                </span>
                <ErrorDetailsButton
                  label="Schedule Cancel Error Details"
                  message={actionFailure.message}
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
                Cancel Future Runs
              </ButtonContent>
            </button>
          </div>
        </div>
      ),
    };
  };

  const view =
    mode.kind === "command" && commandDetailView
      ? commandDetailView
      : mode.kind === "detail"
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
      onClose={dismiss}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (!event.nativeEvent.isComposing) handleDialogKeyDown(event);
      }}
      footer={view.footer}
    >
      <header className="schedule-dialog-head">
        {returnsToDetail ? (
          <ScheduleActionButton
            buttonRef={backFocusRef}
            label="Back to Schedule"
            icon="back"
            disabled={!canDismiss}
            onClick={dismiss}
          />
        ) : null}
        <div className="schedule-dialog-head-copy">
          <div className="schedule-dialog-title-row">
            <h2 id={headingId} title={view.title}>
              {view.title}
            </h2>
            {view.statusBadge ? (
              <span
                className={`schedule-status-badge tone-${view.statusBadge.tone}`}
              >
                {view.statusBadge.label}
              </span>
            ) : null}
          </div>
          {view.subtitle ? (
            <p className="schedule-dialog-subtitle">{view.subtitle}</p>
          ) : null}
        </div>
        {!returnsToDetail ? (
          <ScheduleActionButton
            buttonRef={closeFocusRef}
            label={
              mode.kind === "command"
                ? "Close Command Run Dialog"
                : "Close Schedule Dialog"
            }
            icon="close"
            disabled={!canDismiss}
            onClick={dismiss}
          />
        ) : null}
      </header>
      {view.body}
    </LaunchDialogShell>,
    portalTarget,
  );
}
