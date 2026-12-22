import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { buildLiveSessionRecoveryActions } from "../../src/chat/live-session-projection.js";
import { resolveRetrySource } from "../../src/chat/retry-state.js";
import { SessionRecoveryActions } from "../../src/chat/runtime/session-recovery-actions.js";

/** 操作を実行せず、回復 UI の表示だけを検査するためのハンドラ。 */
const noop = () => {};

/** アイコンだけの再送・編集でも対象会話を名前とツールチップで識別でき、既存 draft の置換と保持を明示的に選べることを確認する。 */
test("recovery actions は対象付き操作名とdraft保護操作を提供する", () => {
  const recovery = buildLiveSessionRecoveryActions({
    retryState: { kind: "interrupted", lastRequestText: "Fix this request" },
    requestKey: "aux:incarnation:4",
    targetLabel: "Auxiliary: Review",
    isRetryActionDisabled: false,
    isRetryEditDisabled: false,
    isRetryDraftReplacePending: true,
    onResendLastMessage: noop,
    onEditLastMessage: noop,
    onConfirmRetryDraftReplace: noop,
    onCancelRetryDraftReplace: noop,
  });
  const html = renderToStaticMarkup(<SessionRecoveryActions {...recovery} />);
  assert.match(
    html,
    /aria-label="Auxiliary: Review: Previous Request Actions"/,
  );
  const document = new JSDOM(html).window.document;
  for (const action of ["Resend", "Edit"]) {
    const name = `Auxiliary: Review: ${action} Previous Request`;
    const button = document.querySelector<HTMLButtonElement>(
      `button[aria-label="${name}"]`,
    );
    assert.ok(button);
    assert.equal(button.title, name);
    assert.equal(
      button.querySelector("svg")?.getAttribute("aria-hidden"),
      "true",
    );
  }
  assert.match(html, /Your current draft is preserved\./);
  assert.match(html, />Replace With Previous Request<\/button>/);
  assert.match(html, />Keep Current Draft<\/button>/);
});

/** 中断・取消のどちらも、最新実行の読込中や取得失敗で再送・編集を消さず無効表示を保ち、失敗と再取得の案内を表示することを確認する。 */
test("recovery actions はlatest turn再取得中とerrorでも既知の操作を保持する", () => {
  for (const kind of ["interrupted", "canceled"] as const) {
    const html = renderToStaticMarkup(
      <SessionRecoveryActions
        retryState={{ kind, lastRequestText: "Fix it" }}
        requestKey={`main:incarnation:0:${kind}`}
        targetLabel="Main"
        isRetryActionDisabled
        isRetryEditDisabled
        isRetryDraftReplacePending={false}
        onResendLastMessage={noop}
        onEditLastMessage={noop}
        onConfirmRetryDraftReplace={noop}
        onCancelRetryDraftReplace={noop}
        latestTurnLoading
        latestTurnError="Read failed"
        onRetryLatestTurn={noop}
      />,
    );
    assert.match(html, /aria-busy="true"/);
    const document = new JSDOM(html).window.document;
    for (const action of ["Resend", "Edit"]) {
      const button = document.querySelector<HTMLButtonElement>(
        `button[aria-label="Main: ${action} Previous Request"]`,
      );
      assert.ok(button);
      assert.equal(button.disabled, true);
    }
    assert.match(html, /Loading latest execution/);
    assert.match(html, /Could not load the latest execution: Read failed/);
    const retryButton = document.querySelector<HTMLButtonElement>(
      '[role="alert"] button',
    );
    assert.ok(retryButton);
    assert.equal(retryButton.textContent, "Retry");
    assert.equal(retryButton.disabled, true);
  }
});

/** 履歴の旧状態が中断でも確定済み成功は回復候補にせず、失敗時は追加指示でなく保存された開始入力を返すことを確認する。 */
test("recovery uses the saved start input, not the last additional input", () => {
  const messages = [
    { role: "user" as const, historyIndex: 4, text: "Original request" },
    {
      role: "user" as const,
      historyIndex: 5,
      text: "Do not replay this follow-up",
      turnInput: {
        turnId: "42",
        nativeTurnId: "native",
        state: "confirmed" as const,
        attachments: [],
      },
    },
    { role: "assistant" as const, historyIndex: 6, text: "Saved result" },
  ];
  const completed = {
    id: 42,
    sessionId: "main",
    phase: "completed" as const,
    provider: "codex",
    model: "model",
    reasoningEffort: "medium" as const,
    approvalMode: "never" as const,
    threadId: "thread",
    createdAt: "now",
    userMessageSeq: 4,
    assistantMessageSeq: 6,
    errorMessage: "",
  };
  const input = { sessionId: "main", messages, runState: "interrupted" };
  assert.equal(resolveRetrySource({ ...input, latestTurn: completed }), null);
  const failed = {
    ...completed,
    phase: "failed" as const,
    errorMessage: "Provider failed",
  };
  assert.deepEqual(resolveRetrySource({ ...input, latestTurn: failed }), {
    kind: "failed",
    lastRequestText: "Original request",
    userMessageSeq: 4,
    terminalTurn: failed,
  });
});
