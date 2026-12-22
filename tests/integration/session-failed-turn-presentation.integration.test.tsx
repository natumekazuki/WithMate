import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { executionWindowResultSchemas } from "../../src-shared/session/session-execution-window-contract.js";
import type { SessionTurnQueueReceipt } from "../../src-shared/session/session-turn-queue.js";
import { installFailedTurnRetryFixture } from "./failed-turn-retry-fixture.js";
import {
  createSessionWindowDom,
  loadBenchmarkWindowApi,
  loadSessionWindowApp,
} from "../support/session-window-fixture.js";

/** 履歴行の仮想リストも描画できるよう、実 Session Window に表示領域を与える。 */
async function createFailureView(
  api: ReturnType<typeof loadBenchmarkWindowApi>,
) {
  const { dom, closeDom } = createSessionWindowDom("https");
  dom.window.HTMLElement.prototype.scrollIntoView = function () {};
  dom.window.HTMLElement.prototype.scrollTo = function () {};
  Object.defineProperty(dom.window.HTMLElement.prototype, "clientHeight", {
    configurable: true,
    /** DOM にレイアウトがない場合も、履歴行を仮想リストの表示範囲に含める。 */
    get(this: HTMLElement) {
      return this.classList.contains("session-message-list") ? 720 : 0;
    },
  });
  Object.defineProperty(dom.window, "withmate", { value: api });
  const { createRoot } = await import("react-dom/client");
  const App = await loadSessionWindowApp();
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  return {
    dom,
    container,
    /** 対象の IPC を設定し終えてから画面を描画する。 */
    mount: () => act(async () => root.render(<App />)),
    /** 画面の購読を解除してからテスト用 DOM を閉じる。 */
    async close() {
      await act(async () => root.unmount());
      closeDom();
    },
  };
}

/** 実会話の切替行から、その列の警告パネルを開く。 */
async function openWarnings(container: HTMLElement, column = "Main") {
  const name = `${column} Conversation Warnings`;
  const trigger = container.querySelector<HTMLButtonElement>(
    `button[aria-label="${name}"]`,
  );
  assert.ok(trigger, name);
  assert.ok(trigger.closest(".managed-subagent-header"));
  if (trigger.getAttribute("aria-expanded") === "false")
    await act(async () => trigger.click());
  const panel = container.ownerDocument.querySelector<HTMLElement>(
    `[role="dialog"][aria-label="${name}"]`,
  );
  assert.ok(panel, name);
  return { trigger, panel };
}

/** 取得エラーは対象ごとに回復し、会話と診断の入口は待機中に置き換わらない。 */
test(
  "conversation reads retry independently without exposing raw diagnostics",
  { timeout: 15_000 },
  async () => {
    const api = loadBenchmarkWindowApi();
    const { main, aux, notifyQueueChanged } =
      await installFailedTurnRetryFixture(api);
    main.runState = aux.runState = "idle";
    const labels = [
      "Queue",
      "Live Updates",
      "Sent Messages",
      "Coordination",
    ] as const;
    /** 実会話に表示される取得対象を、試験用の応答と対応づける。 */
    type Label = (typeof labels)[number];
    /** 長い診断を作り、別の対象の診断や画面の本文と区別する。 */
    const initial = (label: Label) =>
      `fixture ${label} initial failure\n${"diagnostic line\n".repeat(40)}end`;
    const outcomes = new Map<Label, Promise<void>>();
    const counts = new Map<Label, number>();
    const subscribeLive = api.subscribeLiveSessionRun;
    let liveSubscriptions = 0;
    api.subscribeLiveSessionRun = (listener) => {
      liveSubscriptions++;
      return subscribeLive(listener);
    };
    /** Main で取得を個別に保留し、Auxiliary では初回失敗だけを再現する。 */
    const checkRead = async (label: Label, id: string) => {
      if (id === aux.id) throw new Error(initial(label));
      if (id !== main.id) return;
      counts.set(label, (counts.get(label) ?? 0) + 1);
      const outcome = outcomes.get(label);
      if (!outcome) throw new Error(initial(label));
      await outcome;
    };
    api.listSessionTurnQueue = async (id) => {
      await checkRead("Queue", id);
      return [];
    };
    api.getLiveSessionRun = async (id) => {
      await checkRead("Live Updates", id);
      return null;
    };
    const readExecution = api.readSessionExecution;
    api.readSessionExecution = async (owner, operation, request) => {
      if (operation === "list_sent_instruction_cards")
        await checkRead(
          "Sent Messages",
          (request as { target: { sessionId: string } }).target.sessionId,
        );
      if (operation === "list_issued_coordinations")
        await checkRead(
          "Coordination",
          (request as { target: { sessionId: string } }).target.sessionId,
        );
      return readExecution(owner, operation, request);
    };
    const view = await createFailureView(api);
    const { dom, container } = view;
    /** ラベルが同じ別の会話列の操作と取り違えない。 */
    const button = (inside: ParentNode, name: string) => {
      const found = inside.querySelector<HTMLButtonElement>(
        `button[aria-label="${name}"]`,
      );
      assert.ok(found, name);
      return found;
    };
    try {
      await view.mount();
      const pane = container.querySelector("#session-main-chat-pane")!;
      assert.doesNotMatch(
        pane.textContent!,
        /fixture .* initial failure|may be out of date/,
      );
      assert.match(
        pane.textContent!,
        /Older request with unknown execution outcome/,
      );
      const originalLiveSubscriptions = liveSubscriptions;
      assert.equal(
        pane.querySelector('button[aria-label="Retry Queue"]'),
        null,
      );
      assert.equal(
        dom.window.document.querySelector('button[aria-label="Retry Queue"]'),
        null,
      );
      let { trigger, panel } = await openWarnings(container);
      assert.equal(dom.window.document.activeElement, panel);
      for (const [index, label] of labels.entries()) {
        const details = button(panel, `${label} Error`);
        const retry = button(panel, `Retry ${label}`);
        assert.equal(retry.textContent, "↻");
        assert.doesNotMatch(
          dom.window.document.body.textContent!,
          /initial failure/,
        );
        await act(async () => details.click());
        assert.equal(
          panel.querySelector(".conversation-warning-diagnostic")?.textContent,
          initial(label),
        );

        const pending = Promise.withResolvers<void>();
        outcomes.set(label, pending.promise);
        const priorReads = counts.get(label)!;
        await act(async () => retry.click());
        assert.strictEqual(button(panel, `Retry ${label}`), retry);
        assert.equal(retry.disabled, true);
        assert.equal(dom.window.document.activeElement, panel);
        assert.equal(retry.getAttribute("aria-busy"), "true");
        await act(async () => retry.click());
        assert.equal(counts.get(label), priorReads + 1);
        assert.equal(details.disabled, false);
        for (const independent of labels.slice(index + 1))
          assert.equal(button(panel, `Retry ${independent}`).disabled, false);
        assert.equal(
          panel.querySelector(".conversation-warning-diagnostic")?.textContent,
          initial(label),
        );
        await act(async () =>
          pending.reject(new Error(`fixture ${label} retry failure`)),
        );
        assert.equal(
          panel.querySelector(".conversation-warning-diagnostic")?.textContent,
          `fixture ${label} retry failure`,
        );
        assert.equal(retry.disabled, false);
        if (index === 0) {
          await act(async () =>
            details.dispatchEvent(
              new dom.window.KeyboardEvent("keydown", {
                key: "Escape",
                bubbles: true,
              }),
            ),
          );
          assert.equal(panel.isConnected, false);
          assert.equal(dom.window.document.activeElement, trigger);
          ({ trigger, panel } = await openWarnings(container));
        }
        outcomes.set(label, Promise.resolve());
        await act(async () => button(panel, `Retry ${label}`).click());
        assert.equal(retry.isConnected, false);
        assert.equal(liveSubscriptions, originalLiveSubscriptions);
        assert.match(
          pane.textContent!,
          /Older request with unknown execution outcome/,
        );
      }
      assert.equal(trigger.isConnected, false);
      outcomes.delete("Queue");
      await act(async () => notifyQueueChanged(main.id));
      assert.doesNotMatch(pane.textContent!, /may be out of date/);
      ({ panel } = await openWarnings(container));
      assert.match(
        panel.textContent!,
        /The displayed queue may be out of date\./,
      );
      outcomes.set("Queue", Promise.resolve());
      await act(async () => button(panel, "Retry Queue").click());
      assert.equal(panel.isConnected, false);

      await act(async () => button(container, "Open Auxiliary").click());
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>(
            '.concurrent-chat-target-dock button[title="Auxiliary"]',
          )!
          .click(),
      );
      const auxiliary = container.querySelector(
        "#session-auxiliary-chat-pane",
      )!;
      const auxiliaryWarnings = await openWarnings(container, "Auxiliary");
      for (const label of labels)
        assert.equal(
          button(auxiliaryWarnings.panel, `Retry ${label}`).disabled,
          false,
        );
      assert.doesNotMatch(
        auxiliary.textContent!,
        /fixture .* initial failure|may be out of date/,
      );
    } finally {
      await view.close();
    }
  },
);

// @test-value v2
// kind = "contract"
// claim = "Queue の操作診断では結果を断定せず、原文は詳細だけに表示する。取得の再試行や別の行操作で消さず、同じ操作の成功で解消する"
// oracle = { type = "contract", ref = "src/chat/conversation-message-column.tsx" }
// fault = "操作の IPC 原文を本文に出す、取得と操作を同じ再試行にする、または別の操作でも未回復の失敗を消す"
// observable = "実 Session Window の詳細ダイアログ、既存行のボタン、保留中と成功後の告知、IPC の対象と回数"
// observation_boundary = "consumer"
// scope = "Queue の取消、並べ替え、受付確定後に runtime 応答が確認できない追加入力、Queue と Live Updates の取得障害"
// lifecycle = "permanent"
// impact = "診断の原文を操作に必要な案内から分離し、安全に回復できる"
// distinction = "4取得の表示試験だけでは操作の再実行や誤った消去、操作の識別を検出できない"
// @end-test-value
/** 取得と行操作の両方が失敗しても、元の操作でだけ対応する診断を解消できる。 */
test(
  "queue action diagnostics survive reads and unrelated row actions",
  { timeout: 15_000 },
  async () => {
    const api = loadBenchmarkWindowApi();
    const f = await installFailedTurnRetryFixture(api);
    const { id } = f.main;
    f.main.runState = "idle";
    api.getLatestSessionTurn = async () => null;
    const readLive = api.getLiveSessionRun;
    let liveReadable = false;
    api.getLiveSessionRun = async (sessionId) => {
      if (!liveReadable) throw new Error("Fixture live read failed");
      const run = await readLive(sessionId);
      return run && { ...run, inputAvailable: true };
    };
    const original = f.rows.get(`${id}:A`)!;
    const first = {
      ...original,
      id: "queue-first",
      requestId: "queue-first",
      state: "queued" as const,
      turnId: null,
      userMessageSeq: null,
    };
    const second = {
      ...first,
      id: "queue-second",
      requestId: "queue-second",
      queuePosition: 2,
    };
    for (const row of [first, second]) f.rows.set(row.requestId, row);
    let failRead = false;
    api.listSessionTurnQueue = async (sessionId) => {
      if (sessionId !== id) return [];
      if (failRead) throw new Error("Fixture queue read failed");
      return [...f.rows.values()].filter(
        (row) => row.sessionId === id && row.state === "queued",
      );
    };
    const cancelDiagnostic =
      "Error invoking remote method 'withmate:cancel-queued-session-turn': fixture cancellation";
    const moveDiagnostic =
      "Error invoking remote method 'withmate:reorder-queued-session-turns': fixture move";
    const inputDiagnostic =
      "Queued input runtime persistence could not be confirmed.";
    const input = { ...first, id: "queue-input", requestId: "queue-input" };
    const cancellations: string[] = [];
    const retry = Promise.withResolvers<void>();
    api.cancelQueuedSessionTurn = async (sessionId, receiptId) => {
      assert.equal(sessionId, id);
      cancellations.push(receiptId);
      if (cancellations.length === 1) throw new Error(cancelDiagnostic);
      if (receiptId === first.id) await retry.promise;
      const canceled = {
        ...f.rows.get(receiptId)!,
        state: "canceled" as const,
      };
      f.rows.set(receiptId, canceled);
      return canceled;
    };
    api.reorderQueuedSessionTurns = async () => {
      throw new Error(moveDiagnostic);
    };
    api.sendQueuedSessionInput = async (sessionId, receiptId, turnId) => {
      assert.deepEqual([sessionId, receiptId, turnId], [id, input.id, "70"]);
      f.rows.set(input.id, {
        ...input,
        state: "completed",
        turnId,
        inputTurnId: turnId,
        userMessageSeq: f.main.messages.length,
      });
      throw new Error(inputDiagnostic);
    };

    const view = await createFailureView(api);
    try {
      await view.mount();
      const pane = view.container.querySelector("#session-main-chat-pane")!;
      /** 同じ会話列の既存の操作・診断ボタンを区別する。 */
      const button = (name: string) =>
        pane.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
      /** 通常表示から原文が消えていて、詳細を開いた時だけ読めることを確かめる。 */
      const checkDetails = async (name: string, diagnostic: string) => {
        const doc = pane.ownerDocument;
        assert.ok(!doc.body.textContent!.includes(diagnostic));
        const trigger = button(name)!;
        await act(async () => trigger.click());
        const dialog = doc.querySelector<HTMLElement>(
          `[role="dialog"][aria-label="${name}"]`,
        )!;
        assert.equal(dialog.querySelector("p")?.textContent, diagnostic);
        await act(async () =>
          dialog.dispatchEvent(
            new view.dom.window.KeyboardEvent("keydown", {
              key: "Escape",
              bubbles: true,
            }),
          ),
        );
        assert.ok(!doc.body.textContent!.includes(diagnostic));
        assert.equal(doc.activeElement, trigger);
        return trigger;
      };
      const cancelFirst = button("Cancel queued turn 1")!;
      failRead = true;
      await act(async () => cancelFirst.click());
      assert.doesNotMatch(pane.textContent!, /may be out of date/);
      const cancelDetails = await checkDetails(
        "Queue Cancellation Details",
        cancelDiagnostic,
      );
      assert.equal(
        cancelDetails
          .closest("[data-queue-receipt-id]")
          ?.getAttribute("data-queue-receipt-id"),
        first.id,
      );
      const warnings = await openWarnings(view.container);
      /** 同列の取得操作だけを警告パネルから取得する。 */
      const panelButton = (name: string) =>
        warnings.panel.querySelector<HTMLButtonElement>(
          `button[aria-label="${name}"]`,
        );
      assert.match(
        warnings.panel.textContent!,
        /The displayed queue may be out of date\./,
      );
      assert.equal(panelButton("Queue Cancellation Details"), null);

      failRead = false;
      await act(async () => panelButton("Retry Queue")!.click());
      assert.equal(panelButton("Retry Queue"), null);
      assert.ok(panelButton("Retry Live Updates"));
      await act(async () => warnings.trigger.click());
      assert.equal(button("Cancel queued turn 1"), cancelFirst);
      assert.equal(button("Queue Cancellation Details"), cancelDetails);
      assert.deepEqual(cancellations, [first.id]);

      await act(async () => button("Move queued turn 1 down")!.click());
      const grouped = button("Queue Operation Details");
      assert.ok(grouped);
      assert.equal(
        grouped
          .closest("[data-queue-receipt-id]")
          ?.getAttribute("data-queue-receipt-id"),
        first.id,
      );
      await act(async () => grouped.click());
      const diagnostics = pane.ownerDocument.querySelector(
        '[role="dialog"][aria-label="Queue Operation Details"]',
      )!;
      assert.match(
        diagnostics.textContent!,
        /Check the refreshed order before trying again\./,
      );
      assert.ok(diagnostics.textContent!.includes(moveDiagnostic));
      assert.ok(diagnostics.textContent!.includes(cancelDiagnostic));
      await act(async () =>
        diagnostics.dispatchEvent(
          new view.dom.window.KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
          }),
        ),
      );
      await act(async () => button("Cancel queued turn 2")!.click());
      assert.equal(button("Queue Operation Details"), grouped);

      await act(async () => cancelFirst.click());
      assert.equal(cancelFirst.disabled, true);
      assert.equal(cancelFirst.getAttribute("aria-busy"), "true");
      assert.equal(button("Queue Operation Details"), grouped);
      await act(async () => retry.resolve());
      assert.equal(button("Queue Cancellation Details"), null);
      assert.equal(button("Cancel queued turn 1"), null);
      assert.equal(button("Queue Operation Details"), null);
      assert.deepEqual(cancellations, [first.id, second.id, first.id]);

      liveReadable = true;
      f.rows.set(input.id, input);
      const detached = await openWarnings(view.container);
      assert.ok(
        detached.panel.querySelector('button[aria-label="Queue Move Details"]'),
      );
      await act(async () => {
        detached.panel
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Retry Live Updates"]',
          )!
          .click();
        f.notifyQueueChanged(id);
      });
      const steer = pane.querySelector<HTMLButtonElement>(
        'button[title="Send this message to the current turn"]',
      );
      assert.ok(steer);
      await act(async () => steer.click());
      assert.equal(steer.isConnected, false);
      assert.equal(button("Current-Turn Input Details"), null);
      const shown = await openWarnings(view.container);
      assert.ok(
        shown.panel.querySelector('button[aria-label="Queue Move Details"]'),
      );
      assert.equal(
        shown.panel.querySelector('button[aria-label="Retry Queue"]'),
        null,
      );
      const inputDetails = shown.panel.querySelector<HTMLButtonElement>(
        'button[aria-label="Current-Turn Input Details"]',
      )!;
      assert.ok(inputDetails);
      assert.equal(
        inputDetails.previousElementSibling?.textContent,
        "Current-Turn Input",
      );
      assert.doesNotMatch(shown.panel.textContent!, /runtime persistence/);
      await act(async () => inputDetails.click());
      assert.equal(
        shown.panel.querySelector(".conversation-warning-diagnostic")
          ?.textContent,
        inputDiagnostic,
      );
      assert.deepEqual(f.unexpected, []);
    } finally {
      await view.close();
    }
  },
);

/** 一覧に載らなかった送信の取消が確定したら、別受付の照会に失敗しても待機行と診断を解消する。 */
async function checkConfirmedCancelAfterReadFailure(
  mode: "lookup" | "explicit" | "uncertain" | "failure-first",
) {
  const explicit = mode === "explicit";
  const failureFirst = mode === "failure-first";
  const uncertain = mode === "uncertain" || failureFirst;
  const api = loadBenchmarkWindowApi();
  const { main, rows, notifyQueueChanged } =
    await installFailedTurnRetryFixture(api);
  main.runState = "idle";
  api.getLatestSessionTurn = async () => null;
  api.getLiveSessionRun = async () => null;
  const readCatalog = api.getModelCatalog;
  api.getModelCatalog = async (request) => {
    const catalog = await readCatalog(request);
    return catalog && { ...catalog, workspacePath: request?.workspacePath };
  };
  let saved: SessionTurnQueueReceipt | undefined;
  let read: "initial" | "failing" | "recovered" = "initial";
  const cancellations: string[] = [];
  const lookups: string[] = [];
  let enqueues = 0;
  const firstText = "An earlier locally accepted draft";
  let firstAccepted = !failureFirst;
  let other: SessionTurnQueueReceipt = {
    ...rows.get(`${main.id}:A`)!,
    id: "other-queued",
    requestId: "other-request",
    state: "queued",
    queuePosition: 2,
    turnId: null,
    userMessageSeq: null,
    reason: null,
  };
  api.listSessionTurnQueue = async () => {
    if (read !== "failing") return firstAccepted ? [other] : [];
    if (explicit) throw new Error("Fixture: queue list was unavailable");
    return [];
  };
  api.enqueueSessionTurn = async (id, request) => {
    enqueues++;
    assert.equal(id, main.id);
    const requestId = request.clientRequestId!;
    const example = rows.get(`${id}:A`)!;
    const captured = {
      ...example.captured,
      request: { ...request, clientRequestId: requestId },
    };
    if (failureFirst && request.userMessage === firstText) {
      firstAccepted = true;
      return (other = {
        ...other,
        requestId,
        captured,
        accepted: captured,
        dispatched: undefined,
      });
    }
    assert.equal(request.userMessage, "Immediately cancel this draft");
    saved = {
      ...example,
      id: "locally-accepted",
      requestId,
      state: uncertain ? "canceled" : "queued",
      captured,
      accepted: captured,
      dispatched: undefined,
      turnId: null,
      userMessageSeq: null,
      reason: null,
    };
    if (uncertain)
      throw new Error("Fixture: initial acceptance response was lost");
    return saved;
  };
  api.getSessionTurnQueueReceipt = async (id, requestId) => {
    assert.equal(id, main.id);
    if (read === "initial") return null;
    lookups.push(requestId);
    if (requestId === other.requestId)
      throw new Error("Fixture: separate queue receipt was unavailable");
    return saved?.requestId === requestId ? saved : null;
  };
  api.cancelQueuedSessionTurn = async (id, receiptId) => {
    assert.ok(saved);
    assert.equal(id, main.id);
    assert.ok(receiptId === saved.id || receiptId === other.id);
    cancellations.push(receiptId);
    if (receiptId === saved.id) {
      if (!explicit || read === "failing")
        saved = { ...saved, state: "canceled" };
      if (explicit && read === "failing") return saved;
    }
    throw new Error("Fixture: cancellation response was lost");
  };
  const view = await createFailureView(api);
  const { container, dom } = view;
  try {
    await view.mount();
    const draft =
      container.querySelector<HTMLTextAreaElement>(".composer textarea")!;
    /** 先に受け付けた下書きと応答不明の下書きを、同じ入力欄から送る。 */
    const fill = (text: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(
          dom.window.HTMLTextAreaElement.prototype,
          "value",
        )!.set!.call(draft, text);
        draft.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      });
    const send = container.querySelector<HTMLButtonElement>(
      ".composer .session-send-button",
    )!;
    if (failureFirst) {
      await fill(firstText);
      assert.equal(send.disabled, false, send.title);
      await act(async () => send.click());
      assert.ok(firstAccepted);
    }
    await fill("Immediately cancel this draft");
    assert.equal(send.disabled, false, send.title);
    await act(async () => send.click());
    /** ローカル受付が解決できるまで、後続送信の導線は確認操作に置き換わる。 */
    const checkReceipt = () =>
      Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Check Receipt",
      );
    if (uncertain) assert.ok(checkReceipt());
    /** 取消の実行と診断の確認を、対象の待機行に限定する。 */
    const row = (id: string) =>
      container.querySelector(`[data-queue-receipt-id="${id}"]`)!;
    const details = 'button[aria-label="Queue Cancellation Details"]';
    for (const id of failureFirst
      ? []
      : uncertain
        ? [other.id]
        : [saved!.id, other.id]) {
      await act(async () =>
        row(id)
          .querySelector<HTMLButtonElement>(
            'button[aria-label^="Cancel queued turn"]',
          )!
          .click(),
      );
      assert.ok(row(id).querySelector(details));
    }
    read = "failing";
    await act(async () => {
      if (explicit)
        row(saved!.id)
          .querySelector<HTMLButtonElement>(
            'button[aria-label^="Cancel queued turn"]',
          )!
          .click();
      else notifyQueueChanged(main.id);
    });
    const expectedLookups = explicit
      ? []
      : failureFirst
        ? [other.requestId, saved!.requestId]
        : [saved!.requestId, other.requestId];
    assert.deepEqual(lookups, expectedLookups);
    assert.ok(!row(saved!.id));
    assert.ok(row(other.id));
    if (!failureFirst) assert.ok(row(other.id).querySelector(details));
    if (uncertain) {
      assert.ok(
        !checkReceipt(),
        "confirmed cancellation releases the next send despite the separate read failure",
      );
      assert.doesNotMatch(
        container.querySelector("#session-main-chat-pane")?.textContent ?? "",
        /Immediately cancel this draft/,
      );
    }
    const { panel } = await openWarnings(container);
    const retry = panel.querySelector<HTMLButtonElement>(
      'button[aria-label="Retry Queue"]',
    )!;
    assert.ok(retry);
    await act(async () =>
      panel
        .querySelector<HTMLButtonElement>('button[aria-label="Queue Error"]')!
        .click(),
    );
    assert.match(
      panel.querySelector(".conversation-warning-diagnostic")?.textContent ??
        "",
      explicit
        ? /queue list was unavailable/
        : /separate queue receipt was unavailable/,
    );
    assert.ok(!row(saved!.id));
    assert.match(container.textContent ?? "", /B: Active instruction/);
    await act(async () => {
      read = "recovered";
      retry.click();
    });
    assert.ok(!row(saved!.id));
    assert.ok(row(other.id));
    if (!failureFirst) assert.ok(row(other.id).querySelector(details));
    assert.ok(!retry.isConnected);
    if (uncertain) assert.ok(!checkReceipt());
    assert.equal(enqueues, failureFirst ? 2 : 1);
    assert.deepEqual(lookups, expectedLookups);
    assert.deepEqual(
      cancellations,
      explicit
        ? [saved!.id, other.id, saved!.id]
        : failureFirst
          ? []
          : uncertain
            ? [other.id]
            : [saved!.id, other.id],
    );
  } finally {
    await view.close();
  }
}

/** 取消は既存の正本照会でも操作応答でも、他の取得失敗と独立して反映する。 */
test("confirmed cancel clears a locally accepted send diagnosis despite a later receipt read failure", () =>
  checkConfirmedCancelAfterReadFailure("lookup"));
/** IPC の取消確定を受けた行は、一覧を取得できなくても復活させない。 */
test("explicit cancel clears a locally accepted send despite a failed list refresh", () =>
  checkConfirmedCancelAfterReadFailure("explicit"));
/** 受付応答がなくても正本の取消だけは独立して反映し、後続送信を解放する。 */
test("confirmed cancel releases an unacknowledged submission despite a later receipt read failure", () =>
  checkConfirmedCancelAfterReadFailure("uncertain"));
/** 先の個別照会に失敗した場合でも、後続の取消確定は送信を解放する。 */
test("an earlier receipt read failure does not hide the later confirmed cancel", () =>
  checkConfirmedCancelAfterReadFailure("failure-first"));

/** 別の Auxiliary の表示中に届いた操作診断は、同じ会話・世代へ戻ったときだけ表示する。 */
test("a detached input diagnostic returns with its Auxiliary, not a different session or incarnation", async () => {
  const api = loadBenchmarkWindowApi(["--benchmark-auxiliary-count=2"]);
  const readPage = api.getConversationPage;
  const readAuxiliary = api.getAuxiliarySession;
  const { aux, rows } = await installFailedTurnRetryFixture(api);
  const readFixturePage = api.getConversationPage;
  const readLive = api.getLiveSessionRun;
  const other = (await readAuxiliary("benchmark-aux-2"))!;
  other.messages = [{ role: "user", text: "Second Auxiliary conversation" }];
  const replacement = {
    ...aux,
    createdAt: "2030-01-01T00:00:00.000Z",
    runState: "idle" as const,
    messages: [{ role: "user" as const, text: "New Auxiliary incarnation" }],
  };
  let replace = false;
  api.getAuxiliarySession = (id) =>
    id === aux.id && replace ? Promise.resolve(replacement) : readAuxiliary(id);
  api.getConversationPage = (id, request) =>
    id === other.id ? readPage(id, request) : readFixturePage(id, request);
  api.getLiveSessionRun = async (id) => {
    if (id === aux.id && replace) return null;
    const run = await readLive(id);
    return run && { ...run, inputAvailable: true };
  };
  const liveListeners = new Set<
    Parameters<typeof api.subscribeLiveSessionRun>[0]
  >();
  api.subscribeLiveSessionRun = (listener) => {
    liveListeners.add(listener);
    return () => {
      liveListeners.delete(listener);
    };
  };
  const original = rows.get(`${aux.id}:A`)!;
  let input: SessionTurnQueueReceipt = {
    ...original,
    id: "auxiliary-input",
    requestId: "auxiliary-input",
    state: "queued",
    turnId: null,
    userMessageSeq: null,
  };
  let otherReads = 0;
  api.listSessionTurnQueue = async (id) => {
    if (id === other.id) otherReads++;
    return id === aux.id && input.state === "queued" ? [input] : [];
  };
  api.getSessionTurnQueueReceipt = async (id, requestId) =>
    id === aux.id && requestId === input.requestId ? input : null;
  const diagnostic =
    "Auxiliary queued input runtime recovery could not be confirmed.";
  const inputReply = Promise.withResolvers<void>();
  api.sendQueuedSessionInput = async (id, receiptId, turnId) => {
    assert.deepEqual([id, receiptId, turnId], [aux.id, input.id, "70"]);
    await inputReply.promise;
    input = { ...input, state: "completed", turnId, inputTurnId: turnId };
    throw new Error(diagnostic);
  };
  const view = await createFailureView(api);
  const { container } = view;
  view.dom.window.localStorage.setItem(
    "withmate:auxiliary-workspace:benchmark-main",
    JSON.stringify({ selectedId: aux.id, widthRatio: 0.5 }),
  );
  const warningSelector =
    'button[aria-label="Auxiliary Conversation Warnings"]';
  /** Main の切替を避け、表示中の Auxiliary の操作を選ぶ。 */
  const switcher = () =>
    container.querySelector('[aria-label="Auxiliary conversation"]')!;
  /** 切替先のセッション詳細が画面に反映されるまで、操作と React の更新をまとめる。 */
  const nextAuxiliary = () =>
    act(async () =>
      switcher()
        .querySelector<HTMLButtonElement>('button[aria-label="Next"]')!
        .click(),
    );
  try {
    await view.mount();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '.concurrent-chat-target-dock button[title="Auxiliary"]',
        )!
        .click(),
    );
    const pane = container.querySelector("#session-auxiliary-chat-pane")!;
    await nextAuxiliary();
    assert.match(pane.textContent!, /Second Auxiliary conversation/);
    await nextAuxiliary();
    const row = '[data-queue-receipt-id="auxiliary-input"]';
    const steer = pane.querySelector<HTMLButtonElement>(
      `${row} button[title="Send this message to the current turn"]`,
    )!;
    await act(async () => steer.click());
    assert.equal(steer.getAttribute("aria-busy"), "true");
    await nextAuxiliary();
    assert.match(pane.textContent!, /Second Auxiliary conversation/);
    const readsBeforeReply = otherReads;
    await act(async () => inputReply.resolve());
    assert.ok(!container.querySelector(warningSelector));
    assert.equal(otherReads, readsBeforeReply);
    await nextAuxiliary();
    assert.ok(!pane.querySelector(row));
    const { panel } = await openWarnings(container, "Auxiliary");
    assert.equal(panel.querySelector('button[aria-label^="Retry"]'), null);
    await act(async () =>
      panel
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Current-Turn Input Details"]',
        )!
        .click(),
    );
    assert.equal(
      panel.querySelector(".conversation-warning-diagnostic")?.textContent,
      diagnostic,
    );
    await act(async () => {
      replace = true;
      liveListeners.forEach((listener) => listener(aux.id, null));
    });
    assert.match(pane.textContent!, /New Auxiliary incarnation/);
    assert.ok(!container.querySelector(warningSelector));
  } finally {
    await view.close();
  }
});

for (const canceled of [false, true]) {
  /** 未取得の Auxiliary を挟んで列が作り直されても、操作結果だけで表示が更新される。 */
  test(`a remounted Auxiliary ${canceled ? "clears" : "shows"} the original queue action diagnostic without a refresh`, async () => {
    const api = loadBenchmarkWindowApi(["--benchmark-auxiliary-count=2"]);
    const { aux, rows, notifyQueueChanged } =
      await installFailedTurnRetryFixture(api);
    const readAuxiliary = api.getAuxiliarySession;
    const otherId = "benchmark-aux-2";
    const detailReply = Promise.withResolvers<void>();
    let otherDetails = 0;
    api.getAuxiliarySession = async (id) => {
      if (id === otherId) {
        otherDetails++;
        await detailReply.promise;
      }
      return readAuxiliary(id);
    };
    const queued: SessionTurnQueueReceipt = {
      ...rows.get(`${aux.id}:A`)!,
      id: "auxiliary-cancel",
      state: "queued",
      turnId: null,
      userMessageSeq: null,
    };
    const reads: string[] = [];
    const cancellations: string[] = [];
    const diagnostic = "Fixture: queued cancellation could not be confirmed";
    const reply = Promise.withResolvers<SessionTurnQueueReceipt>();
    const staleRead = Promise.withResolvers<SessionTurnQueueReceipt[]>();
    let readingBeforeCancel = false;
    api.listSessionTurnQueue = async (id) => {
      reads.push(id);
      if (id === aux.id && readingBeforeCancel) return staleRead.promise;
      return id === aux.id ? [queued] : [];
    };
    api.cancelQueuedSessionTurn = async (id, receiptId) => {
      assert.equal(id, aux.id);
      cancellations.push(receiptId);
      if (canceled && cancellations.length === 1)
        throw new Error("Fixture: previous cancellation reply was lost");
      return reply.promise;
    };
    const view = await createFailureView(api);
    const { container } = view;
    view.dom.window.localStorage.setItem(
      "withmate:auxiliary-workspace:benchmark-main",
      JSON.stringify({ selectedId: aux.id, widthRatio: 0.5 }),
    );
    try {
      await view.mount();
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>(
            '.concurrent-chat-target-dock button[title="Auxiliary"]',
          )!
          .click(),
      );
      const pane = container.querySelector("#session-auxiliary-chat-pane")!;
      const selector = `[data-queue-receipt-id="${queued.id}"]`;
      const details = 'button[aria-label="Queue Cancellation Details"]';
      /** 取消を開始した列と、戻ってきた列で同じ受付の行を取り直す。 */
      const cancel = () =>
        pane.querySelector<HTMLButtonElement>(
          `${selector} button[aria-label^="Cancel queued turn"]`,
        )!;
      /** 詳細取得中でも選択を戻せる実際の会話切替を使う。 */
      const next = () =>
        act(async () =>
          container
            .querySelector<HTMLButtonElement>(
              '[aria-label="Auxiliary conversation"] button[aria-label="Next"]',
            )!
            .click(),
        );
      const firstRow = pane.querySelector(selector)!;
      if (canceled) {
        await act(async () => cancel().click());
        assert.ok(firstRow.querySelector(details));
      }
      const firstCancel = cancel();
      await act(async () => firstCancel.click());
      assert.equal(firstCancel.getAttribute("aria-busy"), "true");
      assert.equal(otherDetails, 0);
      await next();
      assert.equal(otherDetails, 1);
      assert.equal(firstRow.isConnected, false);
      assert.ok(!pane.querySelector(".session-message-list"));
      const priorReads = reads.length;
      await next();
      const restoredRow = pane.querySelector(selector)!;
      assert.ok(restoredRow);
      assert.ok(restoredRow !== firstRow);
      assert.ok(reads.slice(priorReads).includes(aux.id));
      assert.equal(Boolean(restoredRow.querySelector(details)), canceled);

      if (canceled) {
        await act(async () => {
          readingBeforeCancel = true;
          notifyQueueChanged(aux.id);
        });
        assert.ok(pane.querySelector(selector));
      }
      const settledReads = [...reads];
      await act(async () => {
        if (canceled) reply.resolve({ ...queued, state: "canceled" });
        else reply.reject(new Error(diagnostic));
      });
      assert.deepEqual(reads, settledReads);
      if (canceled) {
        assert.ok(
          !pane.querySelector(selector),
          "Cancel response removes the restored row",
        );
        await act(async () => staleRead.resolve([queued]));
        assert.ok(
          !pane.querySelector(selector),
          "Earlier list cannot restore the canceled row",
        );
      }
      const diagnosticButton = pane.querySelector<HTMLButtonElement>(
        `${selector} ${details}`,
      );
      assert.equal(Boolean(diagnosticButton), !canceled);
      if (diagnosticButton) {
        await act(async () => diagnosticButton.click());
        assert.equal(
          container.ownerDocument.querySelector(
            '[role="dialog"][aria-label="Queue Cancellation Details"] p',
          )?.textContent,
          diagnostic,
        );
      }
      assert.deepEqual(
        cancellations,
        canceled ? [queued.id, queued.id] : [queued.id],
      );
    } finally {
      staleRead.resolve([]);
      await view.close();
      detailReply.resolve();
    }
  });
}

// @test-value v2
// kind = "contract"
// claim = "Main/Auxの最新と過去の確定失敗はそれぞれの入力からだけ再送し、Dockで前回本文を誤再送・草稿へ転記しない。各操作は指定された元受付を送り、現在の草稿を消費しない。最新実行記録の取得失敗は再送せず再取得できる"
// oracle = { type = "contract", ref = "https://app.notion.com/p/4339d4b6f26280be90edcb2d2f26890f; src/chat/conversation/failed-turn-retry.tsx" }
// fault = "最新だけをDockへ移す、Dockから旧本文を操作できるままにする、別の失敗を再送する、草稿を消す、または最新記録の取得エラーと再取得を隠す"
// observable = "実SessionWindowAppの失敗カードごとのResend、Dockの再取得エラーとRetry（再送なし）、Dockの旧Resend/Edit・告知の不在、受付に渡すMain/Aux・元Turn・元receipt、入力欄の値"
// observation_boundary = "consumer"
// scope = "最新も以前も確定失敗のMain/Aux。読み取り・受付IPCをfixtureに差し替える"
// lifecycle = "permanent"
// impact = "通常の新規入力と再試行の境界を誤り、意図しない開始入力を再送する"
// distinction = "実行中の旧失敗を検証する試験は、最新失敗時だけDockへ操作が移る欠陥を再現しない"
// @end-test-value
/** 確定失敗の新旧カードから指定した受付だけを再送し、最新記録の再取得や現在の草稿と混同しないことを Main と Auxiliary で確かめる。 */
test(
  "latest and older failures use only the exact response Resend in Main and Auxiliary",
  { timeout: 15_000 },
  async () => {
    const api = loadBenchmarkWindowApi();
    const f = await installFailedTurnRetryFixture(api);
    for (const session of [f.main, f.aux]) {
      session.runState = "error";
      const earlier = f.rows.get(`${session.id}:A`)!;
      const captured = {
        ...earlier.captured,
        request: {
          ...earlier.captured.request,
          clientRequestId: `${session.id}:B`,
          userMessage: "B: Active instruction",
        },
      };
      f.rows.set(`${session.id}:B`, {
        ...earlier,
        id: `${session.id}:B`,
        requestId: `${session.id}:B`,
        captured,
        accepted: captured,
        dispatched: captured,
        sequence: 2,
        queuePosition: 2,
        turnId: "70",
        userMessageSeq: 4,
      });
      session.messages.push({
        role: "assistant",
        text: "B: Latest failed response",
        runFailure: "Fixture failure",
        historyIndex: 5,
      });
    }
    api.getLiveSessionRun = async () => null;
    const getLatest = api.getLatestSessionTurn;
    let latestUnavailable = true;
    let mainLatestReads = 0;
    api.getLatestSessionTurn = async (id) => {
      if (id === f.main.id) {
        mainLatestReads++;
        if (latestUnavailable)
          throw new Error("Latest execution read unavailable");
      }
      const turn = await getLatest(id);
      return (
        turn && {
          ...turn,
          phase: "failed",
          assistantMessageSeq: 5,
          errorMessage: "Fixture failure",
        }
      );
    };
    const readExecution = api.readSessionExecution;
    api.readSessionExecution = async (owner, operation, request) => {
      if (operation !== "read_turn_input_display")
        return readExecution(owner, operation, request);
      const ref = request as {
        target: { sessionId: string; incarnationId: string };
        messageSeq?: number;
        turnId?: string;
      };
      if (ref.messageSeq !== 5 && ref.turnId !== "70")
        return readExecution(owner, operation, request);
      return executionWindowResultSchemas.read_turn_input_display.parse({
        ok: true,
        origin: {
          kind: "gui",
          operation: "send",
          targetSessionId: ref.target.sessionId,
          targetIncarnationId: ref.target.incarnationId,
        },
        receiptId: `${ref.target.sessionId}:B`,
        receiptState: "failed",
        turnId: "70",
        turnState: "failed",
        isFixedStart: true,
        senderTheme: null,
        retryInputUnchanged: null,
      }) as never;
    };
    const view = await createFailureView(api);
    const { dom, container } = view;
    /** 対象を切り替えた後も、その時点の Composer の入力欄を取り直す。 */
    const composer = () =>
      container.querySelector<HTMLTextAreaElement>(".composer textarea")!;
    /** 対象ボタンが存在することを確かめ、クリックによる画面更新が反映されるまで待つ。 */
    const click = async (button: HTMLButtonElement | null) => {
      assert.ok(button);
      await act(async () => button.click());
    };
    try {
      await view.mount();
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          dom.window.HTMLTextAreaElement.prototype,
          "value",
        )!.set!.call(composer(), "Keep Main draft");
        composer().dispatchEvent(
          new dom.window.Event("input", { bubbles: true }),
        );
      });
      const readRetry = container.querySelector<HTMLButtonElement>(
        ".session-recovery-actions .load-error button",
      );
      assert.ok(
        readRetry,
        "the read error has its own Retry, even after a failed turn",
      );
      assert.equal(readRetry.textContent, "Retry");
      assert.match(
        container.querySelector(".session-recovery-actions")?.textContent ?? "",
        /Latest execution read unavailable/,
      );
      const latestReadsBeforeRetry = mainLatestReads;
      latestUnavailable = false;
      await click(readRetry);
      assert.ok(mainLatestReads > latestReadsBeforeRetry);
      assert.doesNotMatch(
        container.textContent ?? "",
        /Latest execution read unavailable/,
      );
      assert.equal(
        f.requests.length,
        0,
        "retrying the read must not resend a turn",
      );
      for (const [label, session, draft] of [
        ["Main", f.main, "Keep Main draft"],
        ["Auxiliary", f.aux, "Keep Auxiliary draft"],
      ] as const) {
        if (label === "Auxiliary") {
          await click(
            container.querySelector(
              'button.concurrent-chat-splitter[aria-label="Open Auxiliary"]',
            ),
          );
          await click(
            container.querySelector(
              '.concurrent-chat-target-dock button[title="Auxiliary"]',
            ),
          );
        }
        const pane = container.querySelector(
          `#session-${label.toLowerCase()}-chat-pane`,
        )!;
        const retry = `button[aria-label="${label}: Resend Failed Turn"]`;
        assert.equal(pane.querySelectorAll(retry).length, 2);
        assert.equal(
          container.querySelectorAll(retry).length,
          2,
          "there is no second Resend outside the failure cards",
        );
        assert.equal(
          container.querySelector(
            '.session-recovery-actions button[aria-label$="Previous Request"]',
          ),
          null,
        );
        assert.doesNotMatch(
          container.textContent ?? "",
          /(?:Resend and )?Edit (?:is|are) available for the previous request/,
        );
        assert.equal(composer().value, draft);
        /** ペイン内の応答本文から失敗カードを特定し、そのカードにある再送操作だけを選べるようにする。 */
        const failedCard = (text: string) =>
          [...pane.querySelectorAll("article")].find(
            (card) =>
              card.querySelector("[data-message-body]")?.textContent === text,
          );
        const prior: number = f.requests.length;
        for (const [text, receiptId, turnId] of [
          ["B: Latest failed response", "B", "70"],
          ["A: Partial response", "A", "42"],
        ] as const) {
          await click(failedCard(text)?.querySelector(retry) ?? null);
          assert.deepEqual(
            f.requests.at(-1)?.request.target,
            f.targets[session.id],
          );
          assert.equal(
            f.requests.at(-1)?.request.receiptId,
            `${session.id}:${receiptId}`,
          );
          assert.equal(f.requests.at(-1)?.request.turnId, turnId);
          assert.equal(composer().value, draft);
        }
        assert.equal(f.requests.length, prior + 2);
      }
      assert.deepEqual(f.unexpected, []);
    } finally {
      await view.close();
    }
  },
);

// @test-value v2
// kind = "contract"
// claim = "開始前の旧 interrupted 受付は元本文に続けて共通 Failed と理由を一度だけ表示し、再送・後続解放は出さない。キュー読取エラーと Retry Queue は独立する"
// oracle = { type = "contract", ref = "src/chat/conversation-message-column.tsx" }
// fault = "元入力や理由が消えるか重複する、未受付入力に再送や後続解放が出る、または読取エラーから独立して回復できない"
// observable = "実 Session Window の履歴内の本文と隣接する Failed、操作の不在、IPC の再読取とエラー消失"
// observation_boundary = "consumer"
// scope = "Main の captured のみの旧受付。キュー一覧 IPC だけに読取障害を注入する"
// lifecycle = "permanent"
// impact = "取得障害があっても元本文と失敗理由を見失わず、再取得を送信と取り違えない"
// distinction = "購読や投影の単体試験では、実画面の履歴表示を保ったまま独立した再読取を操作できることは確認しない"
// @end-test-value
/** 受付確定前に中断した旧形式の入力は、キューの読取障害と再読取を挟んでも元の失敗応答を保つ。 */
test(
  "a captured-only interrupted input remains in history through Retry Queue",
  { timeout: 15_000 },
  async () => {
    const api = loadBenchmarkWindowApi();
    const f = await installFailedTurnRetryFixture(api);
    const { id } = f.main;
    f.main.runState = "idle";
    f.main.messages = [];
    api.getLiveSessionRun = async () => null;
    api.getLatestSessionTurn = async () => null;
    const requestId = `${id}:A`;
    const { captured, incarnationId, createdAt, updatedAt } =
      f.rows.get(requestId)!;
    const prompt = "Legacy input interrupted before start";
    const reason = "Execution outcome is unknown.";
    f.rows.set(requestId, {
      id: requestId,
      requestId,
      sessionId: id,
      incarnationId,
      sequence: 1,
      queuePosition: 1,
      state: "interrupted",
      captured: {
        ...captured,
        request: {
          ...captured.request,
          userMessage: prompt,
          replyTo: undefined,
        },
      },
      turnId: null,
      userMessageSeq: null,
      reason,
      releasedAt: null,
      createdAt,
      updatedAt,
    });
    const listQueue = api.listSessionTurnQueue;
    let queueUnavailable = false;
    let mainQueueReads = 0;
    api.listSessionTurnQueue = async (sessionId) => {
      if (sessionId === id) {
        mainQueueReads++;
        if (queueUnavailable) throw new Error("Queue read unavailable");
      }
      return listQueue(sessionId);
    };
    const view = await createFailureView(api);
    try {
      await view.mount();
      const pane = view.container.querySelector("#session-main-chat-pane");
      assert.ok(pane);
      /** 本文と理由が一度だけ対になり、受理済みの入力として操作できないことを各段階で確かめる。 */
      const assertLegacyFailure = () => {
        const prompts = [
          ...pane.querySelectorAll("article.user .rich-text"),
        ].filter((body) => body.textContent === prompt);
        assert.equal(prompts.length, 1);
        const promptRow = prompts[0].closest(".session-message-virtual-row");
        assert.ok(
          promptRow,
          "the input belongs to history, not the queue footer",
        );
        const failures = pane.querySelectorAll(".session-run-failure");
        assert.equal(failures.length, 1);
        assert.ok(
          promptRow.nextElementSibling?.querySelector(
            "article.assistant [role=alert]",
          ) === failures[0],
          "the failure must immediately follow its original input",
        );
        assert.equal(
          failures[0].querySelector("strong")?.textContent,
          "Failed",
        );
        assert.equal(failures[0].querySelector("p")?.textContent, reason);
        assert.ok(
          !pane.querySelector(
            'button[aria-label$="Resend Failed Turn"], button[aria-label="Edit and Resend"]',
          ),
          "an unaccepted input must not offer resend or edit",
        );
        assert.doesNotMatch(
          pane.textContent ?? "",
          /Release Later Turns|Later turns are held/,
        );
      };
      /** 再送や最新 Turn の再読取ではなく、キュー一覧の再読取に結び付いた操作を取る。 */
      const queueRetry = () =>
        pane.ownerDocument.querySelector<HTMLButtonElement>(
          'button[aria-label="Retry Queue"]',
        );
      assertLegacyFailure();
      assert.equal(queueRetry(), null);

      queueUnavailable = true;
      await act(async () => f.notifyQueueChanged(id));
      assertLegacyFailure();
      const warnings = await openWarnings(view.container);
      const retry = queueRetry();
      assert.ok(retry);
      await act(async () => {
        warnings.panel
          .querySelector<HTMLButtonElement>('button[aria-label="Queue Error"]')!
          .click();
      });
      assert.match(
        pane.ownerDocument.querySelector(".conversation-warning-diagnostic")
          ?.textContent ?? "",
        /Queue read unavailable/,
      );

      queueUnavailable = false;
      const priorReads = mainQueueReads;
      await act(async () => retry.click());
      assert.ok(mainQueueReads > priorReads);
      assert.equal(queueRetry(), null);
      assert.doesNotMatch(pane.textContent ?? "", /Queue read unavailable/);
      assertLegacyFailure();
      assert.deepEqual(f.requests, []);
      assert.deepEqual(f.unexpected, []);
    } finally {
      await view.close();
    }
  },
);
