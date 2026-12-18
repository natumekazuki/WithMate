import type { SessionCommandResult } from "../../src-shared/session/session-command.js";
import type {
  SessionCommandWindowItem,
  SessionCommandWindowPage,
  SessionCommandWindowResponse,
  SessionScheduleWindowApi,
} from "../../src-shared/session/session-schedule-window-contract.js";

/** Home のコマンド実行一覧と詳細で共用する個別操作。 */
export type CommandRunActionOperation =
  "stop" | "cancel" | "reveal" | "acknowledge" | "retry" | "delete";

const retryRequests = new WeakMap<
  NonNullable<SessionScheduleWindowApi["executeScheduledCommand"]>,
  Map<string, string>
>();

/** コマンド実行に対する個別操作の失敗・結果不明情報。 */
export type CommandRunActionError = {
  id: string;
  operation: CommandRunActionOperation;
  effect: "none" | "unknown";
  message: string;
};

/** 個別操作の結果。未変更の確定失敗と応答不明を区別して返す。 */
export type CommandRunActionOutcome =
  | { ok: true; retryExecutionId?: string }
  | { ok: false; effect: "none" | "unknown"; message: string };

/** 応答データが実行一覧ページかを判定する。 */
export function isSessionCommandWindowPage(
  data: Extract<SessionCommandWindowResponse, { ok: true }>["data"],
): data is SessionCommandWindowPage {
  return Boolean(data && typeof data === "object" && "items" in data);
}

/** 応答データが単件のコマンド実行情報かを判定する。 */
export function isSessionCommandWindowItem(
  data: Extract<SessionCommandWindowResponse, { ok: true }>["data"],
): data is SessionCommandWindowItem {
  return Boolean(data && typeof data === "object" && "result" in data);
}

/** 待機中の取消または実行中の停止が選択対象に出せる状態かを判定する。 */
export function canStopOrCancelCommandRun(
  result: Pick<SessionCommandResult, "state">,
): boolean {
  return (
    result.state === "waiting" ||
    result.state === "running" ||
    result.state === "stopping"
  );
}

/** 現在の状態に応じた取消または停止操作を返す。 */
export function commandRunControlOperation(
  result: Pick<SessionCommandResult, "state">,
): "cancel" | "stop" {
  return result.state === "waiting" ? "cancel" : "stop";
}

/** 取消・停止操作ボタンの操作名を返す。 */
export function commandRunControlLabel(
  result: Pick<SessionCommandResult, "state">,
  targetSuffix?: string,
): string {
  const base =
    result.state === "waiting" ? "Cancel Queued Command" : "Stop Command";
  return targetSuffix ? `${base}: ${targetSuffix}` : base;
}

/** 操作種別に応じたエラー詳細ボタンのラベルを返す。 */
export function commandRunActionErrorLabel(
  operation: CommandRunActionOperation,
): string {
  if (operation === "reveal") return "Result Reveal Error Details";
  if (operation === "stop") return "Command Stop Error Details";
  if (operation === "retry") return "Command Retry Error Details";
  if (operation === "acknowledge")
    return "Command Acknowledgment Error Details";
  if (operation === "delete") return "Command Delete Error Details";
  return "Queued Command Cancel Error Details";
}

/** 操作種別と未変更／結果不明に応じた短い見出しを返す。 */
export function commandRunActionFailureHeading(
  operation: CommandRunActionOperation,
  effect: "none" | "unknown" = "none",
): string {
  if (effect === "unknown") return "Result Unconfirmed";
  if (operation === "reveal") return "Could not reveal result.";
  if (operation === "stop") return "Could not stop command.";
  if (operation === "retry") return "Could not retry command.";
  if (operation === "acknowledge") return "Could not acknowledge error.";
  if (operation === "delete") return "Could not delete command.";
  return "Could not cancel queued command.";
}

/** 再取得した保存状態が、結果不明だった取消・停止要求の反映を確定できるか判定する。 */
export function isUnconfirmedCommandActionResolved(
  error: Pick<CommandRunActionError, "id" | "operation" | "effect">,
  result: Pick<SessionCommandResult, "executionId" | "state">,
): boolean {
  if (error.effect !== "unknown" || error.id !== result.executionId) {
    return false;
  }
  if (error.operation === "cancel") {
    return result.state === "canceled";
  }
  if (error.operation === "stop") {
    return result.state === "stopping" || result.state === "stopped";
  }
  return false;
}

/** 指定された 1 実行に対してのみ結果フォルダ表示・取消・停止を実行する。 */
export async function executeCommandRunAction(
  api: Pick<SessionScheduleWindowApi, "executeScheduledCommand">,
  result: Pick<SessionCommandResult, "target" | "executionId">,
  operation: CommandRunActionOperation,
): Promise<CommandRunActionOutcome> {
  if (!api.executeScheduledCommand) {
    return {
      ok: false,
      effect: "none",
      message: "Command management is unavailable.",
    };
  }
  try {
    const target = {
      target: result.target,
      executionId: result.executionId,
    };
    let pending = retryRequests.get(api.executeScheduledCommand);
    if (!pending) {
      pending = new Map();
      retryRequests.set(api.executeScheduledCommand, pending);
    }
    const existing = pending.get(result.executionId);
    let requestId = existing;
    if (operation === "retry" && !requestId) {
      requestId = crypto.randomUUID();
      pending.set(result.executionId, requestId);
    }
    const response = await api.executeScheduledCommand(
      operation === "retry"
        ? { operation, ...target, requestId: requestId! }
        : { operation, ...target },
    );
    if (!response.ok) {
      if (operation === "retry" && response.effect === "none" && !existing)
        pending.delete(result.executionId);
      return {
        ok: false,
        effect: response.effect,
        message: response.message,
      };
    }
    if (operation === "retry") {
      if (
        !response.data ||
        !("executionId" in response.data) ||
        response.data.executionId !== requestId
      )
        return {
          ok: false,
          effect: "unknown",
          message: "The retry acceptance could not be confirmed.",
        };
      pending.delete(result.executionId);
      return { ok: true, retryExecutionId: response.data.executionId };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      effect: operation === "reveal" ? "none" : "unknown",
      message:
        error instanceof Error ? error.message : "The command action failed.",
    };
  }
}
