import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { CoordinationAnswerDelivery } from "../../src/coordination/CoordinationAnswerDelivery.js";
import { CoordinationPane } from "../../src/coordination/CoordinationPane.js";
import type {
  CoordinationRecord,
  CoordinationRequest,
} from "../../src-shared/coordination/coordination-contract.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import type { ExecutionReadOperation } from "../../src-shared/session/session-execution-read.js";

const target: SessionTarget = {
  kind: "auxiliary",
  sessionId: "actual-aux",
  incarnationId: "actual-aux-inc",
  mainSessionId: "actual-parent",
  mainIncarnationId: "actual-parent-inc",
};
const description = {
  ok: true,
  origin: null,
  receiptId: "saved-receipt",
  receiptState: "completed",
  turnId: "42",
  turnState: "running",
  resultState: "running",
  userMessageSeq: 10,
  assistantMessageSeq: null,
};

/** 配送照会先を差し替え、照会の宛先と購読状態を記録できる DOM を用意する。 */
function harness(
  read: (
    operation: ExecutionReadOperation,
    request: unknown,
  ) => Promise<unknown>,
  extraApi: Record<string, unknown> = {},
) {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const keys = [
    "window",
    "document",
    "HTMLElement",
    "Node",
    "navigator",
    "IS_REACT_ACT_ENVIRONMENT",
  ] as const;
  const previous = new Map(
    keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  Object.defineProperty(globalThis, "window", {
    value: dom.window,
    configurable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: dom.window.document,
    configurable: true,
  });
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
    value: true,
    configurable: true,
  });
  for (const key of ["HTMLElement", "Node", "navigator"] as const)
    Object.defineProperty(globalThis, key, {
      value: dom.window[key],
      configurable: true,
    });
  const requests: {
    owner: string;
    operation: ExecutionReadOperation;
    request: unknown;
  }[] = [];
  const listeners = new Set<(id: string) => void>();
  /** 実行通知リスナーを登録し、購読解除で集合から取り除く。 */
  const subscribe = (listener: (id: string) => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  Object.defineProperty(dom.window, "withmate", {
    value: {
      /** ウィンドウ所有者・操作・引数を記録し、テストが指定した応答を返す。 */
      readSessionExecution: async (
        owner: string,
        operation: ExecutionReadOperation,
        request: unknown,
      ) => {
        requests.push({ owner, operation, request });
        return read(operation, request);
      },
      onSessionTurnQueueChanged: subscribe,
      onSessionTurnUpdated: subscribe,
      ...extraApi,
    },
  });
  const root = createRoot(dom.window.document.getElementById("root")!);
  return {
    dom,
    root,
    requests,
    listeners,
    /** 描画と DOM を破棄し、差し替えたグローバルを元に戻す。 */
    close: async () => {
      await act(async () => root.unmount());
      dom.window.close();
      for (const key of keys) {
        const descriptor = previous.get(key);
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

/** 初回照会中も回答本文が読め、取得した配送済み状態は再照会中も残ることを、起票元の正確な受領票・受信 Turn の状態・非表示時の購読解除と合わせて確認する。 */
test("saved answer reads the exact delivery without claiming the recipient turn is complete", async () => {
  let turnState = "running";
  let completeRead: () => void;
  const record: CoordinationRecord = {
    id: "actual-consultation",
    crewRootSessionId: "actual-parent",
    kind: "blocker",
    initiator: {
      kind: "auxiliary",
      sessionId: target.sessionId,
      incarnationId: target.incarnationId,
    },
    initiatorTurnId: "origin-turn",
    originReceiptId: null,
    caller: null,
    body: "Need a decision",
    choices: [],
    respondent: { kind: "user" },
    state: "open",
    answerRevision: 1,
    answers: [
      {
        id: "answer-1",
        revision: 1,
        actor: { kind: "user" },
        body: "Use the agreed approach",
        selectedChoices: [],
        createdAt: "2026-11-07T00:00:00Z",
        receiptId: "saved-receipt",
      },
    ],
    createdAt: "2026-11-07T00:00:00Z",
    updatedAt: "2026-11-07T00:00:00Z",
  };
  const h = harness(
    () =>
      new Promise((resolve) => {
        completeRead = () => resolve({ ...description, turnState });
      }),
    {
      /** 起票元の表示に必要なセッション名とキャラクター名を返す。 */
      getCoordinationIdentity: async () => ({
        title: "Origin Session",
        character: { name: "Origin Character", iconPath: "" },
      }),
      /** このケースではセッション無効化を発火せず、購読だけ成立させる。 */
      subscribeSessionInvalidation: () => () => {},
      /** 詳細取得には起票元の対象を含む保存レコードを、一覧には空結果を返す。 */
      executeCoordination: async (request: CoordinationRequest) =>
        request.operation === "get"
          ? { record, initiatorTarget: target }
          : { items: [], total: 0, nextOffset: null },
      /** 相談自体の変更通知は発火せず、配送の実行通知だけを試す。 */
      subscribeCoordinationChanged: () => () => {},
    },
  );
  const navigation = { ...record.initiator, id: record.id };
  /** 同じ相談へのナビゲーションを維持し、ペインの表示状態だけを変える。 */
  const renderPane = (active: boolean) =>
    h.root.render(
      <CoordinationPane
        sessionId="viewer-main"
        active={active}
        navigation={navigation}
      />,
    );
  try {
    await act(async () => renderPane(true));
    /** 回答本文とは独立した配送照会の支援技術向け待機表示を探す。 */
    const deliveryBusy = () =>
      h.dom.window.document.querySelector(
        '[role="status"][aria-label="Checking Answer Delivery"][aria-busy="true"]',
      );
    assert.ok(deliveryBusy());
    assert.match(
      h.dom.window.document.body.textContent!,
      /Use the agreed approach/,
    );
    assert.doesNotMatch(
      h.dom.window.document.body.textContent!,
      /Checking (Answer )?Delivery/,
    );
    await act(async () => completeRead());
    assert.equal(deliveryBusy(), null);
    assert.match(h.dom.window.document.body.textContent!, /Delivered/);
    assert.doesNotMatch(
      h.dom.window.document.body.textContent!,
      /Turn Completed|Answer Used/,
    );
    assert.deepEqual(h.requests[0], {
      owner: "viewer-main",
      operation: "get_execution",
      request: { target, receiptId: "saved-receipt" },
    });
    await act(async () => {
      for (const listener of h.listeners) listener("other-session");
    });
    assert.equal(h.requests.length, 1);
    turnState = "failed";
    await act(async () => {
      for (const listener of h.listeners) listener(target.sessionId);
    });
    assert.match(h.dom.window.document.body.textContent!, /Delivered/);
    assert.equal(deliveryBusy(), null);
    await act(async () => completeRead());
    assert.match(
      h.dom.window.document.body.textContent!,
      /Delivered · Turn Failed/,
    );
    await act(async () => renderPane(false));
    assert.equal(h.listeners.size, 0);
    await act(async () => renderPane(true));
    assert.equal(h.requests.length, 3);
  } finally {
    await h.close();
  }
});

/** 保存済み受領票を読めない場合は配送不明とし、同じ宛先と受領票を明示再試行した結果で配送失敗と区別することを確認する。 */
test("answer delivery preserves unknown and failure for the exact receipt", async () => {
  let unavailable = true;
  const h = harness(async () =>
    unavailable
      ? {
          ok: false,
          code: "EXECUTION_NOT_FOUND",
          message: "Exact receipt unavailable.",
          effect: "none",
        }
      : {
          ...description,
          receiptState: "failed",
          turnId: null,
          turnState: null,
          userMessageSeq: null,
        },
  );
  try {
    await act(async () =>
      h.root.render(
        <CoordinationAnswerDelivery
          ownerSessionId="viewer-main"
          target={target}
          receiptId="saved-receipt"
        />,
      ),
    );
    assert.match(h.dom.window.document.body.textContent!, /Delivery Unknown/);
    unavailable = false;
    const retry = h.dom.window.document.querySelector("button")!;
    await act(async () => retry.click());
    assert.match(h.dom.window.document.body.textContent!, /Delivery Failed/);
    assert.deepEqual(
      h.requests.map(({ owner, operation, request }) => ({
        owner,
        operation,
        request,
      })),
      [0, 1].map(() => ({
        owner: "viewer-main",
        operation: "get_execution",
        request: { target, receiptId: "saved-receipt" },
      })),
    );
  } finally {
    await h.close();
  }
});

/** 失敗の重複表示を省くのは開始入力と保存 Turn が一致する場合だけで、別の配送の失敗や結果不明は独立して示すことを確認する。 */
test("only the matching start input shares its failure with the saved turn", async () => {
  const start = { kind: "start", inputSeq: 10 };
  let state: {
    receiptState: string;
    turnState: string | null;
    entry?: { kind: string; inputSeq: number | null };
  } = { receiptState: "failed", turnState: "failed", entry: start };
  const h = harness(async () => ({
    ...description,
    receiptState: state.receiptState,
    turnState: state.turnState,
    ...(state.turnState === null ? { turnId: null, userMessageSeq: null } : {}),
    resultState:
      state.turnState === "completed"
        ? "saved"
        : state.turnState === "failed"
          ? "partial"
          : "unknown",
    inputs: { entry: state.entry ?? null },
  }));
  /** 配送の状態を示す status 要素から表示文言を集める。 */
  const statuses = () =>
    Array.from(
      h.dom.window.document.querySelectorAll(
        ".coordination-answer-delivery [role='status']",
      ),
      (element) => element.textContent,
    );
  try {
    await act(async () =>
      h.root.render(
        <CoordinationAnswerDelivery
          ownerSessionId="viewer-main"
          target={target}
          receiptId="saved-receipt"
        />,
      ),
    );
    assert.deepEqual(statuses(), ["Turn Failed"]);
    /** 指定された応答に切り替えて対象の更新を通知し、状態文言が一つだけ描画されることを確認する。 */
    const expect = async (next: typeof state, label: string) => {
      state = next;
      await act(async () => {
        for (const notify of h.listeners) notify(target.sessionId);
      });
      assert.deepEqual(statuses(), [label]);
    };
    await expect(
      { receiptState: "interrupted", turnState: "failed", entry: start },
      "Turn Failed",
    );
    await expect(
      {
        receiptState: "failed",
        turnState: "failed",
        entry: { kind: "additional", inputSeq: null },
      },
      "Delivery Failed · Turn Failed",
    );
    await expect(
      {
        receiptState: "interrupted",
        turnState: "failed",
        entry: { kind: "additional", inputSeq: null },
      },
      "Delivery Outcome Unknown · Turn Failed",
    );
    await expect(
      {
        receiptState: "failed",
        turnState: "failed",
        entry: { kind: "start", inputSeq: null },
      },
      "Delivery Failed · Turn Failed",
    );
    await expect(
      { receiptState: "interrupted", turnState: null },
      "Delivery Outcome Unknown",
    );
    await expect(
      { receiptState: "completed", turnState: "completed", entry: start },
      "Delivered",
    );
  } finally {
    await h.close();
  }
});
