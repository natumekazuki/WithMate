import { useEffect, useMemo, useState } from "react";
import type { WithMateWindowApi } from "../../../src-shared/ipc/withmate-window-api.js";
import {
  resolveOwnedSessionContextTelemetry,
  type SessionOwnedContextTelemetry,
} from "./session-telemetry-state.js";
import { startSessionContextTelemetrySubscription } from "./session-telemetry-subscription.js";

/** 選択中の Copilot Session のコンテキスト使用量だけを購読する。 */
export function useSessionTelemetry(
  api: WithMateWindowApi | null,
  providerId: string | null | undefined,
  sessionId: string | null,
): {
  sessionContextTelemetryState: SessionOwnedContextTelemetry;
  selectedSessionContextTelemetry: ReturnType<
    typeof resolveOwnedSessionContextTelemetry
  >;
} {
  const [sessionContextTelemetryState, setSessionContextTelemetryState] =
    useState<SessionOwnedContextTelemetry>({
      ownerSessionId: null,
      telemetry: null,
    });
  const isCopilot = providerId === "copilot";

  useEffect(
    () =>
      startSessionContextTelemetrySubscription({
        api,
        sessionId,
        enabled: isCopilot,
        applySessionContextTelemetry: setSessionContextTelemetryState,
      }),
    [api, isCopilot, sessionId],
  );

  const selectedSessionContextTelemetry = useMemo(
    () =>
      resolveOwnedSessionContextTelemetry(
        sessionContextTelemetryState,
        sessionId,
      ),
    [
      sessionId,
      sessionContextTelemetryState.ownerSessionId,
      sessionContextTelemetryState.telemetry,
    ],
  );

  return {
    sessionContextTelemetryState,
    selectedSessionContextTelemetry,
  };
}
