import assert from "node:assert/strict";
import test from "node:test";

import type { SessionMonitorContextMenuResult } from "../../src-shared/window/withmate-window-types.js";
import { runSessionMonitorContextMenu } from "../../src/home/home-session-monitor-feedback.js";

/** コンテキストメニューを開くたびに以前の通知を消し、閉じた・コピー済み・キャンセルでは空のまま、失敗時だけ返された理由を表示する。 */
test("Session Monitor context menu API resultをfeedback setterへ届ける", async () => {
  const request = {
    kind: "agent" as const,
    sessionId: "agent-1",
    point: { x: 24, y: 48 },
  };
  const cases: Array<{
    result: SessionMonitorContextMenuResult;
    expectedFeedback: string;
  }> = [
    { result: { status: "closed" }, expectedFeedback: "" },
    { result: { status: "copied" }, expectedFeedback: "" },
    { result: { status: "dismissed" }, expectedFeedback: "" },
    {
      result: {
        status: "failed",
        message: "Session IDをコピーできませんでした。",
      },
      expectedFeedback: "Session IDをコピーできませんでした。",
    },
  ];

  for (const { result, expectedFeedback } of cases) {
    const feedbackUpdates: string[] = [];
    runSessionMonitorContextMenu(
      {
        /** ケースごとの結果を返し、実メニューを開かずフィードバックへの変換を確かめる。 */
        showSessionMonitorContextMenu: async () => result,
      },
      request,
      (feedback) => feedbackUpdates.push(feedback),
    );
    await Promise.resolve();
    assert.deepEqual(feedbackUpdates, ["", expectedFeedback]);
  }
});
