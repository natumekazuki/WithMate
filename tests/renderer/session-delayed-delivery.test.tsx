import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { SessionTurnQueueStatus } from "../../src/chat/conversation/session-turn-queue-row.js";
import type { SessionTurnQueueReceipt } from "../../src-shared/session/session-turn-queue.js";

const receipt: SessionTurnQueueReceipt = {
  id: "receipt",
  sessionId: "target",
  incarnationId: "target-inc",
  requestId: "request",
  sequence: 1,
  queuePosition: 1,
  state: "queued",
  turnId: null,
  userMessageSeq: null,
  reason: null,
  releasedAt: null,
  createdAt: "now",
  updatedAt: "now",
  captured: {
    origin: {
      kind: "session",
      operation: "send",
      targetSessionId: "target",
      targetIncarnationId: "target-inc",
      deliveryTiming: "after_source_turn",
    },
    request: {
      userMessage: "Report",
      clientRequestId: "request",
      executionOptions: {
        model: "model",
        reasoningEffort: "medium",
        approvalMode: "on-request",
        codexSandboxMode: "workspace-write",
        codexSpeed: "standard",
        codexReviewer: "user",
        customAgentName: "",
      },
    },
    attachments: [],
    provider: "codex",
    workspacePath: "workspace",
  },
};

// @test-value v2
// kind = "contract"
// claim = "遅延入力は送信元Turnの状態不明を示し、終端・実解放までSteerを無効にして取消と即時入力を妨げない"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md: Turn Input Details; docs/design/session-run-lifecycle.md: Bound Session API" }
// fault = "不明状態を隠す、未解放中にSteerを許可する、実解放後も無効にする、または即時入力や取消を巻き込む"
// observable = "queueの不明状態表示と各送信元状態のSteer・Cancel buttonのdisabled状態"
// observation_boundary = "component-behavior"
// scope = "SessionTurnQueueStatusの配送待機表示・操作"
// lifecycle = "permanent"
// impact = "送信元の完了前に受信Turnへ入力されるか、利用可能な操作が妨げられる"
// distinction = "backendの配送検査はrendererの表示とbutton状態を検出しない"
// @end-test-value
/** 遅延配送は送信元 Turn の不明・実行中・解放待ちに Steer だけを止め、完了後と即時配送では操作できることを確認する。 */
test("delayed delivery reports source state and gates only steer until terminal", () => {
  /** 受付状態から静的な操作行を描き、表示文言とボタンの無効化を検査できる DOM を返す。 */
  const render = (value: SessionTurnQueueReceipt) =>
    new JSDOM(
      renderToStaticMarkup(
        <SessionTurnQueueStatus
          receipt={value}
          busy={false}
          onCancel={() => {}}
          onSendInput={() => {}}
        />,
      ),
    ).window.document;
  /** 表示名または操作名の aria-label を使い、対象の行ボタンを特定する。 */
  const button = (document: Document, name: string) =>
    [...document.querySelectorAll("button")].find(
      (item) =>
        item.textContent === name ||
        item.getAttribute("aria-label")?.startsWith(name),
    )!;
  for (const phase of ["running", "unknown", undefined] as const) {
    const document = render({ ...receipt, sourceTurnPhase: phase });
    if (phase !== "running")
      assert.match(document.body.textContent!, /Source Turn State Unknown/);
    assert.equal(button(document, "Steer").disabled, true);
    assert.equal(button(document, "Cancel").disabled, false);
  }
  for (const phase of ["completed", "failed", "canceled"] as const) {
    const document = render({ ...receipt, sourceTurnPhase: phase });
    assert.equal(button(document, "Steer").disabled, false);
    assert.doesNotMatch(
      document.body.textContent!,
      /Source Turn State Unknown/,
    );
  }
  const releasing = render({
    ...receipt,
    sourceTurnPhase: "canceled",
    sourceTurnPendingRelease: true,
  });
  assert.equal(button(releasing, "Steer").disabled, true);
  assert.equal(button(releasing, "Cancel").disabled, false);
  const immediate = render({
    ...receipt,
    captured: {
      ...receipt.captured,
      origin: { ...receipt.captured.origin!, deliveryTiming: "immediate" },
    },
    sourceTurnPhase: "running",
  });
  assert.equal(button(immediate, "Steer").disabled, false);
});

/** 予約由来の待機入力は新しい Turn が必須なので Steer を出さず、取消・並べ替えは残すことを確認する。 */
test("scheduled queued input hides steer but keeps cancel and reorder", () => {
  const document = new JSDOM(
    renderToStaticMarkup(
      <SessionTurnQueueStatus
        receipt={{
          ...receipt,
          captured: {
            ...receipt.captured,
            origin: {
              kind: "schedule",
              operation: "send",
              targetSessionId: "target",
              targetIncarnationId: "target-inc",
            },
          },
        }}
        position={1}
        queueSize={2}
        busy={false}
        onCancel={() => {}}
        onSendInput={() => {}}
        onMove={() => {}}
      />,
    ),
  ).window.document;
  const labels = [...document.querySelectorAll("button")].map(
    (item) => item.textContent || item.getAttribute("aria-label") || "",
  );
  assert.equal(
    labels.some((label) => label === "Steer"),
    false,
  );
  assert.ok(document.querySelector('button[aria-label^="Cancel queued turn"]'));
  assert.ok(document.querySelector('button[data-queue-move="down"]'));
});
