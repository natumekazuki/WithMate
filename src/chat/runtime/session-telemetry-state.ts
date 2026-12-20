import type { SessionContextTelemetry } from "../../../src-shared/session/runtime-state.js";

/** コンテキスト使用量を、その値を取得した Session と一緒に保持する。 */
export type SessionOwnedContextTelemetry = {
  ownerSessionId: string | null;
  telemetry: SessionContextTelemetry | null;
};

/** 選択中の Session だけのコンテキスト使用量を返し、切り替え直後に以前の値を出さない。 */
export function resolveOwnedSessionContextTelemetry(
  state: SessionOwnedContextTelemetry,
  sessionId: string | null | undefined,
): SessionContextTelemetry | null {
  return sessionId !== null &&
    sessionId !== undefined &&
    state.ownerSessionId === sessionId
    ? state.telemetry
    : null;
}
