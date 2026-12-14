import type { SessionCommandResult } from "../../src-shared/session/session-command.js";
import type {
  SessionCommandWindowItem,
  SessionCommandWindowPage,
  SessionCommandWindowResponse,
  SessionScheduleWindowApi,
} from "../../src-shared/session/session-schedule-window-contract.js";

/** Home のコマンド実行一覧と詳細で共用する個別操作。 */
export type CommandRunActionOperation = "stop" | "cancel" | "reveal";

/** コマンド実行に対する個別操作の失敗情報。 */
export type CommandRunActionError = {
  id: string;
  operation: CommandRunActionOperation;
  message: string;
};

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
  return "Queued Command Cancel Error Details";
}

/** 操作種別に応じたエラー見出しの短いラベルを返す。 */
export function commandRunActionFailureHeading(
  operation: CommandRunActionOperation,
): string {
  if (operation === "reveal") return "Could not reveal result.";
  if (operation === "stop") return "Could not stop command.";
  return "Could not cancel queued command.";
}

/** 指定された 1 実行に対してのみ結果フォルダ表示・取消・停止を実行する。 */
export async function executeCommandRunAction(
  api: Pick<SessionScheduleWindowApi, "executeScheduledCommand">,
  result: Pick<SessionCommandResult, "target" | "executionId">,
  operation: CommandRunActionOperation,
): Promise<void> {
  if (!api.executeScheduledCommand) {
    throw new Error("Command management is unavailable.");
  }
  const response = await api.executeScheduledCommand({
    operation,
    target: result.target,
    executionId: result.executionId,
  });
  if (!response.ok) {
    throw new Error(response.message);
  }
}
