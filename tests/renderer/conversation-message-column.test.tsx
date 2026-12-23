import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act, type UIEvent } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { SentDelivery as SentCardFixture } from "../../src/chat/conversation/use-sent-deliveries.js";
import { sentInstructionReaderFixture } from "./sent-instruction-reader-fixture.js";

import {
  useConversationMessageColumn,
  type ConversationColumnCache,
  type ConversationColumnControls,
  type ConversationMessageColumnApi,
} from "../../src/chat/conversation-message-column.js";
import type { SessionMessageColumnProps } from "../../src/chat/conversation/session-message-column.js";
import { SessionMessageColumn } from "../../src/chat/conversation/session-message-column.js";
import {
  ALL_MAIN_THREADS_ID,
  useMainConversationThreads,
} from "../../src/chat/conversation/use-main-conversation-threads.js";
import { SessionTurnQueueRow } from "../../src/chat/conversation/session-turn-queue-row.js";
import type { SentDelivery } from "../../src/chat/conversation/use-sent-deliveries.js";
import { QueuedTurnEditContext } from "../../src/chat/conversation/use-queued-turn-edit.js";
import { conversationPeerKey } from "../../src-shared/session/conversation-threads.js";
import type {
  LiveElicitationResponse,
  LiveSessionRunState,
} from "../../src-shared/session/runtime-state.js";
import {
  CONVERSATION_PAGE_SIZE,
  type ConversationPage,
  type ConversationPageRequest,
} from "../../src-shared/session/conversation-page.js";
import type {
  SessionTurnQueueCapturedInput,
  SessionTurnQueueReceipt,
  SessionTurnQueueStore,
} from "../../src-shared/session/session-turn-queue.js";
import { buildNewSession } from "../../src-shared/session/session-state.js";
import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import { MainSessionTurnQueueFacade } from "../../src-electron/app/main-session-turn-queue-facade.js";
import { SessionTurnQueueService } from "../../src-electron/session/session-turn-queue-service.js";
import type { MarkdownImageApi } from "../../src/ui/markdown/image-resource-loader.js";
import type {
  SessionFilePreviewImageActionRequest,
  SessionImageResourceRequest,
} from "../../src-shared/file-explorer/file-explorer-contract.js";
import { installIntersectionObserver } from "../support/intersection-observer.js";
import { SessionTurnSubmissions } from "../../src/chat/runtime/session-turn-submissions.js";
import { subscribeSessionRunControls } from "../../src/chat/runtime/session-window-live-ingress.js";
import type {
  HtmlPreviewEvent,
  HtmlPreviewMountRequest,
} from "../../src-shared/window/html-preview.js";

/** 話者名スロットにユーザー宛先が出た実際の応答行を特定する。 */
function mentionedResponseRowKeys(column: SessionMessageColumnProps) {
  return Array.from(
    JSDOM.fragment(
      renderToStaticMarkup(<SessionMessageColumn {...column} />),
    ).querySelectorAll(".message-row.assistant"),
  ).flatMap((row) =>
    row.querySelector(":scope > .message-character-name")?.textContent ===
    "@User"
      ? [
          row
            .closest("[data-conversation-row-key]")
            ?.getAttribute("data-conversation-row-key"),
        ]
      : [],
  );
}

/** 操作の表示だけを検証する通常列に取消 API を持たせ、実行は受け付けない。 */
async function unexpectedQueueCancellation(): Promise<never> {
  assert.fail("This fixture does not exercise queued turn cancellation.");
}

/** 相手別の会話枠で、予約・ライブ実行・保存ページの到着順を個別に制御する。 */
function peerColumnFixture() {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    pretendToBeVisual: true,
  });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    MutationObserver: dom.window.MutationObserver,
    navigator: dom.window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  dom.window.requestAnimationFrame = () => 1;
  dom.window.cancelAnimationFrame = () => {};
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  dom.window.HTMLElement.prototype.scrollTo = () => {};
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    offsetHeight: {
      /** 相手枠の行レイアウトに一定の高さを与える。 */ get: () => 600,
    },
    offsetWidth: { /** カード表示に使う要素の幅を固定する。 */ get: () => 800 },
    clientHeight: {
      /** 会話ビューの表示領域の高さを固定する。 */ get: () => 600,
    },
    clientWidth: { /** 会話ビューの表示領域の幅を固定する。 */ get: () => 800 },
  });
  const intersection = installIntersectionObserver();
  const document = dom.window.document;
  const root = createRoot(document.getElementById("root")!);
  const main = {
    kind: "main" as const,
    sessionId: "main",
    incarnationId: "main-inc",
  };
  const peers = ["A", "B", "C"].map((name) => ({
    target: {
      kind: "main" as const,
      sessionId: name,
      incarnationId: name + "-inc",
    },
    title: name,
    messageIndexes: [] as number[],
    sentMessageIndexes: [] as number[],
    inboundTurnIds: [] as string[],
  }));
  const submissions = new SessionTurnSubmissions();
  const replies: unknown[] = [];
  const state = {
    live: null as LiveSessionRunState | null,
    saved: [] as SessionMessageColumnProps["messages"],
    receipts: [] as SessionTurnQueueReceipt[],
    sent: [] as SentDelivery[],
    holdSeq: undefined as number | undefined,
    holdQueue: false,
    tail: undefined as SessionMessageColumnProps["messages"] | undefined,
  };
  const onQueue = new Set<(id: string) => void>();
  const onTurn = new Set<(id: string) => void>();
  const heldPages: (() => void)[] = [];
  const heldQueues: (() => void)[] = [];
  const api: ConversationMessageColumnApi = {
    cancelQueuedSessionTurn: unexpectedQueueCancellation,
    /** 外部ウィンドウの予約一覧を、保留解除後に未完了分だけ返す。 */
    listSessionTurnQueue: async () => {
      if (state.holdQueue)
        await new Promise<void>((resolve) => heldQueues.push(resolve));
      return state.receipts.filter((receipt) => receipt.state !== "completed");
    },
    /** 完了済みも含めて要求 ID に対応する受付を返す。 */
    getSessionTurnQueueReceipt: async (_id, requestId) =>
      state.receipts.find((receipt) => receipt.requestId === requestId) ?? null,
    /** 予約の変更通知を購読者の集合に追加し、解除時に除く。 */
    onSessionTurnQueueChanged: (listener) => {
      onQueue.add(listener);
      return () => {
        onQueue.delete(listener);
      };
    },
    /** 相手枠の索引で本文を選び、指定した保存行のページだけ遅延させられるようにする。 */
    async getConversationPage(id, request) {
      const messageIndexes = request?.messageIndexes;
      const messages = messageIndexes
        ? state.saved.filter((message) =>
            messageIndexes.includes(message.historyIndex!),
          )
        : state.saved;
      const page = {
        sessionId: id,
        incarnationId: main.incarnationId,
        totalCount: state.saved.length,
        startIndex: messages[0]?.historyIndex ?? 0,
        messages,
      };
      if (
        state.holdSeq !== undefined &&
        messageIndexes?.includes(state.holdSeq)
      ) {
        await new Promise<void>((resolve) => heldPages.push(resolve));
      }
      return page;
    },
  };
  Object.defineProperty(dom.window, "withmate", {
    value: {
      ...api,
      /** 会話索引に関係するターン更新の購読を管理する。 */
      onSessionTurnUpdated: (listener: (id: string) => void) => {
        onTurn.add(listener);
        return () => {
          onTurn.delete(listener);
        };
      },
      /** 会話枠の索引または対象のターン・保存発言に属する送信を返す。 */
      readSessionExecution: async (
        _owner: string,
        operation: string,
        input: { messageSeqs?: number[]; liveTurnIds?: string[] },
      ) => {
        if (operation === "read_conversation_threads")
          return {
            ok: true,
            initialMessageIndexes: [],
            children: peers.map((peer) => ({ ...peer })),
          };
        const scopedItems = state.sent.filter(
          (item) =>
            input.liveTurnIds?.includes(item.sourceTurnId) ||
            (item.sourceMessageSeq !== null &&
              input.messageSeqs?.includes(item.sourceMessageSeq)),
        );
        return (
          sentInstructionReaderFixture(scopedItems, operation, input) ?? {
            ok: true,
            items: [],
            nextCursor: null,
          }
        );
      },
    },
  });
  const readContext = { ownerSessionId: main.sessionId, target: main };
  const editor = {
    edits: {},
    /** 予約編集の操作は受け付けるが、編集状態は変えない。 */ begin() {},
  };
  let threads: ReturnType<typeof useMainConversationThreads>;
  let column: ReturnType<typeof useConversationMessageColumn>;
  /** 会話枠の選択、入力受付、保存とライブの各状態を実メッセージ列へ接続する。 */
  function View() {
    threads = useMainConversationThreads(readContext, true, "", () => {});
    column = useConversationMessageColumn({
      session: {
        id: main.sessionId,
        incarnationId: main.incarnationId,
        provider: "codex",
        messageCount: state.saved.length,
        messages: state.tail ?? state.saved,
      },
      baseProps: {
        ...createBaseProps(main.sessionId),
        turnSubmissions: submissions,
        inputReadContext: readContext,
        /** 表示中の行から選択された返信先を保存する。 */ onSelectReply: (
          _key,
          reply,
        ) => replies.push(reply),
      },
      api,
      enabled: true,
      liveRun: state.live,
      frame: threads.frame,
      mainThreads: threads.projection,
      showAllThreads: threads.showAllThreads,
    });
    return column ? (
      <QueuedTurnEditContext.Provider value={editor}>
        <SessionMessageColumn {...column} />
      </QueuedTurnEditContext.Provider>
    ) : null;
  }
  /** 同一親セッションの予約順と相手の会話枠を関連付けた受付を作る。 */
  function receipt(
    peer: (typeof peers)[number],
    sequence: number,
  ): SessionTurnQueueReceipt {
    const requestId = "request-" + peer.title;
    return {
      sessionId: main.sessionId,
      incarnationId: main.incarnationId,
      id: "receipt-" + peer.title,
      requestId,
      sequence,
      queuePosition: sequence,
      state: "queued",
      turnId: null,
      userMessageSeq: null,
      releasedAt: null,
      reason: null,
      createdAt: "now",
      updatedAt: "now",
      captured: {
        origin: {
          kind: "gui",
          operation: "send",
          targetSessionId: main.sessionId,
          targetIncarnationId: main.incarnationId,
        },
        request: {
          clientRequestId: requestId,
          userMessage: "Prompt " + peer.title,
          mainConversationFrame: peer.target,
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
  }
  /** 開始済み受付から、保存ターン ID とプロバイダー側 ID の異なるライブ投影を作る。 */
  function live(r: SessionTurnQueueReceipt, text: string): LiveSessionRunState {
    assert.ok(r.turnId && r.userMessageSeq !== null);
    return {
      sessionId: main.sessionId,
      threadId: "provider-thread",
      sessionTurnId: r.turnId,
      turnId: "provider-" + r.turnId,
      runState: "running",
      queueReceipt: {
        id: r.id,
        incarnationId: r.incarnationId,
        userMessageSeq: r.userMessageSeq,
      },
      assistantText: text,
      steps: [],
      backgroundTasks: [],
      usage: null,
      errorMessage: "",
      approvalRequest: null,
      elicitationRequest: null,
    };
  }
  return {
    main,
    peers,
    replies,
    state,
    document,
    receipt,
    live,
    submissions,
    heldPages,
    heldQueues,
    /** 最新のメッセージ列の投影が利用できることを確かめて返す。 */
    column: () => {
      assert.ok(column);
      return column;
    },
    /** 保留操作や画面更新を観測するため React の更新を反映する。 */
    render: () => act(async () => root.render(<View />)),
    /** 指定した相手枠に切り替え、相手未指定なら全体表示へ戻る。 */
    select: (peer?: (typeof peers)[number]) =>
      act(async () =>
        threads.select(
          peer ? conversationPeerKey(peer.target) : ALL_MAIN_THREADS_ID,
        ),
      ),
    /** 親セッションに対する予約の変更通知を発行する。 */
    queueChanged: () =>
      [...onQueue].forEach((listener) => listener(main.sessionId)),
    /** 親セッションの会話索引の読み直しを通知する。 */
    indexChanged: () =>
      [...onTurn].forEach((listener) => listener(main.sessionId)),
    /** React と DOM を閉じ、試験用に差し替えたグローバル環境を復元する。 */
    close: async () => {
      await act(async () => root.unmount());
      intersection.restore();
      dom.window.close();
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

/** 全体の予約順で待機表示を決め、相手枠や保存への移行で送信カードの所属を変えない。 */
test("peer reservations keep Session queue order and outgoing cards keep their response and recipient", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = peerColumnFixture();
  const [a, b, c] = f.peers;
  const ra = {
    ...f.receipt(a, 1),
    state: "running" as const,
    turnId: "42",
    userMessageSeq: 0,
  };
  const rb = f.receipt(b, 2);
  const rc = f.receipt(c, 3);
  /** 応答内と相手枠に独立表示される送信カードをどちらも取得する。 */
  const cards = () => [
    ...f.document.querySelectorAll(
      ".session-outbound-inline, article.session-outbound",
    ),
  ];
  /** 独立した送信カードを除いた応答行を探す。 */
  const answer = () =>
    f.document.querySelector(".message-row.assistant:not(.session-outbound)");
  /** 応答待ちを示すドットの有無を調べる。 */
  const dots = () => f.document.querySelector(".typing-dots");
  /** 指定した相手の予約に取り消し操作が表示されているか調べる。 */
  const waiting = (id: string) =>
    f.document.querySelector(
      `[data-queue-receipt-id="receipt-${id}"] button[aria-label^="Cancel queued turn"]`,
    );
  f.state.receipts = [ra, rb, rc];
  f.state.live = { ...f.live(ra, "BEFORE\n\nAFTER"), mentionsUser: true };
  f.state.sent = [
    {
      receiptId: "outgoing",
      sourceTurnId: ra.turnId,
      sourceMessageSeq: null,
      sourceDisplayPosition: 6,
      sequence: 1,
      target: c.target,
      state: "queued",
      text: "HANDOFF TO C",
      origin: {
        kind: "session",
        actorKind: "main",
        actorSessionId: f.main.sessionId,
        actorIncarnationId: f.main.incarnationId,
        actorTurnId: ra.turnId,
        operation: "send",
        targetSessionId: c.target.sessionId,
        targetIncarnationId: c.target.incarnationId,
        targetSnapshot: {
          sessionTitle: "Peer C",
          character: { id: "C", name: "Mate C", iconPath: "" },
        },
      },
    },
  ];
  try {
    await f.render();
    await f.select(b);
    assert.ok(waiting("B"));
    assert.ok(
      f.document.querySelector(
        '[data-queue-receipt-id="receipt-B"] button[title="Edit queued message"]',
      ),
    );
    assert.ok(!answer(), "B must not contain an assistant row while A runs");
    assert.ok(!dots(), "B must not show typing dots while A runs");
    assert.equal(cards().length, 0);
    await f.select(c);
    assert.ok(waiting("C"));
    assert.ok(!answer(), "C's recipient card must not create an assistant row");
    assert.equal(cards().length, 1);
    assert.match(cards()[0].textContent ?? "", /HANDOFF TO C/);
    assert.ok(
      !cards()[0].closest('[data-message-source="turn-queue"]'),
      "C's card is independent of the queued input",
    );
    for (const peer of [a, undefined]) {
      await f.select(peer);
      await act(async () => t.mock.timers.tick(100));
      assert.equal(cards().length, 1);
      assert.ok(answer()?.contains(cards()[0]));
      assert.equal(
        answer()?.querySelector(":scope > .message-character-name")
          ?.textContent,
        "@User",
      );
      assert.match(
        answer()?.textContent ?? "",
        /BEFORE[\s\S]*HANDOFF TO C[\s\S]*AFTER/,
      );
    }

    f.state.live = null;
    f.state.saved = [
      { role: "user", text: "Prompt A", historyIndex: 0 },
      { role: "assistant", text: "BEFORE\n\nAFTER", historyIndex: 1 },
    ];
    f.state.receipts = [{ ...ra, state: "completed" }, rb, rc];
    f.state.sent = f.state.sent.map((item) => ({
      ...item,
      sourceMessageSeq: 1,
    }));
    a.messageIndexes = [0, 1];
    a.inboundTurnIds = [ra.turnId];
    c.sentMessageIndexes = [1];
    await act(async () => {
      f.queueChanged();
      f.indexChanged();
    });
    await f.select(c);
    assert.ok(waiting("C"));
    assert.ok(!dots(), "an idle window does not promote C ahead of B");
    assert.equal(
      cards().length,
      1,
      "the recipient keeps the same single card after the source is saved",
    );
    await f.select(a);
    assert.ok(answer()?.contains(cards()[0]));
    assert.match(
      answer()?.textContent ?? "",
      /BEFORE[\s\S]*HANDOFF TO C[\s\S]*AFTER/,
    );
    await f.select(b);
    assert.ok(
      dots(),
      "the eligible Session head keeps the accepted response surface",
    );
    const startedB = {
      ...rb,
      state: "running" as const,
      turnId: "43",
      userMessageSeq: 2,
    };
    f.state.live = f.live(startedB, "B has started");
    f.state.receipts = [{ ...ra, state: "completed" }, startedB, rc];
    await act(async () => f.queueChanged());
    await f.render();
    await act(async () => t.mock.timers.tick(100));
    assert.ok(
      !waiting("B"),
      "B no longer offers reservation actions after start",
    );
    assert.equal(
      f.document.querySelectorAll(
        ".message-row.assistant:not(.session-outbound)",
      ).length,
      1,
    );
    assert.match(answer()?.textContent ?? "", /B has started/);
    assert.doesNotMatch(answer()?.textContent ?? "", /BEFORE|AFTER/);
    assert.equal(answer()?.querySelector(".message-character-name"), null);
    assert.equal(cards().length, 0);
  } finally {
    await f.close();
  }
});

/** 索引とページが遅れても応答行を保持し、保存本文が届いた同じ行から返信できるようにする。 */
test("peer response survives delayed index and page and can be replied to on the same saved row", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = peerColumnFixture();
  const [a] = f.peers;
  const accepted = f.receipt(a, 1);
  const started = {
    ...accepted,
    state: "running" as const,
    turnId: "42",
    userMessageSeq: 0,
  };
  /** 応答行に表示された返信ボタンを取得する。 */
  const reply = (row: Element) =>
    row.querySelector<HTMLButtonElement>(
      'button[aria-label="Reply to message"]',
    );
  /** 応答が一行だけあり、指定本文がその行に出ていることを確かめる。 */
  const answer = (text: string) => {
    const rows = f.document.querySelectorAll(".message-row.assistant");
    assert.equal(rows.length, 1);
    assert.match(rows[0].textContent ?? "", new RegExp(text));
    return rows[0];
  };
  try {
    await f.render();
    await f.select(a);
    await act(async () => {
      f.submissions.start({
        sessionId: f.main.sessionId,
        incarnationId: f.main.incarnationId,
        requestId: accepted.requestId,
        userMessage: accepted.captured.request.userMessage,
        historyMessageCount: 0,
        queuedBehindRun: false,
        mainConversationFrame: a.target,
        error: "",
      });
      f.submissions.accept(accepted);
    });
    assert.ok(f.document.querySelector(".typing-dots"));
    f.state.receipts = [started];
    f.state.live = f.live(started, "Streamed answer");
    await act(async () => f.queueChanged());
    await f.render();
    await act(async () => t.mock.timers.tick(100));
    answer("Streamed answer");
    await f.select();
    await act(async () => t.mock.timers.tick(100));
    answer("Streamed answer");
    await f.select(a);
    await act(async () => t.mock.timers.tick(100));
    const row = answer("Streamed answer");
    assert.ok(!reply(row), "a live row is not a Reply target");

    f.state.live = null;
    f.state.receipts = [{ ...started, state: "completed" }];
    f.state.saved = [
      { role: "user", text: "Prompt A", historyIndex: 0 },
      { role: "assistant", text: "Saved answer", historyIndex: 1 },
    ];
    await act(async () => f.queueChanged());
    await f.render();
    assert.ok(
      answer("Streamed answer") === row,
      "canonical tail alone is not the selected scope",
    );
    assert.ok(!reply(row));

    f.state.holdSeq = 1;
    a.messageIndexes = [0, 1];
    a.inboundTurnIds = [started.turnId];
    await act(async () => f.indexChanged());
    assert.equal(
      f.heldPages.length,
      1,
      "the new peer index arrived but its body request has not resolved",
    );
    assert.ok(
      answer("Streamed answer") === row,
      "the index alone cannot replace the response row",
    );
    assert.ok(!reply(row));
    await act(async () =>
      f.heldPages.splice(0).forEach((release) => release()),
    );
    assert.ok(
      answer("Saved answer") === row,
      "the saved body replaces the live body in the same row",
    );
    const button = reply(row);
    assert.ok(button);
    await act(async () => button.click());
    assert.deepEqual(f.replies, [{ target: f.main, seq: 1 }]);
  } finally {
    await f.close();
  }
});

/** 相手枠の保存ページが受付との対応付けに先着しても、入力を二重表示しない。 */
test("a peer page that arrives before the receipt joins does not duplicate the accepted prompt", async () => {
  const f = peerColumnFixture();
  const [peer] = f.peers;
  const accepted = f.receipt(peer, 1);
  /** 受付時に取得した本文に対応するユーザー行だけを選ぶ。 */
  const rows = () =>
    [...f.document.querySelectorAll(".message-row.user")].filter((row) =>
      row.textContent?.includes(accepted.captured.request.userMessage),
    );
  /** 保存発言への切替前後で入力行の返信操作を検索する。 */
  const reply = (row: Element) =>
    row.querySelector<HTMLButtonElement>(
      'button[aria-label="Reply to message"]',
    );
  try {
    await f.render();
    await f.select(peer);
    f.state.holdQueue = true;
    await act(async () => {
      f.submissions.start({
        sessionId: f.main.sessionId,
        incarnationId: f.main.incarnationId,
        requestId: accepted.requestId,
        userMessage: accepted.captured.request.userMessage,
        historyMessageCount: 0,
        queuedBehindRun: false,
        mainConversationFrame: peer.target,
        error: "",
      });
      f.submissions.accept(accepted);
    });
    assert.equal(rows().length, 1);
    const [original] = rows();
    assert.ok(!reply(original));
    f.state.tail = [];
    f.state.saved = [
      {
        role: "user",
        text: accepted.captured.request.userMessage,
        historyIndex: 0,
      },
      { role: "user", text: "Foreign source input", historyIndex: 1 },
    ];
    peer.messageIndexes = [0];
    peer.inboundTurnIds = ["42"];
    peer.sentMessageIndexes = [1];
    f.state.sent = [
      {
        receiptId: "foreign-outgoing",
        sequence: 4,
        sourceTurnId: "43",
        sourceMessageSeq: 1,
        sourceDisplayPosition: null,
        text: "Outgoing from a separate Turn",
        state: "queued",
        target: peer.target,
        origin: {
          kind: "session",
          operation: "send",
          actorKind: "main",
          actorSessionId: f.main.sessionId,
          actorIncarnationId: f.main.incarnationId,
          actorTurnId: "43",
          targetSessionId: peer.target.sessionId,
          targetIncarnationId: peer.target.incarnationId,
        },
      },
    ];
    f.state.holdSeq = 0;
    await act(async () => f.indexChanged());
    assert.equal(f.heldPages.length, 1);
    await act(async () =>
      f.heldPages.splice(0).forEach((release) => release()),
    );
    assert.equal(
      rows().length,
      1,
      "receipt and scoped saved input are not shown twice",
    );
    assert.equal(rows()[0], original);
    assert.ok(!reply(original));
    assert.match(
      f.document.querySelector("article.session-outbound")?.textContent ?? "",
      /Outgoing from a separate Turn/,
    );
    assert.doesNotMatch(
      f.document.body.textContent ?? "",
      /Foreign source input/,
    );

    f.state.receipts = [
      { ...accepted, state: "running", turnId: "42", userMessageSeq: 0 },
    ];
    f.state.holdQueue = false;
    await act(async () =>
      f.heldQueues.splice(0).forEach((release) => release()),
    );
    assert.equal(rows().length, 1);
    assert.equal(rows()[0], original);
    const button = reply(original);
    assert.ok(
      button,
      "the same row becomes replyable after the canonical handoff",
    );
    await act(async () => button.click());
    assert.deepEqual(f.replies, [{ target: f.main, seq: 0 }]);
  } finally {
    await f.close();
  }
});

/**
 * 相手枠の保存ページだけでは、全体表示を支える外部受付を片付けない。
 * ローカルの送信記録があると受付が保持され、外部受付を破棄するタイミングを判別できない。
 */
test("a peer saved page does not retire an external receipt needed in All", async () => {
  const f = peerColumnFixture();
  const [peer] = f.peers;
  const accepted = f.receipt(peer, 1);
  const started = {
    ...accepted,
    state: "running" as const,
    turnId: "42",
    userMessageSeq: 0,
  };
  /** 相手枠と全体表示で照合する入力行を探す。 */
  const inputs = () =>
    [...f.document.querySelectorAll(".message-row.user")].filter((row) =>
      row.textContent?.includes("Prompt A"),
    );
  /** 入力行が正本への返信先を持つ段階になったか調べる。 */
  const reply = (row: Element) =>
    row.querySelector('button[aria-label="Reply to message"]');
  try {
    f.state.tail = [];
    f.state.receipts = [started];
    await f.render();
    await f.select(peer);
    assert.equal(inputs().length, 1);
    f.state.saved = [{ role: "user", text: "Prompt A", historyIndex: 0 }];
    peer.messageIndexes = [0];
    peer.inboundTurnIds = [started.turnId];
    await act(async () => f.indexChanged());
    assert.equal(inputs().length, 1);
    assert.ok(
      reply(inputs()[0]),
      "the peer can read the saved input before the global tail updates",
    );
    f.state.receipts = [{ ...started, state: "completed" }];
    await act(async () => f.queueChanged());
    await f.select();
    assert.equal(
      inputs().length,
      1,
      "the separate peer read cannot erase the input from All",
    );
    assert.ok(
      !reply(inputs()[0]),
      "the All receipt bridge is not itself a saved Reply target",
    );
    const [original] = inputs();
    f.state.tail = f.state.saved;
    await f.render();
    assert.equal(inputs().length, 1);
    assert.equal(inputs()[0], original);
    assert.ok(reply(original));
  } finally {
    await f.close();
  }
});

/** 配送元ターンの解放を待つ予約には応答待ちを出さず、配送可能な後続の実行を妨げない。 */
test("conversation column keeps source-blocked deliveries queued until dispatch", async () => {
  const dom = new JSDOM("<div id='root'></div>", { pretendToBeVisual: true });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    navigator: dom.window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  dom.window.requestAnimationFrame = () => 1;
  dom.window.cancelAnimationFrame = () => {};
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    offsetHeight: {
      /** キュー行に固定レイアウト高を与える。 */ get: () => 720,
    },
    offsetWidth: { /** 予約行のレイアウト幅を固定する。 */ get: () => 800 },
    clientHeight: { /** 列の表示高を一定にする。 */ get: () => 720 },
  });
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    for (const kind of ["session", "auxiliary"] as const) {
      let changed: ((id: string) => void) | undefined;
      const blocked: SessionTurnQueueReceipt = {
        sessionId: kind,
        incarnationId: "inc",
        id: "blocked",
        requestId: "blocked-request",
        sequence: 1,
        queuePosition: 1,
        state: "queued",
        turnId: null,
        userMessageSeq: null,
        reason: null,
        releasedAt: null,
        createdAt: "now",
        updatedAt: "now",
        sourceTurnPhase: "running",
        captured: {
          origin: {
            kind: "session",
            operation: "send",
            deliveryTiming: "after_source_turn",
            targetSessionId: kind,
            targetIncarnationId: "inc",
          },
          request: {
            clientRequestId: "blocked-request",
            userMessage: "delayed prompt",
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
      let active = [blocked];
      const api: ConversationMessageColumnApi = {
        cancelQueuedSessionTurn: unexpectedQueueCancellation,
        /** 配送元の状態が変わるたびに現行の予約を返す。 */
        listSessionTurnQueue: async () => active,
        /** 配送状態の変更を通知する購読を一つ保持する。 */
        onSessionTurnQueueChanged: (listener) => {
          changed = listener;
          return () => {
            changed = undefined;
          };
        },
      };
      let latest: SessionMessageColumnProps | null = null;
      /** 同じ配送状態を Main と Auxiliary の実メッセージ列に反映する。 */
      function View() {
        latest = useConversationMessageColumn({
          session: {
            id: kind,
            incarnationId: "inc",
            messages: [],
            runState: "idle",
          },
          baseProps: createBaseProps(kind),
          enabled: true,
          api,
          messageSourceKind: kind,
          liveRun: null,
        });
        return latest ? <SessionMessageColumn {...latest} /> : null;
      }
      await act(async () => root.render(<View key={kind} />));
      /** 予約の変更ごとに計算された最新の応答待ち状態を取得する。 */
      const column = () => latest!;
      for (const source of [
        { sourceTurnPhase: "running" as const },
        { sourceTurnPhase: "unknown" as const },
        { sourceTurnPhase: undefined },
        {
          sourceTurnPhase: "canceled" as const,
          sourceTurnPendingRelease: true,
        },
      ]) {
        active = [{ ...blocked, ...source }];
        await act(async () => changed?.(kind));
        assert.equal(
          column().responsePending,
          false,
          `${kind}: source-blocked input is not a pending response`,
        );
        assert.equal(
          dom.window.document.querySelectorAll(".pending-row").length,
          0,
        );
        assert.ok(
          dom.window.document.querySelector(
            'button[aria-label="Cancel queued turn 1"]',
          ),
        );
      }
      active = [{ ...blocked, sourceTurnPhase: "completed" }];
      await act(async () => changed?.(kind));
      assert.equal(
        column().responsePending,
        true,
        `${kind}: released delivery can own the response`,
      );
      const immediate = {
        ...blocked,
        id: "immediate",
        requestId: "immediate-request",
        sequence: 2,
        queuePosition: 2,
        captured: {
          ...blocked.captured,
          origin: {
            ...blocked.captured.origin!,
            deliveryTiming: "immediate" as const,
          },
          request: {
            ...blocked.captured.request,
            clientRequestId: "immediate-request",
            userMessage: "immediate prompt",
          },
        },
      };
      active = [blocked, immediate];
      await act(async () => changed?.(kind));
      assert.equal(
        column().responsePending,
        true,
        `${kind}: immediate work can pass the blocked delivery`,
      );
      assert.deepEqual(
        [...dom.window.document.querySelectorAll(".message-row")].map((row) => {
          if (row.classList.contains("pending-row")) return "response";
          return row.querySelector("[data-message-body]")?.textContent;
        }),
        ["immediate prompt", "response", "delayed prompt"],
      );
      active = [blocked, { ...immediate, state: "starting" }];
      await act(async () => changed?.(kind));
      assert.equal(
        column().responsePending,
        true,
        `${kind}: starting owns the response`,
      );
      assert.equal(
        dom.window.document.querySelector(
          '[data-queue-receipt-id="immediate"]',
        ),
        null,
      );
      assert.ok(
        dom.window.document.querySelector('[data-queue-receipt-id="blocked"]'),
      );
      await act(async () => root.render(<></>));
    }
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

/** 予約一覧より先にライブ開始が届いても、同一の再開世代に属する受付だけを開始済みとみなす。 */
test("conversation column binds live starts to the matching stale queued receipt", async () => {
  const dom = new JSDOM("<div id='root'></div>", { pretendToBeVisual: true });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    navigator: dom.window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  dom.window.requestAnimationFrame = () => 1;
  dom.window.cancelAnimationFrame = () => {};
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    offsetHeight: {
      /** 応答と予約の行に固定の計測高を与える。 */ get: () => 720,
    },
    offsetWidth: { /** 応答列の計測幅を固定する。 */ get: () => 800 },
    clientHeight: { /** 予約の表示領域高を固定する。 */ get: () => 720 },
  });
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    for (const kind of ["session", "auxiliary"] as const) {
      let changed: ((id: string) => void) | undefined;
      /** 識別子と順序が異なる予約を生成し、ライブが主張する一件を区別する。 */
      const makeReceipt = (
        id: string,
        sequence: number,
      ): SessionTurnQueueReceipt => ({
        sessionId: kind,
        incarnationId: "inc",
        id,
        requestId: `request-${id}`,
        sequence,
        queuePosition: sequence,
        state: "queued",
        turnId: null,
        userMessageSeq: null,
        reason: null,
        releasedAt: null,
        createdAt: "now",
        updatedAt: "now",
        captured: {
          request: {
            clientRequestId: `request-${id}`,
            userMessage: `prompt ${id}`,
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
      });
      const first = makeReceipt("first", 1);
      const second = makeReceipt("second", 2);
      let active = [first, second];
      let holdReads = false;
      const heldReads: Array<() => void> = [];
      const api: ConversationMessageColumnApi = {
        /** 問い合わせ時の予約一覧を複製し、遅延応答に新状態が混ざらないようにする。 */
        listSessionTurnQueue: () => {
          const snapshot = [...active];
          return holdReads
            ? new Promise((resolve) => heldReads.push(() => resolve(snapshot)))
            : Promise.resolve(snapshot);
        },
        /** 遅延した一覧更新を発生させる購読を保持する。 */
        onSessionTurnQueueChanged: (listener) => {
          changed = listener;
          return () => {
            changed = undefined;
          };
        },
      };
      let live: LiveSessionRunState | null = null;
      let messages: SessionMessageColumnProps["messages"] = [];
      let latest: SessionMessageColumnProps | null = null;
      /** 保存入力とライブ開始を、一覧読取とは独立に列へ渡す。 */
      function View() {
        const column = (latest = useConversationMessageColumn({
          session: {
            id: kind,
            incarnationId: "inc",
            messages,
            runState: live ? "running" : "idle",
          },
          baseProps: createBaseProps(kind),
          enabled: true,
          api,
          messageSourceKind: kind,
          liveRun: live,
        }));
        return column ? <SessionMessageColumn {...column} /> : null;
      }
      await act(async () => root.render(<View key={kind} />));
      assert.ok(
        dom.window.document.querySelector('[data-queue-receipt-id="first"]'),
      );
      assert.ok(
        dom.window.document.querySelector('[data-queue-receipt-id="second"]'),
      );

      live = {
        sessionId: kind,
        threadId: "thread",
        runState: "running",
        sessionTurnId: "42",
        turnId: "native",
        queueReceipt: {
          id: "first",
          incarnationId: "other",
          userMessageSeq: 0,
        },
        assistantText: "live answer",
        steps: [],
        backgroundTasks: [],
        usage: null,
        errorMessage: "",
        approvalRequest: null,
        elicitationRequest: null,
      };
      await act(async () => root.render(<View key={kind} />));
      assert.ok(
        dom.window.document.querySelector('[data-queue-receipt-id="first"]'),
        "another incarnation must not claim the receipt",
      );
      assert.ok(
        dom.window.document.querySelector('[data-queue-receipt-id="second"]'),
      );

      holdReads = true;
      await act(async () => changed?.(kind));
      active = [
        { ...first, state: "running", turnId: "42", userMessageSeq: 0 },
        second,
      ];
      live = {
        ...live,
        queueReceipt: { id: "first", incarnationId: "inc", userMessageSeq: 0 },
      };
      messages = [{ role: "user", text: "prompt first", historyIndex: 0 }];
      await act(async () => root.render(<View key={kind} />));
      assert.equal(
        dom.window.document.querySelector('[data-queue-receipt-id="first"]'),
        null,
        "a known start must not retain queued actions",
      );
      assert.ok(
        dom.window.document.querySelector('[data-queue-receipt-id="second"]'),
        "the other queued receipt remains actionable",
      );
      assert.equal(
        dom.window.document.body.textContent?.split("prompt first").length,
        2,
        "canonical and queued copies merge",
      );
      assert.equal(
        (latest as SessionMessageColumnProps | null)?.liveRunAssistantText,
        "live answer",
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 120));
      });
      assert.match(dom.window.document.body.textContent ?? "", /live answer/);

      live = null;
      active = [
        {
          ...first,
          state: "failed",
          turnId: "42",
          userMessageSeq: 0,
          reason: "start failed",
        },
        second,
      ];
      await act(async () => {
        changed?.(kind);
        root.render(<View key={kind} />);
      });
      assert.equal(
        dom.window.document.querySelector('[data-queue-receipt-id="first"]'),
        null,
        "an in-flight stale read must not restore queued actions",
      );
      assert.equal(
        dom.window.document.body.textContent?.split("prompt first").length,
        2,
      );
      holdReads = false;
      await act(async () => {
        heldReads.reverse().forEach((resolve) => resolve());
      });
      assert.match(dom.window.document.body.textContent ?? "", /start failed/);
      assert.ok(
        dom.window.document.querySelector('[data-queue-receipt-id="second"]'),
      );
      await act(async () => root.render(<></>));
    }
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

/** 保存 ID と操作用のライブ ID が異なっても、待機行のまま逐次本文から保存本文へ引き継ぐ。 */
test("conversation column は異なる保存IDとnative IDで初回のlive応答を表示する", async () => {
  const dom = new JSDOM("<div id='root'></div>", { pretendToBeVisual: true });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    navigator: dom.window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  dom.window.requestAnimationFrame = () => 1;
  dom.window.cancelAnimationFrame = () => {};
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    offsetHeight: {
      /** 初回応答行のレイアウト高を安定させる。 */ get: () => 720,
    },
    offsetWidth: {
      /** 旧履歴と新応答のレイアウト幅を固定する。 */ get: () => 800,
    },
    clientHeight: {
      /** 列の表示高を履歴有無によらず揃える。 */ get: () => 720,
    },
  });
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    for (const kind of ["session", "auxiliary"] as const)
      for (const priorHistory of [false, true]) {
        const store = new SessionTurnSubmissions();
        const liveListeners = new Set<
          (id: string, state: LiveSessionRunState | null) => void
        >();
        let queueChanged: ((id: string) => void) | undefined;
        let live: LiveSessionRunState | null = null;
        let saved: SessionMessageColumnProps["messages"] = priorHistory
          ? [
              { role: "user", text: "old prompt" },
              { role: "assistant", text: "old response" },
            ]
          : [];
        const userMessageSeq = saved.length;
        let receipt: SessionTurnQueueReceipt = {
          sessionId: kind,
          incarnationId: "inc",
          id: "receipt",
          requestId: "request",
          sequence: 1,
          queuePosition: 1,
          state: "starting",
          turnId: null,
          userMessageSeq: null,
          reason: null,
          releasedAt: null,
          createdAt: "now",
          updatedAt: "now",
          captured: {
            request: {
              clientRequestId: "request",
              userMessage: "new prompt",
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
        const api = {
          /** ライブの現在値を取得する経路にテスト側の状態を返す。 */
          getLiveSessionRun: async () => live,
          /** 同一ライブ通知を操作パネルと列へ届けられるようにする。 */
          subscribeLiveSessionRun: (
            listener: (id: string, state: LiveSessionRunState | null) => void,
          ) => {
            liveListeners.add(listener);
            return () => {
              liveListeners.delete(listener);
            };
          },
          /** 完了した受付はアクティブ一覧から除外する。 */
          listSessionTurnQueue: async () =>
            receipt.state === "completed" ? [] : [receipt],
          /** 一覧から消えた完了受付も単件参照では返す。 */
          getSessionTurnQueueReceipt: async () => receipt,
          /** 受付の開始・完了変化を発行するための購読先を保存する。 */
          onSessionTurnQueueChanged: (listener: (id: string) => void) => {
            queueChanged = listener;
            return () => {
              queueChanged = undefined;
            };
          },
        };
        let controlTurnId: string | undefined;
        const disposeControls = subscribeSessionRunControls({
          api,
          sessionId: kind,
          /** 操作入力に使われるプロバイダー側のターン ID を捕捉する。 */ onChange:
            (controls) => {
              controlTurnId = controls.inputTurnId;
            },
        });
        let latest: SessionMessageColumnProps | null = null;
        /** 送信受付ストアと保存履歴を使い、通知で更新されるライブ応答を描画する。 */
        function View() {
          latest = useConversationMessageColumn({
            session: {
              id: kind,
              incarnationId: "inc",
              messages: saved,
              runState: live ? "running" : "idle",
            },
            baseProps: { ...createBaseProps(kind), turnSubmissions: store },
            messageSourceKind: kind,
            enabled: true,
            api,
          });
          return latest ? <SessionMessageColumn {...latest} /> : null;
        }
        /** 対象列と旧履歴の有無ごとに React ツリーを分けて表示する。 */
        const render = () =>
          act(async () =>
            root.render(<View key={`${kind}-${priorHistory}`} />),
          );
        /** 旧履歴も含めた応答行を取得し、末尾行の同一性を検査する。 */
        const responses = () => [
          ...dom.window.document.querySelectorAll(".message-row.assistant"),
        ];
        await render();
        await act(async () => {
          store.start({
            sessionId: kind,
            incarnationId: "inc",
            requestId: "request",
            userMessage: "new prompt",
            historyMessageCount: userMessageSeq,
            queuedBehindRun: false,
            error: "",
          });
          store.accept(receipt);
          queueChanged?.(kind);
        });
        const response = responses().at(-1);
        assert.ok(
          response,
          "the submitted request already owns a waiting response",
        );
        receipt = {
          ...receipt,
          state: "running",
          turnId: "42",
          userMessageSeq,
        };
        saved = [...saved, { role: "user", text: "new prompt" }];
        await act(async () => {
          queueChanged?.(kind);
          root.render(<View key={`${kind}-${priorHistory}`} />);
        });
        live = {
          sessionId: kind,
          threadId: "thread",
          sessionTurnId: "42",
          turnId: "native-codex-turn",
          inputAvailable: true,
          runState: "running",
          assistantText: "first live response",
          steps: [],
          backgroundTasks: [],
          usage: null,
          errorMessage: "",
          approvalRequest: null,
          elicitationRequest: null,
        };
        await act(async () => {
          liveListeners.forEach((listener) => listener(kind, live));
        });
        assert.equal(
          (latest as SessionMessageColumnProps | null)?.liveRunAssistantText,
          "first live response",
        );
        assert.equal(controlTurnId, "native-codex-turn");
        assert.ok(responses().at(-1) === response);
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 120));
        });
        assert.match(response.textContent ?? "", /first live response/);
        live = { ...live, assistantText: "first live response extended" };
        await act(async () => {
          liveListeners.forEach((listener) => listener(kind, live));
        });
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 120));
        });
        assert.equal(
          (latest as SessionMessageColumnProps | null)?.liveRunAssistantText,
          "first live response extended",
        );
        assert.match(
          response.textContent ?? "",
          /first live response extended/,
        );
        receipt = { ...receipt, state: "completed" };
        saved = [...saved, { role: "assistant", text: "saved response" }];
        live = null;
        await act(async () => {
          liveListeners.forEach((listener) => listener(kind, live));
          queueChanged?.(kind);
          root.render(<View key={`${kind}-${priorHistory}`} />);
        });
        assert.ok(responses().at(-1) === response);
        assert.match(response.textContent ?? "", /saved response/);
        assert.equal(responses().length, priorHistory ? 2 : 1);
        assert.deepEqual(
          (latest as SessionMessageColumnProps | null)?.messages.map(
            (message) => message.text,
          ),
          [
            ...(priorHistory ? ["old prompt", "old response"] : []),
            "new prompt",
            "saved response",
          ],
        );
        disposeControls();
      }
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

/** 質問への保存済み回答を同文の予約入力とは分け、受付順にかかわらず後続応答の行を引き継ぐ。 */
test("conversation column shows question answers independently of queued submissions", async () => {
  const dom = new JSDOM("<div id='root'></div>", { pretendToBeVisual: true });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    navigator: dom.window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  dom.window.requestAnimationFrame = () => 1;
  dom.window.cancelAnimationFrame = () => {};
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    offsetHeight: { /** 質問回答行の計測高を固定する。 */ get: () => 720 },
    offsetWidth: { /** 質問を含む列の計測幅を固定する。 */ get: () => 800 },
    clientHeight: {
      /** 予約行も収まる一定の表示高を設定する。 */ get: () => 720,
    },
  });
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    for (const kind of ["session", "auxiliary"] as const) {
      for (const arrival of [
        "no-queue",
        "receipt-first",
        "answer-first",
      ] as const) {
        const store = new SessionTurnSubmissions();
        /** 同文の質問回答と区別する予約と、後続実行用の予約を用意する。 */
        const receipt = (sequence: number): SessionTurnQueueReceipt => ({
          sessionId: kind,
          incarnationId: "inc",
          id: `receipt-${sequence}`,
          requestId: `request-${sequence}`,
          sequence,
          queuePosition: sequence,
          state: "queued",
          turnId: null,
          userMessageSeq: null,
          reason: null,
          releasedAt: null,
          createdAt: "now",
          updatedAt: "now",
          captured: {
            request: {
              clientRequestId: `request-${sequence}`,
              userMessage: sequence === 1 ? "same answer" : "later prompt",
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
        });
        const reserved = arrival === "no-queue" ? [] : [receipt(1), receipt(2)];
        let active = arrival === "receipt-first" ? reserved : [];
        const terminals = new Map<string, SessionTurnQueueReceipt>();
        let holdReads = false;
        const reads: (() => void)[] = [];
        let changed: ((id: string) => void) | undefined;
        const mutations: string[] = [];
        const api: ConversationMessageColumnApi = {
          /** 予約照会を開始時の状態で凍結し、保存本文より後に応答できるようにする。 */
          listSessionTurnQueue: () => {
            const snapshot = [...active];
            return holdReads
              ? new Promise((resolve) => reads.push(() => resolve(snapshot)))
              : Promise.resolve(snapshot);
          },
          /** アクティブ一覧にない受付も完了記録から引けるようにする。 */
          getSessionTurnQueueReceipt: async (_id, requestId) =>
            terminals.get(requestId) ??
            active.find((item) => item.requestId === requestId) ??
            null,
          /** 質問の状態とは別に予約変更を受け取る購読先を保持する。 */
          onSessionTurnQueueChanged: (listener) => {
            changed = listener;
            return () => {
              changed = undefined;
            };
          },
          /** 読み取り専用の投影で予約取消が発生したら失敗させる。 */
          cancelQueuedSessionTurn: async () => {
            mutations.push("cancel");
            throw new Error("Unexpected queue mutation");
          },
          /** 表示だけで予約入力の送出がなされないことを観測する。 */
          sendQueuedSessionInput: async () => {
            mutations.push("input");
            throw new Error("Unexpected queue mutation");
          },
        };
        let saved: SessionMessageColumnProps["messages"] = [
          { role: "user", text: "current prompt", historyIndex: 0 },
        ];
        let live: LiveSessionRunState | null = {
          sessionId: kind,
          threadId: "thread",
          turnId: "current",
          runState: "running",
          assistantText: "current response",
          steps: [],
          backgroundTasks: [],
          usage: null,
          errorMessage: "",
          approvalRequest: null,
          elicitationRequest: null,
        };
        let latest: SessionMessageColumnProps | null = null;
        /** 予約の到着順に応じた保存内容とライブ応答を実列に渡す。 */
        function View() {
          latest = useConversationMessageColumn({
            session: {
              id: kind,
              incarnationId: "inc",
              messages: saved,
              runState: live?.runState ?? "idle",
            },
            baseProps: { ...createBaseProps(kind), turnSubmissions: store },
            messageSourceKind: kind,
            enabled: true,
            api,
            liveRun: live,
          });
          return latest ? <SessionMessageColumn {...latest} /> : null;
        }
        /** 到着順ごとに独立した列を描画する。 */
        const render = () =>
          act(async () => root.render(<View key={`${kind}-${arrival}`} />));
        /** 質問回答のキーと予約状態を照合するため最新の投影を取得する。 */
        const column = () => {
          assert.ok(latest);
          return latest;
        };
        /** 予約と回答を含むユーザー本文の画面上の順序を取り出す。 */
        const users = () =>
          [
            ...dom.window.document.querySelectorAll(
              ".message-row.user .rich-text",
            ),
          ].map((node) => node.textContent);
        /** 現在保留中の予約一覧照会をまとめて完了させる。 */
        const finishReads = () =>
          act(async () => {
            reads.splice(0).forEach((reply) => reply());
          });
        await render();
        const responseNode = dom.window.document.querySelector(
          ".message-row.assistant",
        );
        const responseKey = column().responsePresentationKey;
        await act(async () => {
          for (const item of reserved) {
            store.start({
              sessionId: kind,
              incarnationId: "inc",
              requestId: item.requestId,
              userMessage: item.captured.request.userMessage,
              historyMessageCount: 1,
              queuedBehindRun: true,
              error: "",
            });
            if (arrival === "receipt-first") store.accept(item);
          }
        });
        holdReads = true;
        await act(async () => changed?.(kind));
        const staleRead = reads.shift()!;
        saved = [
          ...saved,
          { role: "user", text: "same answer", historyIndex: 1 },
        ];
        await render();
        await act(async () => staleRead());
        if (reserved.length)
          assert.equal(
            column().messages.some(
              (message) =>
                message.role === "user" && message.historyIndex === 1,
            ),
            false,
            "a pre-history read cannot resolve this handoff",
          );
        await finishReads();
        assert.deepEqual(
          users(),
          [
            "current prompt",
            "same answer",
            ...(arrival === "receipt-first"
              ? reserved.map((item) => item.captured.request.userMessage)
              : []),
          ],
          `${kind}/${arrival}: saved answer is not a queued prompt`,
        );
        const answerKey = column().messageKeys?.[1];
        assert.equal(
          dom.window.document.querySelector(".message-row.assistant"),
          responseNode,
        );
        assert.equal(column().responsePresentationKey, responseKey);
        active = reserved;
        await act(async () => {
          reserved.forEach((item) => store.accept(item));
          changed?.(kind);
        });
        await finishReads();
        saved = [
          ...saved,
          { role: "user", text: "second answer", historyIndex: 2 },
        ];
        await render();
        await finishReads();
        assert.deepEqual(users(), [
          "current prompt",
          "same answer",
          "second answer",
          ...reserved.map((item) => item.captured.request.userMessage),
        ]);
        assert.equal(column().messageKeys?.[1], answerKey);
        assert.equal(
          dom.window.document.querySelector(".message-row.assistant"),
          responseNode,
        );
        assert.deepEqual(
          store.getSnapshot().map((item) => item.requestId),
          reserved.map((item) => item.requestId),
        );
        saved = [
          ...saved,
          { role: "assistant", text: "current response", historyIndex: 3 },
        ];
        live = null;
        await render();
        if (reserved.length) {
          const queuedUserKey = column().messageKeys?.[4];
          const queuedResponseNode =
            dom.window.document.querySelector(".pending-row");
          // ユーザーメッセージと対応する受付記録は一緒に確定され、異なるのは配信順だけである。
          terminals.set("request-1", {
            ...reserved[0],
            state: "completed",
            turnId: "next",
            userMessageSeq: 4,
          });
          active = [reserved[1]];
          if (arrival === "receipt-first") {
            await act(async () => changed?.(kind));
            await finishReads();
            assert.ok(
              queuedResponseNode &&
                dom.window.document.querySelector(".pending-row") ===
                  queuedResponseNode,
            );
          }
          saved = [
            ...saved,
            { role: "user", text: "same answer", historyIndex: 4 },
            { role: "assistant", text: "next response", historyIndex: 5 },
          ];
          await render();
          assert.deepEqual(
            users(),
            [
              "current prompt",
              "same answer",
              "second answer",
              "same answer",
              "later prompt",
            ],
            "canonical-first delivery does not duplicate the reserved prompt",
          );
          await finishReads();
          assert.deepEqual(
            column()
              .messages.filter((message) => message.role === "user")
              .map((message) => message.text),
            [
              "current prompt",
              "same answer",
              "second answer",
              "same answer",
              "later prompt",
            ],
          );
          assert.equal(column().messageKeys?.[4], queuedUserKey);
          assert.deepEqual(
            store.getSnapshot().map((item) => item.requestId),
            ["request-2"],
          );
          /** 後続ターンの保存済み応答を探し、以前の待機ノードとの比較に使う。 */
          const savedResponse = () =>
            [
              ...dom.window.document.querySelectorAll(".message-row.assistant"),
            ].find((node) => node.textContent?.includes("next response"));
          assert.ok(
            queuedResponseNode && savedResponse() === queuedResponseNode,
            `${kind}/${arrival}: fast completion retains the pending response DOM`,
          );
          assert.ok(
            dom.window.document.querySelector(".pending-row") &&
              dom.window.document.querySelector(".pending-row") !==
                queuedResponseNode,
            "the next queued turn owns a separate pending response",
          );
          await act(async () => changed?.(kind));
          await finishReads();
          assert.ok(
            savedResponse() === queuedResponseNode,
            "the saved response keeps its DOM after the consumed receipt is removed",
          );
        }
        assert.deepEqual(mutations, []);
        assert.deepEqual(
          reserved,
          arrival === "no-queue" ? [] : [receipt(1), receipt(2)],
          "projection does not modify queued receipts",
        );
      }
    }
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

/** 次のターンが本文化より先に開始しても応答行を取り違えず、質問や承認も正しい行に結び付ける。 */
test("conversation column retains empty responses when the next turn starts before history", async (t) => {
  const consoleErrors = t.mock.method(console, "error");
  const dom = new JSDOM("<div id='root'></div>", { pretendToBeVisual: true });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    navigator: dom.window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  dom.window.requestAnimationFrame = () => 1;
  dom.window.cancelAnimationFrame = () => {};
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    offsetHeight: {
      /** 複数ターンにまたがる行の計測高を固定する。 */ get: () => 720,
    },
    offsetWidth: { /** カードの配置幅をシナリオ間で揃える。 */ get: () => 800 },
    clientHeight: {
      /** 応答待ち状態の表示領域高を固定する。 */ get: () => 720,
    },
  });
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    const scenarios = [
      ["starting", false, false, "completed"],
      ["starting", true, false, "completed"],
      ["running", false, false, "completed"],
      ["running", true, false, "completed"],
      ["running", true, true, "completed"],
      ["running", true, false, "failed"],
      ["running", true, false, "canceled"],
    ] as const;
    for (const kind of ["session", "auxiliary"] as const)
      for (const reversed of [false, true])
        for (const [
          nextState,
          liveFirst,
          withInput,
          terminalState,
        ] of scenarios) {
          const store = new SessionTurnSubmissions();
          /** 実行順を保ったまま、受付の通し番号だけを反転できるようにする。 */
          const receipt = (sequence: number): SessionTurnQueueReceipt => ({
            sessionId: kind,
            incarnationId: "inc",
            id: `receipt-${sequence}`,
            requestId: `request-${sequence}`,
            sequence: reversed && sequence <= 2 ? 3 - sequence : sequence,
            queuePosition: sequence,
            state: "queued",
            turnId: null,
            userMessageSeq: null,
            reason: null,
            releasedAt: null,
            createdAt: "now",
            updatedAt: "now",
            captured: {
              request: {
                clientRequestId: `request-${sequence}`,
                userMessage: `prompt-${sequence}`,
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
          });
          let active = [receipt(1), receipt(2)];
          const terminals = new Map<string, SessionTurnQueueReceipt>();
          let changed: ((id: string) => void) | undefined;
          const api: ConversationMessageColumnApi = {
            /** その時点で未完了の予約を列に渡す。 */
            listSessionTurnQueue: async () => active,
            /** 終了したターンの受付をアクティブ一覧より優先して返す。 */
            getSessionTurnQueueReceipt: async (_id, requestId) =>
              terminals.get(requestId) ??
              active.find((item) => item.requestId === requestId) ??
              null,
            /** ターンの進行や入力合流に伴う予約通知を制御する。 */
            onSessionTurnQueueChanged: (listener) => {
              changed = listener;
              return () => {
                changed = undefined;
              };
            },
          };
          for (const item of active) {
            store.start({
              sessionId: kind,
              incarnationId: "inc",
              requestId: item.requestId,
              userMessage: item.captured.request.userMessage,
              historyMessageCount: 0,
              queuedBehindRun: item.queuePosition > 1,
              error: "",
            });
            store.accept(item);
          }
          let saved: SessionMessageColumnProps["messages"] = [];
          let live: LiveSessionRunState | null = null;
          let latest: SessionMessageColumnProps | null = null;
          /** 保存・ライブ・受付を列に渡し、投影された行キーに重複がないことも確認する。 */
          function View() {
            const props = useConversationMessageColumn({
              session: {
                id: kind,
                incarnationId: "inc",
                messages: saved,
                runState: live?.runState ?? "idle",
              },
              baseProps: { ...createBaseProps(kind), turnSubmissions: store },
              messageSourceKind: kind,
              enabled: true,
              api,
              liveRun: live,
            });
            latest = props;
            if (props)
              assert.equal(
                new Set(props.messageKeys).size,
                props.messageKeys?.length,
                "projected row keys stay unique",
              );
            return props ? <SessionMessageColumn {...props} /> : null;
          }
          const viewKey = `${kind}-${reversed}-${nextState}-${liveFirst}-${withInput}-${terminalState}`;
          const nextUserSeq = withInput ? 3 : 2;
          const thirdUserSeq = nextUserSeq + 2;
          /** 同じシナリオの更新を同一 React ツリーに反映する。 */
          const render = () =>
            act(async () => root.render(<View key={viewKey} />));
          /** 応答行を順に集め、ターンごとの行を追跡する。 */
          const responses = () => [
            ...dom.window.document.querySelectorAll(".message-row.assistant"),
          ];
          await render();
          const first = responses()[0];
          assert.ok(first);
          const firstAvatar = first.querySelector(".message-avatar");
          const firstCard = first.querySelector(".message-card");
          const failure =
            terminalState === "failed" ? "fixture terminal failure" : undefined;
          const checkEmptyMention =
            !reversed &&
            nextState === "running" &&
            liveFirst &&
            !withInput &&
            !failure;
          const nextLive: LiveSessionRunState = {
            sessionId: kind,
            threadId: "thread",
            sessionTurnId: "turn-2",
            turnId: "native-turn-2",
            runState: "running",
            assistantText: "response-2",
            steps: [],
            backgroundTasks: [],
            usage: null,
            errorMessage: "",
            approvalRequest: null,
            elicitationRequest: null,
          };
          if (checkEmptyMention) {
            active = [
              {
                ...receipt(1),
                state: "running",
                turnId: "turn-1",
                userMessageSeq: 0,
              },
              receipt(2),
            ];
            live = {
              ...nextLive,
              sessionTurnId: "turn-1",
              turnId: "native-turn-1",
              assistantText: "",
              mentionsUser: true,
            };
            await act(async () => {
              changed?.(kind);
              root.render(<View key={viewKey} />);
            });
            assert.equal(responses()[0], first);
            assert.equal(
              first.querySelector(".message-character-name")?.textContent,
              "@User",
            );
            live = null;
            await render();
            assert.equal(
              first.querySelector(".message-character-name")?.textContent,
              "@User",
            );
          }
          terminals.set("request-1", {
            ...receipt(1),
            state: terminalState,
            turnId: "turn-1",
            userMessageSeq: 0,
            reason: failure ?? null,
          });
          if (
            checkEmptyMention &&
            kind === "auxiliary" &&
            terminalState === "completed"
          ) {
            active = [receipt(2)];
            await act(async () => changed?.(kind));
            assert.equal(responses()[0], first);
            assert.match(first.textContent ?? "", /Loading response/);
            assert.equal(
              first.querySelector(".message-character-name")?.textContent,
              "@User",
            );
          }
          active = [
            {
              ...receipt(2),
              state: nextState,
              turnId: nextState === "running" ? "turn-2" : null,
              userMessageSeq: nextState === "running" ? nextUserSeq : null,
            },
          ];
          if (nextState === "starting" && liveFirst) {
            nextLive.approvalRequest = {
              requestId: "approval-2",
              provider: "codex",
              kind: "command",
              title: "Approve next task",
              summary: "Next task approval",
              decisionMode: "direct-decision",
            };
            nextLive.elicitationRequest = {
              requestId: "question-2",
              provider: "codex",
              turnId: "native-turn-2",
              kind: "question",
              delivery: "user-message",
              mode: "form",
              message: "Next task question",
              fields: [
                {
                  type: "text",
                  name: "answer",
                  title: "Next answer",
                  required: true,
                },
              ],
            };
          }
          if (liveFirst) live = nextLive;
          await act(async () => {
            if (withInput) {
              const input = {
                ...receipt(3),
                state: "completed" as const,
                inputTurnId: "turn-1",
                turnId: "turn-1",
                userMessageSeq: 1,
              };
              terminals.set(input.requestId, input);
              store.start({
                sessionId: kind,
                incarnationId: "inc",
                requestId: input.requestId,
                userMessage: "prompt-3",
                historyMessageCount: 0,
                queuedBehindRun: true,
                error: "",
              });
              store.accept(input);
            }
            changed?.(kind);
            root.render(<View key={viewKey} />);
          });
          assert.ok(
            first.isConnected && responses()[0] === first,
            `${kind}/${nextState}: the old waiting surface survives the next start`,
          );
          assert.equal(responses().length, 2);
          assert.match(
            first.textContent ?? "",
            failure ? /fixture terminal failure/ : /Loading response/,
          );
          const second = responses()[1];
          if (checkEmptyMention) {
            assert.equal(
              first.querySelector(".message-character-name")?.textContent,
              terminalState === "completed" ? "@User" : undefined,
            );
            assert.equal(second.querySelector(".message-character-name"), null);
          }
          const secondAvatar = second.querySelector(".message-avatar");
          const secondCard = second.querySelector(".message-card");
          if (nextState === "running") {
            live = nextLive;
            await render();
            assert.ok(
              responses()[0] === first && responses()[1] === second,
              "the next live body belongs to the next response surface",
            );
          }
          saved = [{ role: "user", text: "prompt-1", historyIndex: 0 }];
          if (withInput)
            saved.push({ role: "user", text: "prompt-3", historyIndex: 1 });
          const savedFirstBody =
            terminalState === "canceled" ? "Run canceled." : "final-1";
          saved.push({
            role: "assistant",
            text: savedFirstBody,
            historyIndex: nextUserSeq - 1,
            ...(failure ? { runFailure: failure } : {}),
          });
          await render();
          assert.ok(
            responses()[0] === first && responses()[1] === second,
            "old canonical arrival cannot replace either response surface",
          );
          assert.ok(
            first.querySelector(".message-avatar") === firstAvatar &&
              first.querySelector(".message-card") === firstCard,
          );
          assert.ok(first.textContent?.includes(savedFirstBody));
          assert.ok(!second.textContent?.includes(savedFirstBody));
          if (checkEmptyMention)
            assert.equal(first.querySelector(".message-character-name"), null);
          assert.deepEqual(
            store.getSnapshot().map((item) => item.requestId),
            ["request-2"],
          );
          if (nextState === "starting" && liveFirst) {
            assert.equal(
              (latest as unknown as SessionMessageColumnProps).isRunning,
              true,
              "binding wait does not fake an idle runtime",
            );
            assert.doesNotMatch(
              dom.window.document.body.textContent ?? "",
              /response-2|Next answer|Next task approval/,
            );
            active = [
              {
                ...receipt(2),
                state: "running",
                turnId: "turn-2",
                userMessageSeq: nextUserSeq,
              },
            ];
            await act(async () => {
              changed?.(kind);
              root.render(<View key={viewKey} />);
            });
            assert.ok(
              responses()[0] === first && responses()[1] === second,
              "receipt binding keeps both response surfaces",
            );
            assert.match(second.textContent ?? "", /response-2/);
            assert.match(second.textContent ?? "", /Next answer/);
            assert.match(second.textContent ?? "", /Next task approval/);
            assert.doesNotMatch(
              first.textContent ?? "",
              /response-2|Next answer|Next task approval/,
            );
          }
          terminals.set("request-2", {
            ...receipt(2),
            state: "completed",
            turnId: "turn-2",
            userMessageSeq: nextUserSeq,
          });
          active = [];
          live = null;
          await act(async () => {
            changed?.(kind);
            root.render(<View key={viewKey} />);
          });
          saved = [
            ...saved,
            { role: "user", text: "prompt-2", historyIndex: nextUserSeq },
            {
              role: "assistant",
              text: "final-2",
              historyIndex: nextUserSeq + 1,
            },
          ];
          await render();
          assert.ok(responses()[0] === first && responses()[1] === second);
          assert.ok(
            first.querySelector(".message-avatar") === firstAvatar &&
              first.querySelector(".message-card") === firstCard,
          );
          assert.ok(
            second.querySelector(".message-avatar") === secondAvatar &&
              second.querySelector(".message-card") === secondCard,
          );
          assert.deepEqual(
            [
              ...dom.window.document.querySelectorAll(
                ".message-row .rich-text",
              ),
            ].map((node) => node.textContent),
            [
              "prompt-1",
              ...(withInput ? ["prompt-3"] : []),
              savedFirstBody,
              "prompt-2",
              "final-2",
            ],
          );
          assert.equal(store.getSnapshot().length, 0);
          active = [receipt(4)];
          await act(async () => {
            store.start({
              sessionId: kind,
              incarnationId: "inc",
              requestId: "request-4",
              userMessage: "prompt-4",
              historyMessageCount: thirdUserSeq,
              queuedBehindRun: false,
              error: "",
            });
            store.accept(active[0]);
            changed?.(kind);
          });
          const third = responses().at(-1);
          assert.ok(third && third !== second);
          active = [
            {
              ...receipt(4),
              state: "running",
              turnId: "turn-3",
              userMessageSeq: thirdUserSeq,
            },
          ];
          live = {
            ...nextLive,
            sessionTurnId: "turn-3",
            turnId: "native-turn-3",
            assistantText: "",
            approvalRequest: null,
            elicitationRequest: null,
          };
          await act(async () => {
            changed?.(kind);
            root.render(<View key={viewKey} />);
          });
          assert.ok(
            responses().at(-1) === third,
            "a request's own first live cannot replace its pending surface",
          );
          live = { ...live, runState: "completed", assistantText: "final-3" };
          terminals.set("request-4", { ...active[0], state: "completed" });
          active = [];
          saved = [
            ...saved,
            { role: "user", text: "prompt-4", historyIndex: thirdUserSeq },
            {
              role: "assistant",
              text: "final-3",
              historyIndex: thirdUserSeq + 1,
            },
          ];
          await act(async () => {
            changed?.(kind);
            root.render(<View key={viewKey} />);
          });
          assert.ok(responses().at(-1) === third);
        }
    assert.equal(
      consoleErrors.mock.calls.filter((call) =>
        /same key|unique.*key/i.test(String(call.arguments[0])),
      ).length,
      0,
      "React receives no duplicate response keys",
    );
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

/** プレビューの検索通知はアクティブな会話だけを開き、入力欄へフォーカスを移す。 */
test("HTML previewのFind通知はactiveなMain/Auxiliary会話の検索を開く", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    pretendToBeVisual: true,
  });
  const globals = [
    "window",
    "document",
    "HTMLElement",
    "Node",
    "navigator",
    "IS_REACT_ACT_ENVIRONMENT",
  ] as const;
  const previous = globals.map((key) =>
    Object.getOwnPropertyDescriptor(globalThis, key),
  );
  const values = [
    dom.window,
    dom.window.document,
    dom.window.HTMLElement,
    dom.window.Node,
    dom.window.navigator,
    true,
  ];
  globals.forEach((key, index) =>
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: values[index],
    }),
  );
  dom.window.HTMLElement.prototype.scrollTo = () => {};
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperty(dom.window.HTMLElement.prototype, "offsetHeight", {
    /** プレビューを含む行の計測高を固定する。 */ get: () => 600,
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, "offsetWidth", {
    /** プレビューの配置幅を安定させる。 */ get: () => 800,
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, "clientHeight", {
    /** 検索欄が開く列の表示高を固定する。 */ get: () => 600,
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, "clientWidth", {
    /** 検索欄を置く表示領域の幅を固定する。 */ get: () => 800,
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, "attachEvent", {
    /** 入力フォーカス時に React が参照する旧イベント登録口を満たす。 */ value() {},
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, "detachEvent", {
    /** フォーカス解除時の旧イベント解除口を満たす。 */ value() {},
  });
  const intersection = installIntersectionObserver();
  const listeners = new Set<(event: HtmlPreviewEvent) => void>();
  let mountedId = "";
  Object.defineProperty(dom.window, "withmate", {
    value: {
      /** プレビューで開く固定の HTML と表示ファイル名を返す。 */
      readSessionHtmlPreview: async () => ({
        html: "<h1>Chart</h1>",
        fileName: "chart.html",
      }),
      /** マウント時にリンクの出自とパスを照合し、通知に使う ID を捕捉する。 */
      mountHtmlPreview: async ({ id, source }: HtmlPreviewMountRequest) => {
        assert.equal(source.kind, "link");
        if (source.kind === "link")
          assert.equal(source.request.target, "/work/chart.html");
        mountedId = id;
        return { url: "withmate-html-preview://test/", partition: "test" };
      },
      /** 検索の検証では配色をゲストへ転送しない。 */
      setHtmlPreviewColorMode: async () => {},
      /** テスト用のマウントには外部資源の破棄処理を行わない。 */
      disposeHtmlPreview: async () => {},
      /** プレビューの応答は別プロセスに送信しない。 */
      respondHtmlPreview: async () => {},
      /** マウント済みプレビューへ検索通知を送るための購読を保持する。 */
      subscribeHtmlPreviewEvents: (
        listener: (event: HtmlPreviewEvent) => void,
      ) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
  });
  const root = createRoot(dom.window.document.getElementById("root")!);
  /** 同じ HTML を持つ対象列を、指定したアクティブ状態で描画する。 */
  const render = (id: string, active: boolean) =>
    root.render(
      <SessionMessageColumn
        {...createBaseProps(id)}
        key={id}
        provider="codex"
        isContentActive={active}
        messages={[
          {
            role: "assistant",
            text: 'Before visualize{"path":"/work/chart.html"} After',
          },
        ]}
        messageKeys={["response"]}
      />,
    );
  /** 開かれた会話内検索の入力欄を探す。 */
  const findInput = () =>
    dom.window.document.querySelector<HTMLInputElement>(
      'input[aria-label="Find in current content"]',
    );
  try {
    for (const owner of ["main", "aux"]) {
      mountedId = "";
      await act(async () => render(owner, true));
      assert.ok(mountedId, owner);
      assert.equal(findInput(), null, owner);
      await act(async () =>
        listeners.forEach((listener) =>
          listener({ id: mountedId, type: "find" }),
        ),
      );
      assert.ok(findInput(), owner);
      assert.equal(dom.window.document.activeElement, findInput(), owner);
      await act(async () =>
        dom.window.document
          .querySelector<HTMLButtonElement>('button[aria-label="Close find"]')!
          .click(),
      );
      await act(async () => render(owner, false));
      await act(async () =>
        listeners.forEach((listener) =>
          listener({ id: mountedId, type: "find" }),
        ),
      );
      assert.equal(findInput(), null, owner);
    }
  } finally {
    await act(async () => root.unmount());
    intersection.restore();
    dom.window.close();
    globals.forEach((key, index) => {
      if (previous[index])
        Object.defineProperty(globalThis, key, previous[index]!);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
});

/** 列の所有者切替や非表示後も閲覧位置を復元し、末尾操作では追従に戻れることを検査する。 */
test("conversation column はownerと非表示期間を跨いで閲覧anchorと追従状態を保持する", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    pretendToBeVisual: true,
  });
  const globals = [
    "window",
    "document",
    "HTMLElement",
    "Node",
    "navigator",
  ] as const;
  const previous = globals.map((key) =>
    Object.getOwnPropertyDescriptor(globalThis, key),
  );
  globals.forEach((key) =>
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: dom.window[key],
    }),
  );
  const actEnvironment = (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT;
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  dom.window.requestAnimationFrame = (callback) => {
    frames.set(++frameId, callback);
    return frameId;
  };
  dom.window.cancelAnimationFrame = (id) => {
    frames.delete(id);
  };
  /** 次の描画フレームに繰り延べられたスクロール位置の計測を進める。 */
  const flushFrames = async () => {
    await act(async () => {
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach((callback) => callback(0));
    });
  };
  const cache = new Map<string, ConversationColumnCache>();
  let latest: ReturnType<typeof useConversationMessageColumn> = null;
  let text = "response";
  let updatedAt = "2026-10-17T01:00:00.000Z";
  let rowTop = -12;
  let rowHeight = 100;
  let rowReads = 0;
  /** 所有者・可視性・可変の行内容をフックに渡し、スクロール通知口を設置する。 */
  function Probe({ id, enabled }: { id: string; enabled: boolean }) {
    latest = useConversationMessageColumn({
      session: { id, updatedAt, messages: [{ role: "assistant", text }] },
      baseProps: createBaseProps(id),
      enabled,
      stateCache: cache,
      liveRun: null,
    });
    return React.createElement(
      "div",
      { ref: latest?.messageListRef, onScroll: latest?.onMessageListScroll },
      React.createElement("div", {
        className: "session-message-virtual-row",
        "data-index": 0,
      }),
    );
  }
  /** 追従状態と復元要求が含まれる最新の投影を取得する。 */
  const current = () => {
    assert.ok(latest);
    return latest;
  };
  const root = createRoot(dom.window.document.getElementById("root")!);
  /** 同じメッセージ列を、別の所有者や非表示状態で再描画する。 */
  const render = async (id = "main", enabled = true) =>
    act(async () => root.render(React.createElement(Probe, { id, enabled })));
  try {
    await render();
    const list = current().messageListRef.current!;
    Object.defineProperties(list, {
      scrollHeight: { configurable: true, value: 1_000 },
      clientHeight: { configurable: true, value: 100 },
    });
    const row = list.firstElementChild as HTMLElement;
    row.getBoundingClientRect = () => {
      rowReads += 1;
      return new dom.window.DOMRect(0, rowTop, 400, rowHeight);
    };
    await act(async () => {
      list.dispatchEvent(
        new dom.window.WheelEvent("wheel", { deltaY: -10, bubbles: true }),
      );
      list.scrollTop = 200;
      list.dispatchEvent(new dom.window.Event("scroll"));
      list.dispatchEvent(new dom.window.Event("scroll"));
      assert.equal(rowReads, 0, "scroll handlers defer anchor layout reads");
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach((callback) => callback(0));
      assert.deepEqual(
        cache.get("main")?.anchor,
        { key: "session-main-0", offset: -12, messageIndex: 0 },
        "the frame sees a stop before React commits its following flag",
      );
    });
    assert.equal(
      rowReads,
      1,
      "repeated scrolls share one anchor measurement per frame",
    );
    rowTop = 150;
    await act(async () => list.dispatchEvent(new dom.window.Event("scroll")));
    await flushFrames();
    assert.equal(
      cache.get("main")?.anchor?.offset,
      -12,
      "an overscan row below the viewport is not a visible anchor",
    );
    rowTop = -22;
    await act(async () => current().onMessageListLayout?.());
    await flushFrames();
    assert.equal(
      cache.get("main")?.anchor?.offset,
      -22,
      "committed virtual range layout refreshes the reading position without another scroll event",
    );
    text = "replaced";
    await render();
    assert.equal(current().isMessageListFollowing, false);
    assert.equal(list.scrollTop, 200);
    await render("aux");
    assert.equal(
      current().isMessageListFollowing,
      true,
      "Auxiliary has its own following state",
    );
    rowTop = 80;
    rowHeight = 200;
    await render();
    assert.equal(current().isMessageListFollowing, false);
    assert.equal(current().messageJumpRequest?.key, "session-main-0");
    assert.equal(
      current().messageJumpRequest?.offset,
      -22,
      "restore retains the latest reading offset after geometry changes",
    );
    await act(async () => current().onJumpToBottom?.());
    assert.equal(current().isMessageListFollowing, true);
    await flushFrames();
    rowTop = -37;
    await act(async () => {
      list.dispatchEvent(
        new dom.window.WheelEvent("wheel", { deltaY: -10, bubbles: true }),
      );
      list.scrollTop = 360;
      list.dispatchEvent(new dom.window.Event("scroll"));
    });
    await flushFrames();
    const readingAnchor = {
      key: "session-main-0",
      offset: -37,
      messageIndex: 0,
    };
    assert.equal(current().isMessageListFollowing, false);
    assert.equal(list.scrollTop, 360);
    assert.equal(cache.get("main")?.scrollState?.scrollTop, 360);
    assert.deepEqual(
      cache.get("main")?.anchor,
      readingAnchor,
      "the hook captures a distinct reading position before hiding",
    );
    const requestIdBeforeHide = current().messageJumpRequest?.requestId ?? 0;
    await render("main", false);
    text = "modified";
    updatedAt = "2026-10-17T01:00:01.000Z";
    await render("main", false);
    await render();
    assert.equal(current().isMessageListFollowing, false);
    const restoredRequest = current().messageJumpRequest;
    assert.ok(restoredRequest);
    assert.equal(restoredRequest.sessionId, "main");
    assert.equal(restoredRequest.key, readingAnchor.key);
    assert.equal(restoredRequest.offset, readingAnchor.offset);
    assert.ok(
      restoredRequest.requestId > requestIdBeforeHide,
      "redisplay issues a fresh restore handoff rather than reusing the owner-switch request",
    );
    await act(async () => current().onJumpToBottom?.());
    assert.equal(current().isMessageListFollowing, true);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    globals.forEach((key, index) => {
      const descriptor = previous[index];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
});

/** 受理済みの Steer を正本の到着前後に一度だけ数え、保留中の予約や閲覧ページを検索末尾へ混ぜない。 */
test("finite Find counts accepted Steer bridge once before and after canonical arrival", async () => {
  const dom = new JSDOM(
    "<!doctype html><html><body><div id='root'></div></body></html>",
    { pretendToBeVisual: true },
  );
  const globals = [
    "window",
    "document",
    "HTMLElement",
    "Node",
    "navigator",
    "DOMRect",
    "Event",
    "MouseEvent",
  ] as const;
  const previous = globals.map((key) =>
    Object.getOwnPropertyDescriptor(globalThis, key),
  );
  globals.forEach((key) =>
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: dom.window[key],
    }),
  );
  const actEnvironment = (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT;
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(dom.window.HTMLElement.prototype, "attachEvent", {
    /** React の旧イベント登録を DOM のイベント登録に接続する。 */ value(
      this: HTMLElement,
      name: string,
      listener: EventListener,
    ) {
      this.addEventListener(name.replace(/^on/, ""), listener);
    },
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, "detachEvent", {
    /** 検索欄の旧イベント解除を対応する DOM 操作へ転送する。 */ value(
      this: HTMLElement,
      name: string,
      listener: EventListener,
    ) {
      this.removeEventListener(name.replace(/^on/, ""), listener);
    },
  });
  dom.window.HTMLElement.prototype.scrollTo = function () {};
  dom.window.HTMLElement.prototype.scrollIntoView = function () {};
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    offsetHeight: {
      /** 検索対象の行に一定の計測高を与える。 */ get: () => 720,
    },
    offsetWidth: { /** 検索バーを含む列の幅を固定する。 */ get: () => 800 },
    clientHeight: { /** 閲覧ページ切替中も表示高を揃える。 */ get: () => 720 },
  });
  const saved = [
    { role: "user" as const, text: "old request", historyIndex: 60 },
    { role: "assistant" as const, text: "old response", historyIndex: 61 },
    { role: "user" as const, text: "current request", historyIndex: 62 },
    { role: "assistant" as const, text: "current response", historyIndex: 63 },
  ];
  let canonical = false;
  let active: SessionTurnQueueReceipt[] = [
    {
      sessionId: "aux",
      incarnationId: "inc",
      id: "steer",
      requestId: "request",
      sequence: 1,
      queuePosition: 1,
      state: "queued",
      turnId: null,
      userMessageSeq: null,
      captured: {
        request: {
          userMessage: "needle",
          clientRequestId: "request",
          executionOptions: {
            model: "model",
            reasoningEffort: "medium",
            approvalMode: "never",
            codexSandboxMode: "read-only",
            codexSpeed: "standard",
            codexReviewer: "user",
            customAgentName: "",
          },
        },
        attachments: [],
        provider: "codex",
        workspacePath: "workspace",
      },
      reason: null,
      releasedAt: null,
      createdAt: "now",
      updatedAt: "now",
    },
  ];
  const completed = {
    ...active[0],
    state: "completed" as const,
    inputTurnId: "turn",
    userMessageSeq: 64,
  };
  const live: LiveSessionRunState = {
    sessionId: "aux",
    threadId: "thread",
    turnId: "turn",
    runState: "running",
    inputAvailable: true,
    assistantText: "",
    steps: [],
    backgroundTasks: [],
    usage: null,
    errorMessage: "",
    approvalRequest: null,
    elicitationRequest: null,
  };
  const api: ConversationMessageColumnApi = {
    /** 未送信の Steer が含まれるアクティブ予約を返す。 */
    listSessionTurnQueue: async () => active,
    /** 送出済み Steer を確定した履歴番号付きの受付として返す。 */
    getSessionTurnQueueReceipt: async () => completed,
    /** 予約をアクティブ一覧から外し、Steer の成功結果を返す。 */
    sendQueuedSessionInput: async () => {
      active = [];
      return completed;
    },
    /** 現在の履歴末尾とは別の、過去閲覧ページを返す。 */
    getConversationPage: async () => ({
      sessionId: "aux",
      incarnationId: "inc",
      startIndex: 0,
      totalCount: canonical ? 65 : 64,
      messages: [{ role: "user", text: "browse request", historyIndex: 0 }],
    }),
    /** 正本到着後だけ、確定した履歴番号をサーバー検索結果に含める。 */
    searchConversation: async (_id, request) => ({
      status: "complete",
      stamp: {
        generationId: "generation",
        ownerIdentity: "aux:inc",
        contentRevision: canonical ? 65 : 64,
        requestId: request.requestId,
      },
      incarnationId: "inc",
      messageCount: canonical ? 65 : 64,
      totalCount: canonical ? 1 : 0,
      offset: 0,
      items: canonical ? [{ messageIndex: 64, occurrenceIndex: 0 }] : [],
    }),
  };
  let latest: SessionMessageColumnProps | null = null;
  let controls: ConversationColumnControls | undefined;
  /** 正本の有無が変わる補助会話を、検索機能付きの実メッセージ列として描く。 */
  function Probe() {
    latest = useConversationMessageColumn({
      session: {
        id: "aux",
        incarnationId: "inc",
        provider: "codex",
        runState: "running",
        messages: canonical
          ? [...saved, { role: "user", text: "needle", historyIndex: 64 }]
          : saved,
        messageCount: canonical ? 65 : 64,
      },
      baseProps: createBaseProps("aux"),
      enabled: true,
      api,
      messageSourceKind: "auxiliary",
      liveRun: live,
      /** 履歴ジャンプに使う列操作を保持する。 */ onColumnControls: (value) => {
        controls = value;
      },
    });
    return latest ? React.createElement(SessionMessageColumn, latest) : null;
  }
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await act(async () => root.render(React.createElement(Probe)));
    await act(async () =>
      dom.window.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "f",
          ctrlKey: true,
          bubbles: true,
        }),
      ),
    );
    const input = dom.window.document.querySelector<HTMLInputElement>(
      "input[aria-label='Find in current content']",
    );
    assert.ok(input);
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        dom.window.HTMLInputElement.prototype,
        "value",
      )!.set!.call(input, "needle");
      const event = new dom.window.Event("propertychange", { bubbles: true });
      Object.defineProperty(event, "propertyName", { value: "value" });
      input.dispatchEvent(event);
    });
    /** 検索欄に表示された現在位置と一致総数の文字列を取得する。 */
    const count = () =>
      dom.window.document.querySelector(".session-content-find-count")
        ?.textContent;
    assert.equal(
      count(),
      "0/0",
      "unstarted queue text is not conversation history",
    );
    const steer = Array.from(
      dom.window.document.querySelectorAll("button"),
    ).find((button) => button.textContent === "Steer");
    assert.ok(steer);
    await act(async () => steer.click());
    assert.equal(count(), "1/1");
    assert.equal(
      latest!.messages.filter((message) => message.text === "needle").length,
      1,
    );
    assert.deepEqual(
      latest!.searchTailMessages
        ?.filter((message) => message.text === "needle")
        .map((message) => message.historyIndex),
      [64],
    );
    assert.equal(
      latest!.searchMessageIndexes?.[
        latest!.messages.findIndex((message) => message.text === "needle")
      ],
      64,
    );
    await act(async () =>
      dom.window.document
        .querySelector<HTMLButtonElement>("button[aria-label='Close find']")!
        .click(),
    );
    await act(async () => controls!.onJumpToMessage("session-aux-0"));
    assert.ok(
      latest!.messages.some((message) => message.text === "browse request"),
    );
    assert.equal(
      latest!.searchTailMessages?.filter(
        (message) => message.historyIndex === 0,
      ).length,
      0,
      "browse window is not appended to tail",
    );
    assert.deepEqual(
      latest!.searchTailMessages
        ?.filter((message) => message.text === "needle")
        .map((message) => message.historyIndex),
      [64],
    );
    await act(async () =>
      dom.window.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "f",
          ctrlKey: true,
          bubbles: true,
        }),
      ),
    );
    assert.equal(count(), "1/1");
    canonical = true;
    await act(async () => root.render(React.createElement(Probe)));
    assert.equal(count(), "1/1");
    assert.equal(
      latest!.searchTailMessages?.filter((message) => message.text === "needle")
        .length,
      1,
    );
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    globals.forEach((key, index) => {
      const descriptor = previous[index];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
});

/** 編集できない通知の Steer が応答より先に保存されても、入力行を維持してフォーカスを列へ戻す。 */
test("a steered system notice keeps its queued row and retires stale controls before ACK", async () => {
  const dom = new JSDOM("<div id='root'></div>", { pretendToBeVisual: true });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    navigator: dom.window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  dom.window.HTMLElement.prototype.scrollTo = () => {};
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    offsetHeight: { /** Steer 前後の入力行の高さを揃える。 */ get: () => 720 },
    offsetWidth: {
      /** 予約操作ボタンを含む列の計測幅を固定する。 */ get: () => 800,
    },
    clientHeight: {
      /** フォーカス先となる列の表示高を固定する。 */ get: () => 720,
    },
  });
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    for (const kind of ["session", "auxiliary"] as const) {
      /** 開始済み入力、Steer 対象、後続予約を別の ID と本文で準備する。 */
      const makeReceipt = (
        id: string,
        order: number,
        userMessage: string,
      ): SessionTurnQueueReceipt => ({
        sessionId: kind,
        incarnationId: "inc",
        id,
        requestId: `request-${id}`,
        sequence: order,
        queuePosition: order,
        state: "queued",
        turnId: null,
        userMessageSeq: null,
        reason: null,
        releasedAt: null,
        createdAt: "now",
        updatedAt: "now",
        captured: {
          request: {
            clientRequestId: `request-${id}`,
            userMessage,
            executionOptions: {
              model: "model",
              reasoningEffort: "medium",
              approvalMode: "never",
              codexSandboxMode: "read-only",
              codexSpeed: "standard",
              codexReviewer: "user",
              customAgentName: "",
            },
          },
          provider: "codex",
          workspacePath: "fixture",
          attachments: [],
        },
      });
      const steer = makeReceipt("steer", 2, "system notice");
      steer.captured.origin = {
        kind: kind === "session" ? "command" : "local-pr-ci",
        operation: "send",
        targetSessionId: kind,
        targetIncarnationId: "inc",
      };
      const behind = makeReceipt("behind", 3, "next independent prompt");
      const started = {
        ...makeReceipt("initial", 1, "start prompt"),
        state: "running" as const,
        turnId: "active",
        userMessageSeq: 0,
      };
      const accepted = {
        ...steer,
        state: "completed" as const,
        turnId: "active",
        inputTurnId: "native-active",
        userMessageSeq: 1,
      };
      let receipts = [started, steer, behind];
      let readReceipt = steer;
      let finish!: (value: SessionTurnQueueReceipt) => void;
      const api: ConversationMessageColumnApi = {
        /** まだ古い状態を持つ予約一覧も、その時点の値で返す。 */
        listSessionTurnQueue: async () => receipts,
        /** Steer に限って遅延中または確定後の受付を返す。 */
        getSessionTurnQueueReceipt: async (_id, requestId) =>
          requestId === steer.requestId ? readReceipt : null,
        /** 送信先とライブターン ID を照合し、保存が先に届くよう応答を保留する。 */
        sendQueuedSessionInput: (id, receiptId, turnId) => {
          assert.deepEqual(
            [id, receiptId, turnId],
            [kind, steer.id, "native-active"],
          );
          return new Promise((resolve) => {
            finish = resolve;
          });
        },
      };
      const store = new SessionTurnSubmissions();
      for (const r of [steer, behind]) {
        store.start({
          sessionId: kind,
          incarnationId: "inc",
          requestId: r.requestId,
          userMessage: r.captured.request.userMessage,
          historyMessageCount: 1,
          queuedBehindRun: true,
          error: "",
        });
        store.accept(r);
      }
      let history: SessionMessageColumnProps["messages"] = [
        { role: "user", text: "start prompt", historyIndex: 0 },
      ];
      const live: LiveSessionRunState = {
        sessionId: kind,
        sessionTurnId: "active",
        turnId: "native-active",
        threadId: "fixture",
        queueReceipt: {
          id: started.id,
          incarnationId: "inc",
          userMessageSeq: 0,
        },
        runState: "running",
        inputAvailable: true,
        assistantText: "",
        backgroundTasks: [],
        steps: [],
        usage: null,
        errorMessage: "",
        approvalRequest: null,
        elicitationRequest: null,
      };
      let projectedReceiptState: SessionTurnQueueReceipt["state"] | undefined;
      /** 表示結果と元の受付状態を別々に保ち、Steer 前後の実列を描画する。 */
      function View() {
        const column = useConversationMessageColumn({
          session: {
            id: kind,
            messages: history,
            incarnationId: "inc",
            runState: "running",
          },
          baseProps: { ...createBaseProps(kind), turnSubmissions: store },
          messageSourceKind: kind,
          enabled: true,
          api,
          liveRun: live,
        });
        projectedReceiptState =
          column?.turnQueueMetadata &&
          [...column.turnQueueMetadata.values()].find((r) => r.id === steer.id)
            ?.state;
        return column ? (
          <QueuedTurnEditContext.Provider
            value={{
              edits: {},
              /** 通知に対する編集操作を受け付けない。 */
              begin: () => assert.fail("Unexpected queued edit"),
            }}
          >
            <SessionMessageColumn {...column} />
          </QueuedTurnEditContext.Provider>
        ) : null;
      }
      /** 同じ会話の履歴を更新して列を再描画する。 */
      const render = () => act(async () => root.render(<View key={kind} />));
      const document = dom.window.document;
      /** Steer の対象本文を表示するユーザー行を抽出する。 */
      const inputRows = () =>
        [...document.querySelectorAll("article.message-row.user")].filter(
          (row) => row.textContent?.includes("system notice"),
        );
      await render();
      const [before] = inputRows();
      const steerButton = [...before.querySelectorAll("button")].find(
        (button) => button.textContent === "Steer",
      )!;
      assert.ok(steerButton);
      assert.equal(
        before.querySelector('button[title="Edit queued message"]'),
        null,
      );
      steerButton.focus();
      await act(async () => steerButton.click());
      assert.equal(steerButton.disabled, true);
      // 保留中のコントロールが無効になると、Chromium ではフォーカスが外れる場合があるが、JSDOM では残る場合がある。
      steerButton.blur();
      assert.equal(document.activeElement, document.body);
      history = [
        ...history,
        {
          role: "user",
          text: "system notice",
          historyIndex: 1,
          turnInput: {
            queueId: steer.id,
            turnId: "active",
            nativeTurnId: "native-active",
            state: "confirmed",
            attachments: [],
          },
        },
      ];
      await render();
      assert.ok(inputRows().length === 1 && inputRows()[0] === before);
      assert.equal(before.querySelector("[data-queue-receipt-id]"), null);
      assert.equal(projectedReceiptState, "queued");
      assert.ok(
        document.activeElement ===
          document.querySelector(".session-message-list"),
        "the removed Steer control hands focus back to the list",
      );
      const articles = [...document.querySelectorAll("article.message-row")];
      assert.ok(
        articles[1] === before,
        "the same input now precedes the response",
      );
      assert.ok(articles[2].classList.contains("assistant"));
      assert.match(articles[3].textContent ?? "", /next independent prompt/);
      receipts = [started, behind];
      readReceipt = accepted;
      await act(async () => finish(accepted));
      assert.ok(inputRows().length === 1 && inputRows()[0] === before);
    }
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

/** 未読込のページにも全縮小を適用し、個別の展開は同じ再開世代だけに保持する。 */
test("paged column applies all-fold intent across unloaded pages", async () => {
  const dom = new JSDOM(
    "<!doctype html><html><body><div id='root'></div></body></html>",
  );
  Object.defineProperty(dom.window, "requestAnimationFrame", {
    configurable: true,
    /** ページ切替後のフレーム処理を DOM のタイマーで進める。 */ value: (
      callback: FrameRequestCallback,
    ) => dom.window.setTimeout(callback, 0),
  });
  Object.defineProperty(dom.window, "cancelAnimationFrame", {
    configurable: true,
    /** 取り消したフレーム用タイマーを除去する。 */ value: (id: number) =>
      dom.window.clearTimeout(id),
  });
  const globals = [
    "window",
    "document",
    "HTMLElement",
    "Node",
    "navigator",
  ] as const;
  const previous = globals.map((key) =>
    Object.getOwnPropertyDescriptor(globalThis, key),
  );
  globals.forEach((key) =>
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: dom.window[key],
    }),
  );
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  /** ページ開始番号を各行の本文と履歴番号に反映する。 */
  const messages = (start: number) =>
    Array.from({ length: 60 }, (_, index) => ({
      role: "user" as const,
      text: `message ${start + index}`,
      historyIndex: start + index,
    }));
  const tail = messages(140);
  const api: ConversationMessageColumnApi = {
    /** 指定開始位置に対応する履歴ページを返す。 */ getConversationPage: async (
      sessionId,
      request,
    ) => ({
      sessionId,
      incarnationId: "first",
      totalCount: 200,
      startIndex: request?.startIndex ?? 140,
      messages: messages(request?.startIndex ?? 140),
    }),
  };
  let latest: ReturnType<typeof useConversationMessageColumn> = null;
  let controls: ConversationColumnControls | undefined;
  /** 折りたたみ対象キーを含む最新の投影を取得する。 */
  const getLatest = () => {
    assert.ok(latest);
    return latest;
  };
  /** 全縮小と履歴ジャンプの公開操作を取得する。 */
  const getControls = () => {
    assert.ok(controls);
    return controls;
  };
  /** 同じセッション ID の再開世代を切り替えて列の状態を検査できるようにする。 */
  function Probe({ incarnationId }: { incarnationId: string }) {
    latest = useConversationMessageColumn({
      session: { id: "main", incarnationId, messages: tail, messageCount: 200 },
      baseProps: createBaseProps("main"),
      enabled: true,
      api,
      liveRun: null,
      /** 描画後に公開された折りたたみ操作を保持する。 */ onColumnControls: (
        value,
      ) => {
        controls = value;
      },
    });
    return React.createElement("div", { ref: latest?.messageListRef });
  }
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await act(async () =>
      root.render(React.createElement(Probe, { incarnationId: "first" })),
    );
    await act(async () => getControls().onToggleAllMessageCollapse());
    assert.equal(getControls().allMessagesCollapsed, true);
    await act(async () => getControls().onJumpToMessage("session-main-30"));
    assert.ok(getLatest().collapsedMessageKeys?.has("session-main-30"));
    await act(async () =>
      getLatest().onToggleMessageCollapse?.("session-main-30"),
    );
    assert.equal(getControls().allMessagesCollapsed, false);
    await act(async () => getControls().onJumpToMessage("session-main-150"));
    assert.ok(getLatest().collapsedMessageKeys?.has("session-main-150"));
    await act(async () => getControls().onJumpToMessage("session-main-30"));
    assert.equal(
      getLatest().collapsedMessageKeys?.has("session-main-30"),
      false,
    );
    assert.ok(getLatest().collapsedMessageKeys?.has("session-main-31"));
    await act(async () =>
      root.render(React.createElement(Probe, { incarnationId: "second" })),
    );
    assert.equal(getLatest().collapsedMessageKeys?.size, 0);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    globals.forEach((key, index) => {
      const value = previous[index];
      if (value) Object.defineProperty(globalThis, key, value);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
});

/** 予約中または送信失敗の画像を、Main・Auxiliary それぞれの会話文脈で読み込み操作できる。 */
test("queued images load through their Main or Auxiliary conversation context", async () => {
  for (const { sessionId, source } of ["main", "aux"].flatMap((sessionId) =>
    ["turn-queue", "turn-submission"].map((source) => ({ sessionId, source })),
  )) {
    const dom = new JSDOM("<!doctype html><div id='root'></div>", {
      pretendToBeVisual: true,
    });
    const values = {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      Node: dom.window.Node,
      navigator: dom.window.navigator,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = new Map(
      Object.keys(values).map((key) => [
        key,
        Object.getOwnPropertyDescriptor(globalThis, key),
      ]),
    );
    for (const [key, value] of Object.entries(values))
      Object.defineProperty(globalThis, key, { configurable: true, value });
    dom.window.HTMLElement.prototype.scrollIntoView = function () {};
    dom.window.HTMLElement.prototype.scrollTo = function () {};
    Object.defineProperties(dom.window.HTMLElement.prototype, {
      offsetHeight: {
        /** 画像を含むメッセージ行の計測高を固定する。 */ get: () => 720,
      },
      offsetWidth: {
        /** 添付画像が置かれる領域の幅を固定する。 */ get: () => 800,
      },
      clientHeight: {
        /** 画像を読み込む列の表示高を固定する。 */ get: () => 720,
      },
    });
    const intersection = installIntersectionObserver();
    const bytes = new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>',
    );
    const inspected: SessionImageResourceRequest[] = [];
    const menuRequests: SessionFilePreviewImageActionRequest[] = [];
    const imageApi: MarkdownImageApi = {
      /** 画像メタデータの問い合わせ元を記録し、検査用 SVG の情報を返す。 */
      async inspectSessionImage(request) {
        inspected.push(request);
        return {
          sessionId,
          absolutePath: "C:/workspace/queued.svg",
          absoluteFilePath: "C:/workspace/queued.svg",
          name: "queued.svg",
          kind: "svg",
          byteLength: bytes.byteLength,
          mimeType: "image/svg+xml",
          revision: "image-1",
          modifiedAt: "now",
          suggestedEncoding: "utf-8",
        };
      },
      /** 対象セッションと相対パスを検査し、一回で SVG の全バイトを返す。 */
      async readSessionImageChunk(request) {
        assert.equal(request.sessionId, sessionId);
        assert.equal(request.target, "./queued.svg");
        return {
          data: bytes.buffer,
          offset: 0,
          nextOffset: bytes.byteLength,
          totalBytes: bytes.byteLength,
          done: true,
          revision: request.expectedRevision,
        };
      },
    };
    Object.defineProperty(dom.window, "withmate", {
      configurable: true,
      value: {
        ...imageApi,
        /** 右クリックの座標と画像の会話文脈を記録し、パスコピー成功を返す。 */
        async showSessionFilePreviewImageContextMenu(
          request: SessionFilePreviewImageActionRequest,
        ) {
          menuRequests.push(request);
          return { status: "copied-path" };
        },
      },
    });
    const queued: SessionTurnQueueReceipt = {
      sessionId,
      incarnationId: "inc",
      id: "queued",
      requestId: "request",
      sequence: 1,
      queuePosition: 1,
      state: "queued",
      turnId: null,
      userMessageSeq: null,
      captured: {
        request: {
          userMessage: "![queued image](./queued.svg)\n\nnext request",
          clientRequestId: "request",
          executionOptions: {
            model: "model",
            reasoningEffort: "medium",
            approvalMode: "never",
            codexSandboxMode: "read-only",
            codexSpeed: "standard",
            codexReviewer: "user",
            customAgentName: "",
          },
        },
        attachments: [],
        provider: "codex",
        workspacePath: "C:/workspace",
      },
      reason: null,
      releasedAt: null,
      createdAt: "now",
      updatedAt: "now",
    };
    const submissions = new SessionTurnSubmissions();
    if (source === "turn-submission") {
      submissions.start({
        sessionId,
        incarnationId: "inc",
        requestId: "request",
        userMessage: queued.captured.request.userMessage,
        historyMessageCount: 0,
        queuedBehindRun: true,
        error: "",
      });
      submissions.fail("request", "Workspace is no longer available.");
    }
    const api: ConversationMessageColumnApi = {
      cancelQueuedSessionTurn: unexpectedQueueCancellation,
      /** 送信失敗のケースでは、予約一覧でなく送信ストアだけから本文を取得させる。 */ listSessionTurnQueue:
        async () => (source === "turn-queue" ? [queued] : []),
    };
    /** 送信失敗と予約中の本文を、対応するセッション種別のメッセージ列に表示する。 */
    function View() {
      const props = useConversationMessageColumn({
        session: {
          id: sessionId,
          incarnationId: "inc",
          messages: [],
          runState: "running",
        },
        baseProps: {
          ...createBaseProps(sessionId),
          turnSubmissions: submissions,
        },
        messageSourceKind: sessionId === "main" ? "session" : "auxiliary",
        enabled: true,
        api,
        liveRun: null,
      });
      return props ? <SessionMessageColumn {...props} /> : null;
    }
    const root = createRoot(dom.window.document.getElementById("root")!);
    try {
      await act(async () => root.render(<View />));
      assert.deepEqual(inspected, [{ sessionId, target: "./queued.svg" }]);
      const image = dom.window.document.querySelector<HTMLImageElement>(
        '.message-row.user img[alt="queued image"]',
      );
      assert.ok(image);
      assert.equal(image.alt, "queued image");
      assert.match(image.src, /^blob:/);
      assert.equal(
        await (await fetch(image.src)).text(),
        new TextDecoder().decode(bytes),
      );
      await act(async () => image.dispatchEvent(new dom.window.Event("load")));
      assert.equal(
        dom.window.document.querySelector<HTMLButtonElement>(
          'button[aria-label="Open image preview: queued image"]',
        )?.disabled,
        false,
      );
      const rightClick = new dom.window.MouseEvent("contextmenu", {
        clientX: 42,
        clientY: 62,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => image.dispatchEvent(rightClick));
      assert.equal(rightClick.defaultPrevented, true);
      assert.deepEqual(menuRequests, [
        {
          sessionId,
          point: { x: 42, y: 62 },
          image: { target: "./queued.svg" },
        },
      ]);
      assert.equal(
        dom.window.document.querySelector(".message-copy-toast")?.textContent,
        "Path copied.",
      );
      if (source === "turn-queue")
        assert.ok(
          dom.window.document.querySelector(
            'button[aria-label="Cancel queued turn 1"]',
          ),
        );
    } finally {
      await act(async () => root.unmount());
      intersection.restore();
      dom.window.close();
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  }
});

/** 履歴のページ要求、フレーム、スクロール位置を任意の順で進める会話列を組み立てる。 */
async function mountScrollingConversation(stableAnchor = false) {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    pretendToBeVisual: true,
  });
  const globals = [
    "window",
    "document",
    "HTMLElement",
    "Node",
    "navigator",
  ] as const;
  const previous = globals.map((key) =>
    Object.getOwnPropertyDescriptor(globalThis, key),
  );
  globals.forEach((key) =>
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: dom.window[key],
    }),
  );
  const previousAct = (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT;
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  dom.window.requestAnimationFrame = (callback) => {
    frames.set(++frameId, callback);
    return frameId;
  };
  dom.window.cancelAnimationFrame = (id) => {
    frames.delete(id);
  };
  /** 全体の上限で打ち切りながら、開始番号付きの履歴を最大 60 行作る。 */
  const history = (start: number) =>
    Array.from({ length: Math.min(60, 600 - start) }, (_, index) => ({
      role: "user" as const,
      text: `message ${start + index}`,
      historyIndex: start + index,
    }));
  const tail = history(540);
  const requests: Array<{
    id: string;
    start: number;
    resolve: (page: ConversationPage) => void;
    reject: (error: Error) => void;
  }> = [];
  const api: ConversationMessageColumnApi = {
    /** ページの所有者と開始位置を記録し、解決・失敗をテスト側が選ぶまで待つ。 */
    getConversationPage: (id, request) =>
      new Promise((resolve, reject) =>
        requests.push({
          id,
          start: request?.startIndex ?? 540,
          resolve,
          reject,
        }),
      ),
    ...(stableAnchor
      ? {
          /** 指定時は安定したアンカー用に、末尾ページの先頭行と同じ受付を返す。 */ listSessionTurnQueue:
            async (id: string): Promise<SessionTurnQueueReceipt[]> => [
              {
                sessionId: id,
                incarnationId: id,
                id: "receipt",
                requestId: "request",
                sequence: 1,
                queuePosition: 1,
                state: "running",
                turnId: "42",
                userMessageSeq: 540,
                reason: null,
                releasedAt: null,
                createdAt: "now",
                updatedAt: "now",
                captured: {
                  request: {
                    clientRequestId: "request",
                    userMessage: "message 540",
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
              },
            ],
        }
      : {}),
  };
  const cache = new Map<string, ConversationColumnCache>();
  let latest: ReturnType<typeof useConversationMessageColumn> = null;
  let controls: ConversationColumnControls | undefined;
  /** 履歴範囲と復元要求を含む最新の列投影を取得する。 */
  const column = () => {
    assert.ok(latest);
    return latest;
  };
  /** スクロール操作や読み取りに使う列の実 DOM を取得する。 */
  const list = () => column().messageListRef.current!;
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    clientHeight: {
      configurable: true,
      /** 可視領域を行五つ分に固定する。 */ get: () => 200,
    },
    scrollHeight: {
      configurable: true,
      /** 現在表示された行数に応じて全スクロール高を算出する。 */ get: () =>
        (latest?.messages.length ?? 60) * 40,
    },
    getBoundingClientRect: {
      configurable: true,
      /** 仮想行の位置を表示順とスクロール量から計算する。 */ value: function (
        this: HTMLElement,
      ) {
        return new dom.window.DOMRect(
          0,
          this.classList.contains("session-message-virtual-row")
            ? Number(this.dataset.index) * 40 - list().scrollTop
            : 0,
          500,
          this.classList.contains("session-message-virtual-row") ? 40 : 200,
        );
      },
    },
  });
  /** 各所有者に末尾履歴と専用キャッシュを接続し、行の計測ができる DOM を作る。 */
  function Probe({ id, enabled }: { id: string; enabled: boolean }) {
    latest = useConversationMessageColumn({
      session: { id, incarnationId: id, messages: tail, messageCount: 600 },
      baseProps: createBaseProps(id),
      enabled,
      messageSourceKind: id === "aux" ? "auxiliary" : "session",
      api,
      stateCache: cache,
      liveRun: null,
      /** 履歴行へ移動する公開操作を捕捉する。 */ onColumnControls: (value) => {
        controls = value;
      },
    });
    return (
      <div ref={latest?.messageListRef} onScroll={latest?.onMessageListScroll}>
        {latest?.messages.map((message, index) => (
          <div
            key={message.historyIndex}
            className="session-message-virtual-row"
            data-index={index}
          >
            {message.text}
          </div>
        ))}
      </div>
    );
  }
  const root = createRoot(dom.window.document.getElementById("root")!);
  /** 指定した所有者・可視状態で列を描画する。 */
  const render = async (id = "main", enabled = true) =>
    act(async () => root.render(<Probe id={id} enabled={enabled} />));
  /** 待機中のフレームを一回分進め、アンカー測定を反映する。 */
  const flush = async () =>
    act(async () => {
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach((callback) => callback(0));
    });
  /** スクロール方向の入力、位置変更、通知をまとめて発行し、測定フレームまで進める。 */
  const scroll = async (top: number) => {
    await act(async () => {
      list().dispatchEvent(
        new dom.window.WheelEvent("wheel", {
          deltaY: top <= list().scrollTop ? -1 : 1,
          bubbles: true,
        }),
      );
      list().scrollTop = top;
      list().dispatchEvent(new dom.window.Event("scroll"));
    });
    await flush();
  };
  /** 特定の保留要求に、元の所有者と開始番号に一致する履歴を返す。 */
  const complete = async (request = requests.at(-1)!) =>
    act(async () =>
      request.resolve({
        sessionId: request.id,
        incarnationId: request.id,
        startIndex: request.start,
        totalCount: 600,
        messages: history(request.start),
      }),
    );
  // このフックの fixture は復元要求を消費する。仮想リストの実際の位置や寸法は別途確認する。
  /** ジャンプ要求が示す位置を行の高さとオフセットから復元し、配置完了を通知する。 */
  const restore = async () => {
    const jump = column().messageJumpRequest;
    assert.ok(jump);
    const index = column().messageKeys!.indexOf(jump.key);
    assert.ok(index >= 0);
    list().scrollTop = index * 40 - (jump.offset ?? 0);
    await act(async () => column().onMessageListLayout?.());
    await flush();
  };
  await render();
  return {
    column,
    list,
    requests,
    cache,
    render,
    flush,
    scroll,
    complete,
    restore,
    /** ナビゲーターの公開操作で指定キーへ移動する。 */
    jump: async (key: string) =>
      act(async () => {
        controls!.onJumpToMessage(key);
      }),
    /** 履歴列をアンマウントし、グローバル DOM と描画設定を元に戻す。 */
    close: async () => {
      await act(async () => root.unmount());
      dom.window.close();
      globals.forEach((key, index) => {
        const descriptor = previous[index];
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      });
      (
        globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
      ).IS_REACT_ACT_ENVIRONMENT = previousAct;
    },
  };
}

/** 双方向の履歴取得で範囲とアンカーを保ち、実際の末尾に戻った場合だけ自動追従を再開する。 */
test("conversation scroll loads bounded history in both directions for Main and Auxiliary", async () => {
  const view = await mountScrollingConversation();
  try {
    for (const id of ["main", "aux"]) {
      await view.render(id);
      await view.flush();
      const initialReads = view.requests.length;
      assert.equal(view.column().messages.length, 60);
      assert.equal(view.column().isMessageListFollowing, true);
      await view.scroll(93);
      assert.equal(view.requests.length, initialReads + 1);
      assert.equal(view.requests.at(-1)?.start, 480);
      await view.scroll(133);
      assert.equal(
        view.requests.length,
        initialReads + 1,
        "scrolls during a request do not duplicate it",
      );
      await view.complete();
      assert.equal(view.column().messages.length, 120);
      assert.deepEqual(
        {
          key: view.column().messageJumpRequest?.key,
          offset: view.column().messageJumpRequest?.offset,
        },
        { key: `session-${id}-543`, offset: -13 },
      );
      await view.restore();
      for (const start of [420, 360]) {
        await view.scroll(13);
        assert.equal(view.requests.at(-1)?.start, start);
        await view.complete();
        assert.deepEqual(
          view.column().messages.map((message) => message.historyIndex),
          Array.from({ length: 180 }, (_, index) => start + index),
        );
        await view.restore();
      }
      await view.scroll(view.list().scrollHeight - view.list().clientHeight);
      assert.equal(view.requests.at(-1)?.start, 540);
      assert.equal(
        view.column().isMessageListFollowing,
        false,
        "a history-window boundary is not the conversation end",
      );
      await view.complete();
      assert.deepEqual(
        view.column().messages.map((message) => message.historyIndex),
        Array.from({ length: 180 }, (_, index) => 420 + index),
      );
      await view.restore();
      await view.scroll(view.list().scrollHeight - view.list().clientHeight);
      assert.equal(view.column().isMessageListFollowing, true);
      assert.equal(view.column().messages[0]?.historyIndex, 540);
      await view.jump(`session-${id}-100`);
      assert.equal(view.requests.at(-1)?.start, 70);
      await view.complete();
      assert.equal(view.column().messageJumpRequest?.key, `session-${id}-100`);
      await view.restore();
      await view.scroll(13);
      assert.equal(view.requests.at(-1)?.start, 10);
      await view.complete();
      assert.deepEqual(
        view.column().messages.map((message) => message.historyIndex),
        Array.from({ length: 120 }, (_, index) => 10 + index),
      );
      await view.restore();
      await view.scroll(13);
      assert.equal(view.requests.at(-1)?.start, 0);
      await view.complete();
      assert.deepEqual(
        view.column().messages.map((message) => message.historyIndex),
        Array.from({ length: 130 }, (_, index) => index),
      );
      await view.restore();
      const oldestReads = view.requests.length;
      await view.scroll(0);
      assert.equal(
        view.requests.length,
        oldestReads,
        "the oldest boundary does not reload overlapping pages",
      );
    }
  } finally {
    await view.close();
  }
});

/** 送信受付由来のキーを閲覧アンカーとし、会話を往復しても同じ行の周囲を読み直す。 */
test("conversation paging retains receipt-backed anchors across session switches", async () => {
  const view = await mountScrollingConversation(true);
  try {
    for (const id of ["main", "aux"]) {
      await view.render(id);
      await view.scroll(13);
      assert.equal(view.requests.at(-1)?.start, 480);
      await view.complete();
      assert.equal(view.column().messages[0]?.historyIndex, 480);
      assert.deepEqual(
        {
          key: view.column().messageJumpRequest?.key,
          offset: view.column().messageJumpRequest?.offset,
        },
        { key: `turn-submission-${id}-request`, offset: -13 },
      );
      await view.restore();
      await view.render(id === "main" ? "aux" : "main");
      await view.render(id);
      assert.equal(view.requests.at(-1)?.start, 510);
      await view.complete();
      assert.ok(
        view.column().messageKeys?.includes(`turn-submission-${id}-request`),
      );
      await view.restore();
    }
  } finally {
    await view.close();
  }
});

/** 履歴取得失敗では本文を残して明示再試行を待ち、移動・切替・非表示で無効になった応答は採用しない。 */
test("conversation scroll retries preserve history and reject superseded requests", async () => {
  const view = await mountScrollingConversation();
  try {
    await view.scroll(13);
    await act(async () =>
      view.requests[0].reject(new Error("page unavailable")),
    );
    assert.match(view.column().conversationPaging!.error, /page unavailable/);
    assert.equal(view.column().messages[0]?.historyIndex, 540);
    await view.scroll(14);
    assert.equal(view.requests.length, 1);
    await act(async () => {
      view.column().conversationPaging!.onRetry();
      view.column().conversationPaging!.onRetry();
    });
    assert.equal(view.requests.length, 2);
    await view.complete();
    assert.equal(view.column().messages.length, 120);
    await view.restore();
    await view.scroll(13);
    const superseded = view.requests.at(-1)!;
    await view.jump("session-main-550");
    await view.complete(superseded);
    assert.equal(view.column().messages[0]?.historyIndex, 480);
    assert.equal(view.column().messageJumpRequest?.key, "session-main-550");
    await view.restore();
    await view.scroll(13);
    const hidden = view.requests.at(-1)!;
    await view.render("main", false);
    await view.render("main", true);
    await view.complete(hidden);
    assert.equal(view.column().messages[0]?.historyIndex, 480);
    await view.restore();
    await view.scroll(13);
    const oldOwner = view.requests.at(-1)!;
    await view.render("aux");
    await view.complete(oldOwner);
    assert.equal(view.column().sessionId, "aux");
    assert.equal(view.column().messages[0]?.historyIndex, 540);
    await view.render("main");
    assert.equal(
      view.requests.at(-1)?.start,
      450,
      "restore reloads around the visible global anchor",
    );
    await view.complete();
    assert.ok(view.column().messageKeys?.includes("session-main-480"));
  } finally {
    await view.close();
  }
});

/** 連続する各ターンの行を区別し、ライブ先着や正本の合流後も同じ入力・応答キーを維持する。 */
test("conversation column は連続queueの各応答とcanonical行identityを保持する", async () => {
  const dom = new JSDOM("<div id='root'></div>", { pretendToBeVisual: true });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    for (const [kind, firstReceiptState, terminalFirst] of [
      ["session", "running", false],
      ["session", "starting", false],
      ["auxiliary", "running", false],
      ["auxiliary", "starting", false],
      ["session", "starting", true],
      ["auxiliary", "starting", true],
    ] as const) {
      const store = new SessionTurnSubmissions();
      let active: SessionTurnQueueReceipt[] = [];
      const terminals = new Map<string, SessionTurnQueueReceipt>();
      let changed: ((id: string) => void) | undefined;
      const api: ConversationMessageColumnApi = {
        /** ライブ通知と別に進められる現在の予約一覧を返す。 */
        listSessionTurnQueue: async () => active,
        /** 一覧から消えたターンの終端受付を要求 ID で引き直す。 */
        getSessionTurnQueueReceipt: async (_id, requestId) =>
          terminals.get(requestId) ??
          active.find((receipt) => receipt.requestId === requestId) ??
          null,
        /** 新しい予約一覧の取得を任意の時点で促す。 */
        onSessionTurnQueueChanged: (listener) => {
          changed = listener;
          return () => {
            changed = undefined;
          };
        },
      };
      /** 入力・応答の履歴番号を重複させず、順番に実行される受付を作る。 */
      const receipt = (sequence: number): SessionTurnQueueReceipt => ({
        sessionId: kind,
        incarnationId: "inc",
        id: `receipt-${sequence}`,
        requestId: `request-${sequence}`,
        sequence,
        queuePosition: sequence,
        state: "running",
        turnId: `turn-${sequence}`,
        userMessageSeq: (sequence - 1) * 2,
        captured: {
          request: {
            clientRequestId: `request-${sequence}`,
            userMessage: `prompt-${sequence}`,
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
        reason: null,
        releasedAt: null,
        createdAt: "now",
        updatedAt: "now",
      });
      let saved: SessionMessageColumnProps["messages"] = [];
      let live: LiveSessionRunState | null = null;
      let enabled = true;
      let latest: SessionMessageColumnProps | null = null;
      /** 本文の順序と表示キーを照合する最新の列の値。 */
      const column = () => {
        assert.ok(latest);
        return latest;
      };
      /** 保存ターンとライブ ID を別に持つ、連続実行用の応答モデル。 */
      const run = (sequence: number): LiveSessionRunState => ({
        sessionId: kind,
        threadId: "thread",
        sessionTurnId: `turn-${sequence}`,
        turnId: `native-turn-${sequence}`,
        runState: "running",
        assistantText: `response-${sequence}`,
        steps: [],
        backgroundTasks: [],
        usage: null,
        errorMessage: "",
        approvalRequest: null,
        elicitationRequest: null,
      });
      /** 正本、受付、ライブをフックへ別経路で渡し、DOM を使わず投影を捕捉する。 */
      function View() {
        latest = useConversationMessageColumn({
          session: {
            id: kind,
            incarnationId: "inc",
            messages: saved,
            runState: live?.runState ?? "idle",
          },
          baseProps: { ...createBaseProps(kind), turnSubmissions: store },
          messageSourceKind: kind,
          enabled,
          api,
          liveRun: live,
        });
        return null;
      }
      /** 同じ会話の表示有無や履歴追加を React の更新として反映する。 */
      const render = () => act(async () => root.render(<View key={kind} />));
      await render();
      await act(async () => {
        store.start({
          sessionId: kind,
          incarnationId: "inc",
          requestId: "request-1",
          userMessage: "prompt-1",
          historyMessageCount: 0,
          queuedBehindRun: false,
          error: "",
        });
      });
      assert.equal(
        column().messages.length,
        0,
        "the in-flight request is not displayed before a matching receipt",
      );
      active = [
        {
          ...receipt(1),
          state: firstReceiptState,
          turnId: firstReceiptState === "starting" ? null : "turn-1",
          userMessageSeq: firstReceiptState === "starting" ? null : 0,
        },
      ];
      live = run(1);
      await act(async () => {
        changed?.(kind);
        root.render(<View key={kind} />);
      });
      const firstUserKey = column().messageKeys?.[0];
      const firstResponseKey = column().messageKeys?.[1];
      const firstPresentationKey = column().responsePresentationKey;
      assert.ok(firstUserKey);
      await act(async () => {
        store.start({
          sessionId: kind,
          incarnationId: "inc",
          requestId: "request-2",
          userMessage: "prompt-2",
          historyMessageCount: 0,
          queuedBehindRun: true,
          error: "",
        });
      });
      if (terminalFirst) {
        live = null;
        await render();
        assert.equal(column().responsePresentationKey, firstPresentationKey);
        assert.deepEqual(
          column().messages.map((message) => message.text),
          ["prompt-1", "response-1"],
        );
      }
      live = run(2);
      await render(); // ライブ入力がキューのスナップショットより先に進む。
      const earlySecondPresentationKey = column().responsePresentationKey;
      assert.notEqual(
        earlySecondPresentationKey,
        firstPresentationKey,
        `${kind}/${firstReceiptState}/terminalFirst=${terminalFirst}: a conflicting live turn cannot inherit the old receipt's response identity`,
      );
      assert.deepEqual(
        column().messages.map((message) => message.text),
        ["prompt-1", "response-1", "response-2"],
      );
      terminals.set("request-1", { ...receipt(1), state: "completed" });
      active = [receipt(2)];
      live = run(2);
      await act(async () => {
        changed?.(kind);
        root.render(<View key={kind} />);
      });
      assert.equal(
        column().responsePresentationKey,
        earlySecondPresentationKey,
        "the new receipt binds the response surface already owned by its live turn",
      );
      assert.deepEqual(
        column().messages.map((message) => message.text),
        ["prompt-1", "response-1", "prompt-2", "response-2"],
      );
      const secondResponseKey = column().messageKeys?.[3];
      assert.equal(column().messageKeys?.[1], firstResponseKey);
      assert.equal(column().pendingResponseMessageKey, secondResponseKey);
      saved = [
        { role: "user", text: "prompt-1" },
        { role: "assistant", text: "final-1" },
      ];
      await render();
      assert.deepEqual(
        column().messages.map((message) => message.text),
        ["prompt-1", "final-1", "prompt-2", "response-2"],
      );
      assert.equal(
        column().responsePresentationKey,
        earlySecondPresentationKey,
        "the prior canonical response cannot change the new turn's presentation identity",
      );
      assert.equal(column().messageKeys?.[0], firstUserKey);
      assert.equal(column().messageKeys?.[1], firstResponseKey);
      assert.deepEqual(
        store.getSnapshot().map((submission) => submission.requestId),
        ["request-2"],
      );
      saved = [
        ...saved,
        { role: "user", text: "prompt-2" },
        { role: "assistant", text: "final-2" },
      ];
      terminals.set("request-2", { ...receipt(2), state: "completed" });
      active = [];
      live = null;
      await act(async () => {
        changed?.(kind);
        root.render(<View key={kind} />);
      });
      assert.deepEqual(
        column().messages.map((message) => message.text),
        ["prompt-1", "final-1", "prompt-2", "final-2"],
      );
      assert.equal(column().messageKeys?.[0], firstUserKey);
      assert.equal(column().messageKeys?.[1], firstResponseKey);
      assert.equal(column().messageKeys?.[3], secondResponseKey);
      assert.equal(
        column().responsePresentationKey,
        earlySecondPresentationKey,
        "the current canonical response keeps the live turn's presentation identity",
      );
      assert.equal(store.getSnapshot().length, 0);
      const startingThird = {
        ...receipt(3),
        state: "starting" as const,
        turnId: terminalFirst ? null : "turn-3",
        userMessageSeq: null,
      };
      active = [startingThird];
      await act(async () => {
        store.start({
          sessionId: kind,
          incarnationId: "inc",
          requestId: "request-3",
          userMessage: "prompt-3",
          historyMessageCount: 4,
          queuedBehindRun: false,
          error: "",
        });
        store.accept(startingThird);
        changed?.(kind);
      });
      if (terminalFirst) {
        live = { ...run(3), assistantText: "", mentionsUser: true };
        await render();
        assert.equal(
          column().pendingRunIndicatorAnnouncement,
          "Waiting for response",
        );
        assert.deepEqual(mentionedResponseRowKeys(column()), []);

        active = [receipt(3)];
        await act(async () => changed?.(kind));
        assert.ok(column().responsePresentationKey);
        assert.deepEqual(mentionedResponseRowKeys(column()), [
          column().responsePresentationKey,
        ]);
        live = { ...run(3), mentionsUser: true };
        await render();
        assert.equal(column().messages.at(-1)?.text, "response-3");
        const thirdResponseKey = column().messageKeys?.at(-1);
        assert.ok(thirdResponseKey);
        assert.deepEqual(mentionedResponseRowKeys(column()), [
          thirdResponseKey,
        ]);

        live = run(3);
        await render();
        assert.deepEqual(mentionedResponseRowKeys(column()), []);
        live = { ...run(3), mentionsUser: true };
        await render();
        live = null;
        await render();
        assert.deepEqual(mentionedResponseRowKeys(column()), [
          thirdResponseKey,
        ]);
      }
      terminals.set("request-3", { ...receipt(3), state: "completed" });
      active = [];
      saved = [
        ...saved,
        { role: "user", text: "prompt-3" },
        { role: "assistant", text: "final-3" },
      ];
      await render();
      assert.deepEqual(
        column().messages.map((message) => message.text),
        ["prompt-1", "final-1", "prompt-2", "final-2", "prompt-3", "final-3"],
      );
      if (terminalFirst) {
        assert.deepEqual(mentionedResponseRowKeys(column()), []);
        // running の受付を観測した場合は、確定履歴の後に終端通知が届く。
        await act(async () => changed?.(kind));
      }
      assert.equal(store.getSnapshot().length, 0);
      active = [receipt(4)];
      live = terminalFirst ? { ...run(4), mentionsUser: true } : run(4);
      await act(async () => {
        changed?.(kind);
        root.render(<View key={kind} />);
      });
      const fourthResponseKey = column().messageKeys?.at(-1);
      terminals.set("request-4", { ...receipt(4), state: "completed" });
      active = [receipt(5)];
      live = terminalFirst ? { ...run(5), assistantText: "" } : run(5);
      await act(async () => {
        changed?.(kind);
        root.render(<View key={kind} />);
      });
      if (terminalFirst) {
        assert.deepEqual(mentionedResponseRowKeys(column()), [
          fourthResponseKey,
        ]);
        live = { ...run(5), assistantText: "", mentionsUser: true };
        await render();
        assert.ok(column().responsePresentationKey);
        assert.deepEqual(mentionedResponseRowKeys(column()), [
          fourthResponseKey,
          column().responsePresentationKey,
        ]);
        live = { ...run(5), mentionsUser: true };
        await render();
        assert.deepEqual(mentionedResponseRowKeys(column()), [
          fourthResponseKey,
          column().messageKeys?.at(-1),
        ]);
        live = { ...run(5), assistantText: "" };
        await render();
        assert.deepEqual(mentionedResponseRowKeys(column()), [
          fourthResponseKey,
        ]);
        live = run(5);
        await render();
      }
      assert.deepEqual(
        column()
          .messages.slice(-4)
          .map((message) => message.text),
        ["prompt-4", "response-4", "prompt-5", "response-5"],
        "existing queue turns have no local submission after reopening",
      );
      assert.equal(column().messageKeys?.at(-3), fourthResponseKey);
      saved = [
        ...saved,
        { role: "user", text: "prompt-4" },
        {
          role: "assistant",
          text: "final-4",
          ...(terminalFirst ? { mentionsUser: true } : {}),
        },
      ];
      await render();
      assert.deepEqual(
        column()
          .messages.slice(-4)
          .map((message) => message.text),
        ["prompt-4", "final-4", "prompt-5", "response-5"],
      );
      assert.equal(column().messageKeys?.at(-3), fourthResponseKey);
      if (terminalFirst)
        assert.deepEqual(mentionedResponseRowKeys(column()), [
          fourthResponseKey,
        ]);
      const nonSuccess = terminalFirst
        ? kind === "session"
          ? "failed"
          : "interrupted"
        : firstReceiptState === "running"
          ? "canceled"
          : null;
      if (nonSuccess) {
        const savedMentionedRows = mentionedResponseRowKeys(column());
        if (nonSuccess === "canceled") {
          assert.equal(store.getSnapshot().length, 0);
          saved = [...saved, { role: "user", text: "prompt-5" }];
        }
        live = { ...run(5), mentionsUser: true };
        await render();
        const fifthResponseKey = column().messageKeys?.at(-1);
        if (nonSuccess === "canceled") {
          const otherTurn = {
            ...receipt(6),
            state: "starting" as const,
            userMessageSeq: null,
          };
          const supplemental = {
            ...receipt(7),
            state: "starting" as const,
            turnId: "turn-5",
            inputTurnId: "native-turn-5",
            userMessageSeq: null,
          };
          active = [receipt(5), otherTurn, supplemental];
          await act(async () => changed?.(kind));
          for (const unrelated of [otherTurn, supplemental])
            terminals.set(unrelated.requestId, {
              ...unrelated,
              state: "canceled",
            });
          active = [receipt(5)];
          await act(async () => changed?.(kind));
        }
        live = null;
        await render();
        assert.deepEqual(mentionedResponseRowKeys(column()), [
          ...savedMentionedRows,
          fifthResponseKey,
        ]);
        if (nonSuccess !== "canceled") {
          live = { ...run(6), mentionsUser: true };
          await render();
        }
        terminals.set("request-5", { ...receipt(5), state: nonSuccess });
        active = live ? [receipt(6)] : [];
        await act(async () => changed?.(kind));
        assert.ok(
          column().messages.some((message) => message.text === "response-5"),
        );
        assert.deepEqual(mentionedResponseRowKeys(column()), [
          ...savedMentionedRows,
          ...(live ? [column().messageKeys?.at(-1)] : []),
        ]);
      }
      enabled = false;
      saved = [];
      live = null;
      await render();
      assert.deepEqual(
        column().messages,
        [],
        "hidden columns release unsaved live bodies",
      );
    }
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

/** 取消要求から停止確認まで受信済み本文と応答の表示キーを保つ。 */
test("conversation column はMain/Auxの取消終了待ちで応答面を保持する", async () => {
  const dom = new JSDOM("<div id='root'></div>", { pretendToBeVisual: true });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    for (const kind of ["session", "auxiliary"] as const) {
      let requested = false;
      const api: ConversationMessageColumnApi = {};
      const messages: SessionMessageColumnProps["messages"] = [
        { role: "user", text: "prompt" },
      ];
      let live: LiveSessionRunState | null = {
        sessionId: kind,
        threadId: "thread",
        turnId: "turn",
        runState: "running",
        assistantText: "received response",
        steps: [],
        backgroundTasks: [],
        usage: null,
        errorMessage: "",
        approvalRequest: null,
        elicitationRequest: null,
      };
      let latest: SessionMessageColumnProps | null = null;
      /** 応答の実行中表示とアクセシビリティ用の待機文言を取得する。 */
      const column = () => {
        assert.ok(latest);
        return latest;
      };
      /** 保存側を idle のままにし、対象会話の取消要求とライブの終了待ちを別々に渡す。 */
      function View() {
        latest = useConversationMessageColumn({
          session: {
            id: kind,
            incarnationId: "inc",
            runState: "idle",
            messages,
          },
          baseProps: {
            ...createBaseProps(kind),
            pendingCancelSessionIds: new Set(requested ? [kind] : ["other"]),
          },
          messageSourceKind: kind,
          enabled: true,
          api,
          liveRun: live,
        });
        return null;
      }
      /** 同じ列で取消と停止通知を順に反映する。 */
      const render = () => act(async () => root.render(<View key={kind} />));
      await render();
      const key = column().responsePresentationKey;
      assert.ok(key);
      requested = true;
      await render();
      assert.equal(column().isRunning, true);
      assert.equal(column().pendingRunIndicatorAnnouncement, "Canceling run");
      assert.equal(column().messages.at(-1)?.text, "received response");
      assert.equal(column().responsePresentationKey, key);
      requested = false;
      live = {
        ...live!,
        runState: "idle",
        cancellationState: "terminating",
        assistantText: "",
      };
      await render();
      assert.equal(
        column().isRunning,
        true,
        "saved idle is not an authoritative stop while termination is pending",
      );
      assert.equal(
        column().pendingRunIndicatorAnnouncement,
        "Waiting for the run to stop",
      );
      assert.equal(column().messages.at(-1)?.text, "received response");
      assert.equal(column().responsePresentationKey, key);
      live = null;
      await render();
      assert.equal(column().isRunning, false);
      assert.equal(
        column().messages.at(-1)?.text,
        "received response",
        "canonical handoff retains the body after confirmed stop",
      );
      assert.equal(column().responsePresentationKey, key);
    }
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

/** 並べ替え後も同じ予約にフォーカスを保ち、操作が消えた場合だけ列へ戻す。 */
test("queue move retains focus across the active queued head and tail", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    pretendToBeVisual: true,
  });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    navigator: dom.window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  dom.window.HTMLElement.prototype.scrollTo = () => {};
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperty(dom.window.HTMLElement.prototype, "offsetHeight", {
    /** 並び替える予約行の計測高を固定する。 */ get: () => 600,
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, "offsetWidth", {
    /** 移動ボタンを含む予約行の計測幅を固定する。 */ get: () => 800,
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, "clientHeight", {
    /** 予約の前後移動を行う表示領域高を固定する。 */ get: () => 600,
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, "clientWidth", {
    /** 予約を描く表示領域の幅を固定する。 */ get: () => 800,
  });
  const intersection = installIntersectionObserver();
  let items: SessionTurnQueueReceipt[] = [];
  let finish!: () => void;
  let conflict = false;
  let readGate: Promise<void> | null = null;
  let finishRead!: () => void;
  const api: ConversationMessageColumnApi = {
    /** 競合後の再取得を待機させ、開始済みへの遷移を確認する時点を選べるようにする。 */
    listSessionTurnQueue: async () => {
      await readGate;
      return items;
    },
    /** 要求順への並べ替えを保留し、成功と開始済み競合を切り替える。 */
    reorderQueuedSessionTurns: async (_id, request) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      if (conflict) {
        items = items.map((item, index) =>
          index === 0 ? { ...item, state: "starting" } : item,
        );
        readGate = new Promise<void>((resolve) => {
          finishRead = resolve;
        });
        return { outcome: "conflict", receipts: items };
      }
      items = request.queuedIds.map((id, index) => ({
        ...items.find((item) => item.id === id)!,
        queuePosition: index + 1,
      }));
      return { outcome: "reordered", receipts: items };
    },
  };
  /** 会話列の外に別のフォーカス先を置き、操作確定時のフォーカス移動を検証できるようにする。 */
  function View({ id }: { id: string }) {
    const props = useConversationMessageColumn({
      session: { id, incarnationId: "inc", messages: [], runState: "idle" },
      baseProps: createBaseProps(id),
      enabled: true,
      api,
      liveRun: null,
      messageSourceKind: id === "aux" ? "auxiliary" : "session",
    });
    return (
      <>
        <button id="outside">Other control</button>
        {props ? <SessionMessageColumn {...props} /> : null}
      </>
    );
  }
  const root = createRoot(dom.window.document.getElementById("root")!);
  /** 予約の表示位置と移動方向から対象ボタンを取得する。 */
  const button = (position: number, direction: string) =>
    dom.window.document.querySelector<HTMLButtonElement>(
      `button[aria-label="Move queued turn ${position} ${direction}"]`,
    )!;
  /** 保存応答の前後で実際のフォーカス先を観測する。 */
  const active = () => dom.window.document.activeElement;
  try {
    for (const id of ["main", "aux"]) {
      conflict = false;
      const session = buildNewSession({
        taskTitle: "Queue",
        workspaceLabel: "workspace",
        workspacePath: "C:/workspace",
        branch: "main",
        characterId: "character",
        character: "Mate",
        characterIconPath: "",
        characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
        approvalMode: "on-request",
      });
      items = ["A", "B"].map((item, index) => ({
        sessionId: id,
        incarnationId: "inc",
        id: item,
        requestId: item,
        sequence: index + 1,
        queuePosition: index + 1,
        state: "queued",
        captured: {
          request: {
            clientRequestId: item,
            userMessage: `Queued ${item}`,
            executionOptions: captureSessionExecutionOptions(session),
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
      }));
      await act(async () => root.render(<View key={id} id={id} />));
      const original = button(2, "up");
      original.focus();
      await act(async () => original.click());
      await act(async () => finish());
      assert.equal(
        original.isConnected,
        true,
        "the same control is retained when the reservation becomes the head",
      );
      assert.equal(active()?.getAttribute("aria-label"), "Queued turn 1 of 2");
      assert.match(active()?.closest("article")?.textContent ?? "", /Queued B/);
      const down = button(1, "down");
      down.focus();
      await act(async () => down.click());
      await act(async () => finish());
      assert.equal(active()?.getAttribute("aria-label"), "Queued turn 2 of 2");
      assert.match(active()?.closest("article")?.textContent ?? "", /Queued B/);
      await act(async () => {
        button(2, "up").focus();
        button(2, "up").click();
      });
      const outside = dom.window.document.getElementById("outside")!;
      outside.focus();
      await act(async () => finish());
      assert.equal(
        active(),
        outside,
        "an explicit focus change wins over late save completion",
      );
      conflict = true;
      for (const focusElsewhere of [false, true]) {
        items = items.map((item) => ({ ...item, state: "queued" }));
        await act(async () =>
          root.render(
            <View key={`${id}:conflict:${focusElsewhere}`} id={id} />,
          ),
        );
        const headMove = button(1, "down");
        const headArticle = headMove.closest("article");
        headMove.focus();
        await act(async () => headMove.click());
        await act(async () => finish());
        assert.equal(
          active(),
          headMove,
          "conflict ACK precedes the queued-to-starting refresh",
        );
        assert.equal(headMove.isConnected, true);
        assert.notEqual(readGate, null);
        const other = dom.window.document.getElementById("outside")!;
        if (focusElsewhere) other.focus();
        await act(async () => {
          finishRead();
          readGate = null;
        });
        assert.equal(
          headArticle?.isConnected,
          true,
          "the same head remains while only its controls disappear",
        );
        assert.equal(headMove.isConnected, false);
        assert.ok(
          button(1, "up"),
          "remaining queued turn controls are still present",
        );
        assert.equal(
          active(),
          focusElsewhere
            ? other
            : dom.window.document.querySelector(".session-message-list"),
        );
      }
    }
  } finally {
    await act(async () => root.unmount());
    intersection.restore();
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

/** 送信カードの本文を省略せず表示し、リンクや各プレビューを送信元の会話で解決する。 */
test("sent deliveries render full content with the source conversation file context", async () => {
  for (const sessionId of ["sender-main", "sender-aux"])
    for (const saved of [true, false]) {
      const dom = new JSDOM("<!doctype html><div id='root'></div>", {
        pretendToBeVisual: true,
      });
      const values = {
        window: dom.window,
        document: dom.window.document,
        HTMLElement: dom.window.HTMLElement,
        Node: dom.window.Node,
        navigator: dom.window.navigator,
        MutationObserver: dom.window.MutationObserver,
        IS_REACT_ACT_ENVIRONMENT: true,
      };
      const previous = new Map(
        Object.keys(values).map((key) => [
          key,
          Object.getOwnPropertyDescriptor(globalThis, key),
        ]),
      );
      for (const [key, value] of Object.entries(values))
        Object.defineProperty(globalThis, key, { configurable: true, value });
      dom.window.HTMLElement.prototype.scrollIntoView = () => {};
      dom.window.HTMLElement.prototype.scrollTo = () => {};
      Object.defineProperties(dom.window.HTMLElement.prototype, {
        offsetHeight: {
          /** 送信カードを含む行の計測高を揃える。 */ get: () => 600,
        },
        offsetWidth: {
          /** プレビューを含む本文の配置幅を固定する。 */ get: () => 800,
        },
        clientHeight: {
          /** ライブ・保存両方の列で表示高を揃える。 */ get: () => 600,
        },
        clientWidth: {
          /** 送信元が異なっても表示領域の幅を揃える。 */ get: () => 800,
        },
      });
      const intersection = installIntersectionObserver();
      const imageBytes = new TextEncoder().encode(
        '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>',
      );
      const requests: Array<{
        kind: string;
        request: { sessionId: string; target: string };
      }> = [];
      const links: string[] = [];
      const internalLinks: string[] = [];
      const prLink =
        "withmate://open/local-pr/48592f3c-73dc-4276-902b-ad52f877a2c0";
      Object.defineProperty(dom.window, "withmateOpenLink", {
        /** 配送カードのクリックが外部パス処理でなく PR を表示することを記録する。 */
        value: async (target: string) => {
          internalLinks.push(target);
          return { status: "opened" };
        },
      });
      const text = `[Source File](src/foo.ts)\n\n[Related PR](${prLink})\n\n![Local Diagram](docs/diagram.svg)\n\n${"Saved content. ".repeat(30)}\n\n:withmate-preview{path="C:/workspace/docs/report.html"}\n\nvisualize{"path":"C:/workspace/docs/report.pdf"}`;
      const origin = {
        kind: "session",
        actorKind: sessionId === "sender-main" ? "main" : "auxiliary",
        actorSessionId: sessionId,
        actorMainSessionId: "sender-main",
        actorIncarnationId: "source-inc",
        actorTurnId: "42",
        operation: "send",
        targetSessionId: "recipient",
        targetIncarnationId: "recipient-inc",
      } as const;
      const items: SentCardFixture[] = [
        {
          receiptId: "outgoing",
          sequence: 1,
          sourceTurnId: "42",
          sourceMessageSeq: saved ? 3 : null,
          target: {
            kind: "main",
            sessionId: "recipient",
            incarnationId: "recipient-inc",
          },
          state: "queued",
          origin,
          text,
        },
      ];
      /** ファイル種別別の要求とその送信元セッションを比較用に集める。 */
      const record = (
        kind: string,
        request: { sessionId: string; target: string },
      ) => {
        requests.push({ kind, request });
      };
      Object.defineProperty(dom.window, "withmate", {
        value: {
          /** 送信カードの読み取りにテスト本文を返し、発行した相談の一覧は空にする。 */
          readSessionExecution: async (
            _owner: string,
            operation: string,
            request: unknown,
          ) => {
            if (operation === "list_issued_coordinations")
              return { ok: true, items: [], nextCursor: null };
            const answer = sentInstructionReaderFixture(
              items,
              operation,
              request,
            );
            assert.ok(answer, operation);
            return answer;
          },
          /** 画像の問い合わせ文脈を記録して、SVG のメタデータを返す。 */
          inspectSessionImage: async (request: SessionImageResourceRequest) => {
            record("image-inspect", request);
            return {
              kind: "svg",
              byteLength: imageBytes.byteLength,
              mimeType: "image/svg+xml",
              revision: "image",
            };
          },
          /** 送信元会話の画像読取を記録し、SVG の実データを渡す。 */
          readSessionImageChunk: async (
            request: SessionImageResourceRequest,
          ) => {
            record("image-read", request);
            return {
              data: imageBytes.buffer,
              offset: 0,
              nextOffset: imageBytes.byteLength,
              totalBytes: imageBytes.byteLength,
              done: true,
              revision: "image",
            };
          },
          /** HTML 本文の要求を記録し、固定プレビューを返す。 */
          readSessionHtmlPreview: async (request: {
            sessionId: string;
            target: string;
          }) => {
            record("html-read", request);
            return { html: "<h1>Report</h1>", fileName: "report.html" };
          },
          /** HTML マウントがリンクを出自とすることを確認し、要求の会話を記録する。 */
          mountHtmlPreview: async ({ source }: HtmlPreviewMountRequest) => {
            assert.equal(source.kind, "link");
            if (source.kind === "link") record("html-mount", source.request);
            return { url: "withmate-html-preview://test/", partition: "test" };
          },
          /** 実プレビュー資源を持たない代替マウントを閉じる。 */
          disposeHtmlPreview: async () => {},
          /** 会話文脈の検証では配色をゲストへ転送しない。 */
          setHtmlPreviewColorMode: async () => {},
          /** プレビューイベントは発行しないため、外部購読を作らない。 */
          subscribeHtmlPreviewEvents: () => () => {},
          /** PDF の問い合わせ先を記録し、固定のサイズとリビジョンを返す。 */
          inspectSessionPdf: async (request: {
            sessionId: string;
            target: string;
          }) => {
            record("pdf-inspect", request);
            return { byteLength: 5, revision: "pdf" };
          },
          /** PDF データ取得も同じ会話文脈で行うことを記録する。 */
          readSessionPdfChunk: async (request: {
            sessionId: string;
            target: string;
          }) => {
            record("pdf-read", request);
            return {
              data: new Uint8Array(5).buffer,
              offset: 0,
              nextOffset: 5,
              totalBytes: 5,
              done: true,
              revision: "pdf",
            };
          },
        },
      });
      const root = createRoot(dom.window.document.getElementById("root")!);
      try {
        await act(async () =>
          root.render(
            <SessionMessageColumn
              {...createBaseProps(sessionId)}
              provider="codex"
              inputReadContext={{
                ownerSessionId: "sender-main",
                target:
                  sessionId === "sender-main"
                    ? { kind: "main", sessionId, incarnationId: "source-inc" }
                    : {
                        kind: "auxiliary",
                        sessionId,
                        mainSessionId: "sender-main",
                        mainIncarnationId: "main-inc",
                        incarnationId: "source-inc",
                      },
              }}
              liveWithMateTurnId={saved ? undefined : "42"}
              messages={
                saved
                  ? [{ role: "assistant", text: "Result", historyIndex: 3 }]
                  : [{ role: "user", text: "Request", historyIndex: 2 }]
              }
              messageKeys={saved ? ["result"] : ["request"]}
              onOpenPath={(target) => links.push(target)}
            />,
          ),
        );
        const row =
          dom.window.document.querySelector<HTMLElement>(".session-outbound")!;
        assert.ok(row, `${sessionId} ${saved ? "saved" : "live"}`);
        const image = row.querySelector<HTMLImageElement>(
          'img[alt="Local Diagram"]',
        );
        assert.ok(image);
        assert.match(image.src, /^blob:/);
        assert.equal(
          await (await fetch(image.src)).text(),
          new TextDecoder().decode(imageBytes),
        );
        await act(async () =>
          row.querySelector<HTMLAnchorElement>('a[href="src/foo.ts"]')!.click(),
        );
        await act(async () =>
          row.querySelector<HTMLAnchorElement>(`a[href="${prLink}"]`)!.click(),
        );
        assert.deepEqual(links, ["src/foo.ts"]);
        assert.deepEqual(internalLinks, [prLink]);
        assert.deepEqual(
          requests
            .map(({ kind, request }) => [
              kind,
              request.sessionId,
              request.target,
            ])
            .sort(),
          [
            ["image-inspect", sessionId, "docs/diagram.svg"],
            ["image-read", sessionId, "docs/diagram.svg"],
            ["html-read", sessionId, "C:/workspace/docs/report.html"],
            ["pdf-inspect", sessionId, "C:/workspace/docs/report.pdf"],
            ["html-mount", sessionId, "C:/workspace/docs/report.html"],
            ["pdf-read", sessionId, "C:/workspace/docs/report.pdf"],
          ].sort(),
        );
        assert.ok(row.querySelector("iframe"));
        assert.equal(row.querySelector('[role="alert"]'), null);
      } finally {
        await act(async () => root.unmount());
        intersection.restore();
        dom.window.close();
        for (const [key, descriptor] of previous) {
          if (descriptor) Object.defineProperty(globalThis, key, descriptor);
          else Reflect.deleteProperty(globalThis, key);
        }
      }
    }
});

/** 相談本文と当時の発言者を旧・新形式で保持し、同じ文字列の通常 JSON と区別する。 */
test("received Coordination text stays authored across queue and saved Main/Aux conversations", async () => {
  const dom = new JSDOM("<div id='root'></div>", { pretendToBeVisual: true });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    navigator: dom.window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    offsetHeight: { /** 質問と回答の行の計測高を固定する。 */ get: () => 720 },
    offsetWidth: {
      /** 相談の Markdown 本文の計測幅を固定する。 */ get: () => 800,
    },
    clientHeight: { /** 予約行と保存行で表示高を揃える。 */ get: () => 720 },
  });
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    for (const kind of ["main", "auxiliary"] as const)
      for (const operation of ["create", "answer"]) {
        const target =
          kind === "main"
            ? { kind, sessionId: "receiver", incarnationId: "inc" }
            : {
                kind,
                sessionId: "receiver",
                incarnationId: "inc",
                mainSessionId: "parent",
                mainIncarnationId: "parent-inc",
              };
        const context = { ownerSessionId: "parent", target };
        const actor = {
          kind: "main" as const,
          sessionId: "sender",
          incarnationId: "sender-inc",
          turnId: "1",
        };
        const origin = {
          kind: "session" as const,
          operation: "send" as const,
          actorKind: actor.kind,
          actorSessionId: actor.sessionId,
          actorIncarnationId: actor.incarnationId,
          actorTurnId: actor.turnId,
          targetSessionId: target.sessionId,
          targetIncarnationId: target.incarnationId,
          actorSnapshot: {
            sessionTitle: "Saved Sender Session",
            character: {
              id: "sender-character",
              name: "Saved Sender",
              iconPath: "",
            },
          },
          targetSnapshot: {
            sessionTitle: "Receiver",
            character: {
              id: "receiver-character",
              name: "Receiver",
              iconPath: "",
            },
          },
        };
        const notification = {
          coordinationId: "consultation",
          kind: "blocker" as const,
          consultation: "Which **approach**?",
          actor,
          operation,
          answer: {
            id: "answer",
            revision: 1,
            actor,
            body: "Use the **agreed approach**.\n\n[Files](./answer.md)",
            selectedChoices: [],
            createdAt: "now",
          },
          state: "open" as const,
          withdrawalReason: null,
        };
        const text =
          operation === "answer"
            ? notification.answer.body
            : notification.consultation;
        const raw = JSON.stringify(notification);
        const base = buildNewSession({
          id: "receiver",
          taskTitle: "Receiver",
          workspaceLabel: "Workspace",
          workspacePath: "C:/workspace",
          branch: "main",
          characterId: "unknown",
          character: "Unknown",
          characterIconPath: "",
          characterThemeColors: { main: "#123456", sub: "#234567" },
          approvalMode: "on-request",
        });
        const captured: SessionTurnQueueCapturedInput = {
          request: {
            clientRequestId: "request",
            userMessage: text,
            executionOptions: captureSessionExecutionOptions(base),
          },
          attachments: [],
          provider: "codex",
          workspacePath: base.workspacePath,
          origin,
          coordination: {
            id: "consultation",
            operation,
            actor,
            answerId: "answer",
            answerRevision: 1,
            notification,
          },
        };
        const receipt: SessionTurnQueueReceipt = {
          id: "receipt",
          sessionId: "receiver",
          incarnationId: "inc",
          requestId: "request",
          sequence: 1,
          queuePosition: 1,
          state: "queued",
          turnId: null,
          userMessageSeq: null,
          releasedAt: null,
          reason: null,
          createdAt: "now",
          updatedAt: "now",
          captured,
        };
        const fileOpens: unknown[] = [];
        const alerts: string[] = [];
        const fileApi = {
          /** 送信元の Workspace には入れないが、受信側には同名ファイルがある状況を再現する。 */
          async openSessionFilePreviewWindow(request: { sessionId: string }) {
            fileOpens.push(request);
            if (request.sessionId === actor.sessionId)
              throw new Error(
                "Error invoking remote method 'fixture:open': Error: File Preview navigation must use the current Preview resource as its base.",
              );
            return { status: "opened" };
          },
        };
        /** 認可エラーから利用者向けの案内だけが出ることを確認する。 */
        dom.window.alert = (message) => alerts.push(String(message));
        Object.defineProperty(dom.window, "withmate", {
          configurable: true,
          value: fileApi,
        });
        for (const legacy of [false, true]) {
          const input = structuredClone(captured);
          if (legacy) {
            input.request.userMessage = raw;
            delete input.coordination!.notification;
          }
          await act(async () =>
            root.render(
              <SessionTurnQueueRow
                inputReadContext={context}
                receipt={{ ...receipt, captured: input }}
                character={{ name: "Receiver", iconPath: "" }}
                busy={false}
                onCancel={() => {}}
              />,
            ),
          );
          assert.match(
            dom.window.document.querySelector(".coordination-notice-link")
              ?.textContent ?? "",
            /Which approach\?/,
          );
          const content = dom.window.document.querySelector<HTMLElement>(
            '[aria-label="Received Content"]',
          )!;
          if (operation === "answer") {
            assert.equal(content.closest("details:not([open])"), null);
            assert.equal(
              content.querySelector(".rich-text p")?.textContent,
              "Use the agreed approach.",
            );
            await act(async () =>
              content
                .querySelector<HTMLAnchorElement>('a[href="./answer.md"]')!
                .click(),
            );
          }
        }
        const requests: number[] = [];
        Object.defineProperty(dom.window, "withmate", {
          configurable: true,
          value: {
            ...fileApi,
            /** 保存発言の番号ごとに出自を判定し、相談行だけに保存された主体と本文を返す。 */ readSessionExecution:
              async (
                _owner: string,
                op: string,
                request: { target: unknown; messageSeq: number },
              ) => {
                if (op === "list_sent_instruction_cards")
                  return {
                    ok: true,
                    items: [],
                    cursors: { receipts: null, steers: null },
                  };
                if (op === "list_issued_coordinations")
                  return { ok: true, items: [], nextCursor: null };
                assert.deepEqual(request.target, target);
                requests.push(request.messageSeq);
                return {
                  ok: true,
                  origin: request.messageSeq === 3 ? origin : null,
                  ...(request.messageSeq === 3
                    ? {
                        coordination: {
                          id: "consultation",
                          text,
                          consultation: notification.consultation,
                          fileSessionId: actor.sessionId,
                        },
                      }
                    : {}),
                };
              },
          },
        });
        await act(async () =>
          root.render(
            <SessionMessageColumn
              key={`${kind}-${operation}`}
              {...createBaseProps("receiver")}
              inputReadContext={context}
              messages={[
                { role: "user", text: raw, historyIndex: 3 },
                { role: "user", text: raw, historyIndex: 4 },
              ]}
              messageKeys={["received", "ordinary"]}
            />,
          ),
        );
        const rows = [
          ...dom.window.document.querySelectorAll("[data-message-body]"),
        ];
        assert.match(
          rows[0]?.querySelector(".coordination-notice-link")?.textContent ??
            "",
          /Which approach\?/,
        );
        if (operation === "answer")
          assert.equal(
            rows[0]
              ?.querySelector('[aria-label="Received Content"]')
              ?.closest("details:not([open])"),
            null,
          );
        assert.equal(
          rows[0]?.querySelector('[aria-label="Received Content"] .rich-text p')
            ?.textContent,
          operation === "answer" ? "Use the agreed approach." : undefined,
        );
        if (operation === "answer") {
          await act(async () =>
            rows[0]!
              .querySelector<HTMLAnchorElement>('a[href="./answer.md"]')!
              .click(),
          );
          assert.deepEqual(
            fileOpens,
            Array.from({ length: 3 }, () => ({
              kind: "link",
              sessionId: actor.sessionId,
              target: "./answer.md",
            })),
          );
          assert.deepEqual(
            alerts,
            Array(3).fill("The linked file is not authorized for this window."),
          );
        }
        assert.equal(
          rows[1]?.textContent,
          raw.replaceAll("**", "").replace("[Files](./answer.md)", "Files"),
        );
        assert.match(
          dom.window.document.querySelector(".message-row.session-origin")
            ?.textContent ?? "",
          /Saved Sender.*Saved Sender Session/,
        );
        assert.deepEqual(requests.sort(), [3, 4]);
      }
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

/** 来歴確定までは配送回答の外部リンクを開けるが、ファイル参照は受信側で解決しない。 */
test("saved Coordination answers never use recipient files while provenance is pending or failed", async () => {
  const dom = new JSDOM("<div id='root'></div>", { pretendToBeVisual: true });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    navigator: dom.window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.keys(globals).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    offsetHeight: { /** 本文行の計測高を固定する。 */ get: () => 720 },
    offsetWidth: { /** Markdownの表示幅を固定する。 */ get: () => 800 },
    clientHeight: { /** 3つの本文を可視領域に含める。 */ get: () => 720 },
  });
  const intersection = installIntersectionObserver();
  const pending = Promise.withResolvers<unknown>();
  const failed = Promise.withResolvers<unknown>();
  const pathRequests: unknown[] = [];
  const imageRequests: unknown[] = [];
  const normalLinks: string[] = [];
  const externalLinks: string[] = [];
  const alerts: string[] = [];
  const externalUrl = "https://example.test/answer";
  const savedAnswer = `[Answer file](./same.md)\n\n[External](${externalUrl})\n\n![Same name](./same.png)`;
  Object.assign(dom.window, {
    /** 外部リンクがファイル文脈なしで共通の起動経路に渡ったことを記録する。 */
    withmateOpenMarkdownPath: async (target: string) => {
      externalLinks.push(target);
      return { status: "opened", targetType: "external-url", target };
    },
  });
  Object.defineProperty(dom.window, "withmate", {
    value: {
      /** 2件の回答来歴を保留し、通常発言との違いを観測する。 */
      async readSessionExecution(
        _owner: string,
        operation: string,
        request: { messageSeq?: number },
      ) {
        if (operation === "list_sent_instruction_cards")
          return {
            ok: true,
            items: [],
            cursors: { receipts: null, steers: null },
          };
        if (operation === "list_issued_coordinations")
          return { ok: true, items: [], nextCursor: null };
        if (request.messageSeq === 10) return pending.promise;
        if (request.messageSeq === 11) return failed.promise;
        return { ok: true, origin: null };
      },
      /** 解決元の不在とは異なる、予期しない読込例外を返す。 */
      async inspectSessionImage(request: unknown) {
        imageRequests.push(request);
        throw new Error("Unexpected image diagnostics");
      },
      /** ファイルを開く要求先だけを記録し、実ファイルは開かない。 */
      async openSessionFilePreviewWindow(request: unknown) {
        pathRequests.push(request);
        return { status: "opened" };
      },
    },
  });
  /** 出所がない間はコピー済みの文脈で開かず、案内に留める。 */
  dom.window.alert = (message) => alerts.push(String(message));
  const root = createRoot(dom.window.document.getElementById("root")!);
  /** 表示された本文のリンクを通常のクリックで開く。 */
  const clickLink = async (index: number, target = "./same.md") =>
    act(async () =>
      dom.window.document
        .querySelectorAll("[data-message-body]")
        [index]!.querySelector<HTMLAnchorElement>(`a[href='${target}']`)!
        .click(),
    );
  /** 各回答で局所的に表示されている画像の案内を取得する。 */
  const imageFeedback = (index: number) =>
    dom.window.document
      .querySelectorAll("[data-message-body]")
      [index]!.querySelector(".message-image-error")?.textContent;
  try {
    await act(async () =>
      root.render(
        <SessionMessageColumn
          {...createBaseProps("receiver")}
          inputReadContext={{
            ownerSessionId: "receiver",
            target: {
              kind: "main",
              sessionId: "receiver",
              incarnationId: "inc",
            },
          }}
          messages={[
            {
              role: "user",
              text: savedAnswer,
              historyIndex: 10,
              isCoordinationAnswer: true,
            },
            {
              role: "user",
              text: savedAnswer,
              historyIndex: 11,
              isCoordinationAnswer: true,
            },
            { role: "user", text: "[Normal](./same.md)", historyIndex: 12 },
          ]}
          messageKeys={["pending", "failed", "normal"]}
          onOpenPath={(target) => normalLinks.push(target)}
        />,
      ),
    );
    await clickLink(0);
    await clickLink(0, externalUrl);
    assert.deepEqual(externalLinks, [externalUrl]);
    assert.equal(
      imageFeedback(0),
      "Local images require an authorized file preview.",
    );
    await act(async () =>
      failed.resolve({ ok: false, message: "Read failed" }),
    );
    await clickLink(1);
    await clickLink(1, externalUrl);
    assert.deepEqual(externalLinks, [externalUrl, externalUrl]);
    assert.equal(
      imageFeedback(1),
      "Local images require an authorized file preview.",
    );
    await clickLink(2);
    assert.deepEqual(imageRequests, []);
    assert.deepEqual(pathRequests, []);
    assert.deepEqual(normalLinks, ["./same.md"]);
    assert.deepEqual(
      alerts,
      Array(2).fill(
        "The file source for this Coordination answer is unavailable.",
      ),
    );
    await act(async () =>
      pending.resolve({
        ok: true,
        origin: null,
        coordination: {
          id: "answer",
          text: savedAnswer,
          consultation: "Original question",
          fileSessionId: "respondent",
        },
      }),
    );
    await clickLink(0);
    await clickLink(0, externalUrl);
    assert.deepEqual(externalLinks, [externalUrl, externalUrl, externalUrl]);
    assert.equal(imageFeedback(0), "Image could not be loaded.");
    assert.deepEqual(imageRequests, [
      { sessionId: "respondent", target: "./same.png" },
    ]);
    assert.deepEqual(pathRequests, [
      { kind: "link", sessionId: "respondent", target: "./same.md" },
    ]);
  } finally {
    await act(async () => root.unmount());
    intersection.restore();
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

/** 同一・別宛先への複数送信を、ライブでも保存後でも応答本文中に同じ順序で一度ずつ表示する。 */
test("multiple sent cards retain recipients and order within live and saved responses", async () => {
  for (const saved of [false, true]) {
    const dom = new JSDOM("<!doctype html><div id='root'></div>", {
      pretendToBeVisual: true,
    });
    const values = {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      Node: dom.window.Node,
      navigator: dom.window.navigator,
      MutationObserver: dom.window.MutationObserver,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = new Map(
      Object.keys(values).map((key) => [
        key,
        Object.getOwnPropertyDescriptor(globalThis, key),
      ]),
    );
    for (const [key, value] of Object.entries(values))
      Object.defineProperty(globalThis, key, { configurable: true, value });
    dom.window.HTMLElement.prototype.scrollIntoView = () => {};
    dom.window.HTMLElement.prototype.scrollTo = () => {};
    Object.defineProperties(dom.window.HTMLElement.prototype, {
      offsetHeight: { /** 複数カードの計測高を一定にする。 */ get: () => 600 },
      offsetWidth: {
        /** 応答本文中のカードの計測幅を固定する。 */ get: () => 800,
      },
      clientHeight: { /** ライブと保存で同じ表示高を使う。 */ get: () => 600 },
      clientWidth: { /** ライブと保存で同じ表示幅を使う。 */ get: () => 800 },
    });
    const intersection = installIntersectionObserver();
    const origin = {
      kind: "session",
      actorKind: "main",
      actorSessionId: "sender",
      actorIncarnationId: "source-inc",
      actorTurnId: "42",
      operation: "send",
      targetIncarnationId: "recipient-inc",
    } as const;
    const items: SentCardFixture[] = (
      [
        ["a", "FIRST", 6],
        ["b", "SECOND", 6],
        ["a", "THIRD", 14],
      ] as const
    ).map(([target, text, position], index) => ({
      receiptId: `outgoing-${index}`,
      sequence: index + 1,
      sourceTurnId: "42",
      sourceMessageSeq: saved ? 1 : null,
      sourceDisplayPosition: position,
      target: {
        kind: "main",
        sessionId: target,
        incarnationId: "recipient-inc",
      },
      state: "queued",
      origin: {
        ...origin,
        targetSessionId: target,
        targetSnapshot: {
          sessionTitle: `Session ${target}`,
          character: { id: target, name: `Mate ${target}`, iconPath: "" },
        },
      },
      text,
    }));
    Object.defineProperty(dom.window, "withmate", {
      value: {
        /** ターンまたは保存発言に紐づく、複数の送信カードを返す。 */ readSessionExecution:
          async (_owner: string, operation: string, request: unknown) =>
            sentInstructionReaderFixture(items, operation, request) ?? {
              ok: true,
              items: [],
              nextCursor: null,
            },
      },
    });
    const root = createRoot(dom.window.document.getElementById("root")!);
    try {
      await act(async () =>
        root.render(
          <SessionMessageColumn
            {...createBaseProps("sender")}
            provider="codex"
            isRunning={!saved}
            liveWithMateTurnId={saved ? undefined : "42"}
            liveRunAssistantText={saved ? "" : "BEFORE\n\nMIDDLE\n\nAFTER"}
            hasLiveRunAssistantText={!saved}
            inputReadContext={{
              ownerSessionId: "sender",
              target: {
                kind: "main",
                sessionId: "sender",
                incarnationId: "source-inc",
              },
            }}
            messages={
              saved
                ? [
                    {
                      role: "assistant",
                      text: "BEFORE\n\nMIDDLE\n\nAFTER",
                      historyIndex: 1,
                    },
                  ]
                : [{ role: "user", text: "Request", historyIndex: 0 }]
            }
            messageKeys={saved ? ["result"] : ["request"]}
          />,
        ),
      );
      const row = dom.window.document.querySelector(".message-row.assistant");
      assert.ok(row, saved ? "saved" : "live");
      const cards = [...row.querySelectorAll(".session-outbound-inline")];
      assert.equal(cards.length, 3);
      assert.deepEqual(
        cards.map((card) => card.getAttribute("aria-label")),
        [
          "Sent Message: Session a",
          "Sent Message: Session b",
          "Sent Message: Session a",
        ],
      );
      assert.equal(
        dom.window.document.querySelectorAll(
          ".session-outbound-inline, article.session-outbound",
        ).length,
        3,
      );
      assert.match(
        row.textContent ?? "",
        /BEFORE[\s\S]*FIRST[\s\S]*SECOND[\s\S]*MIDDLE[\s\S]*THIRD[\s\S]*AFTER/,
      );
    } finally {
      await act(async () => root.unmount());
      intersection.restore();
      dom.window.close();
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  }
});

/** 初回は全体の連続履歴を表示し、手動選択を保持して相手枠から過去の全体ページへ復帰する。 */
test("Main All shows contiguous own history and resumes its older page after a peer switch", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    pretendToBeVisual: true,
  });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    navigator: dom.window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  const root = createRoot(dom.window.document.getElementById("root")!);
  const main = {
    kind: "main" as const,
    sessionId: "main",
    incarnationId: "main-inc",
  };
  /** 相手の会話枠と、そこに属する履歴位置を指定する。 */
  const child = (id: string, messageIndexes: number[]) => ({
    target: {
      kind: "main" as const,
      sessionId: id,
      incarnationId: id + "-inc",
    },
    title: id,
    messageIndexes,
    inboundTurnIds: [],
    sentMessageIndexes: [],
  });
  const [a, b] = [child("A", [0, 1, 68, 69]), child("B", [2, 3, 70, 71])];
  const saved = Array.from({ length: 130 }, (_, historyIndex) => ({
    role: historyIndex % 2 === 0 ? ("user" as const) : ("assistant" as const),
    text: `saved ${historyIndex}`,
    historyIndex,
  }));
  const initial = saved
    .map(({ historyIndex }) => historyIndex)
    .filter(
      (seq) =>
        !a.messageIndexes.includes(seq) && !b.messageIndexes.includes(seq),
    );
  const tail = saved.slice(-CONVERSATION_PAGE_SIZE);
  const requests: { id: string; request?: ConversationPageRequest }[] = [];
  let suspendRestore = false;
  let releaseRestore: (() => void) | undefined;
  const api: ConversationMessageColumnApi = {
    /** 全体の連続ページと相手別ページを区別し、復帰時の取得を意図的に保留する。 */
    async getConversationPage(id, request) {
      requests.push({ id, request });
      const startIndex = request?.startIndex ?? saved.length - tail.length;
      const messages =
        request?.messageIndexes?.map((seq) => saved[seq]) ??
        saved.slice(startIndex, startIndex + tail.length);
      if (suspendRestore)
        await new Promise<void>((resolve) => {
          releaseRestore = resolve;
        });
      return {
        sessionId: id,
        incarnationId: main.incarnationId,
        totalCount: saved.length,
        startIndex,
        messages,
      };
    },
  };
  Object.defineProperty(dom.window, "withmate", {
    value: {
      ...api,
      /** 初期枠に属する連番と二つの相手別索引を返す。 */ readSessionExecution:
        async () => ({
          ok: true,
          initialMessageIndexes: initial,
          children: [a, b],
        }),
    },
  });
  const context = { ownerSessionId: main.sessionId, target: main };
  let threads: ReturnType<typeof useMainConversationThreads>;
  let column: ReturnType<typeof useConversationMessageColumn>;
  let controls: ConversationColumnControls;
  /** 履歴更新ごとの相手選択と、全体・個別枠で使う閲覧位置の捕捉をつなぐ。 */
  function Probe({ revision = "" }: { revision?: string }) {
    threads = useMainConversationThreads(context, true, revision, () =>
      controls?.captureReadingPosition?.(),
    );
    column = useConversationMessageColumn({
      session: {
        id: main.sessionId,
        incarnationId: main.incarnationId,
        messageCount: saved.length,
        messages: tail,
      },
      baseProps: createBaseProps(main.sessionId),
      api,
      enabled: true,
      liveRun: null,
      frame: threads.frame,
      showAllThreads: threads.showAllThreads,
      /** 過去ページのジャンプと閲覧位置の保存に使う最新操作を保持する。 */ onColumnControls:
        (next) => {
          controls = next;
        },
    });
    return <div ref={column?.messageListRef} />;
  }
  /** 現在の枠で実際に表示される履歴番号を取得する。 */
  const indexes = () => column?.messages.map((message) => message.historyIndex);
  /** 指定の枠へ切り替え、React の結果まで反映する。 */
  const select = (id: string) => act(async () => threads.select(id));
  try {
    await act(async () => root.render(<Probe />));
    assert.equal(threads!.selectedId, ALL_MAIN_THREADS_ID);
    assert.deepEqual(
      indexes(),
      tail.map(({ historyIndex }) => historyIndex),
    );
    await act(async () => controls.onJumpToMessage("session-main-10"));
    const past = requests.at(-1);
    const start = past?.request?.startIndex;
    assert.equal(past?.id, "main");
    assert.equal(past?.request?.messageIndexes, undefined);
    assert.ok(start !== undefined && start <= 10);
    const olderPage = saved
      .slice(start, start + tail.length)
      .map(({ historyIndex }) => historyIndex);
    assert.ok(olderPage.includes(10));
    assert.deepEqual(indexes(), olderPage);
    await select(conversationPeerKey(b.target));
    assert.deepEqual(indexes(), b.messageIndexes);
    await act(async () => root.render(<Probe revision="peer-update" />));
    assert.equal(threads!.selectedId, conversationPeerKey(b.target));
    assert.deepEqual(indexes(), b.messageIndexes);
    suspendRestore = true;
    await select(ALL_MAIN_THREADS_ID);
    assert.ok(
      releaseRestore,
      "All requested its older page after switching back",
    );
    assert.deepEqual(
      indexes(),
      [],
      "the tail must not become a reading anchor while restoring an older page",
    );
    suspendRestore = false;
    await act(async () => releaseRestore?.());
    assert.deepEqual(indexes(), olderPage);
    await select("");
    assert.deepEqual(indexes(), initial.slice(-tail.length));
    await act(async () => root.render(<Probe revision="initial-update" />));
    assert.equal(threads!.selectedId, "");
    assert.deepEqual(indexes(), initial.slice(-tail.length));
    await act(async () => root.render(<Probe key="reopened" />));
    assert.equal(threads!.selectedId, ALL_MAIN_THREADS_ID);
    assert.deepEqual(
      indexes(),
      tail.map(({ historyIndex }) => historyIndex),
    );
    assert.deepEqual([...new Set(requests.map(({ id }) => id))], ["main"]);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

/** 子の未読通知で候補を並べ替えても、現在選んだ相手の識別子を動かさない。 */
test("Main peers reorder on child unread notifications without moving the selected identity", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>");
  const globals = {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  const root = createRoot(dom.window.document.getElementById("root")!);
  const context = {
    ownerSessionId: "main",
    target: {
      kind: "main" as const,
      sessionId: "main",
      incarnationId: "main-inc",
    },
  };
  /** 時刻・未読・実行状態を独立に変更できる会話相手を作る。 */
  const child = (
    id: string,
    lastActivityAt: number,
    hasUnreadResult: boolean,
    isProcessing = false,
  ) => ({
    target: {
      kind: "main" as const,
      sessionId: id,
      incarnationId: id + "-inc",
    },
    title: id,
    lastActivityAt,
    hasUnreadResult,
    isProcessing,
    messageIndexes: [],
    inboundTurnIds: [],
    sentMessageIndexes: [],
  });
  // 作成時刻が異なると、永続化された入力の並び順は ID 順と異なる場合がある。
  let items = [
    child("A", 100, true),
    child("B", 220, false, true),
    child("D", 300, true),
    child("C", 300, true),
    child("E", 500, false),
  ];
  let onTurnUpdated: ((id: string) => void) | undefined;
  Object.defineProperty(dom.window, "withmate", {
    value: {
      /** 相手の順序は本文の未取得状態でも確認できる。 */
      getConversationPage: async () => null,
      /** 通知後の問い合わせに、現在の子セッション索引を返す。 */
      readSessionExecution: async () => ({
        ok: true,
        initialMessageIndexes: [],
        children: items,
      }),
      /** 子セッションの更新通知を任意のタイミングで発行できるようにする。 */
      onSessionTurnUpdated: (listener: typeof onTurnUpdated) => {
        onTurnUpdated = listener;
        return () => {
          onTurnUpdated = undefined;
        };
      },
    },
  });
  let model: ReturnType<typeof useMainConversationThreads>;
  /** 親会話の実フックから現在の相手一覧と選択キーを取得する。 */
  function Probe() {
    model = useMainConversationThreads(context, true, "", () => {});
    return null;
  }
  /** 候補表示順を相手タイトルの配列にする。 */
  const order = () => model.children.map(({ title }) => title);
  const id = conversationPeerKey(items[3].target);
  try {
    await act(async () => root.render(<Probe />));
    assert.deepEqual(order(), ["D", "C", "A", "E", "B"]);
    await act(async () => model.select(id));
    assert.equal(model!.selectedId, id);
    items = items.map((item) =>
      item.title === "C" ? { ...item, hasUnreadResult: false } : item,
    );
    assert.ok(onTurnUpdated);
    await act(async () => onTurnUpdated?.("C"));
    assert.deepEqual(order(), ["D", "A", "E", "C", "B"]);
    assert.equal(model!.selectedId, id);
    items = items.map((item) => ({
      ...item,
      isProcessing: !item.isProcessing,
    }));
    await act(async () => onTurnUpdated?.("B"));
    assert.deepEqual(order(), ["D", "A", "E", "C", "B"]);
    assert.equal(model!.selectedId, id);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

/** 会話列の共通プロパティに必要な、空の履歴と操作の既定値を作る。 */
function createBaseProps(id: string): SessionMessageColumnProps {
  return {
    sessionId: id,
    character: {
      id: "character",
      name: "Mate",
      iconPath: "",
      description: "",
      roleMarkdown: "",
      notesMarkdown: "",
      updatedAt: "",
      themeColors: {},
    } as SessionMessageColumnProps["character"],
    messages: [],
    messageKeys: [],
    expandedArtifacts: {},
    messageListRef: { current: null },
    isRunning: false,
    liveApprovalRequest: null,
    approvalActionRequestId: null,
    liveElicitationRequest: null,
    elicitationActionRequestId: null,
    liveRunAssistantText: "",
    hasLiveRunAssistantText: false,
    liveRunErrorMessage: "",
    isMessageListFollowing: true,
    /** スクロールの観測が必要なケースでのみ別の処理を供給する。 */
    onMessageListScroll() {},
    /** 成果物の開閉は既定では状態を変更しない。 */
    onToggleArtifact() {},
    /** 差分ビューを開く外部操作は既定では行わない。 */
    onOpenDiff() {},
    /** ライブ承認への応答はケースが明示した処理だけで行う。 */
    onResolveLiveApproval() {},
    /** 質問に回答する処理は必要なテストごとに差し替える。 */
    onResolveLiveElicitation() {},
  };
}

/** 未保存の末尾を有限の一覧番号へ合流させ、ブックマーク絞込と保存後の一意性を保つ。 */
test("paged navigator merges unsaved tail with finite ordinals and bookmark filter", async () => {
  const dom = new JSDOM(
    "<!doctype html><html><body><div id='root'></div></body></html>",
  );
  const globals = [
    "window",
    "document",
    "HTMLElement",
    "Node",
    "navigator",
  ] as const;
  const previous = globals.map((key) =>
    Object.getOwnPropertyDescriptor(globalThis, key),
  );
  globals.forEach((key) =>
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: dom.window[key],
    }),
  );
  const previousAct = (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT;
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  const saved = Array.from({ length: 130 }, (_, historyIndex) => ({
    role: "user" as const,
    text: `saved ${historyIndex}`,
    historyIndex,
  }));
  const tail = [
    ...saved.slice(-60),
    { role: "user" as const, text: "unsaved request", historyIndex: 130 },
    {
      role: "assistant" as const,
      text: "unsaved response",
      historyIndex: 131,
      isBookmarked: true,
    },
    { role: "user" as const, text: "unsaved request", historyIndex: 130 },
  ];
  let persistedCount = 130;
  let pageReads = 0;
  const api: ConversationMessageColumnApi = {
    /** 本文ページの取得回数を数え、保存済み範囲で指定されたページを返す。 */
    getConversationPage: async (sessionId, request) => {
      pageReads += 1;
      const startIndex = request?.startIndex ?? 70;
      return {
        sessionId,
        incarnationId: "first",
        totalCount: persistedCount,
        startIndex,
        messages: saved.slice(startIndex, startIndex + 60),
      };
    },
    /** 保存件数で範囲を絞り、フィルターとオフセットを適用したナビゲーター結果を返す。 */
    listConversationNavigator: async (_sessionId, request) => {
      const items = [...saved, ...tail.slice(60, 62)]
        .slice(0, persistedCount)
        .filter(
          (message) =>
            request.filter === "all" ||
            ("isBookmarked" in message && message.isBookmarked),
        )
        .map((message) => ({
          messageIndex: message.historyIndex,
          role: message.role,
          preview: message.text,
          accent: false,
          isBookmarked:
            "isBookmarked" in message && message.isBookmarked === true,
        }));
      return {
        status: "complete",
        stamp: {
          generationId: "generation",
          ownerIdentity: "main:first",
          contentRevision: persistedCount,
          requestId: request.requestId,
        },
        incarnationId: "first",
        messageCount: persistedCount,
        totalCount: items.length,
        offset: request.offset ?? 0,
        items: items.slice(request.offset ?? 0, (request.offset ?? 0) + 64),
      };
    },
  };
  let latest: ReturnType<typeof useConversationMessageColumn> = null;
  let controls: ConversationColumnControls | undefined;
  /** 未保存行とジャンプ先を確認できる最新の列の値。 */
  const getLatest = () => {
    assert.ok(latest);
    return latest;
  };
  /** ナビゲーターの最新操作を取得する。 */
  const getControls = () => {
    assert.ok(controls);
    return controls;
  };
  /** ナビゲーター一覧が利用可能であることを確かめて取得する。 */
  const getPage = () => {
    const page = getControls().messageNavigatorPage;
    assert.ok(page);
    return page;
  };
  /** 未保存末尾と保存件数が異なる列から、ナビゲーターを有効にして取得する。 */
  function Probe() {
    latest = useConversationMessageColumn({
      session: {
        id: "main",
        incarnationId: "first",
        messages: tail,
        messageCount: persistedCount,
      },
      baseProps: createBaseProps("main"),
      enabled: true,
      navigatorActive: true,
      api,
      liveRun: null,
      /** 合流後の一覧と操作を最新の値で保持する。 */ onColumnControls: (
        value,
      ) => {
        controls = value;
      },
    });
    return null;
  }
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await act(async () => root.render(React.createElement(Probe)));
    assert.equal(getPage().totalCount, 132);
    await act(async () => getPage().onRequestRange(128));
    assert.equal(getPage().offset, 64);
    assert.equal(
      getPage().items[130 - getPage().offset]?.preview,
      "unsaved request",
    );
    assert.equal(
      getPage().items[131 - getPage().offset]?.preview,
      "unsaved response",
    );
    assert.ok(getPage().items.length <= 192);
    await act(async () => getControls().onJumpToMessage("session-main-3"));
    assert.equal(pageReads, 1);
    await act(async () => getControls().onJumpToMessage("session-main-131"));
    assert.equal(pageReads, 1);
    assert.equal(getLatest().messageJumpRequest?.key, "session-main-131");
    assert.ok(
      getLatest().messages.some(
        (message) => message.text === "unsaved response",
      ),
    );
    await act(async () => getPage().onFilterChange("bookmarks"));
    assert.equal(getPage().totalCount, 1);
    assert.deepEqual(
      getPage().items.map((entry) => entry.key),
      ["session-main-131"],
    );
    persistedCount = 132;
    await act(async () => root.render(React.createElement(Probe)));
    assert.equal(getPage().totalCount, 1);
    assert.deepEqual(
      getPage().items.map((entry) => entry.key),
      ["session-main-131"],
    );
    await act(async () => getPage().onFilterChange("all"));
    await act(async () => getPage().onRequestRange(128));
    assert.equal(getPage().totalCount, 132);
    assert.equal(
      getPage().items.filter((entry) => entry.key === "session-main-131")
        .length,
      1,
    );
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = previousAct;
    globals.forEach((key, index) => {
      const value = previous[index];
      if (value) Object.defineProperty(globalThis, key, value);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
});

/** ユーザー本文より次のライブ応答が先に届いても所有を区別し、Steer と正本の追加後も重複させない。 */
test("conversation column は保存本文が遅れても次Turnの応答を所有する", async () => {
  const dom = new JSDOM(
    "<!doctype html><html><body><div id='root'></div></body></html>",
  );
  const globals = [
    "window",
    "document",
    "HTMLElement",
    "Node",
    "navigator",
  ] as const;
  const previous = globals.map((key) =>
    Object.getOwnPropertyDescriptor(globalThis, key),
  );
  globals.forEach((key) =>
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: dom.window[key],
    }),
  );
  const actEnvironment = (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT;
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  const oldMessages = [
    { role: "user" as const, text: "first" },
    { role: "assistant" as const, text: "same response" },
  ];
  let receipts: SessionTurnQueueReceipt[] = [];
  const terminalReceipts = new Map<string, SessionTurnQueueReceipt>();
  let changed: ((id: string) => void) | undefined;
  const api: ConversationMessageColumnApi = {
    /** 開始済みターンと Steer の現行予約一覧を返す。 */
    listSessionTurnQueue: async () => receipts,
    /** 消費された Steer を要求 ID で読み直せるようにする。 */
    getSessionTurnQueueReceipt: async (_id, requestId) =>
      terminalReceipts.get(requestId) ?? null,
    /** 予約の状態が変わったタイミングで列の再取得を発行できるようにする。 */
    onSessionTurnQueueChanged: (listener) => {
      changed = listener;
      return () => {
        changed = undefined;
      };
    },
  };
  let latest: SessionMessageColumnProps | null = null;
  /** 最新の本文順と応答行キーを取得する。 */
  const column = () => latest!;
  /** 同一本文でもターン ID が異なるライブ応答を作る。 */
  const run = (
    text: string,
    turnId: string,
    runState = "running",
  ): LiveSessionRunState => ({
    sessionId: "aux",
    threadId: "thread",
    turnId,
    runState,
    assistantText: text,
    steps: [],
    backgroundTasks: [],
    usage: null,
    errorMessage: "",
    approvalRequest: null,
    elicitationRequest: null,
  });
  /** 補助会話の保存本文とライブ本文を別々に変更できるようにする。 */
  function Probe({
    live,
    saved = oldMessages,
  }: {
    live: LiveSessionRunState | null;
    saved?: typeof oldMessages;
  }) {
    latest = useConversationMessageColumn({
      session: {
        id: "aux",
        incarnationId: "inc",
        messages: saved,
        runState: live?.runState ?? "idle",
      },
      baseProps: createBaseProps("aux"),
      messageSourceKind: "auxiliary",
      enabled: true,
      api,
      liveRun: live,
    });
    return null;
  }
  let root: Root | null = null;
  try {
    await act(async () => {
      root = createRoot(dom.window.document.getElementById("root")!);
      root.render(
        React.createElement(Probe, {
          live: run("same response", "first"),
          saved: oldMessages.slice(0, 1),
        }),
      );
    });
    const oldResponseKey = column().messageKeys?.[1];
    await act(async () =>
      root?.render(React.createElement(Probe, { live: null })),
    );
    await act(async () =>
      root?.render(React.createElement(Probe, { live: run("", "second") })),
    );
    assert.equal(column().pendingResponseMessageKey, null);
    await act(async () =>
      root?.render(
        React.createElement(Probe, { live: run("same response", "second") }),
      ),
    );
    assert.deepEqual(
      column().messages.map((message) => message.text),
      ["first", "same response", "same response"],
      "live delta stays visible before the receipt arrives",
    );
    const earlyResponseKey = column().messageKeys?.[2];
    assert.equal(column().pendingResponseMessageKey, earlyResponseKey);
    assert.notEqual(earlyResponseKey, oldResponseKey);
    receipts = [
      {
        sessionId: "aux",
        incarnationId: "inc",
        id: "next",
        requestId: "request",
        sequence: 2,
        queuePosition: 2,
        state: "running",
        turnId: "2",
        userMessageSeq: 2,
        captured: {
          request: {
            userMessage: "second",
            clientRequestId: "request",
            executionOptions: {
              model: "model",
              reasoningEffort: "medium",
              approvalMode: "never",
              codexSandboxMode: "read-only",
              codexSpeed: "standard",
              codexReviewer: "user",
              customAgentName: "",
            },
          },
          attachments: [],
          provider: "codex",
          workspacePath: "workspace",
        },
        reason: null,
        releasedAt: null,
        createdAt: "now",
        updatedAt: "now",
      },
    ];
    await act(async () => changed?.("aux"));
    assert.deepEqual(
      column().messages.map((message) => message.text),
      ["first", "same response", "second", "same response"],
    );
    assert.equal(column().pendingResponseMessageKey, earlyResponseKey);
    assert.equal(column().isRunning, true);
    await act(async () =>
      root?.render(
        React.createElement(Probe, { live: run("same response", "second") }),
      ),
    );
    assert.deepEqual(
      column().messages.map((message) => message.text),
      ["first", "same response", "second", "same response"],
    );
    const newResponseKey = column().messageKeys?.[3];
    assert.equal(column().pendingResponseMessageKey, newResponseKey);
    assert.notEqual(newResponseKey, oldResponseKey);
    assert.equal(newResponseKey, earlyResponseKey);
    const saved = [
      ...oldMessages,
      { role: "user" as const, text: "second" },
      { role: "assistant" as const, text: "saved response" },
    ];
    await act(async () =>
      root?.render(
        React.createElement(Probe, {
          live: run("same response", "second", "idle"),
          saved,
        }),
      ),
    );
    assert.equal(column().isRunning, false);
    assert.deepEqual(
      column().messages.map((message) => message.text),
      ["first", "same response", "second", "saved response"],
    );
    assert.equal(column().messageKeys?.[3], newResponseKey);
    await act(async () =>
      root?.render(React.createElement(Probe, { live: null, saved })),
    );
    assert.equal(column().isRunning, false);
    assert.equal(column().messageKeys?.[3], newResponseKey);
    assert.equal(column().messages.length, 4);
    const thirdUser = [...saved, { role: "user" as const, text: "third" }];
    terminalReceipts.set(receipts[0].requestId, {
      ...receipts[0],
      state: "completed",
    });
    receipts = [
      {
        ...receipts[0],
        id: "third",
        requestId: "third-request",
        sequence: 3,
        queuePosition: 3,
        turnId: "3",
        userMessageSeq: 4,
        captured: {
          ...receipts[0].captured,
          request: {
            ...receipts[0].captured.request,
            clientRequestId: "third-request",
            userMessage: "third",
          },
        },
      },
    ];
    const thirdRun: LiveSessionRunState = {
      ...run("", "third"),
      sessionTurnId: "3",
      queueReceipt: { id: "third", incarnationId: "inc", userMessageSeq: 4 },
      mentionsUser: true,
    };
    await act(async () => {
      changed?.("aux");
      root?.render(
        React.createElement(Probe, {
          live: thirdRun,
          saved: thirdUser,
        }),
      );
    });
    assert.ok(column().responsePresentationKey);
    assert.deepEqual(mentionedResponseRowKeys(column()), [
      column().responsePresentationKey,
    ]);
    await act(async () =>
      root?.render(
        React.createElement(Probe, {
          live: { ...thirdRun, assistantText: "third response" },
          saved: thirdUser,
        }),
      ),
    );
    assert.equal(column().pendingResponseMessageKey, column().messageKeys?.[5]);
    assert.deepEqual(mentionedResponseRowKeys(column()), [
      column().messageKeys?.[5],
    ]);
    const inputReceipt: SessionTurnQueueReceipt = {
      ...receipts[0],
      id: "steer",
      requestId: "steer-request",
      sequence: 4,
      queuePosition: 4,
      state: "queued",
      turnId: null,
      userMessageSeq: null,
      captured: {
        ...receipts[0].captured,
        request: {
          ...receipts[0].captured.request,
          clientRequestId: "steer-request",
          userMessage: "steer",
        },
      },
    };
    receipts = [...receipts, inputReceipt];
    await act(async () => changed?.("aux"));
    terminalReceipts.set(inputReceipt.requestId, {
      ...inputReceipt,
      state: "completed",
      inputTurnId: "third",
      turnId: "3",
      userMessageSeq: 5,
    });
    receipts = receipts.filter((receipt) => receipt.id !== inputReceipt.id);
    await act(async () => {
      changed?.("aux");
      root?.render(
        React.createElement(Probe, {
          live: { ...thirdRun, assistantText: "steered response" },
          saved: thirdUser,
        }),
      );
    });
    assert.deepEqual(
      column().messages.map((message) => message.text),
      [
        "first",
        "same response",
        "second",
        "saved response",
        "third",
        "steer",
        "steered response",
      ],
    );
    const acceptedSteerResponseKey = column().messageKeys?.[6];
    assert.equal(column().pendingResponseMessageKey, acceptedSteerResponseKey);
    assert.deepEqual(mentionedResponseRowKeys(column()), [
      acceptedSteerResponseKey,
    ]);
    const steeredUser = [
      ...thirdUser,
      {
        role: "user" as const,
        text: "steer",
        turnInput: {
          turnId: "3",
          nativeTurnId: "third",
          state: "confirmed" as const,
          queueId: inputReceipt.id,
          attachments: [],
        },
      },
    ];
    await act(async () =>
      root?.render(
        React.createElement(Probe, {
          live: { ...thirdRun, assistantText: "steered response" },
          saved: steeredUser,
        }),
      ),
    );
    assert.deepEqual(
      column().messages.map((message) => message.text),
      [
        "first",
        "same response",
        "second",
        "saved response",
        "third",
        "steer",
        "steered response",
      ],
    );
    const steeredResponseKey = column().messageKeys?.[6];
    assert.equal(steeredResponseKey, acceptedSteerResponseKey);
    assert.equal(column().pendingResponseMessageKey, steeredResponseKey);
    assert.deepEqual(mentionedResponseRowKeys(column()), [steeredResponseKey]);
    const steeredSaved = [
      ...steeredUser,
      { role: "assistant" as const, text: "final steered response" },
    ];
    await act(async () =>
      root?.render(
        React.createElement(Probe, {
          live: {
            ...thirdRun,
            assistantText: "steered response",
            runState: "idle",
          },
          saved: steeredSaved,
        }),
      ),
    );
    assert.equal(column().isRunning, false);
    assert.equal(column().messageKeys?.[6], steeredResponseKey);
    assert.deepEqual(
      column().messages.map((message) => message.text),
      [
        "first",
        "same response",
        "second",
        "saved response",
        "third",
        "steer",
        "final steered response",
      ],
    );
  } finally {
    await act(async () => root?.unmount());
    dom.window.close();
    globals.forEach((key, index) => {
      const descriptor = previous[index];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = actEnvironment;
  }
});

/** 過去閲覧では末尾のライブを混入させず、会話切替後の旧ページ応答も破棄する。 */
test("conversation pages は過去閲覧と会話ownerを保持する", async () => {
  const dom = new JSDOM(
    "<!doctype html><html><body><div id='root'></div></body></html>",
  );
  Object.defineProperty(dom.window, "requestAnimationFrame", {
    configurable: true,
    /** ページ反映後のフレーム処理を DOM タイマーで進める。 */ value: (
      callback: FrameRequestCallback,
    ) => dom.window.setTimeout(callback, 0),
  });
  Object.defineProperty(dom.window, "cancelAnimationFrame", {
    configurable: true,
    /** 取り消された履歴配置フレームを実行しない。 */ value: (id: number) =>
      dom.window.clearTimeout(id),
  });
  const globals = [
    "window",
    "document",
    "HTMLElement",
    "Node",
    "navigator",
  ] as const;
  const previous = globals.map((key) =>
    Object.getOwnPropertyDescriptor(globalThis, key),
  );
  globals.forEach((key) =>
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: dom.window[key],
    }),
  );
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  /** 会話全体での履歴位置が判別できる、固定長のページを作る。 */
  const messages = (start: number) =>
    Array.from({ length: 60 }, (_, index) => ({
      role: "user" as const,
      text: `message ${start + index}`,
      historyIndex: start + index,
    }));
  let resolvePage:
    | ((
        page: NonNullable<
          Awaited<
            ReturnType<
              NonNullable<ConversationMessageColumnApi["getConversationPage"]>
            >
          >
        >,
      ) => void)
    | undefined;
  const requests: number[] = [];
  const cache = new Map<string, ConversationColumnCache>();
  const api: ConversationMessageColumnApi = {
    /** 開始番号を記録し、会話切替後にも旧要求を完了できるようにする。 */ getConversationPage:
      async (_id, request) => {
        requests.push(request?.startIndex ?? -1);
        return new Promise((resolve) => {
          resolvePage = resolve;
        });
      },
  };
  let latest: ReturnType<typeof useConversationMessageColumn> = null;
  /** 表示中の会話所有者と履歴範囲を取得する。 */
  const getLatest = () => latest;
  const liveStates = new Map<string, LiveSessionRunState>();
  /** 会話所有者とライブ本文を独立に差し替え、閲覧用のキャッシュを共用する。 */
  function Probe({ id, text }: { id: string; text: string }) {
    if (!liveStates.has(text))
      liveStates.set(text, {
        assistantText: text,
        threadId: "thread",
      } as LiveSessionRunState);
    latest = useConversationMessageColumn({
      session: {
        id,
        incarnationId: id,
        messages: messages(140),
        messageCount: 200,
        runState: "running",
      },
      baseProps: createBaseProps(id),
      enabled: true,
      api,
      stateCache: cache,
      liveRun: liveStates.get(text),
    });
    return React.createElement("div", { ref: latest?.messageListRef });
  }
  let root: Root | null = null;
  try {
    await act(async () => {
      root = createRoot(dom.window.document.getElementById("root")!);
      root.render(React.createElement(Probe, { id: "main", text: "live" }));
    });
    await act(async () => {
      void latest?.onLoadMessagePage?.(110);
    });
    assert.deepEqual(requests, [80]);
    await act(async () =>
      resolvePage?.({
        sessionId: "main",
        incarnationId: "main",
        startIndex: 80,
        totalCount: 200,
        messages: messages(80),
      }),
    );
    assert.equal(getLatest()?.messages.length, 60);
    assert.equal(getLatest()?.messageKeys?.[0], "session-main-80");
    await act(async () =>
      root?.render(
        React.createElement(Probe, { id: "main", text: "live updated" }),
      ),
    );
    assert.equal(getLatest()?.messages.at(-1)?.text, "message 139");
    assert.equal(getLatest()?.isRunning, false);
    await act(async () => {
      void latest?.onLoadMessagePage?.(50);
    });
    const stale = resolvePage;
    await act(async () =>
      root?.render(
        React.createElement(Probe, { id: "other", text: "other live" }),
      ),
    );
    assert.equal(cache.get("main")?.liveRun, null);
    assert.deepEqual(cache.get("main")?.bridge, {
      sessionId: "main",
      threadId: "thread",
      messageIndex: 200,
    });
    await act(async () =>
      stale?.({
        sessionId: "main",
        incarnationId: "main",
        startIndex: 20,
        totalCount: 200,
        messages: messages(20),
      }),
    );
    assert.equal(getLatest()?.sessionId, "other");
    assert.equal(getLatest()?.messageKeys?.[0], "session-other-140");
  } finally {
    await act(async () => root?.unmount());
    dom.window.close();
    globals.forEach((key, index) => {
      const descriptor = previous[index];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
});

/** ナビゲーターで連続して選ぶと、先行取得の完了順にかかわらず最後の移動先を保つ。 */
test("conversation navigator は連続選択の最後の移動先を保持する", async () => {
  const dom = new JSDOM(
    "<!doctype html><html><body><div id='root'></div></body></html>",
  );
  Object.defineProperty(dom.window, "requestAnimationFrame", {
    configurable: true,
    /** ジャンプ先の配置フレームを DOM タイマーへ接続する。 */ value: (
      callback: FrameRequestCallback,
    ) => dom.window.setTimeout(callback, 0),
  });
  Object.defineProperty(dom.window, "cancelAnimationFrame", {
    configurable: true,
    /** 不要になったジャンプのフレームをタイマーから除く。 */ value: (
      id: number,
    ) => dom.window.clearTimeout(id),
  });
  const globals = [
    "window",
    "document",
    "HTMLElement",
    "Node",
    "navigator",
  ] as const;
  const previous = globals.map((key) =>
    Object.getOwnPropertyDescriptor(globalThis, key),
  );
  const previousActEnvironment = (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT;
  globals.forEach((key) =>
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: dom.window[key],
    }),
  );
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  /** 各ジャンプ先を含む本文ページを、指定した通し番号から作る。 */
  const messages = (start: number) =>
    Array.from({ length: 60 }, (_, index) => ({
      role: "user" as const,
      text: `message ${start + index}`,
      historyIndex: start + index,
    }));
  const tail = messages(140);
  const pendingPages = new Map<number, (page: ConversationPage) => void>();
  const api: ConversationMessageColumnApi = {
    /** 指定開始番号ごとにページ応答を保留し、任意の順に完了できるようにする。 */
    getConversationPage: async (_id, request) =>
      new Promise((resolve) => {
        const startIndex = request?.startIndex;
        assert.ok(startIndex !== undefined);
        pendingPages.set(startIndex, resolve);
      }),
  };
  let latest: ReturnType<typeof useConversationMessageColumn> = null;
  let controls: ConversationColumnControls | undefined;
  /** 表示本文・読み込み状態・ジャンプ要求を持つ最新の列を取得する。 */
  const getLatest = () => {
    assert.ok(latest);
    return latest;
  };
  /** 公開されている履歴ジャンプ操作を取得する。 */
  const getControls = () => {
    assert.ok(controls);
    return controls;
  };
  /** 履歴末尾から開始し、ナビゲーターがページ取得できる実フックを作る。 */
  function Probe() {
    latest = useConversationMessageColumn({
      session: {
        id: "main",
        incarnationId: "main",
        messages: tail,
        messageCount: 200,
      },
      baseProps: createBaseProps("main"),
      enabled: true,
      api,
      liveRun: null,
      /** ジャンプを開始するための最新の列操作を保存する。 */
      onColumnControls: (next) => {
        controls = next;
      },
    });
    return React.createElement("div", { ref: latest?.messageListRef });
  }
  /** 指定開始番号の保留要求だけを正本ページで完了させる。 */
  const completePage = (startIndex: number) => {
    const resolve = pendingPages.get(startIndex);
    assert.ok(resolve);
    pendingPages.delete(startIndex);
    resolve({
      sessionId: "main",
      incarnationId: "main",
      startIndex,
      totalCount: 200,
      messages: messages(startIndex),
    });
  };
  /** 現在のページ範囲とジャンプ先が同じ選択に対応するか照合する。 */
  const assertTarget = (messageIndex: number, startIndex: number) => {
    const column = getLatest();
    assert.equal(column.messages[0]?.historyIndex, startIndex);
    assert.equal(
      column.messageJumpRequest?.key,
      `session-main-${messageIndex}`,
    );
    assert.ok(column.messageKeys?.includes(`session-main-${messageIndex}`));
  };
  let root: Root | null = null;
  try {
    await act(async () => {
      root = createRoot(dom.window.document.getElementById("root")!);
      root.render(React.createElement(Probe));
    });
    await act(async () => {
      void getControls().onJumpToMessage("session-main-100");
    });
    assert.equal(getLatest().conversationPaging?.loading, true);
    await act(async () => getControls().onJumpToMessage("session-main-150"));
    assertTarget(150, 140);
    await act(async () => completePage(70));
    assertTarget(150, 140);
    assert.equal(getLatest().conversationPaging?.loading, false);

    await act(async () => {
      void getControls().onJumpToMessage("session-main-100");
    });
    await act(async () => {
      void getControls().onJumpToMessage("session-main-110");
    });
    await act(async () => completePage(80));
    assertTarget(110, 80);
    await act(async () => completePage(70));
    assertTarget(110, 80);
    assert.equal(getLatest().conversationPaging?.loading, false);
  } finally {
    await act(async () => root?.unmount());
    dom.window.close();
    globals.forEach((key, index) => {
      const descriptor = previous[index];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  }
});

/** 最後に選んだ読込済み検索結果を表示し、先行する未読込ページの応答で上書きしない。 */
test("conversation Find は連続選択の最後の読込済み本文を保持する", async () => {
  const dom = new JSDOM(
    "<!doctype html><html><body><div id='root'></div></body></html>",
  );
  Object.defineProperty(dom.window, "requestAnimationFrame", {
    configurable: true,
    /** 検索先のページ切替に伴うフレーム処理を進められるようにする。 */ value: (
      callback: FrameRequestCallback,
    ) => dom.window.setTimeout(callback, 0),
  });
  Object.defineProperty(dom.window, "cancelAnimationFrame", {
    configurable: true,
    /** 検索選択で不要になったフレームをキャンセルできるようにする。 */ value: (
      id: number,
    ) => dom.window.clearTimeout(id),
  });
  const globals = [
    "window",
    "document",
    "HTMLElement",
    "Node",
    "navigator",
  ] as const;
  const previous = globals.map((key) =>
    Object.getOwnPropertyDescriptor(globalThis, key),
  );
  const previousActEnvironment = (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT;
  globals.forEach((key) =>
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: dom.window[key],
    }),
  );
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  /** 履歴番号から読込済み・未読込の検索対象を識別できる本文を作る。 */
  const messages = (start: number) =>
    Array.from({ length: 60 }, (_, index) => ({
      role: "user" as const,
      text: `message ${start + index}`,
      historyIndex: start + index,
    }));
  const tail = messages(140);
  let resolvePage: ((page: ConversationPage) => void) | undefined;
  const api: ConversationMessageColumnApi = {
    /** 最初の未読込検索結果のページ要求を照合し、応答を保留する。 */
    getConversationPage: async (_id, request) => {
      assert.equal(request?.startIndex, 70);
      return new Promise((resolve) => {
        resolvePage = resolve;
      });
    },
  };
  let latest: ReturnType<typeof useConversationMessageColumn> = null;
  /** 選択後の履歴ページと読み込み状態を取得する。 */
  const getLatest = () => {
    assert.ok(latest);
    return latest;
  };
  /** 末尾だけを最初に読み込んだ会話列で検索時のページ切替を観測する。 */
  function Probe() {
    latest = useConversationMessageColumn({
      session: {
        id: "main",
        incarnationId: "main",
        messages: tail,
        messageCount: 200,
      },
      baseProps: createBaseProps("main"),
      enabled: true,
      api,
      liveRun: null,
    });
    return React.createElement("div", { ref: latest?.messageListRef });
  }
  let root: Root | null = null;
  try {
    await act(async () => {
      root = createRoot(dom.window.document.getElementById("root")!);
      root.render(React.createElement(Probe));
    });
    await act(async () => {
      void getLatest().onLoadMessagePage?.(100);
    });
    assert.equal(getLatest().conversationPaging?.loading, true);
    await act(async () => getLatest().onLoadMessagePage?.(150));
    assert.equal(getLatest().conversationPaging?.loading, false);
    assert.ok(resolvePage);
    await act(async () =>
      resolvePage!({
        sessionId: "main",
        incarnationId: "main",
        startIndex: 70,
        totalCount: 200,
        messages: messages(70),
      }),
    );
    assert.equal(getLatest().messages[0]?.historyIndex, 140);
    assert.ok(getLatest().messageKeys?.includes("session-main-150"));
    assert.equal(getLatest().conversationPaging?.loading, false);
  } finally {
    await act(async () => root?.unmount());
    dom.window.close();
    globals.forEach((key, index) => {
      const descriptor = previous[index];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  }
});

/** 同一ウィンドウ内でもライブ本文と承認の宛先を会話の ID ごとに分ける。 */
test("conversation columns はlive eventとapprovalをsession IDごとに分離する", async () => {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousHTMLElement = globalThis.HTMLElement;
  const previousNode = globalThis.Node;
  const previousNavigator = globalThis.navigator;
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="root"></div></body></html>',
  );
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: dom.window,
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: dom.window.document,
  });
  Object.defineProperty(globalThis, "HTMLElement", {
    configurable: true,
    value: dom.window.HTMLElement,
  });
  Object.defineProperty(globalThis, "Node", {
    configurable: true,
    value: dom.window.Node,
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: dom.window.navigator,
  });
  const listeners = new Set<(id: string, state: any) => void>();
  const resolved: string[] = [];
  const api: ConversationMessageColumnApi = {
    /** 両列のライブ購読を集め、アンマウント時は個別に解除する。 */
    subscribeLiveSessionRun: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** 初期スナップショットは空にして、通知経由の値だけを検査する。 */
    getLiveSessionRun: async () => null,
    /** 承認が送られた対象セッションの順序を記録する。 */
    resolveLiveApproval: async (sessionId) => {
      resolved.push(sessionId);
    },
  };
  let root: Root | null = null;
  try {
    await act(async () => {
      root = createRoot(
        dom.window.document.getElementById("root") as HTMLElement,
      );
      root.render(
        React.createElement(function Probe() {
          const main = useConversationMessageColumn({
            session: { id: "main" },
            baseProps: createBaseProps("main"),
            enabled: true,
            api,
          });
          const auxiliary = useConversationMessageColumn({
            session: { id: "aux" },
            baseProps: createBaseProps("aux"),
            enabled: true,
            api,
          });
          const mainRequest = { requestId: "request-main" } as NonNullable<
            SessionMessageColumnProps["liveApprovalRequest"]
          >;
          const auxiliaryRequest = { requestId: "request-aux" } as NonNullable<
            SessionMessageColumnProps["liveApprovalRequest"]
          >;
          return React.createElement(
            React.Fragment,
            null,
            React.createElement("div", {
              "data-main-live": main?.liveRunAssistantText,
              "data-main-approval": main?.liveApprovalRequest?.requestId,
            }),
            React.createElement("div", {
              "data-aux-live": auxiliary?.liveRunAssistantText,
              "data-aux-approval": auxiliary?.liveApprovalRequest?.requestId,
            }),
            React.createElement("button", {
              id: "approve-main",
              /** Main 列から Main の要求だけを承認する。 */ onClick: () =>
                main?.onResolveLiveApproval(mainRequest, "approve"),
            }),
            React.createElement("button", {
              id: "approve-aux",
              /** Auxiliary 列から Auxiliary の要求だけを承認する。 */ onClick:
                () =>
                  auxiliary?.onResolveLiveApproval(auxiliaryRequest, "approve"),
            }),
          );
        }),
      );
    });
    await act(async () => {
      /** 各セッションに固有の本文と承認 ID を持つライブ通知を発行する。 */
      const emit = (
        sessionId: string,
        assistantText: string,
        requestId: string,
      ) =>
        listeners.forEach((listener) =>
          listener(sessionId, {
            sessionId,
            threadId: "thread",
            assistantText,
            steps: [],
            backgroundTasks: [],
            usage: null,
            errorMessage: "",
            elicitationRequest: null,
            approvalRequest: { requestId },
          }),
        );
      emit("main", "main live", "request-main");
      emit("aux", "aux live", "request-aux");
    });
    assert.equal(
      dom.window.document
        .querySelector("[data-main-live]")
        ?.getAttribute("data-main-live"),
      "main live",
    );
    assert.equal(
      dom.window.document
        .querySelector("[data-aux-live]")
        ?.getAttribute("data-aux-live"),
      "aux live",
    );
    assert.equal(
      dom.window.document
        .querySelector("[data-aux-approval]")
        ?.getAttribute("data-aux-approval"),
      "request-aux",
    );
    await act(async () =>
      dom.window.document.getElementById("approve-main")?.click(),
    );
    await act(async () =>
      dom.window.document.getElementById("approve-aux")?.click(),
    );
    assert.deepEqual(resolved, ["main", "aux"]);
  } finally {
    await act(async () => root?.unmount());
    dom.window.close();
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: previousWindow,
    });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: previousDocument,
    });
    Object.defineProperty(globalThis, "HTMLElement", {
      configurable: true,
      value: previousHTMLElement,
    });
    Object.defineProperty(globalThis, "Node", {
      configurable: true,
      value: previousNode,
    });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: previousNavigator,
    });
  }
});

/**
 * 実サービスの変更通知が単件照会の応答に先行しても、予約済み送信が正本の応答へ合流する。
 * 単件照会自体が変更通知を起こすため、そのたびに照会結果を破棄すると待機表示が消えない。
 */
test("completed receipt reads converge even when queue notifications arrive before replies", async () => {
  const dom = new JSDOM("<div id='root'></div>", { pretendToBeVisual: true });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  const session = {
    ...buildNewSession({
      taskTitle: "Queue",
      workspaceLabel: "workspace",
      workspacePath: "C:/workspace",
      branch: "main",
      characterId: "character",
      character: "Character",
      characterIconPath: "",
      characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
      approvalMode: "on-request",
    }),
    incarnationId: "inc",
  };
  const requestId = "13d5a026-53b0-4d79-94bc-a63b7733ab10";
  const terminal: SessionTurnQueueReceipt = {
    sessionId: session.id,
    incarnationId: session.incarnationId,
    id: "receipt",
    requestId,
    sequence: 1,
    queuePosition: 1,
    state: "completed",
    turnId: "turn",
    userMessageSeq: 0,
    reason: null,
    releasedAt: null,
    createdAt: "now",
    updatedAt: "now",
    captured: {
      request: {
        clientRequestId: requestId,
        userMessage: "prompt",
        executionOptions: captureSessionExecutionOptions(session),
      },
      attachments: [],
      provider: session.provider,
      workspacePath: session.workspacePath,
    },
  };
  const submissions = new SessionTurnSubmissions();
  submissions.start({
    sessionId: session.id,
    incarnationId: session.incarnationId,
    requestId,
    userMessage: "prompt",
    historyMessageCount: 0,
    queuedBehindRun: false,
    error: "",
  });
  submissions.accept({
    ...terminal,
    state: "queued",
    turnId: null,
    userMessageSeq: null,
  });
  /** 読み取りだけで完了する検査で、予期しないキュー操作を失敗させる。 */
  const unexpected = async (): Promise<never> => {
    throw new Error("Unexpected queue operation");
  };
  const store: SessionTurnQueueStore = {
    /** 要求 ID から完了済みの受付を返す。 */
    getReceipt: async () => terminal,
    /** 受付 ID からも同じ完了結果を返す。 */ getReceiptById: async () =>
      terminal,
    /** 完了受付をアクティブ一覧には載せない。 */ listActive: async () => [],
    /** 新規に実行可能な予約は存在しないことを返す。 */ claimNext: async () =>
      null,
    admit: unexpected,
    listReceipts: unexpected,
    listPendingOwners: unexpected,
    markStarted: unexpected,
    settle: unexpected,
    cancelQueued: unexpected,
    recoverInterrupted: unexpected,
    claimForInput: unexpected,
    restoreQueuedInput: unexpected,
    reorderQueued: unexpected,
    updateQueued: unexpected,
  };
  let listener: ((id: string) => void) | undefined;
  const notifications: Array<() => void> = [];
  const replies: Array<() => void> = [];
  const service = new SessionTurnQueueService({
    store,
    /** 待機表示を実行中判定ではなく受付との合流で検査する。 */ isRunInFlight:
      () => false,
    dispatch: unexpected,
    /** サービス通知を捕捉し、照会の返答とは別の順序で配信する。 */
    onChanged: (owner) => {
      notifications.push(() => listener?.(owner.sessionId));
    },
  });
  const facade = new MainSessionTurnQueueFacade({
    /** 対象のストレージが稼働中である前提を作る。 */
    assertActive() {},
    /** このファサードでは受理停止を発生させない。 */ assertAccepting() {},
    /** 完了済み受付が属するセッションを返す。 */ getSession: async () =>
      session,
    getAppSettings: unexpected,
    validateWorkspace: unexpected,
    validateProvider: unexpected,
    preview: unexpected,
    store,
    service,
  });
  const api: ConversationMessageColumnApi = {
    /** 一覧取得を Main の実ファサードへ委譲する。 */
    listSessionTurnQueue: (id) => facade.listSessionTurnQueue(id),
    /** ファサードの受付照会結果を取得後、Renderer への返信だけを保留する。 */
    getSessionTurnQueueReceipt: async (id, request) => {
      const result = await facade.getSessionTurnQueueReceipt(id, request);
      return new Promise((resolve) => {
        replies.push(() => resolve(result));
      });
    },
    /** 会話列が受け取る予約変更通知の購読口を保持する。 */
    onSessionTurnQueueChanged: (next) => {
      listener = next;
      return () => {
        listener = undefined;
      };
    },
  };
  let latest: SessionMessageColumnProps | null = null;
  /** 保存済みの応答と、ローカルで受付待ちの要求を同じ列へ供給する。 */
  function View() {
    latest = useConversationMessageColumn({
      session: {
        ...session,
        messages: [
          { role: "user", text: "prompt" },
          { role: "assistant", text: "answer" },
        ],
      },
      baseProps: {
        ...createBaseProps(session.id),
        turnSubmissions: submissions,
      },
      enabled: true,
      api,
      liveRun: null,
    });
    return null;
  }
  /** 通知順によって変化する待機と本文の投影を取得する。 */
  const column = () => {
    assert.ok(latest);
    return latest;
  };
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await act(async () => {
      root.render(<View />);
    });
    assert.equal(column().responsePending, true);
    assert.equal(replies.length, 1);
    // 無制限にループさせず、IPC のイベントと応答が独立して配信される状況を再現する。
    for (
      let batch = 0;
      batch < 4 && (replies.length || notifications.length);
      batch += 1
    ) {
      const pendingReplies = replies.splice(0);
      await act(async () => {
        notifications.splice(0).forEach((notify) => notify());
      });
      await act(async () => {
        pendingReplies.forEach((reply) => reply());
      });
    }
    assert.equal(column().responsePending, false);
    assert.deepEqual(
      column().messages.map((message) => message.text),
      ["prompt", "answer"],
    );
    assert.equal(submissions.getSnapshot().length, 0);
    assert.equal(replies.length, 0);
    assert.equal(notifications.length, 0);
  } finally {
    await act(async () => root.unmount());
    await service.close();
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

/** 送信の受付から正本まで応答行を維持し、後続予約は独立した行と取消操作を持つ。 */
test("conversation column shows accepted sends and preserves the canonical response handoff", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    pretendToBeVisual: true,
  });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    navigator: dom.window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  dom.window.requestAnimationFrame = () => 1;
  dom.window.cancelAnimationFrame = () => {};
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    offsetHeight: {
      /** 受付から保存まで応答行の計測高を固定する。 */ get: () => 720,
    },
    offsetWidth: { /** 予約行と本文の配置幅を一定にする。 */ get: () => 800 },
    clientHeight: {
      /** Source・Preview 両方の表示高を揃える。 */ get: () => 720,
    },
  });
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    for (const kind of ["session", "auxiliary"] as const) {
      const store = new SessionTurnSubmissions();
      let active: SessionTurnQueueReceipt[] = [];
      let resolved: SessionTurnQueueReceipt | null = null;
      let holdQueue = true;
      let changed: ((id: string) => void) | undefined;
      const canceled: string[] = [];
      const api: ConversationMessageColumnApi = {
        /** 予約一覧の照会を保留させ、ローカルでの受付から先に表示できるか検査する。 */
        listSessionTurnQueue: () =>
          holdQueue ? new Promise(() => {}) : Promise.resolve(active),
        /** 終端受付または現在アクティブな受付を要求 ID で返す。 */
        getSessionTurnQueueReceipt: async (_id, requestId) =>
          resolved?.requestId === requestId
            ? resolved
            : (active.find((item) => item.requestId === requestId) ?? null),
        /** 開始から取消までの変更を列へ通知できるようにする。 */
        onSessionTurnQueueChanged: (listener) => {
          changed = listener;
          return () => {
            changed = undefined;
          };
        },
        /** 指定された予約だけを打ち切り、終端受付に変更する。 */
        cancelQueuedSessionTurn: async (_id, receiptId) => {
          canceled.push(receiptId);
          resolved = {
            ...active.find((item) => item.id === receiptId)!,
            state: "canceled",
          };
          active = active.filter((item) => item.id !== receiptId);
          return resolved;
        },
      };
      let latest: SessionMessageColumnProps | null = null;
      let saved: SessionMessageColumnProps["messages"] = [];
      let live: LiveSessionRunState | null = null;
      /** Main のプレビュー表示と Auxiliary のソース表示へ同じ送信状態を渡す。 */
      function View() {
        latest = useConversationMessageColumn({
          session: {
            id: kind,
            incarnationId: "inc",
            messages: saved,
            runState: live?.runState ?? "idle",
          },
          baseProps: {
            ...createBaseProps(kind),
            turnSubmissions: store,
            messageViewMode: kind === "session" ? "preview" : "source",
          },
          enabled: true,
          api,
          liveRun: live,
          messageSourceKind: kind,
        });
        return latest ? <SessionMessageColumn {...latest} /> : null;
      }
      /** 待機・実行中フラグと本文順の最新値を取り出す。 */
      const column = () => {
        assert.ok(latest);
        return latest;
      };
      /** 同じ DOM 上に状態の変化を反映する。 */
      const render = () =>
        act(async () => {
          root.render(<View key={kind} />);
        });
      /** 最初の入力が正本合流で重複していないか、表示行数で数える。 */
      const promptCount = () =>
        [...dom.window.document.querySelectorAll(".message-row.user")].filter(
          (row) => row.textContent?.includes("captured prompt"),
        ).length;
      /** 待機だけの応答行の数を調べる。 */
      const pendingCount = () =>
        dom.window.document.querySelectorAll(".pending-row").length;
      /** まだ受付を確認していない送信をローカルストアに開始する。 */
      const start = () =>
        store.start({
          sessionId: kind,
          incarnationId: "inc",
          requestId: "request",
          userMessage: "captured prompt",
          historyMessageCount: 0,
          queuedBehindRun: false,
          error: "",
        });
      const receipt: SessionTurnQueueReceipt = {
        sessionId: kind,
        incarnationId: "inc",
        id: "receipt",
        requestId: "request",
        sequence: 1,
        queuePosition: 1,
        state: "queued",
        captured: {
          request: {
            clientRequestId: "request",
            userMessage: "captured prompt",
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
      await render();
      await act(async () => {
        start();
      });
      assert.equal(promptCount(), 0);
      assert.equal(pendingCount(), 0);
      assert.equal(column().isRunning, false);
      assert.equal(column().responsePending, false);
      assert.equal(dom.window.document.querySelector("[role=alert]"), null);
      await act(async () => {
        store.fail("request", "Turn acceptance timed out. Check Receipt.");
      });
      assert.equal(promptCount(), 1);
      assert.match(
        dom.window.document.querySelector("[role=alert]")!.textContent!,
        /timed out/,
      );
      assert.equal(
        dom.window.document.querySelector(".pending-row [role=status]"),
        null,
      );
      await act(async () => {
        store.accept(receipt);
      });
      assert.equal(promptCount(), 1);
      assert.equal(pendingCount(), 1);
      const responseRow = dom.window.document.querySelector(".pending-row");
      assert.ok(responseRow?.closest(".session-message-virtual-row"));
      assert.equal(dom.window.document.querySelector("[role=alert]"), null);
      holdQueue = false;
      active = [{ ...receipt, state: "starting" }];
      resolved = active[0];
      await act(async () => {
        changed?.(kind);
      });
      assert.equal(promptCount(), 1);
      assert.equal(pendingCount(), 1);
      active = [
        { ...receipt, state: "running", turnId: "turn", userMessageSeq: 0 },
      ];
      resolved = active[0];
      live = {
        sessionId: kind,
        threadId: "thread",
        sessionTurnId: "turn",
        turnId: "native-turn",
        runState: "running",
        assistantText: "",
        steps: [],
        backgroundTasks: [],
        usage: null,
        errorMessage: "",
        approvalRequest: null,
        elicitationRequest: null,
      };
      await act(async () => {
        changed?.(kind);
        root.render(<View key={kind} />);
      });
      assert.equal(promptCount(), 1);
      assert.equal(pendingCount(), 1);
      assert.equal(column().isRunning, true);
      saved = [
        { role: "user", text: "captured prompt" },
        { role: "user", text: "additional input in this turn" },
      ];
      live = { ...live, assistantText: "streamed answer" };
      await render();
      assert.equal(promptCount(), 1);
      assert.equal(
        pendingCount(),
        0,
        "the same response surface now owns streaming content",
      );
      assert.equal(
        dom.window.document.querySelector(".message-row.assistant"),
        responseRow,
      );
      assert.equal(
        dom.window.document.querySelectorAll(".pending-response-content")
          .length,
        1,
      );
      assert.equal(
        dom.window.document.body.textContent?.includes("streamed answer"),
        false,
      );
      await act(async () => context.mock.timers.tick(50));
      live = { ...live, assistantText: "streamed answer changed" };
      await render();
      await act(async () => context.mock.timers.tick(49));
      assert.equal(
        dom.window.document.body.textContent?.includes("streamed answer"),
        false,
      );
      await act(async () => context.mock.timers.tick(1));
      assert.match(
        dom.window.document.body.textContent!,
        /streamed answer changed/,
      );
      live = { ...live, assistantText: "streamed answer" };
      await render();
      assert.match(
        dom.window.document.body.textContent!,
        /streamed answer changed/,
      );
      resolved = { ...active[0], state: "completed" };
      active = [];
      live = null;
      await act(async () => {
        changed?.(kind);
        root.render(<View key={kind} />);
      });
      assert.equal(promptCount(), 1);
      assert.equal(
        pendingCount(),
        0,
        "the streamed response keeps its surface while canonical saving catches up",
      );
      assert.equal(
        dom.window.document.querySelectorAll(".pending-response-content")
          .length,
        1,
      );
      assert.match(dom.window.document.body.textContent!, /streamed answer/);
      assert.equal(
        dom.window.document.body.textContent?.includes(
          "streamed answer changed",
        ),
        false,
        "terminal flushes the latest replacement without waiting for the next interval",
      );
      assert.equal(
        dom.window.document.querySelector(".message-row.assistant"),
        responseRow,
      );
      const nextReceipt = {
        ...receipt,
        id: "next-receipt",
        requestId: "next-request",
        sequence: 2,
        queuePosition: 2,
        captured: {
          ...receipt.captured,
          request: {
            ...receipt.captured.request,
            clientRequestId: "next-request",
            userMessage: "next reserved prompt",
          },
        },
      };
      active = [nextReceipt];
      await act(async () => {
        store.start({
          sessionId: kind,
          incarnationId: "inc",
          requestId: "next-request",
          userMessage: "next reserved prompt",
          historyMessageCount: 2,
          queuedBehindRun: true,
          error: "",
        });
        store.accept(nextReceipt);
        changed?.(kind);
      });
      assert.deepEqual(
        column().messages.map((message) => message.text),
        [
          "captured prompt",
          "additional input in this turn",
          "streamed answer",
          "next reserved prompt",
        ],
      );
      const textWhileSaving = dom.window.document.body.textContent!;
      assert.ok(
        textWhileSaving.indexOf("streamed answer") <
          textWhileSaving.indexOf("next reserved prompt"),
        "the next reserved prompt stays after the prior response",
      );
      /** 昇格後も同じ DOM か確認するため、次の予約入力行を探す。 */
      const nextPrompt = () =>
        [...dom.window.document.querySelectorAll(".message-row.user")].find(
          (row) => row.textContent?.includes("next reserved prompt"),
        );
      const queuedPromptRow = nextPrompt();
      assert.ok(queuedPromptRow);
      assert.equal(pendingCount(), 0);
      assert.equal(
        dom.window.document.querySelectorAll(".pending-response-content")
          .length,
        1,
      );
      saved = [...saved, { role: "assistant", text: "final answer" }];
      await render();
      assert.equal(
        dom.window.document.querySelector(".message-row.assistant"),
        responseRow,
        "canonical saving updates the same virtualized response row",
      );
      assert.ok(
        nextPrompt() === queuedPromptRow,
        "promotion to the queue head keeps the same input DOM",
      );
      assert.equal(promptCount(), 1);
      assert.equal(
        pendingCount(),
        1,
        "the next turn gets its own response surface only after the prior canonical response arrives",
      );
      assert.equal(column().isRunning, false);
      assert.deepEqual(
        column().messages.map((message) => message.text),
        [
          "captured prompt",
          "additional input in this turn",
          "final answer",
          "next reserved prompt",
        ],
      );
      assert.deepEqual(
        store.getSnapshot().map((submission) => submission.requestId),
        ["next-request"],
      );
      resolved = { ...nextReceipt, state: "canceled" };
      active = [];
      await act(async () => {
        store.accept(resolved!);
        changed?.(kind);
      });
      assert.equal(pendingCount(), 0);
      assert.equal(
        nextPrompt(),
        undefined,
        "a confirmed pre-start cancellation removes only that reservation",
      );
      assert.equal(store.getSnapshot().length, 0);

      // この列が有効な受付記録を一度も観測しないうちに、Turn が終端状態に達する場合がある。
      holdQueue = true;
      await render();
      const fastReceipt = {
        ...receipt,
        id: "fast-receipt",
        requestId: "fast-request",
        sequence: 3,
      };
      await act(async () => {
        store.start({
          sessionId: kind,
          incarnationId: "inc",
          requestId: "fast-request",
          userMessage: "captured prompt",
          historyMessageCount: 3,
          queuedBehindRun: false,
          error: "",
        });
        store.accept({ ...fastReceipt, state: "starting" });
      });
      const fastResponseRow = dom.window.document.querySelector(".pending-row");
      assert.ok(fastResponseRow);
      saved = [
        ...saved,
        { role: "user", text: "captured prompt" },
        { role: "assistant", text: "fast answer" },
      ];
      await render();
      assert.equal(
        promptCount(),
        2,
        "canonical user must not insert a second prompt before its receipt sequence arrives",
      );
      assert.equal(pendingCount(), 1);
      resolved = {
        ...fastReceipt,
        state: "completed",
        turnId: "fast",
        userMessageSeq: 3,
      };
      holdQueue = false;
      await act(async () => {
        changed?.(kind);
      });
      assert.equal(promptCount(), 2);
      assert.equal(pendingCount(), 0);
      assert.match(dom.window.document.body.textContent!, /fast answer/);
      assert.equal(
        [...dom.window.document.querySelectorAll(".message-row.assistant")].at(
          -1,
        ),
        fastResponseRow,
        "canonical-first completion preserves the initial response row",
      );
      assert.equal(store.getSnapshot().length, 0);

      const interrupted = {
        ...receipt,
        id: "interrupted",
        requestId: "interrupted-request",
        sequence: 4,
        queuePosition: 4,
        state: "interrupted" as const,
        reason: "Interrupted by restart.",
        captured: {
          ...receipt.captured,
          request: {
            ...receipt.captured.request,
            clientRequestId: "interrupted-request",
            userMessage: "first interrupted prompt",
          },
        },
      };
      const held = {
        ...nextReceipt,
        id: "held",
        requestId: "held-request",
        sequence: 5,
        queuePosition: 5,
        captured: {
          ...nextReceipt.captured,
          request: {
            ...nextReceipt.captured.request,
            clientRequestId: "held-request",
            userMessage: "second held prompt",
          },
        },
      };
      saved = [];
      active = [held, interrupted];
      resolved = null;
      await act(async () => {
        changed?.(kind);
        root.render(<View key={kind} />);
      });
      /** 中断された入力と待機中の入力を画面に並んだ順で取得する。 */
      const queueOrder = () =>
        [...dom.window.document.querySelectorAll(".message-row.user")].map(
          (row) =>
            row.querySelector(".message-card-content")?.firstElementChild
              ?.textContent,
        );
      assert.deepEqual(
        column().messages.map((message) => message.text),
        ["first interrupted prompt", "", "second held prompt"],
      );
      assert.deepEqual(queueOrder(), [
        "first interrupted prompt",
        "second held prompt",
      ]);
      assert.equal(pendingCount(), 1);
      assert.equal(column().responsePending, true);
      assert.equal(
        dom.window.document.querySelectorAll(".session-run-failure").length,
        1,
      );
      assert.match(
        dom.window.document.querySelector(
          ".message-row.assistant .session-run-failure",
        )!.textContent!,
        /FailedInterrupted by restart/,
      );
      assert.doesNotMatch(
        dom.window.document.body.textContent!,
        /Release Later Turns|Later turns are held/,
      );
      const local = {
        sessionId: kind,
        incarnationId: "inc",
        requestId: "local-held-request",
        userMessage: "third held prompt",
        historyMessageCount: 0,
        queuedBehindRun: false,
        error: "",
      };
      await act(async () => {
        store.start(local);
      });
      assert.deepEqual(queueOrder(), [
        "first interrupted prompt",
        "second held prompt",
      ]);
      assert.equal(pendingCount(), 1);
      const third = {
        ...held,
        id: "third",
        requestId: local.requestId,
        sequence: 6,
        queuePosition: 6,
        captured: {
          ...held.captured,
          request: {
            ...held.captured.request,
            clientRequestId: local.requestId,
            userMessage: local.userMessage,
          },
        },
      };
      active = [interrupted, held, third];
      await act(async () => {
        store.accept(third);
        changed?.(kind);
      });
      assert.deepEqual(queueOrder(), [
        "first interrupted prompt",
        "second held prompt",
        "third held prompt",
      ]);
      const cancel = dom.window.document.querySelector<HTMLButtonElement>(
        "[aria-label='Cancel queued turn 1']",
      );
      assert.ok(cancel);
      await act(async () => {
        cancel.click();
      });
      assert.deepEqual(canceled, ["held"]);
      assert.deepEqual(queueOrder(), [
        "first interrupted prompt",
        "third held prompt",
      ]);
      assert.deepEqual(
        column().messages.map((message) => message.text),
        ["first interrupted prompt", "", "third held prompt"],
      );
      assert.equal(
        dom.window.document.querySelectorAll(".session-run-failure").length,
        1,
      );
      assert.equal(pendingCount(), 1);
      assert.equal(column().isRunning, false);
      await act(async () => {
        store.start({
          sessionId: "different",
          incarnationId: "inc",
          requestId: "other",
          userMessage: "wrong owner",
          historyMessageCount: 0,
          queuedBehindRun: false,
          error: "",
        });
        store.start({
          sessionId: kind,
          incarnationId: "old",
          requestId: "old",
          userMessage: "old incarnation",
          historyMessageCount: 0,
          queuedBehindRun: false,
          error: "",
        });
        store.fail(
          "other",
          "Other conversation's acceptance is unknown.",
          true,
        );
        store.fail("old", "Old incarnation's acceptance is unknown.", true);
      });
      assert.doesNotMatch(
        dom.window.document.body.textContent!,
        /wrong owner|old incarnation/,
      );
    }
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

/** 応答後の遅い再取得で新しい承認・質問を消さず、次の予約も変更しない。 */
test("conversation columns は応答後の遅い再取得から次の要求を守る", async () => {
  const previousActEnvironment = (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT;
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousHTMLElement = globalThis.HTMLElement;
  const previousNode = globalThis.Node;
  const previousNavigator = globalThis.navigator;
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="root"></div></body></html>',
  );
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: dom.window,
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: dom.window.document,
  });
  Object.defineProperty(globalThis, "HTMLElement", {
    configurable: true,
    value: dom.window.HTMLElement,
  });
  Object.defineProperty(globalThis, "Node", {
    configurable: true,
    value: dom.window.Node,
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: dom.window.navigator,
  });
  let root: Root | null = null;
  const listeners = new Set<
    (id: string, state: LiveSessionRunState | null) => void
  >();
  const fetchResolvers = new Map<
    string,
    (state: LiveSessionRunState | null) => void
  >();
  const fetchCounts = new Map<string, number>();
  const answers: Array<[string, string, LiveElicitationResponse]> = [];
  const nextQueued: SessionTurnQueueReceipt = {
    sessionId: "aux",
    incarnationId: "aux-incarnation",
    id: "next-queued",
    requestId: "queued-request",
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
      request: {
        clientRequestId: "queued-request",
        userMessage: "Reserved for the next Turn",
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
  const queueActions: string[] = [];
  /** 指定セッションに承認または質問のいずれかだけを含むライブ状態を作る。 */
  const createRun = (
    sessionId: string,
    requestKind: "approval" | "elicitation" | null,
    requestId = "",
  ): LiveSessionRunState => ({
    sessionId,
    threadId: `${sessionId}-thread`,
    assistantText: "",
    steps: [],
    backgroundTasks: [],
    usage: null,
    errorMessage: "",
    approvalRequest:
      requestKind === "approval"
        ? ({ requestId } as LiveSessionRunState["approvalRequest"])
        : null,
    elicitationRequest:
      requestKind === "elicitation"
        ? ({ requestId } as LiveSessionRunState["elicitationRequest"])
        : null,
  });
  const api: ConversationMessageColumnApi = {
    /** ライブ通知の受信先を登録し、購読解除を再現する。 */
    subscribeLiveSessionRun: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** 初回の取得は即時に返し、応答後の再取得をセッションごとに保留する。 */
    getLiveSessionRun: (sessionId) => {
      const count = (fetchCounts.get(sessionId) ?? 0) + 1;
      fetchCounts.set(sessionId, count);
      if (count === 1) return Promise.resolve(null);
      return new Promise((resolve) => {
        fetchResolvers.set(sessionId, resolve);
      });
    },
    /** 承認自体は直ちに完了させ、続く読み直しの遅延だけを検査する。 */
    resolveLiveApproval: async () => {},
    /** 質問の回答を会話 ID・要求 ID とともに記録する。 */
    resolveLiveElicitation: async (sessionId, requestId, response) => {
      answers.push([sessionId, requestId, response]);
    },
    /** 補助会話にだけ、次ターン用の予約を見せる。 */
    listSessionTurnQueue: async (id) => (id === "aux" ? [nextQueued] : []),
    /** 質問による予約変更がないため、予約変更通知は発行しない。 */
    onSessionTurnQueueChanged: () => () => {},
    /** 質問を予約の Steer と取り違えた場合に操作を記録する。 */
    sendQueuedSessionInput: async () => {
      queueActions.push("steer");
      return nextQueued;
    },
    /** 質問応答が次の予約を取り消した場合に記録する。 */
    cancelQueuedSessionTurn: async () => {
      queueActions.push("cancel");
      return nextQueued;
    },
    /** 質問の処理中に予約順を変更すれば直ちに失敗させる。 */
    reorderQueuedSessionTurns: async () => {
      queueActions.push("reorder");
      throw new Error("Unexpected queue reorder");
    },
  };
  let main: SessionMessageColumnProps | null = null;
  let auxiliary: SessionMessageColumnProps | null = null;
  /** 選択した会話の新しいライブ状態を全購読者に発行する。 */
  const emit = (sessionId: string, state: LiveSessionRunState | null) => {
    listeners.forEach((listener) => listener(sessionId, state));
  };
  try {
    await act(async () => {
      root = createRoot(
        dom.window.document.getElementById("root") as HTMLElement,
      );
      root.render(
        React.createElement(function Probe() {
          main = useConversationMessageColumn({
            session: { id: "main", runState: "running" },
            baseProps: createBaseProps("main"),
            enabled: true,
            api,
          });
          auxiliary = useConversationMessageColumn({
            session: {
              id: "aux",
              incarnationId: "aux-incarnation",
              runState: "running",
            },
            baseProps: createBaseProps("aux"),
            enabled: true,
            api,
          });
          return null;
        }),
      );
    });

    for (const scenario of [
      { sessionId: "main", kind: "approval" as const, stale: null },
      {
        sessionId: "aux",
        kind: "elicitation" as const,
        stale: createRun("aux", null),
      },
    ]) {
      /** シナリオごとに、現在の承認・質問を公開する対象列を取得する。 */
      const column = () => (scenario.sessionId === "main" ? main : auxiliary);
      const first = createRun(scenario.sessionId, scenario.kind, "r1");
      const second = createRun(scenario.sessionId, scenario.kind, "r2");
      const firstAnswer = {
        action: "accept",
        content: { answer: "First answer" },
      } as const;
      const secondAnswer = {
        action: "accept",
        content: { answer: "Second answer" },
      } as const;
      await act(async () => emit(scenario.sessionId, first));
      await act(async () => {
        scenario.kind === "approval"
          ? column()?.onResolveLiveApproval(first.approvalRequest!, "approve")
          : column()?.onResolveLiveElicitation(
              first.elicitationRequest!,
              firstAnswer,
            );
        await Promise.resolve();
      });
      assert.ok(fetchResolvers.has(scenario.sessionId));
      const resolveStale = fetchResolvers.get(scenario.sessionId)!;
      await act(async () => emit(scenario.sessionId, second));
      if (scenario.kind === "elicitation") {
        assert.equal(
          column()?.elicitationActionRequestId,
          null,
          "an ended question must not block the next",
        );
        await act(async () => {
          column()?.onResolveLiveElicitation(
            second.elicitationRequest!,
            secondAnswer,
          );
          await Promise.resolve();
        });
        assert.equal(column()?.elicitationActionRequestId, "r2");
      }
      await act(async () => {
        resolveStale(scenario.stale);
        await Promise.resolve();
      });
      const currentRequest =
        scenario.kind === "approval"
          ? column()?.liveApprovalRequest
          : column()?.liveElicitationRequest;
      assert.equal(
        currentRequest?.requestId,
        "r2",
        `${scenario.sessionId} must retain the later request`,
      );
      assert.equal(column()?.isRunning, true);

      if (scenario.kind === "approval") {
        await act(async () => {
          column()?.onResolveLiveApproval(second.approvalRequest!, "approve");
          await Promise.resolve();
        });
      } else {
        assert.equal(
          column()?.elicitationActionRequestId,
          "r2",
          "the old completion must not release the new answer",
        );
        assert.deepEqual(answers, [
          ["aux", "r1", firstAnswer],
          ["aux", "r2", secondAnswer],
        ]);
      }
      await act(async () => {
        fetchResolvers.get(scenario.sessionId)?.(
          createRun(scenario.sessionId, null),
        );
        await Promise.resolve();
      });
      assert.equal(column()?.liveApprovalRequest, null);
      assert.equal(column()?.liveElicitationRequest, null);
      assert.equal(column()?.isRunning, true);
      if (scenario.kind === "elicitation") {
        assert.deepEqual(column()?.queuedTurnIds, [nextQueued.id]);
        assert.deepEqual(queueActions, []);
      }
    }
  } finally {
    await act(async () => root?.unmount());
    dom.window.close();
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: previousWindow,
    });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: previousDocument,
    });
    Object.defineProperty(globalThis, "HTMLElement", {
      configurable: true,
      value: previousHTMLElement,
    });
    Object.defineProperty(globalThis, "Node", {
      configurable: true,
      value: previousNode,
    });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: previousNavigator,
    });
  }
});

/** Main と Auxiliary を往復したとき、会話別キャッシュのスクロール位置を復元する。 */
test("conversation column cache は切替後のscroll位置を保持する", async () => {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousHTMLElement = globalThis.HTMLElement;
  const previousNode = globalThis.Node;
  const previousNavigator = globalThis.navigator;
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="root"></div></body></html>',
  );
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: dom.window,
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: dom.window.document,
  });
  Object.defineProperty(globalThis, "HTMLElement", {
    configurable: true,
    value: dom.window.HTMLElement,
  });
  Object.defineProperty(globalThis, "Node", {
    configurable: true,
    value: dom.window.Node,
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: dom.window.navigator,
  });
  Object.defineProperty(dom.window, "requestAnimationFrame", {
    configurable: true,
    /** キャッシュ復元を行う描画フレームをタイマーで実行する。 */ value: (
      callback: FrameRequestCallback,
    ) => dom.window.setTimeout(callback, 0),
  });
  Object.defineProperty(dom.window, "cancelAnimationFrame", {
    configurable: true,
    /** 切替前の不要な復元フレームを取り消す。 */ value: (id: number) =>
      dom.window.clearTimeout(id),
  });
  let root: Root | null = null;
  const cache = new Map<string, ConversationColumnCache>();
  let latest: ReturnType<typeof useConversationMessageColumn> = null;
  /** 会話 ID ごとのスクロール先を、同じキャッシュにつないで表示する。 */
  function Probe({ id }: { id: string }) {
    latest = useConversationMessageColumn({
      session: { id },
      baseProps: createBaseProps(id),
      enabled: true,
      stateCache: cache,
    });
    return React.createElement("div", {
      ref: latest?.messageListRef,
      "data-id": id,
      onScroll: latest?.onMessageListScroll,
    });
  }
  try {
    await act(async () => {
      root = createRoot(
        dom.window.document.getElementById("root") as HTMLElement,
      );
      root.render(React.createElement(Probe, { id: "main" }));
    });
    const main =
      dom.window.document.querySelector<HTMLDivElement>("[data-id='main']");
    assert.ok(main);
    Object.defineProperties(main, {
      scrollHeight: { configurable: true, value: 100 },
      clientHeight: { configurable: true, value: 50 },
    });
    main.scrollTop = 37;
    await act(async () =>
      main.dispatchEvent(
        new dom.window.WheelEvent("wheel", { deltaY: -10, bubbles: true }),
      ),
    );
    await act(async () =>
      latest?.onMessageListScroll({
        currentTarget: main,
      } as UIEvent<HTMLDivElement>),
    );
    assert.equal(cache.get("main")?.scrollState?.scrollTop, 37);
    await act(async () =>
      root?.render(React.createElement(Probe, { id: "aux" })),
    );
    await act(async () =>
      root?.render(React.createElement(Probe, { id: "main" })),
    );
    const restored =
      dom.window.document.querySelector<HTMLDivElement>("[data-id='main']");
    assert.equal(restored?.scrollTop, 37);
  } finally {
    await act(async () => root?.unmount());
    dom.window.close();
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: previousWindow,
    });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: previousDocument,
    });
    Object.defineProperty(globalThis, "HTMLElement", {
      configurable: true,
      value: previousHTMLElement,
    });
    Object.defineProperty(globalThis, "Node", {
      configurable: true,
      value: previousNode,
    });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: previousNavigator,
    });
  }
});

/** 送信の受付確定までは閲覧を維持し、その間に上へ移動すれば末尾への復帰を無効にする。 */
test("conversation column controls はscroll状態と送信時追従操作を公開する", async () => {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousHTMLElement = globalThis.HTMLElement;
  const previousNode = globalThis.Node;
  const previousNavigator = globalThis.navigator;
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="root"></div></body></html>',
  );
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: dom.window,
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: dom.window.document,
  });
  Object.defineProperty(globalThis, "HTMLElement", {
    configurable: true,
    value: dom.window.HTMLElement,
  });
  Object.defineProperty(globalThis, "Node", {
    configurable: true,
    value: dom.window.Node,
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: dom.window.navigator,
  });
  Object.defineProperty(dom.window, "requestAnimationFrame", {
    configurable: true,
    /** スクロール処理が指定する描画フレームを非同期で実行する。 */ value: (
      callback: FrameRequestCallback,
    ) => dom.window.setTimeout(callback, 0),
  });
  Object.defineProperty(dom.window, "cancelAnimationFrame", {
    configurable: true,
    /** 不要になった末尾復帰のフレームを取り消せるようにする。 */ value: (
      id: number,
    ) => dom.window.clearTimeout(id),
  });
  let root: Root | null = null;
  let latest: ReturnType<typeof useConversationMessageColumn> = null;
  let controls = {
    isMessageListFollowing: false,
    /** フックの公開操作が届くまで、何も実行しない送信操作を置く。 */
    captureMessageListSend: (_scrollToLatestOnSend: boolean) => () => {},
  };
  try {
    await act(async () => {
      root = createRoot(
        dom.window.document.getElementById("root") as HTMLElement,
      );
      root.render(
        React.createElement(function Probe() {
          latest = useConversationMessageColumn({
            session: { id: "main" },
            baseProps: createBaseProps("main"),
            enabled: true,
            /** 追従状態と受付時に使う公開操作を保持する。 */
            onColumnControls: (next) => {
              controls = next;
            },
          });
          return React.createElement("div", {
            ref: latest?.messageListRef,
            "data-id": "main",
            onScroll: latest?.onMessageListScroll,
          });
        }),
      );
    });
    assert.ok(controls);
    const element =
      dom.window.document.querySelector<HTMLDivElement>("[data-id='main']");
    assert.ok(element);
    Object.defineProperties(element, {
      scrollHeight: { configurable: true, value: 100 },
      clientHeight: { configurable: true, value: 40 },
    });
    element.scrollTop = 10;
    await act(async () =>
      latest?.onMessageListScroll({
        currentTarget: element,
      } as UIEvent<HTMLDivElement>),
    );
    assert.equal(
      controls.isMessageListFollowing,
      true,
      "geometry alone does not express reading intent",
    );
    await act(async () =>
      element.dispatchEvent(
        new dom.window.WheelEvent("wheel", { deltaY: -10, bubbles: true }),
      ),
    );
    assert.equal(controls?.isMessageListFollowing, false);

    await act(async () => controls.captureMessageListSend(false)());
    assert.equal(controls?.isMessageListFollowing, false);
    const accepted = controls.captureMessageListSend(true);
    assert.equal(
      controls.isMessageListFollowing,
      false,
      "capture must wait for acceptance",
    );
    await act(async () => accepted());
    assert.equal(controls?.isMessageListFollowing, true);
    assert.equal(element.scrollTop, 60);
    const superseded = controls.captureMessageListSend(true);
    await act(async () =>
      element.dispatchEvent(
        new dom.window.WheelEvent("wheel", { deltaY: -10, bubbles: true }),
      ),
    );
    element.scrollTop = 10;
    await act(async () => superseded());
    assert.equal(controls.isMessageListFollowing, false);
    assert.equal(element.scrollTop, 10);
  } finally {
    await act(async () => root?.unmount());
    dom.window.close();
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: previousWindow,
    });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: previousDocument,
    });
    Object.defineProperty(globalThis, "HTMLElement", {
      configurable: true,
      value: previousHTMLElement,
    });
    Object.defineProperty(globalThis, "Node", {
      configurable: true,
      value: previousNode,
    });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: previousNavigator,
    });
  }
});

/** 本文の折りたたみをナビゲーターに反映し、応答の選択を同じ会話のジャンプへ渡す。 */
test("conversation column はcollapseとnavigator jumpを公開する", async () => {
  const previousActEnvironment = (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT;
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousHTMLElement = globalThis.HTMLElement;
  const previousNode = globalThis.Node;
  const previousNavigator = globalThis.navigator;
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="root"></div></body></html>',
  );
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: dom.window,
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: dom.window.document,
  });
  Object.defineProperty(globalThis, "HTMLElement", {
    configurable: true,
    value: dom.window.HTMLElement,
  });
  Object.defineProperty(globalThis, "Node", {
    configurable: true,
    value: dom.window.Node,
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: dom.window.navigator,
  });
  let root: Root | null = null;
  let latest: ReturnType<typeof useConversationMessageColumn> = null;
  let controls = {
    messageCollapseTargetKeys: [] as readonly string[],
    messageNavigatorEntries: [] as readonly {
      key: string;
      isCollapsed: boolean;
    }[],
    /** 列からジャンプ操作を受け取るまでの空の初期操作。 */
    onJumpToMessage: (_key: string) => {},
  };
  const testApi: ConversationMessageColumnApi = {};
  const liveRun: LiveSessionRunState = {
    sessionId: "main",
    threadId: "main-thread",
    assistantText: "response",
    steps: [],
    backgroundTasks: [],
    usage: null,
    errorMessage: "",
    approvalRequest: null,
    elicitationRequest: null,
  };
  try {
    await act(async () => {
      root = createRoot(
        dom.window.document.getElementById("root") as HTMLElement,
      );
      root.render(
        React.createElement(function Probe() {
          latest = useConversationMessageColumn({
            session: {
              id: "main",
              messages: [
                { role: "user", text: "request" },
                { role: "assistant", text: "response" },
              ],
            },
            baseProps: createBaseProps("main"),
            enabled: true,
            api: testApi,
            liveRun,
            /** 折りたたみとナビゲーター選択に使う公開操作を取得する。 */
            onColumnControls: (next) => {
              controls = next;
            },
          });
          return null;
        }),
      );
    });
    assert.ok(controls);
    /** 折りたたみ状態とジャンプ要求を比較する最新の列を返す。 */
    const getCurrent = () => latest!;
    assert.deepEqual(
      controls?.messageNavigatorEntries.map((entry) => entry.key),
      ["session-main-0", "live-assistant-main-1-main-thread"],
    );
    assert.deepEqual(controls?.messageCollapseTargetKeys, [
      "session-main-0",
      "live-assistant-main-1-main-thread",
    ]);
    const key = controls?.messageNavigatorEntries[0]?.key;
    assert.ok(key);
    await act(async () => latest?.onToggleMessageCollapse?.(key));
    assert.equal(getCurrent().collapsedMessageKeys?.has(key), true);
    assert.equal(controls?.messageNavigatorEntries[0]?.isCollapsed, true);
    const responseKey = controls?.messageNavigatorEntries[1]?.key;
    assert.ok(responseKey);
    await act(async () => latest?.onToggleMessageCollapse?.(responseKey));
    assert.equal(getCurrent().collapsedMessageKeys?.has(responseKey), true);
    assert.equal(controls?.messageNavigatorEntries[1]?.isCollapsed, true);
    await act(async () => controls?.onJumpToMessage(responseKey));
    assert.equal(getCurrent().messageJumpRequest?.key, responseKey);
    assert.equal(getCurrent().messageJumpRequest?.sessionId, "main");
  } finally {
    await act(async () => root?.unmount());
    dom.window.close();
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: previousWindow,
    });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: previousDocument,
    });
    Object.defineProperty(globalThis, "HTMLElement", {
      configurable: true,
      value: previousHTMLElement,
    });
    Object.defineProperty(globalThis, "Node", {
      configurable: true,
      value: previousNode,
    });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: previousNavigator,
    });
  }
});

/** 親がライブ状態を供給する列では二重購読せず、供給されない列だけが独自更新する。 */
test("conversation column は親snapshotを優先し、snapshot未提供Columnだけ購読する", async () => {
  const previousActEnvironment = (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT;
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousHTMLElement = globalThis.HTMLElement;
  const previousNode = globalThis.Node;
  const previousNavigator = globalThis.navigator;
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="root"></div></body></html>',
  );
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: dom.window,
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: dom.window.document,
  });
  Object.defineProperty(globalThis, "HTMLElement", {
    configurable: true,
    value: dom.window.HTMLElement,
  });
  Object.defineProperty(globalThis, "Node", {
    configurable: true,
    value: dom.window.Node,
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: dom.window.navigator,
  });
  const listeners = new Set<
    (id: string, state: LiveSessionRunState | null) => void
  >();
  const subscribedIds: string[] = [];
  const fetchedIds: string[] = [];
  /** 列ごとに異なるライブ本文を持つスナップショットを作る。 */
  const createRun = (
    sessionId: string,
    assistantText: string,
  ): LiveSessionRunState => ({
    sessionId,
    threadId: `${sessionId}-thread`,
    assistantText,
    steps: [],
    backgroundTasks: [],
    usage: null,
    errorMessage: "",
    approvalRequest: null,
    elicitationRequest: null,
  });
  const api: ConversationMessageColumnApi = {
    /** 独自ライブ購読を登録し、その発生回数を検査できるようにする。 */
    subscribeLiveSessionRun: (listener) => {
      subscribedIds.push("aux");
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** 初回照会された会話を記録し、本文は通知から更新させる。 */
    getLiveSessionRun: async (sessionId) => {
      fetchedIds.push(sessionId);
      return null;
    },
  };
  let root: Root | null = null;
  /** 親から状態を受ける Main と、内部で購読する Auxiliary の投影を並べる。 */
  function Probe({ mainLiveRun }: { mainLiveRun: LiveSessionRunState }) {
    const main = useConversationMessageColumn({
      session: { id: "main" },
      baseProps: createBaseProps("main"),
      enabled: true,
      api,
      liveRun: mainLiveRun,
    });
    const auxiliary = useConversationMessageColumn({
      session: { id: "aux" },
      baseProps: createBaseProps("aux"),
      enabled: true,
      api,
    });
    return React.createElement(
      React.Fragment,
      null,
      React.createElement("div", {
        "data-main-live": main?.liveRunAssistantText,
      }),
      React.createElement("div", {
        "data-aux-live": auxiliary?.liveRunAssistantText,
      }),
    );
  }
  try {
    const mainRun = createRun("main", "parent snapshot 1");
    await act(async () => {
      root = createRoot(
        dom.window.document.getElementById("root") as HTMLElement,
      );
      root.render(React.createElement(Probe, { mainLiveRun: mainRun }));
    });
    assert.deepEqual(subscribedIds, ["aux"]);
    assert.deepEqual(fetchedIds, ["aux"]);
    assert.equal(
      dom.window.document
        .querySelector("[data-main-live]")
        ?.getAttribute("data-main-live"),
      "parent snapshot 1",
    );

    await act(async () => {
      root?.render(
        React.createElement(Probe, {
          mainLiveRun: createRun("main", "parent snapshot 2"),
        }),
      );
    });
    await act(async () => {
      listeners.forEach((listener) =>
        listener("aux", createRun("aux", "auxiliary event")),
      );
    });
    assert.equal(
      dom.window.document
        .querySelector("[data-main-live]")
        ?.getAttribute("data-main-live"),
      "parent snapshot 2",
    );
    assert.equal(
      dom.window.document
        .querySelector("[data-aux-live]")
        ?.getAttribute("data-aux-live"),
      "auxiliary event",
    );
    assert.deepEqual(subscribedIds, ["aux"]);
    assert.deepEqual(fetchedIds, ["aux"]);
  } finally {
    await act(async () => root?.unmount());
    dom.window.close();
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: previousWindow,
    });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: previousDocument,
    });
    Object.defineProperty(globalThis, "HTMLElement", {
      configurable: true,
      value: previousHTMLElement,
    });
    Object.defineProperty(globalThis, "Node", {
      configurable: true,
      value: previousNode,
    });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: previousNavigator,
    });
  }
});

/** 親の新しいライブ状態を初回描画から使い、前の実行エラーが一瞬戻るのを防ぐ。 */
test("conversation column はsnapshot更新直後に旧live errorを投影しない", async () => {
  const previousActEnvironment = (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT;
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousHTMLElement = globalThis.HTMLElement;
  const previousNode = globalThis.Node;
  const previousNavigator = globalThis.navigator;
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="root"></div></body></html>',
  );
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: dom.window,
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: dom.window.document,
  });
  Object.defineProperty(globalThis, "HTMLElement", {
    configurable: true,
    value: dom.window.HTMLElement,
  });
  Object.defineProperty(globalThis, "Node", {
    configurable: true,
    value: dom.window.Node,
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: dom.window.navigator,
  });
  const api: ConversationMessageColumnApi = {};
  const renderedErrors: string[] = [];
  /** エラー文言だけを差し替えた親のライブ状態を作る。 */
  const createRun = (errorMessage: string): LiveSessionRunState => ({
    sessionId: "main",
    threadId: "main-thread",
    assistantText: "",
    steps: [],
    backgroundTasks: [],
    usage: null,
    errorMessage,
    approvalRequest: null,
    elicitationRequest: null,
  });
  let root: Root | null = null;
  try {
    /** 受け取ったスナップショットのエラーを、同期用副作用より前に観測する。 */
    function Probe({ liveRun }: { liveRun: LiveSessionRunState }) {
      const column = useConversationMessageColumn({
        session: { id: "main" },
        baseProps: createBaseProps("main"),
        enabled: true,
        api,
        liveRun,
      });
      React.useLayoutEffect(() => {
        renderedErrors.push(column?.liveRunErrorMessage ?? "");
      });
      return null;
    }
    await act(async () => {
      root = createRoot(
        dom.window.document.getElementById("root") as HTMLElement,
      );
      root.render(
        React.createElement(Probe, {
          liveRun: createRun("Previous run failed"),
        }),
      );
    });
    assert.equal(renderedErrors.at(-1), "Previous run failed");
    renderedErrors.length = 0;

    await act(async () => {
      root?.render(React.createElement(Probe, { liveRun: createRun("") }));
    });
    assert.equal(renderedErrors[0], "");

    renderedErrors.length = 0;
    await act(async () => {
      root?.render(
        React.createElement(Probe, {
          liveRun: createRun("Current run failed"),
        }),
      );
    });
    assert.equal(renderedErrors[0], "Current run failed");
    assert.equal(renderedErrors.at(-1), "Current run failed");
  } finally {
    await act(async () => root?.unmount());
    dom.window.close();
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: previousWindow,
    });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: previousDocument,
    });
    Object.defineProperty(globalThis, "HTMLElement", {
      configurable: true,
      value: previousHTMLElement,
    });
    Object.defineProperty(globalThis, "Node", {
      configurable: true,
      value: previousNode,
    });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: previousNavigator,
    });
  }
});
