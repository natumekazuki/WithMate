import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import type {
  ReorderQueuedSessionTurnsRequest,
  SessionTurnQueueReceipt,
  SessionTurnQueueReorderResult,
} from "../../src-shared/session/session-turn-queue.js";
import {
  useSessionTurnQueue,
  type SessionTurnQueueApi,
} from "../../src/chat/conversation/use-session-turn-queue.js";
import { SessionTurnQueueRow } from "../../src/chat/conversation/session-turn-queue-row.js";
import { projectSessionTurnQueue } from "../../src/chat/conversation/session-turn-queue-projection.js";
import { buildMessageListProjection } from "../../src/chat/auxiliary/auxiliary-session-message-projection.js";

/** 受付順と待機位置を別々に上書きできる、本文を含む待機中の受付結果を用意する。 */
function receipt(id: string, sequence: number): SessionTurnQueueReceipt {
  return {
    sessionId: "session",
    incarnationId: "inc",
    id,
    requestId: id,
    sequence,
    queuePosition: sequence,
    state: "queued",
    captured: {
      request: {
        clientRequestId: id,
        userMessage: `Message ${id}`,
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
    turnId: null,
    userMessageSeq: null,
    reason: null,
    releasedAt: null,
    createdAt: "now",
    updatedAt: "now",
  };
}

/** 実フックと並べ替え行を描画し、保存応答・再取得・フォーカスを個別に制御する。 */
async function mount() {
  const dom = new JSDOM("<div id='root'></div>", {
    url: "https://withmate.test",
    pretendToBeVisual: true,
  });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const originals = new Map(
    Object.keys(globals).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  let items = [receipt("A", 1), receipt("B", 2), receipt("C", 3)];
  let finish!: (result: SessionTurnQueueReorderResult) => void;
  let fail!: (error: Error) => void;
  let readError: Error | null = null;
  let reads = 0;
  const requests: ReorderQueuedSessionTurnsRequest[] = [];
  const api: SessionTurnQueueApi = {
    /** 読取回数を数え、指定された保存済み一覧または再取得失敗を返す。 */
    listSessionTurnQueue: async () => {
      reads += 1;
      if (readError) throw readError;
      return items;
    },
    /** 個別に取得した待機項目は取消済みとして扱う。 */
    getSessionTurnQueueReceipt: async (_sessionId, id) => ({
      ...receipt(id, 1),
      state: "canceled",
    }),
    /** 並べ替え要求を取り込み、応答を返すタイミングをテスト側に委ねる。 */
    reorderQueuedSessionTurns: async (_sessionId, request) => {
      requests.push(request);
      return new Promise<SessionTurnQueueReorderResult>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      });
    },
  };
  let current!: ReturnType<typeof useSessionTurnQueue>;
  /** 現在の会話に対する並べ替えを本番の待機行から操作する。 */
  function View({ sessionId }: { sessionId: string }) {
    current = useSessionTurnQueue(api, sessionId, "inc", true);
    return (
      <div className="session-message-list" tabIndex={-1}>
        {current.queuedReceipts.map((item, index) => (
          <SessionTurnQueueRow
            key={item.id}
            receipt={item}
            character={{ name: "Mate", iconPath: "" }}
            position={index + 1}
            queueSize={current.queuedReceipts.length}
            busy={current.busyId !== null}
            busyKind={current.busyId === item.id ? current.busyKind : null}
            onMove={current.move}
            onCancel={current.cancel}
          />
        ))}
        <span role="status">{current.announcement}</span>
      </div>
    );
  }
  const root = createRoot(dom.window.document.getElementById("root")!);
  await act(async () => root.render(<View sessionId="session" />));
  return {
    document: dom.window.document,
    requests,
    /** 描画されたフックの最新状態を読む。 */
    get current() {
      return current;
    },
    /** 最初の取得と再取得の累計を読む。 */
    get reads() {
      return reads;
    },
    /** 次の一覧取得を失敗または成功に切り替える。 */
    setReadError(error: Error | null) {
      readError = error;
    },
    /** 画面の変更とは別に、保存側が持つ最新の待機順を差し替える。 */
    setItems(next: SessionTurnQueueReceipt[]) {
      items = next;
    },
    /** 現在表示されている位置と移動方向に対応するボタンを得る。 */
    button(position: number, direction: string) {
      return dom.window.document.querySelector<HTMLButtonElement>(
        `button[aria-label="Move queued turn ${position} ${direction}"]`,
      )!;
    },
    /** キーボード操作時と同じようにボタンにフォーカスしてから押す。 */
    async click(button: HTMLButtonElement) {
      button.focus();
      await act(async () => button.click());
    },
    /** 保留中の並べ替えに、指定結果と最新の保存済み一覧を返す。 */
    async resolve(outcome: SessionTurnQueueReorderResult["outcome"]) {
      await act(async () => finish({ outcome, receipts: items }));
    },
    /** 保存結果が確認できない通信断として応答を拒否する。 */
    async reject(message = "reply lost") {
      await act(async () => fail(new Error(message)));
    },
    /** 並べ替え応答を待つ間に表示対象だけを別 Session へ切り替える。 */
    async switchOwner() {
      await act(async () => root.render(<View sessionId="another" />));
    },
    /** 描画を破棄し、テスト間で JSDOM が残らないようグローバル定義も戻す。 */
    async close() {
      await act(async () => root.unmount());
      dom.window.close();
      for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

/** 保存済みの履歴とライブ応答を動かさず、待機列の表示と開始候補だけを保存順にする。 */
test("queue projection follows persisted execution order without moving history", () => {
  for (const kind of ["session", "auxiliary"] as const) {
    const receipts = [
      { ...receipt("A", 1), queuePosition: 3 },
      { ...receipt("B", 2), queuePosition: 1 },
      { ...receipt("C", 3), queuePosition: 2 },
    ];
    const history = buildMessageListProjection(
      [{ role: "user", text: "saved", historyIndex: 0 }],
      [],
      "session",
      {
        primaryMessageSourceKind: kind,
        liveAssistant: {
          sessionId: "session",
          threadId: "thread",
          messageIndex: 1,
          text: "live",
        },
      },
    );
    const projected = projectSessionTurnQueue(
      history,
      receipts,
      { sessionId: "session", incarnationId: "inc" },
      { submissions: [], hasActiveRun: true },
    );
    assert.deepEqual(
      projected.projection.messages.map((item) => item.text),
      ["saved", "live", "Message B", "Message C", "Message A"],
    );
    assert.equal(
      projectSessionTurnQueue(
        history,
        receipts,
        { sessionId: "session", incarnationId: "inc" },
        { submissions: [], hasActiveRun: false },
      ).activeReceipt?.id,
      "B",
    );
  }
});

/**
 * 保存前の表示を変えず二重送信を止め、保存後は移動先と端の操作可否にフォーカスを合わせる。
 * 操作中に待機順が変わった場合に保存側で競合を検出できるよう、変更前の受付 ID の並びも渡す。
 */
test("queue move keeps receipt focus and waits for the saved order", async () => {
  const view = await mount();
  try {
    assert.equal(view.button(1, "up").disabled, true);
    assert.equal(view.button(3, "down").disabled, true);
    const button = view.button(3, "up");
    await view.click(button);
    await view.click(button);
    assert.deepEqual(view.requests, [
      {
        incarnationId: "inc",
        expectedQueuedIds: ["A", "B", "C"],
        queuedIds: ["A", "C", "B"],
      },
    ]);
    assert.deepEqual(
      view.current.queuedReceipts.map((item) => item.id),
      ["A", "B", "C"],
    );
    assert.equal(view.current.announcement, "");
    assert.equal(button.getAttribute("aria-busy"), "true");
    view.setItems([
      receipt("A", 1),
      { ...receipt("C", 3), queuePosition: 2 },
      { ...receipt("B", 2), queuePosition: 3 },
    ]);
    await view.resolve("reordered");
    assert.deepEqual(
      view.current.queuedReceipts.map((item) => item.id),
      ["A", "C", "B"],
    );
    assert.equal(view.document.activeElement, button);
    assert.equal(button.getAttribute("aria-label"), "Move queued turn 2 up");
    assert.match(view.current.announcement, /position 2 of 3/);
    await view.click(button);
    view.setItems([
      { ...receipt("C", 3), queuePosition: 1 },
      { ...receipt("A", 1), queuePosition: 2 },
      { ...receipt("B", 2), queuePosition: 3 },
    ]);
    await view.resolve("reordered");
    assert.equal(button.disabled, true);
    assert.equal(
      view.document.activeElement?.getAttribute("aria-label"),
      "Queued turn 1 of 3",
    );
  } finally {
    await view.close();
  }
});

/** 競合や応答喪失では再送せず、別会話に移った後は元の並べ替え結果を混ぜない。 */
test("queue move refreshes conflict and uncertain outcomes without replaying", async () => {
  for (const outcome of [
    "conflict",
    "lost-saved",
    "lost-unsaved",
    "switched",
  ] as const) {
    const view = await mount();
    try {
      await view.click(view.button(2, "up"));
      if (outcome === "conflict") {
        view.setItems([receipt("B", 2), receipt("C", 3)]);
        await view.resolve("conflict");
        assert.deepEqual(
          view.current.queuedReceipts.map((item) => item.id),
          ["B", "C"],
        );
        assert.match(
          view.current.actionFailures[0]?.guidance ?? "",
          /queue changed/,
        );
      } else {
        if (outcome === "lost-saved")
          view.setItems([
            { ...receipt("B", 2), queuePosition: 1 },
            { ...receipt("A", 1), queuePosition: 2 },
            receipt("C", 3),
          ]);
        if (outcome === "switched") await view.switchOwner();
        await view.reject();
        assert.deepEqual(
          view.current.queuedReceipts.map((item) => item.id),
          outcome === "switched"
            ? []
            : outcome === "lost-saved"
              ? ["B", "A", "C"]
              : ["A", "B", "C"],
        );
        if (outcome === "switched")
          assert.deepEqual(view.current.actionFailures, []);
        else {
          assert.match(
            view.current.actionFailures[0]?.guidance ?? "",
            /could not be confirmed/,
          );
          assert.equal(
            view.current.actionFailures[0]?.diagnostic,
            "reply lost",
          );
        }
      }
      assert.equal(view.current.announcement, "");
      assert.equal(view.requests.length, 1);
      if (outcome === "lost-saved") {
        // B は先頭に移ったので、同じ受付にもう一度操作できる方向は下だけ。
        await view.click(view.button(3, "up"));
        view.setItems([receipt("B", 1), receipt("C", 2), receipt("A", 3)]);
        await view.resolve("reordered");
        assert.equal(view.current.actionFailures[0]?.diagnostic, "reply lost");
        const down = view.button(1, "down");
        await view.click(down);
        assert.equal(down.getAttribute("aria-busy"), "true");
        assert.equal(view.current.actionFailures[0]?.diagnostic, "reply lost");
        await view.reject("second reply lost");
        assert.equal(view.current.actionFailures.length, 1);
        assert.equal(
          view.current.actionFailures[0]?.diagnostic,
          "second reply lost",
        );
        await view.click(view.button(1, "down"));
        view.setItems([receipt("C", 1), receipt("B", 2), receipt("A", 3)]);
        await view.resolve("reordered");
        assert.deepEqual(view.current.actionFailures, []);
        assert.equal(view.requests.length, 4);
      }
    } finally {
      await view.close();
    }
  }
});

/** 競合後に読取が失敗したら旧一覧との違いを知らせ、再試行では読取だけをやり直す。 */
test("queue conflict exposes refresh failure and retries the read without replaying the move", async () => {
  const view = await mount();
  try {
    await view.click(view.button(2, "up"));
    view.setItems([receipt("B", 2), receipt("C", 3)]);
    view.setReadError(new Error("queue read unavailable"));
    await view.resolve("conflict");
    assert.deepEqual(
      view.current.queuedReceipts.map((item) => item.id),
      ["A", "B", "C"],
    );
    assert.match(
      view.current.actionFailures[0]?.guidance ?? "",
      /queue changed/,
    );
    assert.equal(view.current.readError, "queue read unavailable");
    assert.equal(view.current.ready, true);
    assert.equal(view.current.announcement, "");
    assert.equal(view.reads, 2);
    assert.equal(view.requests.length, 1);
    view.setReadError(null);
    await act(async () => view.current.reload());
    assert.deepEqual(
      view.current.queuedReceipts.map((item) => item.id),
      ["B", "C"],
    );
    assert.equal(view.current.readError, "");
    assert.match(
      view.current.actionFailures[0]?.guidance ?? "",
      /queue changed/,
    );
    assert.equal(view.current.announcement, "");
    assert.equal(view.reads, 3);
    assert.equal(view.requests.length, 1);
  } finally {
    await view.close();
  }
});
