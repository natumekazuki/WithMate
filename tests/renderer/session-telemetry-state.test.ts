import assert from "node:assert/strict";
import test from "node:test";

import type { SessionContextTelemetry } from "../../src-shared/session/runtime-state.js";
import { resolveOwnedSessionContextTelemetry } from "../../src/chat/runtime/session-telemetry-state.js";

const sessionTelemetry: SessionContextTelemetry = {
  provider: "codex",
  sessionId: "session-1",
  updatedAt: "2026-05-31T00:00:00.000Z",
  tokenLimit: 1000,
  currentTokens: 120,
  messagesLength: 3,
};

/** セッションのトークン使用量は一致するセッションでのみ使い、別セッションや選択なしには持ち越さない。 */
test("resolveOwnedSessionContextTelemetry は owner session が一致する telemetry だけ返す", () => {
  assert.equal(
    resolveOwnedSessionContextTelemetry(
      { ownerSessionId: "session-1", telemetry: sessionTelemetry },
      "session-1",
    ),
    sessionTelemetry,
  );
  assert.equal(
    resolveOwnedSessionContextTelemetry(
      { ownerSessionId: "session-1", telemetry: sessionTelemetry },
      "session-2",
    ),
    null,
  );
  assert.equal(
    resolveOwnedSessionContextTelemetry(
      { ownerSessionId: "session-1", telemetry: sessionTelemetry },
      null,
    ),
    null,
  );
  assert.equal(
    resolveOwnedSessionContextTelemetry(
      { ownerSessionId: "session-1", telemetry: sessionTelemetry },
      undefined,
    ),
    null,
  );
});
