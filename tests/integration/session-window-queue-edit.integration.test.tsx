import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import type { SessionTurnQueueReceipt } from "../../src-shared/session/session-turn-queue.js";
import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import { getSessionIncarnationId } from "../../src-shared/session/session-state.js";
import type {
  Message,
  Session,
} from "../../src-shared/session/session-state.js";
import type { ConversationThread } from "../../src-shared/session/conversation-threads.js";
import {
  createSessionWindowDom,
  loadBenchmarkWindowApi,
  loadSessionWindowApp,
} from "../support/session-window-fixture.js";

/** 通常の予約と失敗再送の予約を用意し、必要に応じて Main の相手枠を追加して実画面を開く。 */
async function mount(
  withPeers = false,
  configureQueue?: (
    api: WithMateWindowApi,
    first: SessionTurnQueueReceipt,
    peers: ConversationThread[],
    main: Session,
  ) => void,
) {
  const { dom, closeDom } = createSessionWindowDom("http");
  Object.defineProperty(dom.window.HTMLElement.prototype, "scrollIntoView", {
    /** スクロール位置を検査しないため、履歴行へのスクロール要求をそのまま受け流す。 */ value() {},
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, "scrollTo", {
    /** JSDOM にない座標指定のスクロールを受け付ける。予約編集では位置の更新を観測しない。 */ value() {},
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, "clientHeight", {
    configurable: true,
    /** 履歴リストだけに固定の高さを与え、予約カードを画面に描画させる。 */ get(
      this: HTMLElement,
    ) {
      return this.classList.contains("session-message-list") ? 720 : 0;
    },
  });
  dom.window.alert = (message) => {
    throw new Error(String(message));
  };
  const api = loadBenchmarkWindowApi(["--benchmark-auxiliary-count=1"]);
  const main = (await api.getSession("benchmark-main"))!;
  if (withPeers) main.incarnationId = "benchmark-main-incarnation";
  const auxiliary = (await api.listAuxiliarySessions(main.id))[0];
  const aux = (await api.getAuxiliarySession(auxiliary.id))!;
  const rows = [
    main,
    { ...main, id: aux.id, incarnationId: aux.createdAt },
  ].map((session, index): SessionTurnQueueReceipt => ({
    sessionId: session.id,
    incarnationId: getSessionIncarnationId(session),
    id: `queued-${index}`,
    requestId: `request-${index}`,
    sequence: 10 + index,
    queuePosition: 10 + index,
    state: "queued",
    captured: {
      request: {
        clientRequestId: `request-${index}`,
        userMessage: `Original queued message ${index}`,
        executionOptions: captureSessionExecutionOptions(session),
      },
      attachments: [],
      provider: session.provider,
      workspacePath: session.workspacePath,
    },
    turnId: null,
    userMessageSeq: null,
    reason: null,
    releasedAt: null,
    createdAt: "now",
    updatedAt: "now",
  }));
  let children: ConversationThread[] = ["A", "B"].map((title) => ({
    target: {
      kind: "main",
      sessionId: `peer-${title}`,
      incarnationId: `incarnation-${title}`,
    },
    title,
    messageIndexes: [],
    inboundTurnIds: title === "A" ? ["running-wm"] : [],
    sentMessageIndexes: [],
  }));
  let threadsError = false;
  const threadListeners = new Set<
    Parameters<WithMateWindowApi["subscribeSessionInvalidation"]>[0]
  >();
  if (withPeers) {
    const captured = rows[0].captured;
    captured.origin = {
      kind: "gui",
      operation: "send",
      targetSessionId: main.id,
      targetIncarnationId: rows[0].incarnationId,
    };
    if (children[0].target.kind === "main")
      captured.request.mainConversationFrame = children[0].target;
    api.readSessionExecution = (async (_id: string, operation: string) => {
      if (operation !== "read_conversation_threads")
        return { ok: false, message: "No saved input in this fixture" };
      if (threadsError) throw new Error("Thread read failed");
      return { ok: true, initialMessageIndexes: [], children };
    }) as WithMateWindowApi["readSessionExecution"];
    api.getConversationPage = async (id) => ({
      sessionId: id,
      incarnationId: rows[0].incarnationId,
      messages: [],
      startIndex: 0,
      totalCount: 0,
    });
    api.subscribeSessionInvalidation = (listener) => {
      threadListeners.add(listener);
      return () => {
        threadListeners.delete(listener);
      };
    };
  }
  const retry = rows[1];
  const target = {
    targetSessionId: retry.sessionId,
    targetIncarnationId: retry.incarnationId,
  };
  retry.captured.origin = { kind: "gui", operation: "send", ...target };
  retry.captured.retrySource = {
    receiptId: "failed-receipt",
    turnId: "5",
    changedSinceAcceptance: false,
    origin: {
      kind: "session",
      operation: "send",
      actorSessionId: "sender",
      actorIncarnationId: "sender-incarnation",
      actorKind: "main",
      actorTurnId: "2",
      actorSnapshot: {
        sessionTitle: "Sender Session",
        character: { id: "sender", name: "Fixture Sender", iconPath: "" },
      },
      ...target,
    },
  };
  const ordinaryAux = {
    ...structuredClone(retry),
    id: "aux-ordinary",
    requestId: "aux-ordinary-request",
    sequence: 12,
    queuePosition: 12,
  };
  ordinaryAux.captured.request.clientRequestId = ordinaryAux.requestId;
  delete ordinaryAux.captured.retrySource;
  for (const row of [...rows, ordinaryAux])
    row.accepted = structuredClone(row.captured);
  const queueListeners = new Set<(id: string) => void>();
  api.onSessionTurnQueueChanged = (listener) => {
    queueListeners.add(listener);
    return () => {
      queueListeners.delete(listener);
    };
  };
  const submitted: SessionTurnQueueReceipt[] = [];
  api.listSessionTurnQueue = async (id) =>
    [...rows, ordinaryAux, ...submitted]
      .filter((row) => row.sessionId === id)
      .map((row) => structuredClone(row));
  api.getSessionTurnQueueReceipt = async (id, requestId) =>
    [...rows, ordinaryAux, ...submitted].find(
      (row) => row.sessionId === id && row.requestId === requestId,
    ) ?? null;
  const paused = new Set<string>();
  const updates: Array<{ sessionId: string; id: string; userMessage: string }> =
    [];
  let failUpdate = false;
  let releaseUpdate: (() => void) | undefined;
  api.beginQueuedSessionTurnEdit = async (sessionId, request) => {
    const row = rows.find(
      (item) => item.sessionId === sessionId && item.id === request.id,
    )!;
    assert.equal(request.incarnationId, row.incarnationId);
    paused.add(sessionId);
    return structuredClone(row);
  };
  api.cancelQueuedSessionTurnEdit = async (sessionId, request) => {
    const row = rows.find((item) => item.sessionId === sessionId);
    assert.ok(row);
    assert.deepEqual(request, { id: row.id, incarnationId: row.incarnationId });
    paused.delete(sessionId);
  };
  api.updateQueuedSessionTurn = async (sessionId, request) => {
    updates.push({
      sessionId,
      id: request.id,
      userMessage: request.userMessage,
    });
    await new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    if (failUpdate) throw new Error("Queue storage unavailable");
    const row = rows.find(
      (item) => item.sessionId === sessionId && item.id === request.id,
    )!;
    row.captured.request.userMessage = request.userMessage;
    paused.delete(sessionId);
    queueListeners.forEach((listener) => listener(sessionId));
    return structuredClone(row);
  };
  let sends = 0;
  api.enqueueSessionTurn = async (id, request) => {
    sends++;
    if (!withPeers || id !== main.id)
      throw new Error("Edit must not enqueue a new turn");
    const { incarnationId, clientRequestId, ...turnRequest } = request;
    assert.ok(clientRequestId);
    assert.equal(incarnationId, rows[0].incarnationId);
    const row: SessionTurnQueueReceipt = {
      ...structuredClone(rows[0]),
      id: clientRequestId,
      requestId: clientRequestId,
      sequence: 20,
      queuePosition: 20,
      captured: {
        ...structuredClone(rows[0].captured),
        request: { ...turnRequest, clientRequestId },
      },
    };
    row.accepted = structuredClone(row.captured);
    submitted.push(row);
    queueListeners.forEach((listener) => listener(id));
    return structuredClone(row);
  };
  /** 編集から実行中 turn の配送先へ誤送信した場合、回数を記録して失敗させる。 */
  const unexpectedSteer = async () => {
    sends++;
    throw new Error("Edit must not steer a running turn");
  };
  api.steerSessionTurn = unexpectedSteer;
  api.steerAuxiliarySessionTurn = unexpectedSteer;
  api.sendQueuedSessionInput = unexpectedSteer;
  api.getLiveSessionRun = async (sessionId) => ({
    sessionId,
    threadId: "thread",
    turnId: "running",
    sessionTurnId: withPeers ? "running-wm" : undefined,
    inputAvailable: true,
    assistantText: "Current response",
    steps: [],
    backgroundTasks: [],
    usage: null,
    errorMessage: "",
    approvalRequest: null,
    elicitationRequest: null,
  });
  api.listSessionFileRoots = async () => [];
  configureQueue?.(api, rows[0], children, main);
  Object.defineProperty(dom.window, "withmate", { value: api });
  const { createRoot } = await import("react-dom/client");
  const App = await loadSessionWindowApp();
  const root = createRoot(dom.window.document.getElementById("root")!);
  await act(async () => {
    root.render(<App />);
  });
  await act(async () => {
    dom.window.document
      .querySelector<HTMLButtonElement>("button[aria-label='Open Auxiliary']")!
      .click();
  });
  /** 対象 Session や枠の切替後に、その時点の Composer 入力欄を取得する。 */
  const textarea = () =>
    dom.window.document.querySelector<HTMLTextAreaElement>(
      ".composer textarea",
    )!;
  /** 予約受付の ID でカードを絞り、そのカードの編集ボタンを取得する。 */
  const editButton = (row: SessionTurnQueueReceipt) =>
    dom.window.document.querySelector<HTMLButtonElement>(
      `[data-queue-receipt-id="${row.id}"] button[title="Edit queued message"]`,
    )!;
  /** 予約そのものの取消ではなく、Composer 上の編集取消ボタンを取得する。 */
  const cancel = () =>
    dom.window.document.querySelector<HTMLButtonElement>(
      "button[aria-label='Cancel Edit']",
    )!;
  /** 通常送信と予約編集で共用する主要アクションを、現在の画面から取得する。 */
  const submit = () =>
    dom.window.document.querySelector<HTMLButtonElement>(
      ".composer-send-control > button.session-send-button",
    )!;
  /** ネイティブの setter と input イベントで、React が変更を受け取る入力操作を再現する。 */
  const fill = async (value: string) =>
    act(async () => {
      const field = textarea();
      Object.getOwnPropertyDescriptor(
        dom.window.HTMLTextAreaElement.prototype,
        "value",
      )!.set!.call(field, value);
      field.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  /** ボタンの存在を確認して操作し、React による状態更新を反映する。 */
  const click = async (button: HTMLButtonElement) => {
    assert.ok(button);
    await act(async () => {
      button.click();
    });
  };
  /** Main の会話枠の選択肢から、ラベルが一致する相手枠または ALL に切り替える。 */
  const switchFrame = async (label: string) => {
    const chooser = dom.window.document.querySelector(
      '[aria-label="Main conversation"]',
    );
    assert.ok(chooser);
    await click(
      chooser.querySelector<HTMLButtonElement>(".session-switcher-current")!,
    );
    const options = [
      ...chooser.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ];
    const option = options.find(
      (entry) =>
        entry.querySelector(".session-switcher-option-label")?.textContent ===
        label,
    );
    assert.ok(
      option,
      `Missing frame ${label}: ${options.map((entry) => entry.textContent).join(", ")}`,
    );
    await click(option);
    // 相手を選ぶと、次の描画フレームでスイッチャーへフォーカスが戻る。
    await act(async () => {
      await new Promise<void>((resolve) =>
        dom.window.requestAnimationFrame(() => resolve()),
      );
    });
  };
  return {
    dom,
    rows,
    ordinaryAux,
    paused,
    updates,
    textarea,
    editButton,
    cancel,
    submit,
    fill,
    click,
    submitted,
    switchFrame,
    mainTitle: main.taskTitle,
    /** 正本のキュー更新を、購読している実際の会話列へ届ける。 */
    async refreshQueue() {
      await act(async () => {
        queueListeners.forEach((listener) => listener(main.id));
      });
    },
    /** 保存済みの本文と相手枠を Main の通常購読から取り直す。 */
    async refreshConversation() {
      await act(async () => {
        threadListeners.forEach((listener) =>
          listener({ scope: "ids", sessionIds: [main.id] }),
        );
      });
    },
    /** 会話枠の取得失敗と A の消失確定を切り替え、対象 Session の無効化を配信する。 */
    async invalidateThreads(error: boolean) {
      threadsError = error;
      if (!error) children = children.filter(({ title }) => title !== "A");
      await act(async () => {
        threadListeners.forEach((listener) =>
          listener({ scope: "ids", sessionIds: ["peer-A"] }),
        );
      });
    },
    /** 更新操作が新規送信や Steer に流れていないか比較するため、配送呼び出しの累計を返す。 */
    get sends() {
      return sends;
    },
    /** 保留中の更新を成功または保存エラーで終わらせ、画面が結果を処理するまで待つ。 */
    async resolveUpdate(fail = false) {
      failUpdate = fail;
      await act(async () => {
        releaseUpdate!();
      });
    },
    /** 送信先ドックから Main または Auxiliary へ切り替える。 */
    async switchTarget(index: number) {
      await click(
        dom.window.document.querySelectorAll<HTMLButtonElement>(
          ".concurrent-chat-target-dock button",
        )[index],
      );
    },
    /** 画面を unmount して JSDOM を閉じ、変更したグローバルを元の定義へ戻す。 */
    async close() {
      await act(async () => {
        root.unmount();
      });
      closeDom();
    },
  };
}

/** Aの診断は、別の相手に切り替えたときも予約が本当に消えた後も、元の相手から外へ漏らさない。 */
test("Main queue move diagnostics stay with their peer after switching and after the row is gone", async () => {
  let canceled = false;
  let moves = 0;
  const view = await mount(true, (api, first, [, b]) => {
    assert.ok(b.target.kind === "main");
    const second = {
      ...structuredClone(first),
      id: "peer-b-queued",
      requestId: "peer-b-request",
      queuePosition: first.queuePosition + 1,
      sequence: first.sequence + 1,
    };
    second.captured.request.mainConversationFrame = b.target;
    second.captured.request.userMessage = "B's queued message";
    second.captured.request.clientRequestId = second.requestId;
    second.accepted = structuredClone(second.captured);
    const list = api.listSessionTurnQueue;
    const read = api.getSessionTurnQueueReceipt;
    api.listSessionTurnQueue = async (id) =>
      id === first.sessionId
        ? canceled
          ? [second]
          : [first, second]
        : list(id);
    api.getSessionTurnQueueReceipt = async (id, requestId) =>
      canceled && id === first.sessionId && requestId === first.requestId
        ? { ...first, state: "canceled" }
        : read(id, requestId);
    api.reorderQueuedSessionTurns = async (id, request) => {
      moves++;
      assert.equal(id, first.sessionId);
      assert.deepEqual(request, {
        incarnationId: first.incarnationId,
        expectedQueuedIds: [first.id, second.id],
        queuedIds: [second.id, first.id],
      });
      return { outcome: "conflict", receipts: [first, second] };
    };
  });
  const document = view.dom.window.document;
  const pane = document.querySelector("#session-main-chat-pane")!;
  const first = '[data-queue-receipt-id="queued-0"]';
  const details = 'button[aria-label="Queue Move Details"]';
  /** 行に載らない診断を、実際の右上パネルから確認する。 */
  async function headerHasMoveWarning() {
    const trigger = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Main Conversation Warnings"]',
    );
    if (!trigger) return false;
    if (trigger.getAttribute("aria-expanded") === "false")
      await view.click(trigger);
    const panel = document.querySelector(
      '[role="dialog"][aria-label="Main Conversation Warnings"]',
    );
    assert.ok(panel);
    const hasMove = panel.textContent!.includes(
      "The queue changed before the move was saved.",
    );
    await view.click(trigger);
    return hasMove;
  }
  try {
    await view.switchFrame("A");
    await view.click(
      pane.querySelector<HTMLButtonElement>(
        `${first} button[aria-label="Move queued turn 1 down"]`,
      )!,
    );
    assert.ok(pane.querySelector(`${first} ${details}`));
    for (const frame of ["B", view.mainTitle]) {
      await view.switchFrame(frame);
      assert.ok(!pane.querySelector(first));
      if (frame === "B")
        assert.ok(
          pane.querySelector('[data-queue-receipt-id="peer-b-queued"]'),
        );
      assert.equal(await headerHasMoveWarning(), false, frame);
    }
    for (const frame of ["A", "ALL"]) {
      await view.switchFrame(frame);
      assert.ok(pane.querySelector(`${first} ${details}`), frame);
      assert.equal(await headerHasMoveWarning(), false, frame);
    }

    canceled = true;
    await view.refreshQueue();
    for (const frame of ["ALL", "A", "B", view.mainTitle]) {
      await view.switchFrame(frame);
      assert.ok(!pane.querySelector(first));
      assert.equal(
        await headerHasMoveWarning(),
        frame === "ALL" || frame === "A",
        frame,
      );
    }
    assert.equal(moves, 1);
    assert.equal(view.sends, 0);
  } finally {
    await view.close();
  }
});

for (const [order, source, destination] of [
  ["reply-first", "gui", "B"],
  ["receipt-first", "gui", "B"],
  ["not-sent", "gui", "B"],
  ["reply-first", "session", "B"],
  ["reply-first", "session", "initial"],
  ["receipt-first", "session", "initial"],
  ["remount", "session", "initial"],
  ["interrupted", "gui", "B"],
  ["interrupted-first", "gui", "B"],
  ["interrupted-list-partial", "gui", "B"],
  ["interrupted-lookup-partial", "gui", "B"],
  ["interrupted-list-reload-failure", "gui", "B"],
  ["interrupted-distinct-diagnostics", "gui", "B"],
  ["interrupted-local-remount", "gui", "B"],
  ["interrupted-with-move", "gui", "B"],
  ["interrupted-starting-list", "gui", "B"],
  ["reply-first", "session", "unknown"],
] as const) {
  /** 操作前の相手と実際に入力した相手が違う場合の診断を実 Window で確認する。 */
  test(`Main Steer diagnosis follows the saved turn after the bridge is retired (${order}, ${source}, ${destination})`, async () => {
    const reply = Promise.withResolvers<SessionTurnQueueReceipt>();
    const diagnostic = "Fixture: queued input runtime recovery failed";
    const reloadFailure = order === "interrupted-list-reload-failure";
    const distinctDiagnostics = order === "interrupted-distinct-diagnostics";
    const localRemount = order === "interrupted-local-remount";
    const startingList = order === "interrupted-starting-list";
    const withMove = order === "interrupted-with-move" || startingList;
    const prompt = localRemount
      ? "Locally submitted reservation"
      : "Original queued message 0";
    const moveMessage = "The queue changed before the move was saved.";
    let moves = 0;
    let cancellations = 0;
    let localReceipt: SessionTurnQueueReceipt | undefined;
    const savedReason = distinctDiagnostics
      ? "The input claim recovery could not be confirmed."
      : diagnostic;
    const partial =
      order === "interrupted-list-partial" ||
      order === "interrupted-lookup-partial" ||
      reloadFailure;
    const interrupted = order.startsWith("interrupted");
    let failOtherLookup = partial;
    let failReload = false;
    let failedLists = 0;
    const pendingOtherRead = Promise.withResolvers<SessionTurnQueueReceipt>();
    const listError = "Fixture: list reload after Steer failed";
    let otherLookups = 0;
    const otherId = "queued-other";
    const otherText = "Unverified separate reservation";
    const responseDiagnostic = interrupted
      ? `Error invoking remote method 'withmate:send-queued-session-input': Error: ${diagnostic}`
      : diagnostic;
    const turnId = "running-withmate-turn";
    const inputText = "Saved current-turn input";
    let completed = false;
    let claimedForInput = false;
    let ended = false;
    let saved = false;
    let lookups = 0;
    let saveMessages!: () => void;
    let endLive!: () => void;
    const calls: string[][] = [];
    /** 実際の Main 列と送信受付を使い、正本の通知と操作応答だけを制御する。 */
    const view = await mount(true, (api, queued, [a, b], main) => {
      if (order === "remount" || localRemount) {
        api.subscribeLiveSessionRunStatus = () => () => {};
        const listAuxiliary = api.listAuxiliarySessions;
        const getAuxiliary = api.getAuxiliarySession;
        const childId = "managed-interlude";
        api.listAuxiliarySessions = async (id, caller) => {
          const list = await listAuxiliary(id);
          if (!caller) return list;
          return caller.sessionId === main.id
            ? [{ ...list[0], id: childId, title: "Managed interlude" }]
            : [];
        };
        api.getAuxiliarySession = async (id) => {
          if (id !== childId) return getAuxiliary(id);
          const [manual] = await listAuxiliary(main.id);
          const child = await getAuxiliary(manual.id);
          return (
            child && {
              ...child,
              id,
              title: "Managed interlude",
              messages: [],
              messageCount: 0,
            }
          );
        };
      }
      a.inboundTurnIds = [];
      b.inboundTurnIds = destination === "B" ? [turnId] : [];
      b.messageIndexes = destination === "initial" ? [] : [0];
      if (destination === "initial") {
        const read = api.readSessionExecution;
        api.readSessionExecution = (async (...args: Parameters<typeof read>) =>
          args[1] === "read_conversation_threads"
            ? { ok: true, initialMessageIndexes: [0], children: [a, b] }
            : read(...args)) as typeof read;
      }
      if (source === "session") {
        queued.captured.origin = {
          kind: "session",
          operation: "send",
          actorKind: "main",
          actorSessionId: a.target.sessionId,
          actorIncarnationId: a.target.incarnationId,
          actorTurnId: "released-source-turn",
          targetSessionId: main.id,
          targetIncarnationId: queued.incarnationId,
          deliveryTiming: "after_source_turn",
          actorSnapshot: {
            sessionTitle: a.title,
            character: { id: "peer-a", name: a.title, iconPath: "" },
          },
        };
        delete queued.captured.request.mainConversationFrame;
        queued.accepted = structuredClone(queued.captured);
        queued.sourceTurnPhase = "completed";
        queued.sourceTurnPendingRelease = false;
      }
      const started: Message = {
        role: "user",
        text: "Peer B started this turn",
        historyIndex: 0,
      };
      const input: Message = {
        role: "user",
        text: inputText,
        historyIndex: 1,
        turnInput: {
          turnId,
          nativeTurnId: "running",
          state: "confirmed",
          queueId: queued.id,
          attachments: [],
        },
      };
      main.messages = [started];
      saveMessages = () => {
        main.messages = [started, input];
        main.updatedAt = new Date(
          Date.parse(main.updatedAt) + 1000,
        ).toISOString();
        if (source === "session") a.messageIndexes = [1];
        else b.messageIndexes = [0, 1];
        saved = true;
      };
      const getSession = api.getSession;
      api.getSession = async (id) =>
        id === main.id
          ? { ...main, messages: [...main.messages] }
          : getSession(id);
      api.getConversationPage = async (id, request) => ({
        sessionId: id,
        incarnationId: queued.incarnationId,
        startIndex: 0,
        totalCount: main.messages.length,
        messages: main.messages.filter(
          (message) =>
            !request?.messageIndexes ||
            request.messageIndexes.includes(message.historyIndex!),
        ),
      });
      const getLiveRun = api.getLiveSessionRun;
      api.getLiveSessionRun = async (id) => {
        if (id === main.id && ended) return null;
        const run = await getLiveRun(id);
        return run && id === main.id
          ? {
              ...run,
              sessionTurnId: turnId,
              ...(destination === "initial"
                ? {
                    queueReceipt: {
                      id: "initial-start",
                      incarnationId: queued.incarnationId,
                      userMessageSeq: 0,
                    },
                  }
                : {}),
            }
          : run;
      };
      const liveListeners = new Set<
        Parameters<WithMateWindowApi["subscribeLiveSessionRun"]>[0]
      >();
      api.subscribeLiveSessionRun = (listener) => {
        liveListeners.add(listener);
        return () => void liveListeners.delete(listener);
      };
      endLive = () => {
        ended = true;
        liveListeners.forEach((listener) => listener(main.id, null));
      };
      const list = api.listSessionTurnQueue;
      if (localRemount) {
        const enqueue = api.enqueueSessionTurn;
        api.enqueueSessionTurn = async (...args) => {
          const accepted = await enqueue(...args);
          assert.ok(accepted.state === "queued");
          localReceipt = accepted;
          return accepted;
        };
      }
      /** 一覧と個別照会の中断を、通常送信で実際に採番された受付へ結び付ける。 */
      const terminal = (): SessionTurnQueueReceipt => ({
        ...(localReceipt ?? queued),
        state: interrupted ? "interrupted" : "completed",
        turnId,
        inputTurnId: "running",
        userMessageSeq: interrupted ? null : 1,
        reason: interrupted ? savedReason : null,
      });
      const other: SessionTurnQueueReceipt = {
        ...queued,
        id: otherId,
        requestId: "request-other",
        sequence: queued.sequence + 1,
        queuePosition: queued.queuePosition + 1,
        captured: {
          ...queued.captured,
          request: {
            ...queued.captured.request,
            clientRequestId: "request-other",
            userMessage: otherText,
            mainConversationFrame:
              b.target.kind === "main" ? b.target : undefined,
          },
        },
      };
      other.accepted = other.captured;
      api.listSessionTurnQueue = async (id) => {
        if (id !== main.id) return list(id);
        if (failReload) {
          failedLists++;
          throw new Error(listError);
        }
        if (partial) {
          if (!completed) return [queued, other];
          if (!failOtherLookup) return [terminal(), other];
          // 実サービス同様、一覧に載る中断と、一覧との競合中に個別照会で見つかる中断を区別する。
          return order === "interrupted-lookup-partial" ? [] : [terminal()];
        }
        if (localRemount)
          return localReceipt
            ? [completed ? terminal() : localReceipt, other]
            : [other];
        if (withMove) {
          // claimForInput は本文を保存する前に、両 Turn ID を持つ starting を一覧へ通知する。
          const first = completed
            ? terminal()
            : claimedForInput
              ? {
                  ...queued,
                  state: "starting" as const,
                  turnId,
                  inputTurnId: "running",
                  userMessageSeq: null,
                  dispatched: queued.captured,
                }
              : queued;
          return [first, other];
        }
        return !completed
          ? [queued]
          : order === "interrupted-first" || distinctDiagnostics
            ? [terminal()]
            : [];
      };
      api.getSessionTurnQueueReceipt = async (id, requestId) => {
        if (partial && requestId === other.requestId) {
          assert.equal(id, main.id);
          otherLookups++;
          if (reloadFailure) return pendingOtherRead.promise;
          throw new Error("Fixture: other receipt read failed");
        }
        const target = localReceipt ?? queued;
        assert.deepEqual([id, requestId], [main.id, target.requestId]);
        lookups++;
        return completed ? terminal() : target;
      };
      if (withMove) {
        api.reorderQueuedSessionTurns = async (id, request) => {
          moves++;
          assert.equal(id, main.id);
          assert.deepEqual(request.expectedQueuedIds, [queued.id, other.id]);
          assert.deepEqual(request.queuedIds, [other.id, queued.id]);
          return { outcome: "conflict", receipts: [queued, other] };
        };
      }
      if (startingList) {
        api.cancelQueuedSessionTurn = async (id, receiptId) => {
          cancellations++;
          assert.deepEqual([id, receiptId], [main.id, queued.id]);
          throw new Error("Fixture: cancellation was not confirmed");
        };
      }
      api.sendQueuedSessionInput = (id, receiptId, expected) => {
        calls.push([id, receiptId, expected]);
        return reply.promise;
      };
    });
    const pane = view.dom.window.document.querySelector(
      "#session-main-chat-pane",
    )!;
    let row = '[data-queue-receipt-id="queued-0"]';
    const otherRow = `[data-queue-receipt-id="${otherId}"]`;
    const panelSelector =
      '[role="dialog"][aria-label="Main Conversation Warnings"]';
    const triggerSelector = 'button[aria-label="Main Conversation Warnings"]';
    const retrySelector = 'button[aria-label="Retry Queue"]';
    /** 保存済みの入力に対する診断を、現在の枠の警告パネルから確認する。 */
    async function headerHasInputWarning(expectMove?: boolean) {
      const trigger =
        view.dom.window.document.querySelector<HTMLButtonElement>(
          triggerSelector,
        );
      if (!trigger) {
        assert.ok(!expectMove);
        return false;
      }
      if (trigger.getAttribute("aria-expanded") === "false")
        await view.click(trigger);
      const panel = view.dom.window.document.querySelector(panelSelector);
      assert.ok(panel);
      if (expectMove !== undefined)
        assert.equal(
          panel.textContent?.includes(moveMessage),
          expectMove,
          "移動診断は元枠とAllにだけ残る",
        );
      if (startingList && expectMove !== undefined)
        assert.equal(
          !!panel.querySelector(
            'button[aria-label="Queue Cancellation Details"]',
          ),
          expectMove,
          "取消診断も元枠とAllにだけ残る",
        );
      const details = panel.querySelector<HTMLButtonElement>(
        'button[aria-label="Current-Turn Input Details"]',
      );
      if (details) {
        await view.click(details);
        assert.equal(
          panel.querySelector(".conversation-warning-diagnostic")?.textContent,
          distinctDiagnostics
            ? `${responseDiagnostic}\n\n${savedReason}`
            : responseDiagnostic,
        );
      }
      await view.click(trigger);
      return !!details;
    }
    /** 割り当てだけの受付は投入先には出さず、元枠に未確定の案内だけを置く。 */
    async function assertInterruptedFrames(responseReceived: boolean) {
      await view.switchFrame("B");
      assert.equal(
        await headerHasInputWarning(withMove ? false : undefined),
        false,
      );
      assert.doesNotMatch(
        pane.textContent ?? "",
        /Original queued message 0|Input acceptance could not be confirmed/,
      );
      assert.ok(!pane.textContent?.includes(prompt));
      if (partial || withMove) {
        assert.ok(
          pane
            .querySelector(otherRow)
            ?.closest("article")
            ?.textContent?.includes(otherText),
        );
        assert.match(pane.textContent ?? "", /Peer B started this turn/);
      }
      for (const frame of ["A", "ALL"]) {
        await view.switchFrame(frame);
        assert.ok(pane.textContent?.includes(prompt), frame);
        assert.match(
          pane.textContent ?? "",
          /Input acceptance could not be confirmed/,
        );
        assert.doesNotMatch(
          pane.textContent ?? "",
          /Fixture: queued input runtime recovery failed/,
        );
        assert.ok(!pane.textContent?.includes(savedReason));
        assert.ok(!pane.querySelector(row), "古い予約行の操作は残らない");
        assert.equal(
          await headerHasInputWarning(withMove ? true : undefined),
          responseReceived,
        );
      }
    }
    /** 保存前の本文と、元の予約に属する診断を別々に確認する。 */
    async function assertClaimedFrames(responseReceived: boolean) {
      await view.switchFrame("B");
      assert.equal(
        pane.textContent?.includes(prompt),
        !responseReceived,
        "本文は従来どおり、応答前は投入先、例外後は元枠",
      );
      assert.ok(pane.querySelector(otherRow));
      assert.equal(await headerHasInputWarning(false), false);
      for (const frame of ["A", "ALL"]) {
        await view.switchFrame(frame);
        assert.equal(
          pane.textContent?.includes(prompt),
          frame === "ALL" || responseReceived,
        );
        assert.equal(await headerHasInputWarning(true), responseReceived);
      }
    }
    /** 別受付の失敗で残った警告と、対象だけの再読込を操作する。 */
    async function openQueueRetry(expected: boolean) {
      const trigger =
        pane.ownerDocument.querySelector<HTMLButtonElement>(triggerSelector);
      assert.ok(trigger);
      if (trigger.getAttribute("aria-expanded") === "false")
        await view.click(trigger);
      const panel = pane.ownerDocument.querySelector(panelSelector);
      assert.ok(panel);
      const retry = panel.querySelector<HTMLButtonElement>(retrySelector);
      assert.equal(!!retry, expected);
      if (expected) {
        const error = panel.querySelector<HTMLButtonElement>(
          'button[aria-label="Queue Error"]',
        );
        assert.ok(error);
        await view.click(error);
        assert.equal(
          panel.querySelector(".conversation-warning-diagnostic")?.textContent,
          reloadFailure || localRemount || startingList
            ? listError
            : "Fixture: other receipt read failed",
        );
      }
      return retry;
    }
    /** 管理子へ切り替えて Main の会話列を実際に取り外し、戻る操作を返す。 */
    async function showManagedChild() {
      const originalList = pane.querySelector(".session-message-list");
      assert.ok(originalList);
      const header = pane.ownerDocument.querySelector(".main-thread-header")!;
      await view.click(
        header.querySelector<HTMLButtonElement>(
          'button[aria-label="Subagents"]',
        )!,
      );
      await view.click(
        [...header.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(
          (option) => option.textContent?.includes("Managed interlude"),
        )!,
      );
      assert.equal(originalList.isConnected, false);
      const back = header.querySelector<HTMLButtonElement>(
        '[aria-label="Back to Caller"]',
      );
      assert.ok(back);
      return back;
    }
    try {
      if (localRemount || withMove) {
        await view.switchFrame("A");
        if (localRemount) {
          await view.fill(prompt);
          assert.equal(view.submit().disabled, false, view.submit().title);
          await view.click(view.submit());
          assert.ok(localReceipt);
          assert.equal(view.sends, 1);
          row = `[data-queue-receipt-id="${localReceipt.id}"]`;
        } else {
          if (startingList) {
            await view.click(
              pane.querySelector<HTMLButtonElement>(
                `${row} button[aria-label^="Cancel queued turn"]`,
              )!,
            );
            assert.ok(
              pane.querySelector(
                `${row} button[aria-label="Queue Cancellation Details"]`,
              ),
            );
          }
          await view.click(
            pane.querySelector<HTMLButtonElement>(
              `${row} button[aria-label="Move queued turn 1 down"]`,
            )!,
          );
          assert.ok(
            pane.querySelector(
              `${row} button[aria-label="${startingList ? "Queue Operation Details" : "Queue Move Details"}"]`,
            ),
          );
        }
      }
      await view.switchFrame("ALL");
      const lookupsBeforeSteer = lookups;
      await view.click(
        pane.querySelector<HTMLButtonElement>(
          `${row} button[title="Send this message to the current turn"]`,
        )!,
      );
      assert.deepEqual(calls, [
        [
          (localReceipt ?? view.rows[0]).sessionId,
          (localReceipt ?? view.rows[0]).id,
          "running",
        ],
      ]);
      if (order === "receipt-first") {
        completed = true;
        await view.refreshQueue();
        assert.equal(lookups, 1);
        saveMessages();
        await view.refreshConversation();
        assert.ok(pane.textContent?.includes(inputText));
      }
      let displayedWhileOtherReadPending = false;
      if (startingList) {
        claimedForInput = true;
        await view.refreshQueue();
        await assertClaimedFrames(false);
        completed = true;
        failReload = true;
      } else if (
        order === "interrupted-first" ||
        partial ||
        distinctDiagnostics ||
        localRemount ||
        withMove
      ) {
        completed = true;
        await view.refreshQueue();
        if (reloadFailure) {
          assert.equal(otherLookups, 1);
          displayedWhileOtherReadPending =
            pane.textContent?.includes(
              "Input acceptance could not be confirmed",
            ) === true && !pane.querySelector(row);
          failReload = true;
        } else if (partial) {
          await openQueueRetry(true);
          assert.equal(otherLookups, 1);
        }
        if (!reloadFailure) await assertInterruptedFrames(false);
        assert.equal(
          lookups - lookupsBeforeSteer,
          order === "interrupted-lookup-partial" ? 1 : 0,
        );
      }
      if (order === "remount") {
        const back = await showManagedChild();
        completed = true;
        saveMessages();
        await act(async () => endLive());
        await act(async () => reply.reject(new Error(responseDiagnostic)));
        assert.equal(lookups, 0);
        await view.click(back);
        await view.refreshConversation();
        assert.equal(lookups, 1);
      } else {
        await act(async () => reply.reject(new Error(responseDiagnostic)));
      }
      if (order === "not-sent") {
        await view.switchFrame("A");
        assert.ok(
          pane.querySelector(
            `${row} button[aria-label="Current-Turn Input Details"]`,
          ),
        );
        await view.switchFrame("B");
        assert.equal(await headerHasInputWarning(), false);
        assert.equal(calls.length, 1);
        return;
      }
      if (interrupted) {
        if (order === "interrupted") {
          completed = true;
          await view.refreshQueue();
        }
        if (reloadFailure) {
          assert.equal(failedLists, 1);
          await openQueueRetry(true);
        }
        if (startingList) {
          assert.ok(failedLists > 0);
          await assertClaimedFrames(true);
          const retry = await openQueueRetry(true);
          failReload = false;
          await view.click(retry!);
          await openQueueRetry(false);
          assert.equal(cancellations, 1);
        }
        await assertInterruptedFrames(true);
        if (localRemount) {
          const back = await showManagedChild();
          failReload = true;
          await view.click(back);
          assert.ok(failedLists > 0);
          await openQueueRetry(true);
          await assertInterruptedFrames(true);
          const retry = await openQueueRetry(true);
          failReload = false;
          await view.click(retry!);
          await openQueueRetry(false);
          await assertInterruptedFrames(true);
          assert.ok(pane.querySelector(otherRow));
          assert.equal(view.sends, 1);
        }
        if (partial) {
          if (reloadFailure) {
            assert.ok(displayedWhileOtherReadPending);
            await act(async () =>
              pendingOtherRead.reject(
                new Error("Fixture: superseded receipt read failed"),
              ),
            );
          }
          const retry = await openQueueRetry(true);
          failOtherLookup = false;
          failReload = false;
          await view.click(retry!);
          await openQueueRetry(false);
          await assertInterruptedFrames(true);
          assert.equal(otherLookups, reloadFailure ? 1 : 2);
        }
        assert.equal(
          lookups - lookupsBeforeSteer,
          order === "interrupted" || order === "interrupted-lookup-partial"
            ? 1
            : 0,
        );
        assert.equal(calls.length, 1);
        assert.equal(moves, withMove ? 1 : 0);
        return;
      }
      if (!saved) {
        completed = true;
        await view.refreshQueue();
        assert.equal(lookups, 1);
        saveMessages();
        await view.refreshConversation();
      }
      if (source === "session" && destination === "B")
        await act(async () => endLive());
      if (destination === "initial") {
        await view.switchFrame(view.mainTitle);
        assert.equal(await headerHasInputWarning(), true);
        await act(async () => endLive());
      }
      for (const frame of ["B", "ALL", "A", view.mainTitle]) {
        await view.switchFrame(frame);
        assert.equal(
          pane.textContent!.includes(inputText),
          frame === (source === "session" ? "A" : "B") || frame === "ALL",
          frame,
        );
        assert.ok(!pane.querySelector(row), frame);
        assert.equal(
          await headerHasInputWarning(),
          frame ===
            (destination === "initial" ? view.mainTitle : destination) ||
            frame === "ALL",
          frame,
        );
      }
      assert.equal(lookups, 1);
      assert.equal(calls.length, 1);
    } finally {
      await view.close();
    }
  });
}

// @test-value v2
// kind = "contract"
// claim = "通常予約と失敗Turnの再実行はMain/Auxiliaryの既存textareaから編集し、通常下書きを保持する。失敗時は編集入力と保留を残し、更新待機中の重複操作と通常送信・Steerへの誤配送を防ぐ。再実行の予約はCancelを提示しSteerは提示しない"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md: Queued Message Edit; docs/design/session-run-lifecycle.md: Queue Editing" }
// fault = "再実行の予約を編集・取消不能にするかSteerを提示する、通常下書きを編集本文で上書きする、編集を新規受付やSteerへ送る、失敗で本文を消す、または保存済みの編集後に受付時の古い本文をカードへ表示する"
// observable = "対象予約のCancel/Steer表示、実SessionWindowのEdit/Submit/Cancel Edit操作、textarea値、ボタンdisabled、更新API要求、同じカードの保存後の本文と変更前のaccepted snapshot、通常下書き復帰、失敗時の保留とエラー表示"
// observation_boundary = "component-behavior"
// scope = "SessionWindowApp queue edit wiring across Main and Auxiliary"
// lifecycle = "permanent"
// impact = "予約と通常下書きの混同、別経路への誤送信、未保存の入力消失を防ぐ"
// distinction = "Main側storage/service testや型検査では実ActionDockの入力owner・ボタン・shortcutの接続と下書き復帰を検出できない"
// @end-test-value
/** Main と Auxiliary の予約編集で通常草稿を保持し、保存待ちと失敗時の入力を新規送信・Steer から分離できることを確認する。 */
test(
  "Session Windowのキュー編集は通常下書きと送信経路を分離する",
  { timeout: 30_000 },
  async () => {
    const view = await mount();
    try {
      for (const [index, row] of view.rows.entries()) {
        await view.switchTarget(index);
        await view.fill(`Normal draft ${index}`);
        assert.ok(
          view.editButton(row),
          `Missing ${row.id}: ${view.dom.window.document.body.textContent}`,
        );
        const actions = view.dom.window.document.querySelector(
          `[data-queue-receipt-id="${row.id}"]`,
        )!;
        const card = actions.closest("article")!;
        assert.ok(
          actions.querySelector('button[aria-label^="Cancel queued turn"]'),
        );
        assert.equal(
          !!actions.querySelector(
            'button[title="Send this message to the current turn"]',
          ),
          index === 0,
        );
        if (index === 1)
          assert.ok(
            view.dom.window.document.querySelector(
              `[data-queue-receipt-id="${view.ordinaryAux.id}"] button[title="Send this message to the current turn"]`,
            ),
          );
        await view.click(view.editButton(row));
        assert.equal(view.textarea().value, row.captured.request.userMessage);
        assert.equal(view.paused.has(row.sessionId), true);
        assert.equal(view.submit().title.split(" (")[0], "Submit");
        await view.fill(`Edited message ${index}`);
        await act(async () => {
          view.textarea().dispatchEvent(
            new view.dom.window.KeyboardEvent("keydown", {
              key: "Enter",
              ctrlKey: true,
              shiftKey: true,
              bubbles: true,
            }),
          );
        });
        assert.equal(view.sends, 0);
        if (index === 0) {
          await view.switchTarget(1);
          await view.fill("Other conversation draft");
          await view.switchTarget(0);
          assert.equal(view.textarea().value, "Edited message 0");
        }
        await view.click(view.submit());
        assert.equal(view.textarea().disabled, true);
        assert.equal(view.cancel().disabled, true);
        assert.equal(view.submit().disabled, true);
        await view.click(view.submit());
        await act(async () => {
          view.textarea().dispatchEvent(
            new view.dom.window.KeyboardEvent("keydown", {
              key: "Enter",
              ctrlKey: true,
              bubbles: true,
            }),
          );
        });
        assert.equal(view.updates.length, index + 1);
        await view.resolveUpdate(index === 0);
        if (index === 0) {
          assert.equal(view.textarea().value, "Edited message 0");
          assert.equal(view.paused.has(row.sessionId), true);
          await view.click(
            view.dom.window.document.querySelector<HTMLButtonElement>(
              "button[aria-label='Message Submission Error Details']",
            )!,
          );
          assert.match(
            view.dom.window.document.body.textContent!,
            /update could not be confirmed/,
          );
          await view.click(view.cancel());
          assert.equal(
            row.captured.request.userMessage,
            "Original queued message 0",
          );
        } else {
          assert.equal(row.captured.request.userMessage, "Edited message 1");
          assert.equal(
            row.accepted?.request.userMessage,
            "Original queued message 1",
          );
          assert.ok(
            view.editButton(row).closest("article") === card,
            "the committed edit updates the existing row",
          );
          assert.match(
            card.querySelector("[data-message-body]")?.textContent ?? "",
            /Edited message 1/,
          );
          assert.doesNotMatch(
            card.querySelector("[data-message-body]")?.textContent ?? "",
            /Original queued message 1/,
          );
        }
        assert.equal(view.textarea().value, `Normal draft ${index}`);
        assert.equal(view.paused.has(row.sessionId), false);
        assert.equal(view.sends, 0);
      }
    } finally {
      await view.close();
    }
  },
);

// @test-value v2
// kind = "contract"
// claim = "Mainの予約編集は起点枠に限定し、別枠のSendは別受付にする。起点の読取失敗では編集を移さず、確定消失後はALLから取消できる"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#queued-message-edit" }
// fault = "別枠で編集本文を表示・更新する、別枠からの新規受付で保留を解く、または起点消失後の編集を回収できない"
// observable = "Mainの枠切替後の入力と操作、更新対象receipt、新規受付の所属・本文、編集保留と取消"
// observation_boundary = "component-behavior"
// scope = "SessionWindowApp queue edit across Main frames, with a synthetic API"
// lifecycle = "permanent"
// impact = "閲覧中の相手とは別の予約を書き換えるか、見つからない編集が次の予約を止める"
// distinction = "既存のMain/Auxiliary切替とstorage testは同じSession内の複数Main枠で異なるdraftと送信先を使う動作を通らない"
// @end-test-value
/** 編集を起点の会話枠に留め、別枠の送信や取得失敗で移動させず、起点消失が確定した場合だけ ALL で取り消せることを確認する。 */
test(
  "Mainの予約Editは起点枠でだけ再開し、消失確定後はALLで回収する",
  { timeout: 30_000 },
  async () => {
    const view = await mount(true);
    const [row] = view.rows;
    try {
      await view.switchTarget(0);
      await view.switchFrame("B");
      await view.fill("B draft");
      await view.switchFrame("ALL");
      await view.fill("ALL draft");
      await view.click(view.editButton(row));
      await view.fill("A edited from ALL");
      await view.switchFrame("B");
      assert.equal(view.textarea().value, "B draft");
      assert.equal(view.cancel(), null);
      assert.equal(view.editButton(row), null);
      await view.click(view.submit());
      assert.deepEqual(view.updates, []);
      assert.deepEqual(
        view.submitted.map(({ captured }) => [
          captured.request.mainConversationFrame?.sessionId,
          captured.request.userMessage,
        ]),
        [["peer-B", "B draft"]],
      );
      assert.equal(view.paused.has(row.sessionId), true);
      await view.switchFrame("ALL");
      assert.equal(view.textarea().value, "A edited from ALL");
      assert.equal(view.submit().disabled, false, view.submit().title);
      await view.click(view.submit());
      await view.resolveUpdate();
      assert.deepEqual(view.updates, [
        {
          sessionId: row.sessionId,
          id: row.id,
          userMessage: "A edited from ALL",
        },
      ]);
      assert.equal(view.textarea().value, "ALL draft");

      await view.switchFrame("A");
      await view.click(view.editButton(row));
      await view.fill("Unsaved A draft");
      await view.switchFrame("B");
      await view.fill("New B draft");
      assert.equal(view.cancel(), null);
      await view.invalidateThreads(true);
      await view.switchFrame("ALL");
      assert.equal(view.textarea().value, "ALL draft");
      assert.equal(view.cancel(), null);
      await view.invalidateThreads(false);
      assert.equal(view.textarea().value, "Unsaved A draft");
      await view.click(view.cancel());
      assert.equal(view.textarea().value, "ALL draft");
      assert.equal(view.paused.has(row.sessionId), false);
      assert.equal(row.captured.request.userMessage, "A edited from ALL");
      await view.switchFrame("B");
      assert.equal(view.textarea().value, "New B draft");
      assert.equal(view.sends, 1);
    } finally {
      await view.close();
    }
  },
);
