import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import {
  TurnExecutionDetails,
  TurnInputOriginAvatar,
  TurnInputReadBoundary,
  TurnInputStatus,
  ManagedSubagentResultContent,
} from "../../src/chat/conversation/turn-input-details.js";
import {
  MANAGED_SUBAGENT_RESULT_PREFIX,
  readManagedSubagentResults,
} from "../../src-shared/session/managed-subagent-delivery.js";
import { formatSystemNoticeDisplayText } from "../../src-shared/session/conversation-page.js";
import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import { executionWindowResultSchemas } from "../../src-shared/session/session-execution-window-contract.js";
import type {
  SessionTurnQueueOrigin,
  SessionTurnQueueReceipt,
} from "../../src-shared/session/session-turn-queue.js";

/** 子ごとの送信元・本文・状態を取り違えず、内部の配送情報を表示しない。 */
test("subagent return keeps the parent's file context and each child's Markdown provider", async () => {
  const batch = [
    [
      "Lemon",
      "completed",
      'Finished the check.\n\nvisualize{"path":"C:/repo/report.html"}',
    ],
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
    provider: i === 0 ? "codex" : "antigravity",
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
    <ManagedSubagentResultContent
      origin={origin}
      results={results}
      responseProvider="antigravity"
    />,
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
      ["Managed Subagent", ...statusNames],
    );
    assert.equal(row.querySelector("p")?.textContent ?? null, response);
  }
  assert.equal(
    document.querySelector(".related-session-route :is(button, a)"),
    null,
  );
  assert.match(rows[0]!.textContent!, /report\.html/);
  assert.doesNotMatch(rows[0]!.textContent!, /visualize/);
  assert.doesNotMatch(html, /internal-|antigravity/);
  assert.equal(readManagedSubagentResults(text, undefined), null);

  const dom = new JSDOM('<div id="root"></div>');
  const globals = {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.keys(globals).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  const fileReads: unknown[] = [];
  Object.defineProperty(dom.window, "withmate", {
    value: {
      /** 子の保存済み旧記法で開くプレビューが親のファイル文脈を保つか記録する。 */
      async readSessionHtmlPreview(request: unknown) {
        fileReads.push(request);
        throw new Error("The local path was not found.");
      },
    },
  });
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await act(async () =>
      root.render(
        <ManagedSubagentResultContent
          origin={origin}
          results={results}
          markdownLinkFileContext={{ sessionId: "caller" }}
        />,
      ),
    );
    assert.deepEqual(fileReads, [
      { sessionId: "caller", target: "C:/repo/report.html" },
    ]);
    assert.match(
      dom.window.document.body.textContent!,
      /local path was not found/,
    );
  } finally {
    await act(async () => root.unmount());
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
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

/** TurnInputOriginAvatar と Original Sender が既存システム通知の送信元名を統一し、ユーザー・編集再送に誤表示しない。 */
test("TurnInputOriginAvatar and Original Sender unify system sender names", async () => {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const keys = ["window", "document", "IS_REACT_ACT_ENVIRONMENT"] as const;
  const previous = new Map(
    keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const options = captureSessionExecutionOptions({
    model: "gpt-5.4",
    reasoningEffort: "medium",
    approvalMode: "never",
    codexSandboxMode: "workspace-write",
    codexSpeed: "standard",
    codexReviewer: "user",
    customAgentName: "",
  });
  /** 試験用の起点オブジェクトを組み立てる。 */
  const baseOrigin = (
    kind: SessionTurnQueueOrigin["kind"],
    extra: Partial<SessionTurnQueueOrigin> = {},
  ): SessionTurnQueueOrigin => ({
    kind,
    operation: "send",
    targetSessionId: "owner-1",
    targetIncarnationId: "inc-1",
    ...extra,
  });
  /** 実行中または再送付きの受付データを作成する。 */
  const makeReceipt = (
    origin: SessionTurnQueueOrigin,
    retryOrigin?: SessionTurnQueueOrigin,
    changedSinceAcceptance = false,
    userEdited = false,
  ): SessionTurnQueueReceipt => ({
    id: `receipt-${origin.kind}-${retryOrigin?.kind ?? "direct"}`,
    requestId: "req-1",
    sessionId: "owner-1",
    incarnationId: "inc-1",
    state: "running",
    captured: {
      origin,
      provider: "codex",
      workspacePath: "C:/fixture",
      attachments: [],
      ...(retryOrigin
        ? {
            retrySource: {
              receiptId: "orig-1",
              turnId: "1",
              origin: retryOrigin,
              changedSinceAcceptance,
              ...(userEdited ? { userEdited: true as const } : {}),
            },
          }
        : {}),
      request: {
        userMessage: "hello",
        clientRequestId: "req-1",
        submitSource: retryOrigin ? "retry" : "composer",
        executionOptions: options,
      },
    },
    accepted: {
      origin,
      provider: "codex",
      workspacePath: "C:/fixture",
      attachments: [],
      ...(retryOrigin
        ? {
            retrySource: {
              receiptId: "orig-1",
              turnId: "1",
              origin: retryOrigin,
              changedSinceAcceptance,
              ...(userEdited ? { userEdited: true as const } : {}),
            },
          }
        : {}),
      request: {
        userMessage: "hello",
        clientRequestId: "req-1",
        submitSource: retryOrigin ? "retry" : "composer",
        executionOptions: options,
      },
    },
    dispatched: null,
    turnId: "2",
    userMessageSeq: null,
    inputTurnId: "2",
    reason: null,
    releasedAt: null,
    queuePosition: 0,
    sequence: 1,
    createdAt: "now",
    updatedAt: "now",
  });

  const systemCases: {
    origin: SessionTurnQueueOrigin;
    expected: string;
  }[] = [
    {
      origin: baseOrigin("local-pr-review"),
      expected: "WithMate Local PR",
    },
    {
      origin: baseOrigin("local-pr-ci"),
      expected: "WithMate CI",
    },
    {
      origin: baseOrigin("schedule"),
      expected: "WithMate Schedule",
    },
    {
      origin: baseOrigin("command"),
      expected: "WithMate Command",
    },
  ];

  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    for (const [index, item] of systemCases.entries()) {
      const assistantSeq = index + 1;
      const executionPayload = executionWindowResultSchemas.get_execution.parse(
        {
          ok: true,
          origin: baseOrigin("gui"),
          retrySource: {
            receiptId: `orig-${index}`,
            turnId: "1",
            origin: item.origin,
            changedSinceAcceptance: false,
          },
          receiptId: `receipt-${index}`,
          receiptState: "completed",
          turnId: `${assistantSeq}`,
          turnState: "completed",
          resultState: "saved",
          userMessageSeq: null,
          assistantMessageSeq: assistantSeq,
          executionSettings: null,
          output: null,
          inputs: {
            entry: null,
            startChanged: false,
            additional: {
              confirmedCount: 0,
              references: [],
              referencesNextOffset: null,
              unresolved: [],
              unresolvedCount: 0,
              unresolvedNextOffset: null,
              notSent: [],
              notSentCount: 0,
              notSentNextOffset: null,
              coverage: "recorded",
            },
          },
        },
      );
      Object.defineProperty(dom.window, "withmate", {
        configurable: true,
        value: {
          /** 保存済みの実行詳細モックを返す。 */
          readSessionExecution: async () => executionPayload,
        },
      });
      await act(async () => {
        root.render(
          <div className="message-row user">
            <TurnInputReadBoundary
              message={{ role: "user", text: "notice body" }}
              receipt={makeReceipt(item.origin)}
            >
              {(read) => <TurnInputOriginAvatar read={read} />}
            </TurnInputReadBoundary>
            <TurnExecutionDetails
              message={{
                role: "assistant",
                text: "ok",
                historyIndex: assistantSeq,
              }}
              context={{
                ownerSessionId: "owner-1",
                target: {
                  kind: "main",
                  sessionId: "owner-1",
                  incarnationId: "inc-1",
                },
              }}
            />
          </div>,
        );
      });
      await act(async () => {
        await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      const names = [
        ...dom.window.document.querySelectorAll(".message-character-name"),
      ].map((el) => el.textContent);
      assert.deepEqual(names, [item.expected]);
      assert.equal(
        dom.window.document.querySelectorAll(".message-avatar").length,
        0,
      );

      const details = dom.window.document.querySelector(
        'details[aria-label="Input State"]',
      ) as HTMLDetailsElement | null;
      assert.ok(
        details,
        `Missing Input State details; html=${dom.window.document.body.innerHTML}`,
      );
      const detailRows = [...details.querySelectorAll("dt")].map((term) => [
        term.textContent,
        term.nextElementSibling?.textContent,
      ]);
      assert.ok(
        detailRows.some(
          ([label, value]) =>
            label === "Original Sender" && value === item.expected,
        ),
        `Expected Original Sender ${item.expected} in ${JSON.stringify(detailRows)}`,
      );

      // 未編集再送は元のシステム送信者名を引き継ぐ
      await act(async () => {
        root.render(
          <div className="message-row user">
            <TurnInputReadBoundary
              message={{ role: "user", text: "notice body" }}
              receipt={makeReceipt(baseOrigin("gui"), item.origin, false)}
            >
              {(read) => <TurnInputOriginAvatar read={read} />}
            </TurnInputReadBoundary>
          </div>,
        );
      });
      assert.deepEqual(
        [
          ...dom.window.document.querySelectorAll(".message-character-name"),
        ].map((el) => el.textContent),
        [item.expected],
      );

      // ユーザー編集済み再送 (userEdited: true / changedSinceAcceptance: false の実形式と true の両方) は送信者名を表示しない
      for (const editedReceipt of [
        makeReceipt(baseOrigin("gui"), item.origin, false, true),
        makeReceipt(baseOrigin("gui"), item.origin, true, false),
      ]) {
        await act(async () => {
          root.render(
            <div className="message-row user">
              <TurnInputReadBoundary
                message={{ role: "user", text: "edited body" }}
                receipt={editedReceipt}
              >
                {(read) => <TurnInputOriginAvatar read={read} />}
              </TurnInputReadBoundary>
            </div>,
          );
        });
        assert.equal(
          dom.window.document.querySelectorAll(".message-character-name")
            .length,
          0,
        );
      }
    }

    // formatSystemNoticeDisplayText が PR・CI の通常表示だけ重複接頭辞を除き、GUI 入力は削らないことを確認する
    assert.equal(
      formatSystemNoticeDisplayText(
        "WithMate Local PR · PR #1 · v2\nApproved",
        baseOrigin("local-pr-review"),
      ),
      "PR #1 · v2\nApproved",
    );
    assert.equal(
      formatSystemNoticeDisplayText(
        'WithMate CI: {"prId":"p1","version":2,"runId":"r1","state":"succeeded"}',
        baseOrigin("local-pr-ci"),
      ),
      '{"prId":"p1","version":2,"runId":"r1","state":"succeeded"}',
    );
    assert.equal(
      formatSystemNoticeDisplayText(
        "WithMate Local PR · PR #1 · v2\nApproved",
        baseOrigin("gui"),
      ),
      "WithMate Local PR · PR #1 · v2\nApproved",
    );

    // GUI 入力・origin 未設定は送信者名を表示せず、Session 入力はアイコンと名前を1回だけ表示する
    await act(async () => {
      root.render(
        <div>
          <div data-case="gui" className="message-row user">
            <TurnInputReadBoundary
              message={{ role: "user", text: "gui body" }}
              receipt={makeReceipt(baseOrigin("gui"))}
            >
              {(read) => <TurnInputOriginAvatar read={read} />}
            </TurnInputReadBoundary>
          </div>
          <div data-case="missing" className="message-row user">
            <TurnInputReadBoundary
              message={{ role: "user", text: "missing origin" }}
            >
              {(read) => <TurnInputOriginAvatar read={read} />}
            </TurnInputReadBoundary>
          </div>
          <div data-case="session" className="message-row session-origin">
            <TurnInputReadBoundary
              message={{ role: "user", text: "from mate" }}
              receipt={makeReceipt(
                baseOrigin("session", {
                  actorSessionId: "sender-1",
                  actorIncarnationId: "sender-inc",
                  actorSnapshot: {
                    sessionTitle: "Sender Session",
                    character: {
                      id: "char-1",
                      name: "Sender Mate",
                      iconPath: "",
                    },
                  },
                }),
              )}
            >
              {(read) => <TurnInputOriginAvatar read={read} />}
            </TurnInputReadBoundary>
          </div>
        </div>,
      );
    });
    assert.equal(
      dom.window.document.querySelectorAll(
        '[data-case="gui"] .message-character-name, [data-case="missing"] .message-character-name',
      ).length,
      0,
    );
    assert.deepEqual(
      [
        ...dom.window.document.querySelectorAll(
          '[data-case="session"] .message-character-name',
        ),
      ].map((el) => el.textContent),
      ["Sender Mate"],
    );
    assert.equal(
      dom.window.document.querySelectorAll(
        '[data-case="session"] .message-avatar',
      ).length,
      1,
    );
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
