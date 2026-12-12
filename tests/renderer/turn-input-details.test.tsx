import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import {
  TurnExecutionDetails,
  TurnInputStatus,
  ManagedSubagentResultContent,
} from "../../src/chat/conversation/turn-input-details.js";
import {
  MANAGED_SUBAGENT_RESULT_PREFIX,
  readManagedSubagentResults,
} from "../../src-shared/session/managed-subagent-delivery.js";
import type { SessionTurnQueueOrigin } from "../../src-shared/session/session-turn-queue.js";

/** 結果を一つの吹き出しにまとめても子ごとの本文と状態を取り違えず、内部の配送情報を表示しない。 */
test("subagent return displays the source and result for each child without links", () => {
  const batch = [
    ["Lemon", "completed", "Finished the check."],
    ["Mint", "failed", "Partial result."],
    ["Basil", "canceled", null],
  ].map(([title, status, response], i) => ({
    title,
    status,
    response,
    childSessionId: `internal-child-${i}`,
    childIncarnationId: `internal-incarnation-${i}`,
    turnId: `internal-turn-${i}`,
    requestId: `internal-request-${i}`,
    provider: "antigravity",
  }));
  const text = MANAGED_SUBAGENT_RESULT_PREFIX + JSON.stringify(batch);
  const origin: SessionTurnQueueOrigin = {
    kind: "session",
    operation: "send",
    targetSessionId: "caller",
    targetIncarnationId: "caller-incarnation",
    subagentResults: batch,
  };
  const results = readManagedSubagentResults(text, origin);
  assert.ok(results);
  const html = renderToStaticMarkup(
    <ManagedSubagentResultContent origin={origin} results={results} />,
  );
  const { document } = new JSDOM(html).window;
  const rows = document.querySelectorAll(".managed-subagent-results > div");
  const expected = [
    ["Lemon", "Finished the check.", []],
    ["Mint", "Partial result.", ["Failed"]],
    ["Basil", null, ["Stopped"]],
  ] as const;
  assert.equal(rows.length, expected.length);
  for (const [index, [title, response, statusNames]] of expected.entries()) {
    const row = rows[index]!;
    const route = row.querySelector(".related-session-route");
    assert.ok(route);
    assert.equal(
      route.querySelector(".related-session-title")?.textContent,
      title,
    );
    assert.equal(
      route.querySelector(".related-session-direction")?.textContent,
      "←",
    );
    assert.equal(
      route.querySelector(".visually-hidden")?.textContent?.trim(),
      "Subagent Delivery From",
    );
    assert.deepEqual(
      Array.from(route.querySelectorAll('[role="img"]'), (icon) =>
        icon.getAttribute("aria-label"),
      ),
      statusNames,
    );
    assert.equal(row.querySelector("p")?.textContent ?? null, response);
  }
  assert.equal(document.querySelector("button, a"), null);
  assert.doesNotMatch(html, /internal-|antigravity/);
  assert.equal(readManagedSubagentResults(text, undefined), null);
});

// @test-value v2
// kind = "contract"
// claim = "配送不明・未送信の追加入力は理由を表示し、確認済み入力と誤認させない"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#turn-input-details" }
// fault = "不明や未送信を確認済み追加と表示する"
// observable = "入力枠の不明・未送信のalertと説明"
// observation_boundary = "component-behavior"
// scope = "TurnInputStatusの保存済み追加入力表示"
// lifecycle = "permanent"
// impact = "利用者が未送信や配送不明の指示を確認済み追加と誤認する"
// distinction = "型検査と保存testでは入力枠の配送不明・未送信の説明を確認しない。小さいSSRで2状態を検証する"
// @end-test-value
/** 結果不明の追加指示と送られなかった指示を区別し、それぞれの理由を alert に残す。 */
test("additional input failures remain visible", () => {
  const cases = [
    ["unknown", /not a confirmed addition/],
    ["not-sent", /not delivered to the Turn/],
  ] as const;
  for (const [state, reason] of cases) {
    const markup = renderToStaticMarkup(
      <TurnInputStatus
        message={{
          role: "user",
          text: "instruction",
          turnInput: {
            turnId: "42",
            nativeTurnId: "native-turn-9",
            state,
            attachments: [],
          },
        }}
      />,
    );
    const document = new JSDOM(markup).window.document;
    assert.match(
      document.querySelector('[role="alert"]')?.textContent ?? "",
      reason,
    );
  }
});

// @test-value v2
// kind = "contract"
// claim = "応答Detailsは正確な保存応答から開始受付を解決し、保存実行設定と配送・処理状態を独立して開閉できる"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#turn-input-details; user: 入力比較をUIから外しAPIに残す" }
// fault = "別の入力の状態を表示する、保存設定を現在設定に置き換える、または設定と配送状態の開閉を連動させる"
// observable = "開始受付を解決するrequestのmessageSeq、保存設定の項目値、配送とTurn状態、native details.open"
// observation_boundary = "consumer"
// scope = "TurnExecutionDetailsとreadSessionExecutionのrenderer接続"
// lifecycle = "permanent"
// impact = "利用者が実行設定と配送状態を取り違え、別の指示の結果を確認する"
// distinction = "storageや型検査では応答から受付への接続とDOMの開閉・表示を確認できない"
// @end-test-value
/** 保存した応答を元の入力に対応付け、確定済みの実行設定と配送状態を別々に表示・開閉できることを確認する。 */
test("response details keep captured settings and exact delivery state", async () => {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const keys = ["window", "document", "IS_REACT_ACT_ENVIRONMENT"] as const;
  const previous = new Map(
    keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  for (const [key, value] of [
    ["window", dom.window],
    ["document", dom.window.document],
    ["IS_REACT_ACT_ENVIRONMENT", true],
  ] as const)
    Object.defineProperty(globalThis, key, { value, configurable: true });
  const requests: { messageSeq: number }[] = [];
  const commandOrigin: SessionTurnQueueOrigin = {
    kind: "command",
    operation: "send",
    targetSessionId: "main",
    targetIncarnationId: "inc",
    command: {
      executionId: "11111111-1111-4111-8111-111111111111",
      exitCode: 4,
      resultPath: "C:/session/commands/run/result.json",
      source: null,
    },
  };
  Object.defineProperty(dom.window, "withmate", {
    value: {
      /** 応答と送信元入力の読取を記録し、受付がある元入力と実行時の固定設定を返す。 */
      readSessionExecution: async (
        _owner: string,
        operation: string,
        request: { messageSeq: number },
      ) => {
        assert.equal(operation, "get_execution");
        requests.push(request);
        return {
          ok: true,
          origin: null,
          receiptId: request.messageSeq === 7 ? null : "receipt",
          receiptState: "completed",
          turnId: "42",
          turnState: "completed",
          userMessageSeq: 6,
          retrySource: {
            receiptId: "original-receipt",
            turnId: "41",
            origin: commandOrigin,
            changedSinceAcceptance: false,
          },
          executionSettings: {
            source: "input",
            provider: "claude",
            model: "captured-model",
            approvalMode: "on-request",
            codexReviewer: "auto-review",
            codexSpeed: "fast",
            reasoningEffort: "xhigh",
            codexSandboxMode: "workspace-write",
            providerSandboxMode: "danger-full-access",
            customAgentName: "",
          },
        };
      },
    },
  });
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await act(async () =>
      root.render(
        <TurnExecutionDetails
          context={{
            ownerSessionId: "main",
            target: { kind: "main", sessionId: "main", incarnationId: "inc" },
          }}
          message={{
            role: "assistant",
            text: "saved response",
            historyIndex: 7,
          }}
        />,
      ),
    );
    assert.deepEqual(
      requests.map((request) => request.messageSeq),
      [7, 6],
    );
    const settings = dom.window.document.querySelector<HTMLDetailsElement>(
      'details[aria-label="Execution Settings"]',
    )!;
    const state = dom.window.document.querySelector<HTMLDetailsElement>(
      'details[aria-label="Input State"]',
    )!;
    assert.deepEqual(
      [...settings.querySelectorAll("dt")].map((term) => [
        term.textContent,
        term.nextElementSibling?.textContent,
      ]),
      [
        ["provider", "Claude"],
        ["approval", "Provider Controlled"],
        ["reviewer", "auto-review"],
        ["speed", "fast"],
        ["model", "captured-model"],
        ["reasoning", "X High"],
        ["sandbox", "Danger Full Access"],
      ],
    );
    assert.deepEqual(
      [...state.querySelectorAll("dt")].map((term) => [
        term.textContent,
        term.nextElementSibling?.textContent,
      ]),
      [
        ["Receipt State", "Completed"],
        ["Turn State", "Completed"],
        ["Original Sender", "WithMate Command"],
      ],
    );
    await act(async () => {
      settings.open = false;
      settings.dispatchEvent(new dom.window.Event("toggle"));
    });
    assert.equal(settings.open, false);
    assert.equal(state.open, true);
    await act(async () => {
      state.open = false;
      state.dispatchEvent(new dom.window.Event("toggle"));
    });
    assert.equal(settings.open, false);
    assert.equal(state.open, false);
    await act(async () => {
      settings.open = true;
      settings.dispatchEvent(new dom.window.Event("toggle"));
    });
    assert.equal(settings.open, true);
    assert.equal(state.open, false);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const key of keys) {
      const descriptor = previous.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
