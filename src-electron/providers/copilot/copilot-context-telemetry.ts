import type { SessionContextTelemetry } from "../../../src-shared/session/runtime-state.js";

/** SDK が報告するコンテキスト使用量を、プロバイダー・Session・取得時刻にひも付ける。 */
export function buildCopilotSessionContextTelemetry(
  providerId: string,
  sessionId: string,
  data: {
    tokenLimit: number;
    currentTokens: number;
    messagesLength: number;
    systemTokens?: number;
    conversationTokens?: number;
    toolDefinitionsTokens?: number;
  },
  updatedAt: string,
): SessionContextTelemetry {
  return { provider: providerId, sessionId, updatedAt, ...data };
}
