import assert from "node:assert/strict";
import test from "node:test";

import {
  buildSessionWindowRestoreFeedback,
  selectPendingSessionWindowRestoreIds,
} from "../../src/home/home-session-window-restore.js";

/** 保存済みの復元候補から既に開いている ID を除き、すべて開いていれば追加の復元操作の対象を返さない。 */
test("未復元SessionだけをCTA対象にし、全件open済みなら空にする", () => {
  assert.deepEqual(
    selectPendingSessionWindowRestoreIds(
      ["session-a", "session-b"],
      ["session-c"],
    ),
    ["session-a", "session-b"],
  );
  assert.deepEqual(
    selectPendingSessionWindowRestoreIds(
      ["session-a", "session-b"],
      ["session-a", "session-b"],
    ),
    [],
  );
});

/** すべて成功または対象なしなら通知せず、失敗があるときは開けなかった ID と理由別の文言だけを表示する。 */
test("復元feedbackは正常系を空にし、失敗したSessionと理由だけを返す", () => {
  assert.equal(
    buildSessionWindowRestoreFeedback({
      requestedSessionIds: ["session-a", "session-b"],
      openedSessionIds: ["session-a", "session-b"],
      failures: [],
    }),
    "",
  );
  assert.equal(
    buildSessionWindowRestoreFeedback({
      requestedSessionIds: [],
      openedSessionIds: [],
      failures: [],
    }),
    "",
  );
  assert.equal(
    buildSessionWindowRestoreFeedback({
      requestedSessionIds: ["session-a", "session-b", "session-c", "session-d"],
      openedSessionIds: ["session-a"],
      failures: [
        { sessionId: "session-b", reason: "missing" },
        { sessionId: "session-c", reason: "unreadable" },
        { sessionId: "session-d", reason: "open-failed" },
      ],
    }),
    "Could not restore sessions: session-b (Deleted), session-c (Unavailable), session-d (Could not add to Monitor)",
  );
  assert.equal(
    buildSessionWindowRestoreFeedback({
      requestedSessionIds: ["session-e"],
      openedSessionIds: [],
      failures: [{ sessionId: "session-e", reason: "missing" }],
    }),
    "Could not restore sessions: session-e (Deleted)",
  );
});
