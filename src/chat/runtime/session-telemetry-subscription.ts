import type { SessionContextTelemetry } from "../../../src-shared/session/runtime-state.js";
import type { SessionOwnedContextTelemetry } from "./session-telemetry-state.js";

/** Session を指定したコンテキスト使用量の取得と、その後の更新を購読する API。 */
export type SessionContextTelemetrySubscriptionApi = {
  getSessionContextTelemetry: (
    sessionId: string,
  ) => Promise<SessionContextTelemetry | null>;
  subscribeSessionContextTelemetry: (
    listener: (
      sessionId: string,
      telemetry: SessionContextTelemetry | null,
    ) => void,
  ) => () => void;
};

/** 対象の Session のコンテキスト使用量だけを受け付け、初回取得は購読通知を上書きしない。 */
export function startSessionContextTelemetrySubscription(input: {
  api: SessionContextTelemetrySubscriptionApi | null;
  sessionId: string | null;
  enabled: boolean;
  applySessionContextTelemetry: (state: SessionOwnedContextTelemetry) => void;
}): () => void {
  let active = true;
  const sessionId = input.sessionId;

  if (!input.api || !sessionId || !input.enabled) {
    input.applySessionContextTelemetry({
      ownerSessionId: sessionId,
      telemetry: null,
    });
    return () => {
      active = false;
    };
  }

  input.applySessionContextTelemetry({
    ownerSessionId: sessionId,
    telemetry: null,
  });
  let receivedSubscriptionUpdate = false;

  void input.api
    .getSessionContextTelemetry(sessionId)
    .then((telemetry) => {
      if (active && !receivedSubscriptionUpdate) {
        input.applySessionContextTelemetry({
          ownerSessionId: sessionId,
          telemetry,
        });
      }
    })
    .catch(() => {
      if (active && !receivedSubscriptionUpdate) {
        input.applySessionContextTelemetry({
          ownerSessionId: sessionId,
          telemetry: null,
        });
      }
    });

  const unsubscribe = input.api.subscribeSessionContextTelemetry(
    (nextSessionId, telemetry) => {
      if (!active || nextSessionId !== sessionId) {
        return;
      }

      receivedSubscriptionUpdate = true;
      input.applySessionContextTelemetry({
        ownerSessionId: nextSessionId,
        telemetry,
      });
    },
  );

  return () => {
    active = false;
    unsubscribe();
  };
}
