import type {
  SessionSchedule,
  SessionScheduleAction,
  SessionScheduleActor,
  SessionScheduleRun,
  SessionScheduleRunStatus,
  SessionScheduleState,
  StoredSessionScheduleAction,
} from "../../src-shared/session/session-schedule.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import type {
  SessionCommandInput,
  SessionCommandResult,
} from "../../src-shared/session/session-command.js";
import type {
  SessionScheduleTargetDisplay,
  SessionScheduleTargetOption,
} from "../../src-shared/session/session-schedule-window-contract.js";

/** 一覧の状態フィルター種別。共有 list 契約の state に直接対応させる。 */
export type ScheduleStatusFilter = "all" | SessionScheduleState;

/** 状態フィルターの表示ラベル。 */
export const SCHEDULE_STATUS_FILTER_OPTIONS: ReadonlyArray<{
  value: ScheduleStatusFilter;
  label: string;
}> = [
  { value: "all", label: "All" },
  { value: "active", label: "Active" },
  { value: "paused", label: "Paused" },
  { value: "canceled", label: "Canceled" },
];

/** 世代 (incarnationId) を含めて SessionTarget を一意に識別するキーを返す。 */
export function sessionTargetKey(target: SessionTarget): string {
  if (target.kind === "main") {
    return `main:${target.sessionId}:${target.incarnationId}`;
  }
  return `aux:${target.mainSessionId}:${target.mainIncarnationId}:${target.sessionId}:${target.incarnationId}`;
}

/** 2つの SessionTarget が種別・ID・世代まで含めて同一の個体を指すか判定する。 */
export function isSameSessionTarget(
  left: SessionTarget,
  right: SessionTarget,
): boolean {
  return sessionTargetKey(left) === sessionTargetKey(right);
}

/** Agent 登録主体の識別情報から、表示解決に使える SessionTarget を取り出す。 */
export function scheduleActorToTarget(
  actor: SessionScheduleActor,
): SessionTarget | null {
  if (actor.kind === "user") return null;
  if (actor.kind === "main") {
    return {
      kind: "main",
      sessionId: actor.sessionId,
      incarnationId: actor.incarnationId,
    };
  }
  return {
    kind: "auxiliary",
    sessionId: actor.sessionId,
    incarnationId: actor.incarnationId,
    mainSessionId: actor.mainSessionId,
    mainIncarnationId: actor.mainIncarnationId,
  };
}

/** 予約が有効な自動再試行待ちを持つか判定する。取消・一時停止後は再試行予定として扱わない。 */
export function getActiveRetryAt(schedule: SessionSchedule): string | null {
  if (schedule.state !== "active") return null;
  return schedule.latestRun?.retryAt ?? null;
}

/** 予約定義の自動停止や試行失敗・結果不明など、確認が必要な状態か判定する。 */
export function scheduleNeedsAttention(schedule: SessionSchedule): boolean {
  if (schedule.state === "canceled") return false;
  if (schedule.pauseReason !== null) return true;
  if (getActiveRetryAt(schedule) !== null) return true;
  const status = schedule.latestRun?.status;
  return (
    status === "failed" ||
    status === "rejected" ||
    status === "interrupted" ||
    status === "unknown"
  );
}

/** 一覧での次回実行予定時刻を返す。取消・一時停止中はなし、再試行待ち中はスキップされる定期回ではなく再試行予定を返す。 */
export function resolveEffectiveNextAt(
  schedule: SessionSchedule,
): string | null {
  if (schedule.state !== "active") return null;
  return getActiveRetryAt(schedule) ?? schedule.nextAt;
}

/** 共有 list 契約へ渡す state フィルター値を返す。all のときは省略する。 */
export function toScheduleListStateFilter(
  filter: ScheduleStatusFilter,
): SessionScheduleState | undefined {
  return filter === "all" ? undefined : filter;
}

/** 予約定義の状態表示ラベルを返す。受付済み Turn の状態とは分けて表示する。 */
export function formatScheduleDefinitionState(schedule: SessionSchedule): {
  label: string;
  tone: "active" | "paused" | "warning" | "muted";
} {
  if (schedule.state === "canceled") {
    return { label: "Canceled", tone: "muted" };
  }
  if (schedule.state === "paused") {
    return schedule.pauseReason
      ? { label: "Paused (Attention Required)", tone: "warning" }
      : { label: "Paused", tone: "paused" };
  }
  if (getActiveRetryAt(schedule) !== null) {
    return { label: "Scheduled (Retrying)", tone: "warning" };
  }
  if (schedule.nextAt === null) {
    const latestStatus = schedule.latestRun?.status;
    if (
      latestStatus === "failed" ||
      latestStatus === "rejected" ||
      latestStatus === "interrupted" ||
      latestStatus === "unknown"
    ) {
      return { label: "No Upcoming Run", tone: "warning" };
    }
    return { label: "No Upcoming Run", tone: "muted" };
  }
  return { label: "Scheduled", tone: "active" };
}

/** 実行一覧と予約履歴が共有する状態表示。 */
type RunStatusDisplay = {
  label: string;
  tone: "running" | "success" | "warning" | "danger" | "muted";
};

const COMMAND_RUN_STATUS = {
  waiting: { label: "Queued", tone: "running" },
  running: { label: "Running", tone: "running" },
  stopping: { label: "Stopping", tone: "warning" },
  canceled: { label: "Canceled", tone: "muted" },
  stopped: { label: "Stopped", tone: "muted" },
  start_failed: { label: "Start Failed", tone: "danger" },
  interrupted: { label: "Interrupted", tone: "warning" },
  unknown: { label: "Result Unconfirmed", tone: "warning" },
  save_failed: { label: "Save Failed", tone: "danger" },
} satisfies Record<
  Exclude<SessionCommandResult["state"], "completed">,
  RunStatusDisplay
>;

/** コマンド完了時の Session 再開条件の表示ラベル。 */
export const COMMAND_RESUME_LABELS: Record<
  SessionCommandInput["resume"],
  string
> = {
  both: "Both",
  success: "On Success",
  failure: "On Failure",
};

/** 実行一覧と予約履歴で、コマンドの保存状態と実終了コードを同じラベルで表示する。 */
export function formatCommandRunStatus(
  result: Pick<SessionCommandResult, "state" | "exitCode">,
): RunStatusDisplay {
  return result.state === "completed"
    ? {
        label: `Exit ${result.exitCode}`,
        tone: result.exitCode === 0 ? "success" : "danger",
      }
    : COMMAND_RUN_STATUS[result.state];
}

/** 実行管理が算出した待機順位と保存状態から、一覧と詳細で共通の状態バッジを返す。 */
export function formatCommandRunBadge(
  result: Pick<SessionCommandResult, "state" | "exitCode">,
  waitingPosition: number | null,
): RunStatusDisplay {
  if (result.state === "waiting" && waitingPosition !== null) {
    return { label: `Queued #${waitingPosition}`, tone: "running" };
  }
  return formatCommandRunStatus(result);
}

/** 別種別へ編集した後も、試行自体が持つ結果に対応した状態を表示する。 */
export function formatScheduleRunStatus(
  run: Pick<SessionScheduleRun, "status" | "retryAt" | "commandResult">,
  options?: { allowRetrying?: boolean },
): RunStatusDisplay {
  if (run.commandResult) return formatCommandRunStatus(run.commandResult);
  if (options?.allowRetrying !== false && run.retryAt !== null) {
    return { label: "Retrying", tone: "warning" };
  }
  const map: Record<
    SessionScheduleRunStatus,
    {
      label: string;
      tone: "running" | "success" | "warning" | "danger" | "muted";
    }
  > = {
    queued: { label: "Queued", tone: "running" },
    running: { label: "Running", tone: "running" },
    completed: { label: "Completed", tone: "success" },
    failed: { label: "Failed", tone: "danger" },
    canceled: { label: "Canceled", tone: "muted" },
    rejected: { label: "Rejected", tone: "danger" },
    interrupted: { label: "Interrupted", tone: "warning" },
    unknown: { label: "Result Unconfirmed", tone: "warning" },
  };
  return map[run.status];
}

/** 対象 Session の表示ラベルを組み立てる。Auxiliary は所属 Main 名を添える。 */
export function formatTargetDisplayName(
  target: SessionTarget,
  display:
    SessionScheduleTargetDisplay | SessionScheduleTargetOption | undefined,
): string {
  if (!display) {
    return target.kind === "auxiliary"
      ? `Auxiliary (${target.sessionId})`
      : target.sessionId;
  }
  if (target.kind === "auxiliary") {
    const parent = display.parentTitle?.trim();
    const own = display.title.trim() || "Auxiliary";
    return parent ? `${parent} / ${own}` : own;
  }
  return display.title.trim() || target.sessionId;
}

/** 登録元 (registrar) の表示名を返す。GUI ユーザーと Agent の個体・Turn を区別する。 */
export function formatRegistrarLabel(
  actor: SessionScheduleActor,
  displayMap: ReadonlyMap<string, SessionScheduleTargetDisplay>,
): string {
  if (actor.kind === "user") return "You · GUI";
  const target = scheduleActorToTarget(actor);
  const display = target ? displayMap.get(sessionTargetKey(target)) : undefined;
  const name = display
    ? formatTargetDisplayName(target!, display)
    : actor.sessionId;
  const role = actor.kind === "auxiliary" ? "Auxiliary" : "Main";
  return `${name} · ${role} · Turn ${actor.turnId}`;
}

/** 予約が Home 共通検索語に一致するか判定する。 */
export function matchesScheduleSearch(
  schedule: SessionSchedule,
  searchText: string,
  display: SessionScheduleTargetDisplay | undefined,
): boolean {
  const query = searchText.trim().toLocaleLowerCase();
  if (!query) return true;
  const haystack = [
    scheduleActionText(schedule.input),
    schedule.trigger.kind === "cron" ? schedule.trigger.expression : "once",
    schedule.target.sessionId,
    display?.title ?? "",
    display?.parentTitle ?? "",
    display?.characterName ?? "",
    schedule.pauseReason ?? "",
    schedule.latestRun?.reason ?? "",
  ]
    .join("\n")
    .toLocaleLowerCase();
  return haystack.includes(query);
}

/** 通常入力とコマンドのどちらも一覧の主文に使う。 */
export function scheduleActionText(
  input: SessionScheduleAction | StoredSessionScheduleAction,
): string {
  return "command" in input ? input.command : input.userMessage;
}

const SCHEDULE_PROMPT_SUMMARY_MAX_CHARS = 200;

/** 一覧・ツールチップ向けにプロンプトの改行と連続空白を1行へ畳み、長文を適度な長さへ収める。 */
export function schedulePromptSummary(
  userMessage: string,
  maxLength = SCHEDULE_PROMPT_SUMMARY_MAX_CHARS,
): string {
  const normalized = userMessage.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}
