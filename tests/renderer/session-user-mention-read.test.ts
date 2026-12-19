import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import type { Root } from "react-dom/client";

import type {
  UnreadSessionUserMention,
  UserMentionsChangedEvent,
} from "../../src-shared/session/session-user-mention.js";
import {
  conversationPeerKey,
  type ConversationThreads,
} from "../../src-shared/session/conversation-threads.js";
import {
  isConfirmedAssistantBodyVisible,
  observeSessionUserMentionRead,
  type SessionUserMentionReadApi,
} from "../../src/chat/conversation/observe-session-user-mention-read.js";
import {
  acceptUserMentionWindowNavigation,
  resolveMainMentionJumpFrame,
  type UserMentionJumpRequest,
} from "../../src/chat/conversation/user-mention-navigation.js";
import { SessionInstructionsControl } from "../../src/chat/composer/session-instructions-control.js";
import { MessageRichText } from "../../src/ui/markdown/MessageRichText.js";
import { MarkdownPre } from "../../src/ui/markdown/markdown-code.js";
import { MarkdownFilePreviewFrame } from "../../src/ui/markdown/MarkdownFilePreviewFrame.js";
import { MermaidViewport } from "../../src/ui/markdown/mermaid-viewport.js";
import {
  hasActiveWindowModal,
  useHasActiveWindowModal,
} from "../../src/ui/window-modal-state.js";
import { ALL_MAIN_THREADS_ID } from "../../src/chat/conversation/use-main-conversation-threads.js";
import {
  ConversationMessageColumn,
  type ConversationColumnControls,
} from "../../src/chat/conversation-message-column.js";
import { ChatWindow } from "../../src/chat/chat-window.js";
import {
  createHiddenControlsTextChatComposerProps,
  createStaticChatHeaderProps,
  createStaticTextChatCompactActionDockProps,
  createStaticTextConversationMessageColumnProps,
} from "../../src/chat/chat-window-adapter.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** 2件の仮想行とフォーカス・可視位置・既読応答を制御できる DOM 検証環境を作る。 */
function createHarness() {
  const dom = new JSDOM(
    '<!doctype html><div id="list">' +
      '<div class="session-message-virtual-row" data-index="0"><div data-message-body="true"><div class="message-body rich-text">First mention reply</div></div></div>' +
      '<div class="session-message-virtual-row" data-index="1"><div data-message-body="true"><div class="message-body rich-text">Second mention reply</div></div></div>' +
      "</div>",
    { pretendToBeVisual: true },
  );
  const list = dom.window.document.getElementById("list")!;
  const rows = [
    ...list.querySelectorAll<HTMLElement>(".session-message-virtual-row"),
  ];
  const bodies = [...list.querySelectorAll<HTMLElement>("[data-message-body]")];
  const state = {
    focused: true,
    visibilityState: "visible" as DocumentVisibilityState,
    tops: [600, 900],
    markReadMode: "ok" as "ok" | "false" | "reject",
    mentions: [
      {
        sessionId: "main-1",
        incarnationId: "inc-1",
        turnId: 10,
        assistantMessageSeq: 4,
      },
      {
        sessionId: "main-1",
        incarnationId: "inc-1",
        turnId: 12,
        assistantMessageSeq: 8,
      },
    ] as UnreadSessionUserMention[],
  };
  Object.defineProperty(dom.window.document, "hasFocus", {
    /** テストが設定したフォーカス状態を返す。 */
    value: () => state.focused,
  });
  Object.defineProperty(dom.window.document, "visibilityState", {
    /** テストが設定した可視状態を返す。 */
    get: () => state.visibilityState,
  });
  /** 指定の縦位置を持つ矩形を返す。 */
  const rect = (top: number, height: number) => ({
    top,
    bottom: top + height,
    left: 0,
    right: 400,
    width: 400,
    height,
    x: 0,
    y: top,
    /** JSON 表現はテストで使用しない。 */
    toJSON: () => ({}),
  });
  list.getBoundingClientRect = () => rect(0, 300);
  /** 指定行の本文要素すべてに現在の縦位置矩形を割り当てる。 */
  const bindRowRects = (rowIndex: number) => {
    const row = rows[rowIndex]!;
    row.getBoundingClientRect = () => rect(state.tops[rowIndex]!, 80);
    for (const el of row.querySelectorAll<HTMLElement>("*")) {
      el.getBoundingClientRect = () => rect(state.tops[rowIndex]!, 80);
    }
  };
  bindRowRects(0);
  bindRowRects(1);

  Object.defineProperty(dom.window, "ResizeObserver", {
    value: class {
      /** テストでは明示イベントで再判定する。 */
      observe() {}
      /** 破棄時のクリーンアップ対象なし。 */
      disconnect() {}
    },
  });
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  dom.window.requestAnimationFrame = (callback) => {
    frames.set(++frameId, callback);
    return frameId;
  };
  dom.window.cancelAnimationFrame = (id) => {
    frames.delete(id);
  };

  const listeners = new Set<(event?: UserMentionsChangedEvent) => void>();
  const acknowledgements: Array<[string, string, number]> = [];
  const api: SessionUserMentionReadApi = {
    /** 現在の未読メンション一覧を返す。 */
    getSessionUnreadUserMentions: async () => [...state.mentions],
    /** 既読化の応答モードに応じて成功・拒否・例外を返す。 */
    markSessionUserMentionRead: async (sessionId, incarnationId, turnId) => {
      acknowledgements.push([sessionId, incarnationId, turnId]);
      if (state.markReadMode === "false") return false;
      if (state.markReadMode === "reject") {
        throw new Error("IPC temporarily unavailable");
      }
      state.mentions = state.mentions.filter(
        (entry) =>
          !(entry.incarnationId === incarnationId && entry.turnId === turnId),
      );
      return true;
    },
    /** 変更通知リスナーを登録する。 */
    subscribeUserMentionsChanged: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  const indexes = new Map([
    [4, 0],
    [8, 1],
  ]);
  const dispose = observeSessionUserMentionRead({
    api,
    sessionId: "main-1",
    incarnationId: "inc-1",
    list,
    assistantMessageIndexes: indexes,
  });

  /** 非同期取得と予約済みの描画フレームを進める。 */
  const settle = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
    const pending = [...frames.values()];
    frames.clear();
    for (const callback of pending) callback(0);
    for (let i = 0; i < 8; i++) await Promise.resolve();
  };

  return {
    dom,
    list,
    rows,
    bodies,
    frames,
    state,
    acknowledgements,
    bindRowRects,
    settle,
    /** スクロールイベントを発火する。 */
    scroll: () => list.dispatchEvent(new dom.window.Event("scroll")),
    /** フォーカスイベントを発火する。 */
    focus: () => dom.window.dispatchEvent(new dom.window.Event("focus")),
    /** 変更通知を発火する。 */
    emitChanged: (event?: UserMentionsChangedEvent) => {
      for (const listener of listeners) listener(event);
    },
    /** 監視を解除して DOM を閉じる。 */
    close: () => {
      dispose();
      dom.window.close();
    },
  };
}

// @test-value v2
// kind = "contract"
// claim = "未読メンションは前面の可視領域に保存済み応答の確定本文そのものが入った時だけ個別に既読になり、質問カード・成果物詳細・失敗表示・折りたたみ抜粋・仮行では消えず、false/失敗で毎フレーム再予約しない"
// oracle = { type = "contract", ref = "ISSUE-644" }
// fault = "本文以外のカードや折りたたみ抜粋で既読になる、1件で他も消す、または既読IPCのfalse/失敗でrAF無限ループを起こす"
// observable = "各DOM状態に対する markSessionUserMentionRead の呼出履歴と予約フレーム数"
// observation_boundary = "component-behavior"
// scope = "同一会話内の複数未読メンションの本文限定可視既読observer"
// lifecycle = "permanent"
// impact = "未確認のメンション返信が意図せず消える、またはフォーカス不一致時に毎フレームIPCを叩き続ける"
// distinction = "Main単体テストではDOMの本文要素判定・カード除外・rAF再予約停止を検証できない"
// @end-test-value
/** 本文そのものによる個別既読、非本文要素の除外、false/例外時の再予約抑止を検証する。 */
test("未読メンションは確定本文そのものが見えた分だけ既読になり非本文要素やIPC拒否で誤動作しない", async () => {
  const h = createHarness();
  try {
    // 初期状態は2件とも viewport 外。
    await h.settle();
    assert.deepEqual(h.acknowledgements, []);

    // 非フォーカス・非表示では既読にならない。
    h.state.tops[0] = 20;
    h.state.focused = false;
    h.scroll();
    await h.settle();
    assert.deepEqual(h.acknowledgements, []);

    h.state.focused = true;
    h.state.visibilityState = "hidden";
    h.scroll();
    await h.settle();
    assert.deepEqual(h.acknowledgements, []);

    // 仮・処理中の行 (data-pending-message-body) では消さない。
    h.state.visibilityState = "visible";
    h.bodies[0]!.setAttribute("data-pending-message-body", "true");
    h.scroll();
    await h.settle();
    assert.deepEqual(h.acknowledgements, []);
    h.bodies[0]!.removeAttribute("data-pending-message-body");

    // 質問カード・成果物詳細・失敗表示・折りたたみ抜粋だけでは消さない。
    h.bodies[0]!.innerHTML =
      '<div class="live-elicitation-card">Question only</div>';
    const artifact = h.dom.window.document.createElement("div");
    artifact.setAttribute("data-result-details-ready", "true");
    artifact.textContent = "Artifact detail";
    const failure = h.dom.window.document.createElement("div");
    failure.className = "session-run-failure";
    failure.textContent = "Run failed";
    h.rows[0]!.append(artifact, failure);
    h.bindRowRects(0);
    h.scroll();
    await h.settle();
    assert.deepEqual(h.acknowledgements, []);

    h.bodies[0]!.innerHTML =
      '<p class="message-collapsed-preview">Collapsed preview</p>';
    h.bindRowRects(0);
    h.scroll();
    await h.settle();
    assert.deepEqual(h.acknowledgements, []);

    // 確定本文 (.message-body.rich-text) が見えた時、IPC が false や例外なら毎フレーム再予約しない。
    h.bodies[0]!.innerHTML =
      '<div class="message-body rich-text">Confirmed mention reply</div>';
    h.bindRowRects(0);
    h.state.markReadMode = "false";
    h.scroll();
    await h.settle();
    assert.equal(h.acknowledgements.length, 1);
    assert.equal(h.frames.size, 0);

    h.state.markReadMode = "reject";
    h.focus();
    await h.settle();
    assert.equal(h.acknowledgements.length, 2);
    assert.equal(h.frames.size, 0);

    // フォーカス復帰などの実イベント後に既読化が成功すると、1件目だけ消えて2件目は残る。
    h.state.markReadMode = "ok";
    h.focus();
    await h.settle();
    assert.deepEqual(h.acknowledgements.at(-1), ["main-1", "inc-1", 10]);
    assert.deepEqual(
      h.state.mentions.map((item) => item.turnId),
      [12],
    );

    // 2件目も viewport に入れば既読になる。
    h.state.tops[1] = 40;
    h.scroll();
    await h.settle();
    assert.deepEqual(h.acknowledgements.at(-1), ["main-1", "inc-1", 12]);
    assert.deepEqual(h.state.mentions, []);
  } finally {
    h.close();
  }
});

// @test-value v2
// kind = "contract"
// claim = "PreviewとSourceで本文と送信カードが同居しても、本文が画面外で送信カードだけ画面内なら既読にならず、本文テキストや画像が可視領域に入った時だけ既読になる"
// oracle = { type = "contract", ref = "ISSUE-644" }
// fault = "親rich-text全体の矩形交差や送信カード内のrich-textで、本文が見えていないのに誤消化する、または画像・コード本文を判定から落とす"
// observable = "別座標の本文と送信カードに対する markSessionUserMentionRead 呼出履歴"
// observation_boundary = "component-behavior"
// scope = "Preview/Source同居送信カードの誤消化防止と画像本文の可視判定"
// lifecycle = "permanent"
// impact = "長い送信カードだけ見えて本文を読んでいない返信が誤って既読になる"
// distinction = "単一要素の矩形テストでは同居した本文と送信カードの別座標による誤交差を検出できない"
// @end-test-value
/** Preview・Source の同居送信カードで本文が画面外なら誤消化せず、本文や画像が画面内に入って既読になることを検証する。 */
test("PreviewとSourceで送信カードだけ可視でも誤消化せず応答本文や画像が画面内に入って既読になる", async () => {
  const dom = new JSDOM(
    '<!doctype html><div id="list">' +
      '<div class="session-message-virtual-row" data-index="0">' +
      '<div data-message-body="true">' +
      '<div class="message-body rich-text" id="preview-root">' +
      '<p id="preview-paragraph">Preview reply body</p>' +
      '<div class="message-inline-content" id="preview-inline">' +
      '<section class="session-outbound-inline">' +
      '<div class="message-card assistant session-outbound">' +
      '<div class="message-body rich-text" id="preview-sent-rich"><p id="preview-sent-p">Sent card preview</p></div>' +
      "</div>" +
      "</section>" +
      "</div>" +
      "</div>" +
      "</div>" +
      "</div>" +
      '<div class="session-message-virtual-row" data-index="1">' +
      '<div data-message-body="true">' +
      '<pre class="message-body rich-text message-source-text" id="source-reply">Source reply body</pre>' +
      '<section class="session-outbound-inline" id="source-outbound">' +
      '<div class="message-card assistant session-outbound">' +
      '<pre class="message-body rich-text message-source-text" id="source-sent">Sent source card</pre>' +
      "</div>" +
      "</section>" +
      "</div>" +
      "</div>" +
      '<div class="session-message-virtual-row" data-index="2">' +
      '<div data-message-body="true">' +
      '<div class="message-body rich-text" id="image-root"><img id="reply-image" src="data:image/png;base64,AA==" alt="Diagram" /></div>' +
      "</div>" +
      "</div>" +
      "</div>",
    { pretendToBeVisual: true },
  );
  const list = dom.window.document.getElementById("list")!;
  Object.defineProperty(dom.window.document, "hasFocus", {
    /** 前面フォーカス中を返す。 */
    value: () => true,
  });
  Object.defineProperty(dom.window.document, "visibilityState", {
    /** 可視状態を返す。 */
    get: () => "visible" as DocumentVisibilityState,
  });
  Object.defineProperty(dom.window, "innerHeight", { value: 100 });
  Object.defineProperty(dom.window, "innerWidth", { value: 400 });
  /** 指定の上下座標を持つ矩形を作る。 */
  const box = (top: number, bottom: number) => ({
    top,
    bottom,
    left: 0,
    right: 400,
    width: 400,
    height: Math.max(0, bottom - top),
    x: 0,
    y: top,
    /** JSON 表現はテストで使用しない。 */
    toJSON: () => ({}),
  });
  list.getBoundingClientRect = () => box(0, 100);

  let previewParagraphBox = box(-60, -30);
  let sourceReplyBox = box(-60, -30);
  let replyImageBox = box(-60, -30);
  const sentCardBox = box(10, 60);

  dom.window.document.getElementById("preview-root")!.getBoundingClientRect =
    () => box(-60, 60);
  dom.window.document.getElementById(
    "preview-paragraph",
  )!.getBoundingClientRect = () => previewParagraphBox;
  dom.window.document.getElementById("preview-inline")!.getBoundingClientRect =
    () => sentCardBox;
  dom.window.document.getElementById(
    "preview-sent-rich",
  )!.getBoundingClientRect = () => sentCardBox;
  dom.window.document.getElementById("preview-sent-p")!.getBoundingClientRect =
    () => sentCardBox;
  dom.window.document.getElementById("source-reply")!.getBoundingClientRect =
    () => sourceReplyBox;
  dom.window.document.getElementById("source-outbound")!.getBoundingClientRect =
    () => sentCardBox;
  dom.window.document.getElementById("source-sent")!.getBoundingClientRect =
    () => sentCardBox;
  dom.window.document.getElementById("image-root")!.getBoundingClientRect =
    () => replyImageBox;
  const replyImage = dom.window.document.getElementById(
    "reply-image",
  ) as HTMLImageElement;
  Object.defineProperty(replyImage, "complete", { value: true });
  Object.defineProperty(replyImage, "naturalWidth", { value: 120 });
  replyImage.getBoundingClientRect = () => replyImageBox;

  Object.defineProperty(dom.window, "ResizeObserver", {
    value: class {
      /** 監視開始を無視する。 */
      observe() {}
      /** 監視解除を無視する。 */
      disconnect() {}
    },
  });
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  dom.window.requestAnimationFrame = (callback) => {
    frames.set(++frameId, callback);
    return frameId;
  };
  dom.window.cancelAnimationFrame = (id) => {
    frames.delete(id);
  };

  let mentions: UnreadSessionUserMention[] = [
    {
      sessionId: "main-1",
      incarnationId: "inc-1",
      turnId: 31,
      assistantMessageSeq: 1,
    },
    {
      sessionId: "main-1",
      incarnationId: "inc-1",
      turnId: 32,
      assistantMessageSeq: 3,
    },
    {
      sessionId: "main-1",
      incarnationId: "inc-1",
      turnId: 33,
      assistantMessageSeq: 5,
    },
  ];
  const ackedTurns: number[] = [];
  const dispose = observeSessionUserMentionRead({
    api: {
      /** 現在の未読一覧を返す。 */
      getSessionUnreadUserMentions: async () => [...mentions],
      /** 既読になった Turn ID を記録する。 */
      markSessionUserMentionRead: async (_s, _i, turnId) => {
        ackedTurns.push(turnId);
        mentions = mentions.filter((entry) => entry.turnId !== turnId);
        return true;
      },
      /** 変更購読のダミー。 */
      subscribeUserMentionsChanged: () => () => {},
    },
    sessionId: "main-1",
    incarnationId: "inc-1",
    list,
    assistantMessageIndexes: new Map([
      [1, 0],
      [3, 1],
      [5, 2],
    ]),
  });

  /** 非同期取得と予約済み描画フレームを進める。 */
  const settle = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
    const pending = [...frames.values()];
    frames.clear();
    for (const callback of pending) callback(0);
    for (let i = 0; i < 8; i++) await Promise.resolve();
  };

  try {
    // Preview・Source ともに本文は画面外(-60..-30)、送信カードだけ画面内(10..60) → どちらも誤消化しない。
    await settle();
    assert.deepEqual(ackedTurns, []);

    // Preview の本文段落が画面内に入ったら turn 31 だけ既読になる。
    previewParagraphBox = box(10, 40);
    list.dispatchEvent(new dom.window.Event("scroll"));
    await settle();
    assert.deepEqual(ackedTurns, [31]);

    // Source の本文 <pre> が画面内に入ったら turn 32 だけ既読になる。
    sourceReplyBox = box(10, 40);
    list.dispatchEvent(new dom.window.Event("scroll"));
    await settle();
    assert.deepEqual(ackedTurns, [31, 32]);

    // 画像のみの応答本文も画面内に入れば既読になる。
    replyImageBox = box(10, 60);
    list.dispatchEvent(new dom.window.Event("scroll"));
    await settle();
    assert.deepEqual(ackedTurns, [31, 32, 33]);
  } finally {
    dispose();
    dom.window.close();
  }
});

// @test-value v2
// kind = "contract"
// claim = "未保存プレビュー拒否時はAux選択・管理Subagent表示・幅比率・ジャンプを維持し、受理時だけ管理Subagent解除・Aux選択・列表示を行う"
// oracle = { type = "contract", ref = "ISSUE-644" }
// fault = "未保存確認の前にAuxを選択または管理Subagentを解除してしまう、または拒否してもジャンプが進む"
// observable = "acceptUserMentionWindowNavigation の副作用順序と返却値、resolveMainMentionJumpFrame の枠選択"
// observation_boundary = "unit-logic"
// scope = "Sessionウィンドウ遷移の受理順序とMain会話枠切替"
// lifecycle = "permanent"
// impact = "未保存プレビューを破棄してしまったり、管理Subagent表示が残って通常会話へ戻れなくなる"
// distinction = "IPC単体テストではウィンドウ側の未保存確認・管理Subagent解除・Aux選択の順序を検証できない"
// @end-test-value
/** 未保存確認の拒否/受理順序と、Main 別会話枠の切替判定を検証する。 */
test("メンション遷移の受理順序は未保存確認を最優先し受理時だけ管理Subagent解除とAux選択を行う", () => {
  const mainCaller = {
    kind: "main" as const,
    sessionId: "main-1",
    incarnationId: "inc-1",
  };
  const auxRequest = {
    target: {
      kind: "auxiliary" as const,
      sessionId: "aux-2",
      incarnationId: "aux-inc-2",
      mainSessionId: "main-1",
      mainIncarnationId: "inc-1",
    },
    turnId: 22,
    assistantMessageSeq: 3,
  };

  const auxSummaries = [
    {
      id: "aux-2",
      parentSessionId: "main-1",
      createdAt: "aux-inc-2",
    },
  ];

  // モーダル表示中は未保存プレビュー確認も Aux 選択も管理 Subagent 解除も行わず保留する。
  const modalSteps: string[] = [];
  const deferredByModal = acceptUserMentionWindowNavigation({
    request: auxRequest,
    mainCaller,
    isBlockedByModal: true,
    auxiliarySummaries: auxSummaries,
    auxiliarySummariesLoading: false,
    isConversationHidden: true,
    /** モーダル中は中央プレビュー確認すら呼ばれないことを記録する。 */
    requestCentralSurfaceClose: () => {
      modalSteps.push("confirm-close");
      return true;
    },
    /** 解除が呼ばれないことを記録する。 */
    clearManagedSubagentView: () => modalSteps.push("clear-managed"),
    /** Aux 選択が呼ばれないことを記録する。 */
    selectAuxiliarySession: (id) => modalSteps.push(`select-aux:${id}`),
    auxiliaryWidthRatio: 0,
    /** 幅変更が呼ばれないことを記録する。 */
    setAuxiliaryWidthRatio: (ratio) => modalSteps.push(`ratio:${ratio}`),
    /** トークン採番が呼ばれないことを記録する。 */
    allocateToken: () => {
      modalSteps.push("token");
      return 1;
    },
  });
  assert.deepEqual(deferredByModal, { status: "defer" });
  assert.equal(modalSteps.length, 0);

  // Aux 一覧読込中は保留し、読込完了後に該当世代が存在しなければ選択を壊さず拒否する。
  const loadingDeferred = acceptUserMentionWindowNavigation({
    request: auxRequest,
    mainCaller,
    isBlockedByModal: false,
    auxiliarySummaries: [],
    auxiliarySummariesLoading: true,
    isConversationHidden: false,
    /** 呼ばれないダミー。 */
    requestCentralSurfaceClose: () => true,
    /** 呼ばれないダミー。 */
    clearManagedSubagentView: () => modalSteps.push("clear-managed"),
    /** 呼ばれないダミー。 */
    selectAuxiliarySession: (id) => modalSteps.push(`select-aux:${id}`),
    auxiliaryWidthRatio: 0.5,
    /** 呼ばれないダミー。 */
    setAuxiliaryWidthRatio: (ratio) => modalSteps.push(`ratio:${ratio}`),
    /** 呼ばれないダミー。 */
    allocateToken: () => 1,
  });
  assert.deepEqual(loadingDeferred, { status: "defer" });
  const staleAuxRejected = acceptUserMentionWindowNavigation({
    request: auxRequest,
    mainCaller,
    isBlockedByModal: false,
    auxiliarySummaries: [
      {
        id: "aux-2",
        parentSessionId: "main-1",
        createdAt: "aux-inc-recreated",
      },
    ],
    auxiliarySummariesLoading: false,
    isConversationHidden: false,
    /** 呼ばれないダミー。 */
    requestCentralSurfaceClose: () => true,
    /** 呼ばれないダミー。 */
    clearManagedSubagentView: () => modalSteps.push("clear-managed"),
    /** 呼ばれないダミー。 */
    selectAuxiliarySession: (id) => modalSteps.push(`select-aux:${id}`),
    auxiliaryWidthRatio: 0.5,
    /** 呼ばれないダミー。 */
    setAuxiliaryWidthRatio: (ratio) => modalSteps.push(`ratio:${ratio}`),
    /** 呼ばれないダミー。 */
    allocateToken: () => 1,
  });
  assert.deepEqual(staleAuxRejected, { status: "reject" });
  assert.equal(modalSteps.length, 0);

  // 未保存確認で拒否されたら、管理 Subagent 解除・Aux 選択・幅変更を一切行わない。
  const rejectedSteps: string[] = [];
  const rejected = acceptUserMentionWindowNavigation({
    request: auxRequest,
    mainCaller,
    isBlockedByModal: false,
    auxiliarySummaries: auxSummaries,
    auxiliarySummariesLoading: false,
    isConversationHidden: true,
    /** 未保存プレビューのキャンセルを返す。 */
    requestCentralSurfaceClose: () => {
      rejectedSteps.push("confirm-close");
      return false;
    },
    /** 解除が呼ばれないことを記録する。 */
    clearManagedSubagentView: () => rejectedSteps.push("clear-managed"),
    /** Aux 選択が呼ばれないことを記録する。 */
    selectAuxiliarySession: (id) => rejectedSteps.push(`select-aux:${id}`),
    auxiliaryWidthRatio: 0,
    /** 幅変更が呼ばれないことを記録する。 */
    setAuxiliaryWidthRatio: (ratio) => rejectedSteps.push(`ratio:${ratio}`),
    /** トークン採番が呼ばれないことを記録する。 */
    allocateToken: () => {
      rejectedSteps.push("token");
      return 1;
    },
  });
  assert.deepEqual(rejected, { status: "reject" });
  assert.deepEqual(rejectedSteps, ["confirm-close"]);

  // 受理時は、未保存確認 → 管理 Subagent 解除 → Aux 選択 → 隠れた列の表示、の順で実行する。
  const acceptedSteps: string[] = [];
  const accepted = acceptUserMentionWindowNavigation({
    request: auxRequest,
    mainCaller,
    isBlockedByModal: false,
    auxiliarySummaries: auxSummaries,
    auxiliarySummariesLoading: false,
    isConversationHidden: true,
    /** 未保存確認の受理を返す。 */
    requestCentralSurfaceClose: () => {
      acceptedSteps.push("confirm-close");
      return true;
    },
    /** 管理 Subagent 解除を記録する。 */
    clearManagedSubagentView: () => acceptedSteps.push("clear-managed"),
    /** Aux 選択を記録する。 */
    selectAuxiliarySession: (id) => acceptedSteps.push(`select-aux:${id}`),
    auxiliaryWidthRatio: 0,
    /** 非表示列の復帰を記録する。 */
    setAuxiliaryWidthRatio: (ratio) => acceptedSteps.push(`ratio:${ratio}`),
    /** トークンを採番する。 */
    allocateToken: () => 5,
  });
  assert.deepEqual(accepted, {
    status: "accept",
    jump: {
      column: "auxiliary",
      sessionId: "aux-2",
      incarnationId: "aux-inc-2",
      seq: 3,
      token: 5,
    },
  });
  assert.deepEqual(acceptedSteps, [
    "confirm-close",
    "clear-managed",
    "select-aux:aux-2",
    "ratio:0.5",
  ]);

  // Main 会話枠切替: ALL や一致枠は維持し、別枠の時だけ対象枠または ALL を返す。
  const childTarget = {
    kind: "main" as const,
    sessionId: "child-1",
    incarnationId: "child-inc-1",
  };
  const childKey = conversationPeerKey(childTarget);
  const projection: ConversationThreads = {
    initialMessageIndexes: [0, 1, 2],
    children: [
      {
        target: childTarget,
        title: "Child One",
        character: { name: "Ena", iconPath: "" },
        messageIndexes: [3, 4],
        sentMessageIndexes: [],
        inboundTurnIds: [],
        lastActivityAt: 1,
        hasUnreadResult: false,
      },
    ],
  };
  assert.equal(resolveMainMentionJumpFrame({ projection, seq: 4 }), null);
  assert.equal(
    resolveMainMentionJumpFrame({
      frameMessageIndexes: [0, 1, 2],
      projection,
      seq: 4,
    }),
    childKey,
  );
  assert.equal(
    resolveMainMentionJumpFrame({
      frameMessageIndexes: [3, 4],
      projection,
      seq: 2,
    }),
    "",
  );
  assert.equal(
    resolveMainMentionJumpFrame({
      frameMessageIndexes: [3, 4],
      projection,
      seq: 99,
    }),
    ALL_MAIN_THREADS_ID,
  );
});

// @test-value v2
// kind = "contract"
// claim = "入力先でない可視列ではメンション既読監視だけが動き通常未読監視のisContentActive条件は維持され、Mentionsジャンプは折りたたまれた対象1行だけを展開しアンマウント時はcontrolsを解放する"
// oracle = { type = "contract", ref = "ISSUE-644" }
// fault = "通常Monitor未読まで非アクティブ側で監視する、折りたたまれたメンション返信を展開せず他の折りたたみまで壊す、またはアンマウント後の旧controlsが残る"
// observable = "isContentActive別のIPC呼出回数、collapsedMessageKeysの変化、unmount時のonColumnControls(null)"
// observation_boundary = "component-behavior"
// scope = "左右並列時の通常未読との独立、折りたたみ1行展開、controls解放"
// lifecycle = "permanent"
// impact = "左右表示で通常未読が意図せず消えたり、折りたたまれたメンション返信を開いても本文が見えない"
// distinction = "observer単体ではConversationMessageColumnのisContentActive分離と折りたたみ展開機構の結線を検証できない"
// @end-test-value
/** 通常未読との独立、Mentions ジャンプ時の 1 行展開、unmount 時の controls 解放を検証する。 */
test("ConversationMessageColumnは通常未読とメンション監視を分離し折りたたみ対象1行だけを展開する", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    Node: globalThis.Node,
    HTMLElement: globalThis.HTMLElement,
    HTMLDivElement: globalThis.HTMLDivElement,
    ResizeObserver: globalThis.ResizeObserver,
    MutationObserver: globalThis.MutationObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  };
  /** テスト用の空 ResizeObserver。 */
  class StubResizeObserver {
    /** 監視開始を無視する。 */
    observe() {}
    /** 監視解除を無視する。 */
    unobserve() {}
    /** 全監視解除を無視する。 */
    disconnect() {}
  }
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    Node: dom.window.Node,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    ResizeObserver: StubResizeObserver,
    MutationObserver: dom.window.MutationObserver,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  });
  Object.defineProperty(dom.window, "ResizeObserver", {
    value: StubResizeObserver,
  });
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root: Root = createRoot(container);

  let mentionReads = 0;
  let resultReads = 0;
  let markMentionReads = 0;
  const api = {
    /** 未読メンション照会回数を記録する。 */
    getSessionUnreadUserMentions: async () => {
      mentionReads += 1;
      return [];
    },
    /** 既読通知がジャンプだけで呼ばれないことを記録する。 */
    markSessionUserMentionRead: async () => {
      markMentionReads += 1;
      return true;
    },
    /** 未読メンション変化購読のダミー。 */
    subscribeUserMentionsChanged: () => () => {},
    /** 通常未読結果の照会回数を記録する。 */
    getUnreadSessionResult: async () => {
      resultReads += 1;
      return null;
    },
    /** 通常未読既読通知のダミー。 */
    markSessionResultRead: async () => true,
    /** Turn 更新購読のダミー。 */
    onSessionTurnUpdated: () => () => {},
  };

  let latestControls: ConversationColumnControls | null = null;
  let unmountCalls = 0;
  /** テスト用の空コールバック。 */
  const noop = () => {};

  /** 指定の入力先・可視性で 2 件の応答を持つ会話列を描画する。 */
  function renderColumn(
    isContentActive: boolean,
    canObserveUserMentionRead: boolean,
  ) {
    return React.createElement(ConversationMessageColumn, {
      session: {
        id: "aux-1",
        incarnationId: "aux-inc-1",
        messages: [
          { role: "user", text: "First question" },
          { role: "assistant", text: "First mention reply" },
          { role: "user", text: "Second question" },
          { role: "assistant", text: "Second reply stays collapsed" },
        ],
        messageCount: 4,
      },
      messageSourceKind: "auxiliary",
      enabled: true,
      canObserveUserMentionRead,
      api,
      /** 最新の column controls を記録する。 */
      onColumnControls: (controls) => {
        latestControls = controls;
      },
      /** unmount 時の controls 解放通知を記録する。 */
      onColumnControlsUnmount: () => {
        unmountCalls += 1;
        latestControls = null;
      },
      baseProps: {
        sessionId: "aux-1",
        isContentActive,
        character: {
          id: "char-1",
          name: "Ririko",
          iconPath: "",
          description: "",
          roleMarkdown: "",
          notesMarkdown: "",
          updatedAt: "",
          themeColors: { main: "#6f8cff", sub: "#6fb8c7" },
        },
        messages: [],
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
        onMessageListScroll: noop,
        onToggleArtifact: noop,
        onOpenDiff: noop,
        onResolveLiveApproval: noop,
        onResolveLiveElicitation: noop,
        onOpenPath: noop,
        onCopyMessageText: noop,
      },
    });
  }

  try {
    // 不可視かつ非アクティブなら両方止まる。
    await act(async () => {
      root.render(renderColumn(false, false));
      await Promise.resolve();
    });
    assert.equal(mentionReads, 0);
    assert.equal(resultReads, 0);

    // 入力先でない側 (isContentActive=false) でも可視ならメンション監視だけ動き、通常未読監視は動かない。
    await act(async () => {
      root.render(renderColumn(false, true));
      await Promise.resolve();
    });
    assert.equal(mentionReads, 1);
    assert.equal(resultReads, 0);

    // 入力先 (isContentActive=true) に切り替わると通常未読監視も動く。
    await act(async () => {
      root.render(renderColumn(true, true));
      await Promise.resolve();
    });
    assert.equal(resultReads, 1);

    // 全行折りたたみ後、通常の onJumpToReply では展開せず、Mentions 専用の expandCollapsed だけ対象1行を展開する。
    assert.ok(latestControls);
    const controls = latestControls as ConversationColumnControls;
    await act(async () => {
      controls.onToggleAllMessageCollapse();
      await Promise.resolve();
    });
    assert.equal(
      (latestControls as ConversationColumnControls).allMessagesCollapsed,
      true,
    );

    await act(async () => {
      (latestControls as ConversationColumnControls).onJumpToReply(
        1,
        undefined,
        () => true,
      );
      await Promise.resolve();
    });
    assert.equal(
      (latestControls as ConversationColumnControls).allMessagesCollapsed,
      true,
    );

    await act(async () => {
      (latestControls as ConversationColumnControls).onJumpToReply(
        1,
        undefined,
        () => true,
        { expandCollapsed: true },
      );
      await Promise.resolve();
    });
    const afterExpand = latestControls as ConversationColumnControls;
    assert.equal(
      afterExpand.collapsedMessageKeys.has("session-aux-1-1"),
      false,
    );
    assert.equal(afterExpand.collapsedMessageKeys.has("session-aux-1-3"), true);
    assert.equal(markMentionReads, 0);

    // アンマウント時に controls が解放され、旧 controls の isMounted も false になる。
    const beforeUnmount = latestControls as ConversationColumnControls;
    assert.equal(beforeUnmount.isMounted?.(), true);
    await act(async () => {
      root.unmount();
    });
    assert.equal(unmountCalls, 1);
    assert.equal(latestControls, null);
    assert.equal(beforeUnmount.isMounted?.(), false);
  } finally {
    Object.assign(globalThis, saved);
    dom.window.close();
  }
});

// @test-value v2
// kind = "contract"
// claim = "ChatWindowのメンションジャンプは左右表示で入力先を変えず別世代を待ってから未読込ページを取得し、単一列表示では隠れた対象列を先に表示してからジャンプする"
// oracle = { type = "contract", ref = "ISSUE-644" }
// fault = "左右表示で入力先を勝手に切り替える、別世代のままジャンプ済みにする、または単一列で隠れた列を表示せずジャンプに失敗する"
// observable = "onTargetChange の呼出有無と getConversationPage 呼出タイミング"
// observation_boundary = "component-behavior"
// scope = "実ChatWindowにおける左右表示・単一列表示・世代待機・未読込ページ取得の結合"
// lifecycle = "permanent"
// impact = "狭幅の単一列でメンション返信へ到達できない、または左右表示で入力先が意図せず変わる"
// distinction = "列単体ではSessionChatScreenのsingleChat判定とChatWindowのジャンプ制御の結合を検証できない"
// @end-test-value
/** 実 ChatWindow で単一列表示の列切替・左右表示の入力先維持・別世代待機と未読込ページ取得を検証する。 */
test("ChatWindowのメンションジャンプは単一列で隠れた列を先に表示し左右表示では入力先を変えず別世代を待つ", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const resizeCallbacks = new Set<(entries: unknown[]) => void>();
  /** テスト用の ResizeObserver。幅確定通知を手動発火できる。 */
  class StubResizeObserver {
    private readonly callback: (entries: unknown[]) => void;
    /** 通知コールバックを保持する。 */
    constructor(callback: (entries: unknown[]) => void) {
      this.callback = callback;
    }
    /** 監視開始時にコールバックを登録する。 */
    observe() {
      resizeCallbacks.add(this.callback);
    }
    /** 監視解除を無視する。 */
    unobserve() {}
    /** 全監視解除時にコールバックを外す。 */
    disconnect() {
      resizeCallbacks.delete(this.callback);
    }
  }
  const saved = new Map(
    [
      "window",
      "document",
      "HTMLElement",
      "HTMLDivElement",
      "Node",
      "navigator",
      "ResizeObserver",
      "MutationObserver",
      "requestAnimationFrame",
      "cancelAnimationFrame",
    ].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  /** テスト用の空コールバック。 */
  const noop = () => {};
  dom.window.matchMedia = (query) =>
    Object.assign(new dom.window.EventTarget(), {
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addListener: noop,
      removeListener: noop,
    }) as MediaQueryList;
  dom.window.HTMLElement.prototype.scrollIntoView = noop;
  Object.defineProperty(dom.window.HTMLElement.prototype, "clientHeight", {
    configurable: true,
    /** 中央表示が高さ不足で折りたたまれないよう標準の高さを返す。 */
    get: () => 720,
  });

  let columnsWidth = 1200;
  let actionDockHeight = 240;
  const origGetComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  dom.window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
    const base = origGetComputedStyle(el, pseudo);
    return new Proxy(base, {
      /** 最小幅・ドック高さ CSS 変数を返し、広幅(1200px)・単一列(500px)・ドック拡張を切り替えられるようにする。 */
      get(target, prop) {
        if (prop === "getPropertyValue") {
          return (name: string) => {
            if (name === "--session-region-min-width") return "360px";
            if (name === "--session-region-min-height") return "160px";
            if (name === "--session-header-dock-row-height") return "56px";
            if (name === "--session-action-dock-compact-height") return "44px";
            if (name === "--session-action-dock-height")
              return `${actionDockHeight}px`;
            if (name === "--session-dock-splitter-size") return "8px";
            return target.getPropertyValue(name);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }) as typeof dom.window.getComputedStyle;
  const origRect = dom.window.HTMLElement.prototype.getBoundingClientRect;
  dom.window.HTMLElement.prototype.getBoundingClientRect = function (
    this: HTMLElement,
  ) {
    if (this.classList.contains("session-concurrent-chat-columns")) {
      const effectiveWidth = this.closest("[hidden]") ? 0 : columnsWidth;
      return {
        top: 0,
        bottom: effectiveWidth > 0 ? 600 : 0,
        left: 0,
        right: effectiveWidth,
        width: effectiveWidth,
        height: effectiveWidth > 0 ? 600 : 0,
        x: 0,
        y: 0,
        /** JSON 表現はテストで使用しない。 */
        toJSON: () => ({}),
      };
    }
    return origRect.call(this);
  };

  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    Node: dom.window.Node,
    navigator: dom.window.navigator,
    ResizeObserver: StubResizeObserver,
    MutationObserver: dom.window.MutationObserver,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  })) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  Object.defineProperty(dom.window, "ResizeObserver", {
    value: StubResizeObserver,
  });

  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root: Root = createRoot(container);

  const targetChanges: Array<"main" | "auxiliary"> = [];
  const pageRequests: Array<{ sessionId: string; startIndex?: number }> = [];
  let dockCollapseCount = 0;
  const mainListRef = { current: null as HTMLDivElement | null };
  const auxListRef = { current: null as HTMLDivElement | null };
  const composerRef = { current: null as HTMLTextAreaElement | null };
  const sharedApi = {
    /** 未読込履歴のページ取得要求を記録し、要求位置の応答を返す。 */
    getConversationPage: async (
      sessionId: string,
      request?: { startIndex?: number },
    ) => {
      pageRequests.push({ sessionId, startIndex: request?.startIndex });
      return {
        sessionId,
        incarnationId: sessionId === "aux-1" ? "aux-inc-new" : "main-inc-1",
        startIndex: request?.startIndex ?? 0,
        totalCount: 120,
        hasOlder: false,
        hasNewer: false,
        messages: [
          {
            role: "assistant" as const,
            text: "Loaded target reply",
            historyIndex: 10,
          },
        ],
      };
    },
    /** ライブ実行状態なしを返す。 */
    getLiveSessionRun: async () => null,
    /** ライブ実行購読のダミー。 */
    subscribeLiveSessionRun: () => noop,
    /** キュー一覧は空を返す。 */
    listSessionTurnQueue: async () => [],
    /** キュー変更購読のダミー。 */
    onSessionTurnQueueChanged: () => noop,
    /** 未読メンション照会のダミー。 */
    getSessionUnreadUserMentions: async () => [],
    /** 既読通知のダミー。 */
    markSessionUserMentionRead: async () => true,
    /** 未読メンション購読のダミー。 */
    subscribeUserMentionsChanged: () => noop,
  };

  /** 指定の並列状態・世代・ジャンプ指示で ChatWindow を組み立てる。 */
  function buildWindow(input: {
    target: "main" | "auxiliary";
    auxIncarnationId: string;
    widthRatio?: number;
    isActionDockExpanded?: boolean;
    draft?: string;
    mainContent?: React.ReactNode;
    jump: {
      column: "main" | "auxiliary";
      sessionId: string;
      incarnationId: string;
      seq: number;
      token: number;
    } | null;
  }) {
    const mainColumnProps = createStaticTextConversationMessageColumnProps({
      sessionId: "main-1",
      characterId: "char-1",
      characterName: "Ririko",
      messages: [],
      messageListRef: mainListRef,
      isRunning: false,
    });
    const auxColumnProps = createStaticTextConversationMessageColumnProps({
      sessionId: "aux-1",
      characterId: "char-1",
      characterName: "Ririko",
      messages: [],
      messageListRef: auxListRef,
      isRunning: false,
    });
    return React.createElement(ChatWindow, {
      mode: "agent",
      isHeaderExpanded: false,
      headerProps: createStaticChatHeaderProps({
        taskTitle: "Main Task",
        isRunning: false,
      }),
      messageColumnProps: mainColumnProps,
      isActionDockExpanded: input.isActionDockExpanded ?? false,
      /** ドックの既存折りたたみ手順が呼ばれた回数を記録する。 */
      onCollapseActionDock: () => {
        dockCollapseCount += 1;
      },
      composerProps: createHiddenControlsTextChatComposerProps({
        draft: input.draft ?? "",
        isRunning: false,
        feedback: "",
        composerTextareaRef: composerRef,
        modelOptions: [],
        selectedModel: "gpt-5",
        selectedModelFallbackLabel: "GPT-5",
        reasoningOptions: [],
        selectedReasoningEffort: "medium",
        onDraftChange: noop,
        onDraftKeyDown: noop,
        onSendOrCancel: noop,
        onChangeModel: noop,
        onChangeReasoningEffort: noop,
      }),
      compactActionDockProps: createStaticTextChatCompactActionDockProps({
        onExpand: noop,
      }),
      isRightPaneVisible: false,
      rightPane: null,
      mainContent: input.mainContent,
      headerSplitter: null,
      actionDockSplitter: null,
      splitter: null,
      userMentionJump: input.jump,
      concurrentChats: {
        target: input.target,
        /** 入力先切替の呼出を記録する。 */
        onTargetChange: (next) => targetChanges.push(next),
        widthRatio: input.widthRatio ?? 0.5,
        onWidthRatioChange: noop,
        main: mainColumnProps,
        mainSession: {
          id: "main-1",
          incarnationId: "main-inc-1",
          messages: [
            { role: "assistant", text: "Main tail", historyIndex: 119 },
          ],
          messageCount: 120,
        },
        auxiliary: auxColumnProps,
        auxiliarySession: {
          id: "aux-1",
          incarnationId: input.auxIncarnationId,
          messages: [
            { role: "assistant", text: "Latest tail", historyIndex: 119 },
          ],
          messageCount: 120,
        },
        auxiliaryItems: [{ id: "aux-1", label: "Aux One" }],
        selectedAuxiliaryId: "aux-1",
        onSelectAuxiliary: noop,
        api: sharedApi,
      },
    });
  }

  try {
    // 1. 左右表示 (width=1200): target="main" のまま Aux へジャンプ。世代不一致時はジャンプ済みにせず、一致後にページ取得。
    columnsWidth = 1200;
    const jump1 = {
      column: "auxiliary" as const,
      sessionId: "aux-1",
      incarnationId: "aux-inc-new",
      seq: 10,
      token: 1,
    };
    await act(async () => {
      root.render(
        buildWindow({
          target: "main",
          auxIncarnationId: "aux-inc-old",
          jump: jump1,
        }),
      );
      await Promise.resolve();
    });
    assert.deepEqual(targetChanges, []);
    assert.equal(pageRequests.filter((r) => r.sessionId === "aux-1").length, 0);

    // 一致する世代に切り替わると、入力先 (target="main") を変えずに未読込ページを取得してジャンプする。
    await act(async () => {
      root.render(
        buildWindow({
          target: "main",
          auxIncarnationId: "aux-inc-new",
          jump: jump1,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.deepEqual(targetChanges, []);
    assert.equal(
      pageRequests.some((r) => r.sessionId === "aux-1"),
      true,
    );

    // 2. 単一列表示 (width=500 < 360+360+8): 隠れている Aux 列へ飛ぶとき、まず onTargetChange("auxiliary") で列を表示する。
    pageRequests.length = 0;
    columnsWidth = 500;
    await act(async () => {
      root.unmount();
    });
    const root2 = createRoot(container);
    const jump2 = {
      column: "auxiliary" as const,
      sessionId: "aux-1",
      incarnationId: "aux-inc-new",
      seq: 10,
      token: 2,
    };
    await act(async () => {
      root2.render(
        buildWindow({
          target: "main",
          auxIncarnationId: "aux-inc-new",
          jump: jump2,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(targetChanges.length >= 1, true);
    assert.equal(
      targetChanges.every((target) => target === "auxiliary"),
      true,
    );
    assert.equal(pageRequests.filter((r) => r.sessionId === "aux-1").length, 0);

    // 対象列が表に出てから初めて未読込ページを取得してジャンプする。
    await act(async () => {
      root2.render(
        buildWindow({
          target: "auxiliary",
          auxIncarnationId: "aux-inc-new",
          jump: jump2,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(
      pageRequests.some((r) => r.sessionId === "aux-1"),
      true,
    );
    await act(async () => {
      root2.unmount();
    });

    // 3. 標準寸法でドック拡張により中央が隠れているときは、非表示のままジャンプせず既存手順でドックを畳み、再表示後にジャンプする。
    pageRequests.length = 0;
    targetChanges.length = 0;
    dockCollapseCount = 0;
    columnsWidth = 1200;
    actionDockHeight = 600;
    const root3 = createRoot(container);
    const jump3 = {
      column: "auxiliary" as const,
      sessionId: "aux-1",
      incarnationId: "aux-inc-new",
      seq: 10,
      token: 3,
    };
    await act(async () => {
      root3.render(
        buildWindow({
          target: "main",
          auxIncarnationId: "aux-inc-new",
          isActionDockExpanded: true,
          draft: "keep this draft",
          jump: jump3,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(
      container
        .querySelector("section.session-work-surface")
        ?.hasAttribute("inert"),
      true,
    );
    assert.equal(dockCollapseCount, 1);
    assert.equal(pageRequests.filter((r) => r.sessionId === "aux-1").length, 0);
    assert.deepEqual(targetChanges, []);

    // ドックが畳まれて中央会話欄が再表示された時点で、入力先と下書きを保ったままジャンプする。
    await act(async () => {
      root3.render(
        buildWindow({
          target: "main",
          auxIncarnationId: "aux-inc-new",
          isActionDockExpanded: false,
          draft: "keep this draft",
          jump: jump3,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(
      container
        .querySelector("section.session-work-surface")
        ?.hasAttribute("inert"),
      false,
    );
    assert.equal(dockCollapseCount, 1);
    assert.deepEqual(targetChanges, []);
    assert.equal(
      container.querySelector<HTMLTextAreaElement>("textarea")?.value,
      "keep this draft",
    );
    assert.equal(
      pageRequests.some((r) => r.sessionId === "aux-1"),
      true,
    );

    // 4. ドックが開いたまま中央会話欄が見えている場合は、ドックを畳まず未読込の別返信へそのままジャンプする。
    pageRequests.length = 0;
    actionDockHeight = 240;
    const jump4 = {
      column: "auxiliary" as const,
      sessionId: "aux-1",
      incarnationId: "aux-inc-new",
      seq: 25,
      token: 4,
    };
    await act(async () => {
      root3.render(
        buildWindow({
          target: "main",
          auxIncarnationId: "aux-inc-new",
          isActionDockExpanded: true,
          draft: "keep this draft",
          jump: jump4,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(dockCollapseCount, 1);
    assert.equal(
      pageRequests.some((r) => r.sessionId === "aux-1"),
      true,
    );
    await act(async () => {
      root3.unmount();
    });

    // 5. 狭幅の単一列・Main表示のまま対象Aux選択済みで中央プレビュー(mainContent)に会話が隠れていた状態から
    // Auxメンションを開くとき、幅0でsplitと誤認してトークンを先消費せず、有効幅での単一列確定後に切替→一度だけジャンプする。
    pageRequests.length = 0;
    targetChanges.length = 0;
    columnsWidth = 500;
    const root4 = createRoot(container);
    const previewContent = React.createElement(
      "div",
      { "data-testid": "template-preview" },
      "Template Preview",
    );
    await act(async () => {
      root4.render(
        buildWindow({
          target: "main",
          auxIncarnationId: "aux-inc-new",
          mainContent: previewContent,
          jump: null,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    // プレビュー解除直後はまだレイアウト幅が0のまま届き、続くResizeObserverで狭幅500が確定する遷移を再現する。
    columnsWidth = 0;
    const jump5 = {
      column: "auxiliary" as const,
      sessionId: "aux-1",
      incarnationId: "aux-inc-new",
      seq: 40,
      token: 5,
    };
    await act(async () => {
      root4.render(
        buildWindow({
          target: "main",
          auxIncarnationId: "aux-inc-new",
          mainContent: undefined,
          jump: jump5,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(pageRequests.filter((r) => r.sessionId === "aux-1").length, 0);
    assert.deepEqual(targetChanges, []);

    columnsWidth = 500;
    await act(async () => {
      for (const cb of [...resizeCallbacks]) cb([]);
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.deepEqual(targetChanges, ["auxiliary"]);
    assert.equal(pageRequests.filter((r) => r.sessionId === "aux-1").length, 0);

    await act(async () => {
      root4.render(
        buildWindow({
          target: "auxiliary",
          auxIncarnationId: "aux-inc-new",
          mainContent: undefined,
          jump: jump5,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(pageRequests.filter((r) => r.sessionId === "aux-1").length, 1);

    // 同じトークンで再レンダーしても二重にジャンプしない。
    await act(async () => {
      root4.render(
        buildWindow({
          target: "auxiliary",
          auxIncarnationId: "aux-inc-new",
          mainContent: undefined,
          jump: jump5,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(pageRequests.filter((r) => r.sessionId === "aux-1").length, 1);

    // 6. 中央プレビュー解除後に広幅(1200)で左右表示が確定した場合は、入力先("main")を変えず一度だけAuxへジャンプする。
    pageRequests.length = 0;
    targetChanges.length = 0;
    await act(async () => {
      root4.render(
        buildWindow({
          target: "main",
          auxIncarnationId: "aux-inc-new",
          mainContent: previewContent,
          jump: null,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    columnsWidth = 0;
    const jump6 = {
      column: "auxiliary" as const,
      sessionId: "aux-1",
      incarnationId: "aux-inc-new",
      seq: 55,
      token: 6,
    };
    await act(async () => {
      root4.render(
        buildWindow({
          target: "main",
          auxIncarnationId: "aux-inc-new",
          mainContent: undefined,
          jump: jump6,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(pageRequests.filter((r) => r.sessionId === "aux-1").length, 0);

    columnsWidth = 1200;
    await act(async () => {
      for (const cb of [...resizeCallbacks]) cb([]);
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.deepEqual(targetChanges, []);
    assert.equal(pageRequests.filter((r) => r.sessionId === "aux-1").length, 1);

    // 7. Auxを完全に畳んだ(widthRatio=0)・Main表示・中央プレビュー中から、プレビュー解除と同描画で比率0.5へ戻してAuxジャンプする場合、
    // 比率0時の旧splitを残したまま幅確定前にトークンを消費せず、有効幅での単一列確定→Aux切替→一度だけジャンプする。
    pageRequests.length = 0;
    targetChanges.length = 0;
    columnsWidth = 500;
    await act(async () => {
      root4.render(
        buildWindow({
          target: "main",
          widthRatio: 0,
          auxIncarnationId: "aux-inc-new",
          mainContent: previewContent,
          jump: null,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    columnsWidth = 0;
    const jump7 = {
      column: "auxiliary" as const,
      sessionId: "aux-1",
      incarnationId: "aux-inc-new",
      seq: 65,
      token: 7,
    };
    await act(async () => {
      root4.render(
        buildWindow({
          target: "main",
          widthRatio: 0.5,
          auxIncarnationId: "aux-inc-new",
          mainContent: undefined,
          jump: jump7,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(pageRequests.filter((r) => r.sessionId === "aux-1").length, 0);
    assert.deepEqual(targetChanges, []);

    columnsWidth = 500;
    await act(async () => {
      for (const cb of [...resizeCallbacks]) cb([]);
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.deepEqual(targetChanges, ["auxiliary"]);
    assert.equal(pageRequests.filter((r) => r.sessionId === "aux-1").length, 0);

    await act(async () => {
      root4.render(
        buildWindow({
          target: "auxiliary",
          widthRatio: 0.5,
          auxIncarnationId: "aux-inc-new",
          mainContent: undefined,
          jump: jump7,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(pageRequests.filter((r) => r.sessionId === "aux-1").length, 1);

    // 8. 逆の Main を完全に畳んだ(widthRatio=1)・Aux表示・中央プレビュー中から、同描画で比率0.5へ戻してMainジャンプする場合も同じ規則が通る。
    pageRequests.length = 0;
    targetChanges.length = 0;
    columnsWidth = 500;
    await act(async () => {
      root4.render(
        buildWindow({
          target: "auxiliary",
          widthRatio: 1,
          auxIncarnationId: "aux-inc-new",
          mainContent: previewContent,
          jump: null,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    columnsWidth = 0;
    const jump8 = {
      column: "main" as const,
      sessionId: "main-1",
      incarnationId: "main-inc-1",
      seq: 70,
      token: 8,
    };
    await act(async () => {
      root4.render(
        buildWindow({
          target: "auxiliary",
          widthRatio: 0.5,
          auxIncarnationId: "aux-inc-new",
          mainContent: undefined,
          jump: jump8,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(
      pageRequests.filter((r) => r.sessionId === "main-1").length,
      0,
    );
    assert.deepEqual(targetChanges, []);

    columnsWidth = 500;
    await act(async () => {
      for (const cb of [...resizeCallbacks]) cb([]);
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.deepEqual(targetChanges, ["main"]);
    assert.equal(
      pageRequests.filter((r) => r.sessionId === "main-1").length,
      0,
    );

    await act(async () => {
      root4.render(
        buildWindow({
          target: "main",
          widthRatio: 0.5,
          auxIncarnationId: "aux-inc-new",
          mainContent: undefined,
          jump: jump8,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(
      pageRequests.filter((r) => r.sessionId === "main-1").length,
      1,
    );
    await act(async () => {
      root4.unmount();
    });
  } finally {
    for (const [key, desc] of saved.entries()) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
});

// @test-value v2
// kind = "regression"
// claim = "実際のInstructionsモーダル等で覆われている間はMentions遷移を保留し左右の既読監視も止め、モーダル閉鎖後に現行親子・世代を再確認して正しい返信だけ遷移・可視既読にする"
// oracle = { type = "contract", ref = "ISSUE-644" }
// fault = "モーダル表示中にAux選択を切り替えてポータルごと未保存編集を破棄する、またはモーダル背後の本文を既読にする"
// observable = "モーダル内の未保存入力値・Aux選択・既読IPC呼出・モーダル閉鎖後の遷移先と既読結果"
// observation_boundary = "component-behavior"
// scope = "Sessionモーダル保護（LaunchDialogShell / dialog[open]）とMentions保留再評価・左右既読停止"
// lifecycle = "permanent"
// impact = "Instructions等の未保存編集が消失し、モーダルに隠れて見ていない返信が既読になる"
// distinction = "純粋関数テストだけではdocument.bodyポータル描画のLaunchDialogShellとkey変更・MutationObserver連動を検証できない"
// @end-test-value
/** 実 Instructions モーダル（LaunchDialogShell）と確認 dialog で遷移保留・未保存保護・左右既読停止・閉鎖後再評価を検証する。 */
test("Instructionsモーダル編集中は選択・入力・未読を保ち閉鎖後に現行親子照合で正しい返信だけ遷移・既読にする", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const keys = [
    "window",
    "document",
    "Node",
    "HTMLElement",
    "HTMLDivElement",
    "HTMLTextAreaElement",
    "HTMLButtonElement",
    "ResizeObserver",
    "MutationObserver",
    "requestAnimationFrame",
    "cancelAnimationFrame",
  ] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }
  /** テスト用の空 ResizeObserver。 */
  class StubResizeObserver {
    /** 監視開始を無視する。 */
    observe() {}
    /** 監視解除を無視する。 */
    unobserve() {}
    /** 全監視解除を無視する。 */
    disconnect() {}
  }
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  /** テスト用 rAF をキューへ積む。 */
  const requestFrame: typeof requestAnimationFrame = (callback) => {
    frames.set(++frameId, callback);
    return frameId;
  };
  /** テスト用 cAF。 */
  const cancelFrame: typeof cancelAnimationFrame = (id) => {
    frames.delete(id);
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    Node: dom.window.Node,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    ResizeObserver: StubResizeObserver,
    MutationObserver: dom.window.MutationObserver,
    requestAnimationFrame: requestFrame,
    cancelAnimationFrame: cancelFrame,
  });
  Object.defineProperty(dom.window, "ResizeObserver", {
    value: StubResizeObserver,
  });
  Object.defineProperty(dom.window, "innerHeight", { value: 400 });
  Object.defineProperty(dom.window, "innerWidth", { value: 1000 });
  Object.defineProperty(dom.window.document, "hasFocus", {
    /** 前面フォーカス中を返す。 */
    value: () => true,
  });
  Object.defineProperty(dom.window.document, "visibilityState", {
    /** 可視状態を返す。 */
    get: () => "visible" as DocumentVisibilityState,
  });
  dom.window.requestAnimationFrame = requestFrame;
  dom.window.cancelAnimationFrame = cancelFrame;

  /** 指定矩形を作る。 */
  const rect = (top: number, bottom: number) => ({
    top,
    bottom,
    left: 0,
    right: 400,
    width: 400,
    height: bottom - top,
    x: 0,
    y: top,
    /** テスト未使用。 */
    toJSON: () => ({}),
  });
  /** キューに積まれた rAF とマイクロタスクを進める。 */
  const flushFrames = async () => {
    for (let round = 0; round < 4; round++) {
      await act(async () => {
        for (let i = 0; i < 6; i++) await Promise.resolve();
        const pending = [...frames.values()];
        frames.clear();
        for (const callback of pending) callback(0);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
    }
  };

  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root: Root = createRoot(container);

  const mainCaller = {
    sessionId: "main-1",
    incarnationId: "inc-main-1",
  };
  const auxSummaries = [
    {
      id: "aux-a",
      parentSessionId: "main-1",
      createdAt: "aux-inc-a",
    },
    {
      id: "aux-b",
      parentSessionId: "main-1",
      createdAt: "aux-inc-b",
    },
  ];
  const unreadBySession = new Map<string, UnreadSessionUserMention[]>([
    [
      "main-1",
      [
        {
          sessionId: "main-1",
          incarnationId: "inc-main-1",
          turnId: 51,
          assistantMessageSeq: 1,
        },
      ],
    ],
    [
      "aux-a",
      [
        {
          sessionId: "aux-a",
          incarnationId: "aux-inc-a",
          turnId: 52,
          assistantMessageSeq: 1,
        },
      ],
    ],
    [
      "aux-b",
      [
        {
          sessionId: "aux-b",
          incarnationId: "aux-inc-b",
          turnId: 53,
          assistantMessageSeq: 3,
        },
      ],
    ],
  ]);
  const acked: string[] = [];
  const readApi: SessionUserMentionReadApi = {
    /** 対象会話の未読メンション一覧を返す。 */
    getSessionUnreadUserMentions: async (sessionId) => [
      ...(unreadBySession.get(sessionId) ?? []),
    ],
    /** 既読になった会話と Turn を記録する。 */
    markSessionUserMentionRead: async (sessionId, incarnationId, turnId) => {
      acked.push(`${sessionId}:${incarnationId}:${turnId}`);
      unreadBySession.set(
        sessionId,
        (unreadBySession.get(sessionId) ?? []).filter(
          (entry) =>
            !(entry.incarnationId === incarnationId && entry.turnId === turnId),
        ),
      );
      return true;
    },
    /** テストでは明示的な外部通知を使わない。 */
    subscribeUserMentionsChanged: () => () => {},
  };

  let triggerIncomingNavigation:
    | ((request: {
        target: {
          kind: "auxiliary";
          sessionId: string;
          incarnationId: string;
          mainSessionId: string;
          mainIncarnationId: string;
        };
        turnId: number;
        assistantMessageSeq: number;
      }) => void)
    | null = null;
  let observedSelectedAux = "aux-a";
  let observedJump: UserMentionJumpRequest | null = null;

  /** SessionWindowApp と同じ key 構造の Instructions モーダルと左右既読監視を再現する。 */
  function ModalProtectionHarness() {
    const [selectedAuxId, setSelectedAuxId] = React.useState("aux-a");
    const [pendingNav, setPendingNav] = React.useState<{
      target: {
        kind: "auxiliary";
        sessionId: string;
        incarnationId: string;
        mainSessionId: string;
        mainIncarnationId: string;
      };
      turnId: number;
      assistantMessageSeq: number;
    } | null>(null);
    const [jump, setJump] = React.useState<UserMentionJumpRequest | null>(null);
    const jumpSeqRef = React.useRef(0);
    const hasActiveModal = useHasActiveWindowModal();
    const mainListRef = React.useRef<HTMLDivElement | null>(null);
    const auxListRef = React.useRef<HTMLDivElement | null>(null);
    observedSelectedAux = selectedAuxId;
    observedJump = jump;
    triggerIncomingNavigation = setPendingNav;

    const currentAux =
      auxSummaries.find((summary) => summary.id === selectedAuxId) ??
      auxSummaries[0]!;
    const instructionTarget = React.useMemo(
      () => ({
        kind: "auxiliary" as const,
        sessionId: currentAux.id,
        incarnationId: currentAux.createdAt,
        mainSessionId: mainCaller.sessionId,
        mainIncarnationId: mainCaller.incarnationId,
      }),
      [currentAux.createdAt, currentAux.id],
    );

    React.useEffect(() => {
      if (!pendingNav) return;
      const resolution = acceptUserMentionWindowNavigation({
        request: pendingNav,
        mainCaller,
        isBlockedByModal:
          hasActiveModal || hasActiveWindowModal(dom.window.document),
        auxiliarySummaries: auxSummaries,
        auxiliarySummariesLoading: false,
        isConversationHidden: false,
        /** 中央プレビューは閉じている想定。 */
        requestCentralSurfaceClose: () => true,
        /** 管理 Subagent 解除のダミー。 */
        clearManagedSubagentView: () => {},
        selectAuxiliarySession: setSelectedAuxId,
        auxiliaryWidthRatio: 0.5,
        /** 幅比率維持のダミー。 */
        setAuxiliaryWidthRatio: () => {},
        /** 一意なジャンプ番号を採番する。 */
        allocateToken: () => ++jumpSeqRef.current,
      });
      if (resolution.status === "defer") return;
      setPendingNav(null);
      if (resolution.status === "accept") {
        setJump(resolution.jump);
      }
    }, [hasActiveModal, pendingNav]);

    React.useEffect(() => {
      const mainList = mainListRef.current;
      if (!mainList) return;
      mainList.getBoundingClientRect = () => rect(0, 200);
      for (const el of mainList.querySelectorAll<HTMLElement>("*")) {
        el.getBoundingClientRect = () => rect(10, 50);
      }
      return observeSessionUserMentionRead({
        api: readApi,
        sessionId: "main-1",
        incarnationId: "inc-main-1",
        list: mainList,
        assistantMessageIndexes: new Map([[1, 0]]),
      });
    }, []);

    React.useEffect(() => {
      const auxList = auxListRef.current;
      if (!auxList) return;
      auxList.getBoundingClientRect = () => rect(0, 200);
      for (const el of auxList.querySelectorAll<HTMLElement>("*")) {
        el.getBoundingClientRect = () => rect(10, 50);
      }
      return observeSessionUserMentionRead({
        api: readApi,
        sessionId: currentAux.id,
        incarnationId: currentAux.createdAt,
        list: auxList,
        assistantMessageIndexes: new Map(
          currentAux.id === "aux-b" ? [[3, 0]] : [[1, 0]],
        ),
      });
    }, [currentAux.createdAt, currentAux.id]);

    const instructionsApi = React.useMemo(
      () => ({
        /** 既存の Instructions 本文を返す。 */
        getSessionInstructions: async () => "saved instruction",
        /** 保存 API のダミー。 */
        setSessionInstructions: async () => ({ byteLength: 0 }),
      }),
      [],
    );

    return React.createElement(
      "div",
      null,
      React.createElement(
        "div",
        { ref: mainListRef, id: "main-column" },
        React.createElement(
          "div",
          { className: "session-message-virtual-row", "data-index": "0" },
          React.createElement(
            "div",
            { "data-message-body": "true" },
            React.createElement(
              "div",
              { className: "message-body rich-text" },
              React.createElement("p", null, "Main visible mention"),
            ),
          ),
        ),
      ),
      React.createElement(
        "div",
        { ref: auxListRef, id: "aux-column" },
        React.createElement(
          "div",
          { className: "session-message-virtual-row", "data-index": "0" },
          React.createElement(
            "div",
            { "data-message-body": "true" },
            React.createElement(
              "div",
              { className: "message-body rich-text" },
              React.createElement(
                "p",
                null,
                currentAux.id === "aux-b"
                  ? "Aux B target reply"
                  : "Aux A visible mention",
              ),
            ),
          ),
        ),
      ),
      React.createElement(SessionInstructionsControl, {
        key: JSON.stringify(instructionTarget),
        api: instructionsApi,
        target: instructionTarget,
        title: currentAux.id === "aux-b" ? "Aux B" : "Aux A",
      }),
    );
  }

  try {
    // 最初にモーダルを開いた状態で描画するため、まずマウント直後に開く（既読フレームはまだ回さない）。
    await act(async () => {
      root.render(React.createElement(ModalProtectionHarness));
    });
    const openButton = dom.window.document.querySelector<HTMLButtonElement>(
      "button.composer-instructions-trigger",
    );
    assert.ok(openButton);
    await act(async () => {
      openButton.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // LaunchDialogShell が document.body にポータル描画され、テキスト入力できる。
    const textarea = dom.window.document.querySelector<HTMLTextAreaElement>(
      ".session-instructions-modal textarea",
    );
    assert.ok(textarea);
    const setTextareaValue = Object.getOwnPropertyDescriptor(
      dom.window.HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    assert.ok(setTextareaValue);
    await act(async () => {
      setTextareaValue.call(textarea, "unsaved aux-a draft");
      textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    assert.equal(textarea.value, "unsaved aux-a draft");

    // 1. モーダルに覆われている間は左右のメンション既読監視が停止し、どちらも既読にならない。
    await flushFrames();
    assert.deepEqual(acked, []);

    // 2. 編集中に Home から同じ親の Aux B への Mentions 遷移が来ても保留され、選択・未保存入力・未読を保つ。
    await act(async () => {
      triggerIncomingNavigation?.({
        target: {
          kind: "auxiliary",
          sessionId: "aux-b",
          incarnationId: "aux-inc-b",
          mainSessionId: "main-1",
          mainIncarnationId: "inc-main-1",
        },
        turnId: 53,
        assistantMessageSeq: 3,
      });
    });
    await flushFrames();
    assert.equal(observedSelectedAux, "aux-a");
    assert.equal(observedJump, null);
    assert.equal(
      dom.window.document.querySelector<HTMLTextAreaElement>(
        ".session-instructions-modal textarea",
      )?.value,
      "unsaved aux-a draft",
    );
    assert.deepEqual(acked, []);

    // 3. モーダルを Cancel で閉じると保留が再評価され、Aux B の正しい返信へ遷移して可視既読になる（Aux A は未読維持）。
    const cancelButton = Array.from(
      dom.window.document.querySelectorAll<HTMLButtonElement>(
        ".session-instructions-modal button",
      ),
    ).find((button) => button.textContent?.trim() === "Cancel");
    assert.ok(cancelButton);
    await act(async () => {
      cancelButton.click();
    });
    await flushFrames();
    assert.equal(
      dom.window.document.querySelector(".session-instructions-modal"),
      null,
    );
    assert.equal(observedSelectedAux, "aux-b");
    assert.deepEqual(observedJump, {
      column: "auxiliary",
      sessionId: "aux-b",
      incarnationId: "aux-inc-b",
      seq: 3,
      token: 1,
    });
    assert.deepEqual(acked, ["main-1:inc-main-1:51", "aux-b:aux-inc-b:53"]);
    assert.equal(unreadBySession.get("aux-a")?.length, 1);

    // 4. ネイティブ dialog[open] モーダル表示中も既読監視が止まり、閉じると再評価される。
    const conflictDialog = dom.window.document.createElement("dialog");
    conflictDialog.setAttribute("open", "");
    dom.window.document.body.appendChild(conflictDialog);
    unreadBySession.set("main-1", [
      {
        sessionId: "main-1",
        incarnationId: "inc-main-1",
        turnId: 54,
        assistantMessageSeq: 1,
      },
    ]);
    dom.window.dispatchEvent(new dom.window.Event("focus"));
    await flushFrames();
    assert.deepEqual(acked, ["main-1:inc-main-1:51", "aux-b:aux-inc-b:53"]);
    conflictDialog.removeAttribute("open");
    await flushFrames();
    assert.deepEqual(acked, [
      "main-1:inc-main-1:51",
      "aux-b:aux-inc-b:53",
      "main-1:inc-main-1:54",
    ]);

    await act(async () => {
      root.unmount();
    });
  } finally {
    for (const [key, desc] of saved.entries()) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
});

// @test-value v2
// kind = "regression"
// claim = "Previewの画像未読込・取得エラーの代替表示では既読にせず、正常読込後の表示や失敗画像のそばの確定本文・Source記述で既読にする"
// oracle = { type = "contract", ref = "ISSUE-644" }
// fault = "message-image-loadingやmessage-image-error、未完・失敗中imgを本文とみなして既読にする、または画像読込完了時に再確認しない"
// observable = "実MessageRichText描画に対するmarkSessionUserMentionReadの呼出タイミングと対象turnId"
// observation_boundary = "component-behavior"
// scope = "Preview画像状態（loading/error/ready）とSource表示でのメンション既読判定"
// lifecycle = "permanent"
// impact = "表示できていないエラー画像だけの返信が既読扱いになったり、遅延読込後に表示された画像返信が未読のまま残る"
// distinction = "静的HTMLモックではMarkdownImageのdisabled/aria-busy/error状態遷移とloadイベント連動を検証できない"
// @end-test-value
/** 実 MessageRichText / MarkdownImage を使い、画像未読込・失敗・正常読込後・共存本文・Source 表示の既読判定を検証する。 */
test("Previewの画像未読込・取得失敗では既読にせず正常読込後の表示や共存本文・Source記述で既読にする", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const keys = [
    "window",
    "document",
    "Node",
    "HTMLElement",
    "HTMLDivElement",
    "HTMLImageElement",
    "HTMLButtonElement",
    "ResizeObserver",
    "IntersectionObserver",
    "MutationObserver",
    "requestAnimationFrame",
    "cancelAnimationFrame",
  ] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }
  /** テスト用の空 ResizeObserver。 */
  class StubResizeObserver {
    /** 監視開始を無視する。 */
    observe() {}
    /** 監視解除を無視する。 */
    unobserve() {}
    /** 全監視解除を無視する。 */
    disconnect() {}
  }
  /** ローカル画像を即座に可視扱いで解決させる IntersectionObserver。 */
  class ImmediateIntersectionObserver {
    private readonly callback: IntersectionObserverCallback;
    /** コールバックを保持する。 */
    constructor(callback: IntersectionObserverCallback) {
      this.callback = callback;
    }
    /** 監視開始直後に交差済みとして通知する。 */
    observe(target: Element) {
      this.callback(
        [{ isIntersecting: true, target } as IntersectionObserverEntry],
        this as unknown as IntersectionObserver,
      );
    }
    /** 監視解除を無視する。 */
    unobserve() {}
    /** 全監視解除を無視する。 */
    disconnect() {}
  }
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  /** テスト用 rAF をキューへ積む。 */
  const requestFrame: typeof requestAnimationFrame = (callback) => {
    frames.set(++frameId, callback);
    return frameId;
  };
  /** テスト用 cAF。 */
  const cancelFrame: typeof cancelAnimationFrame = (id) => {
    frames.delete(id);
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    Node: dom.window.Node,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    HTMLImageElement: dom.window.HTMLImageElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    ResizeObserver: StubResizeObserver,
    IntersectionObserver: ImmediateIntersectionObserver,
    MutationObserver: dom.window.MutationObserver,
    requestAnimationFrame: requestFrame,
    cancelAnimationFrame: cancelFrame,
  });
  Object.defineProperty(dom.window, "ResizeObserver", {
    value: StubResizeObserver,
  });
  Object.defineProperty(dom.window, "IntersectionObserver", {
    value: ImmediateIntersectionObserver,
  });
  Object.defineProperty(dom.window, "innerHeight", { value: 400 });
  Object.defineProperty(dom.window, "innerWidth", { value: 600 });
  Object.defineProperty(dom.window.document, "hasFocus", {
    /** 前面フォーカス中を返す。 */
    value: () => true,
  });
  Object.defineProperty(dom.window.document, "visibilityState", {
    /** 可視状態を返す。 */
    get: () => "visible" as DocumentVisibilityState,
  });
  dom.window.requestAnimationFrame = requestFrame;
  dom.window.cancelAnimationFrame = cancelFrame;

  /** 可視矩形を作る。 */
  const rect = (top: number, bottom: number) => ({
    top,
    bottom,
    left: 0,
    right: 320,
    width: 320,
    height: bottom - top,
    x: 0,
    y: top,
    /** テスト未使用。 */
    toJSON: () => ({}),
  });
  /** 予約済み rAF とマイクロタスクを進める。 */
  const flushFrames = async () => {
    for (let round = 0; round < 4; round++) {
      await act(async () => {
        for (let i = 0; i < 6; i++) await Promise.resolve();
        const pending = [...frames.values()];
        frames.clear();
        for (const callback of pending) callback(0);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
    }
  };

  /** 画像ごとの解決結果を制御するモック resolver。 */
  const resolveImageSource = async (source: string) => {
    if (source === "missing.png") return null;
    if (source === "broken.png") return "data:image/png;base64,BROKEN";
    if (source === "ready.png") return "data:image/png;base64,READY";
    return null;
  };

  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root: Root = createRoot(container);

  /** 各画像状態の 5 行を描画する。 */
  const renderRows = () =>
    React.createElement(
      "div",
      { id: "image-list" },
      React.createElement(
        "div",
        { className: "session-message-virtual-row", "data-index": "0" },
        React.createElement(
          "div",
          { "data-message-body": "true" },
          React.createElement(MessageRichText, {
            forceFullRender: true,
            text: "![missing](missing.png)",
            resolveImageSource,
          }),
        ),
      ),
      React.createElement(
        "div",
        { className: "session-message-virtual-row", "data-index": "1" },
        React.createElement(
          "div",
          { "data-message-body": "true" },
          React.createElement(MessageRichText, {
            forceFullRender: true,
            text: "![broken](broken.png)",
            resolveImageSource,
          }),
        ),
      ),
      React.createElement(
        "div",
        { className: "session-message-virtual-row", "data-index": "2" },
        React.createElement(
          "div",
          { "data-message-body": "true" },
          React.createElement(MessageRichText, {
            forceFullRender: true,
            text: "![ready](ready.png)",
            resolveImageSource,
          }),
        ),
      ),
      React.createElement(
        "div",
        { className: "session-message-virtual-row", "data-index": "3" },
        React.createElement(
          "div",
          { "data-message-body": "true" },
          React.createElement(MessageRichText, {
            forceFullRender: true,
            text: "![missing](missing.png)\n\n失敗画像のそばの確定本文",
            resolveImageSource,
          }),
        ),
      ),
      React.createElement(
        "div",
        { className: "session-message-virtual-row", "data-index": "4" },
        React.createElement(
          "div",
          { "data-message-body": "true" },
          React.createElement(MessageRichText, {
            forceFullRender: true,
            displayMode: "source",
            text: "![missing](missing.png)",
            resolveImageSource,
          }),
        ),
      ),
    );

  let mentions: UnreadSessionUserMention[] = [
    {
      sessionId: "main-1",
      incarnationId: "inc-1",
      turnId: 41,
      assistantMessageSeq: 1,
    },
    {
      sessionId: "main-1",
      incarnationId: "inc-1",
      turnId: 42,
      assistantMessageSeq: 3,
    },
    {
      sessionId: "main-1",
      incarnationId: "inc-1",
      turnId: 43,
      assistantMessageSeq: 5,
    },
    {
      sessionId: "main-1",
      incarnationId: "inc-1",
      turnId: 44,
      assistantMessageSeq: 7,
    },
    {
      sessionId: "main-1",
      incarnationId: "inc-1",
      turnId: 45,
      assistantMessageSeq: 9,
    },
  ];
  const ackedTurns: number[] = [];
  /** 解除関数の初期値。 */
  let dispose = () => {};

  try {
    await act(async () => {
      root.render(renderRows());
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });

    const list = dom.window.document.getElementById("image-list")!;
    list.getBoundingClientRect = () => rect(0, 300);
    /** リスト配下の描画要素へ可視座標を与える。 */
    const assignVisibleRects = () => {
      for (const el of list.querySelectorAll<HTMLElement>("*")) {
        el.getBoundingClientRect = () => rect(10, 80);
      }
    };
    assignVisibleRects();

    // 行 0 は解決失敗で .message-image-error のみ。行 1・2 は読込未完（aria-busy="true" / disabled）。
    assert.ok(list.querySelector('[data-index="0"] .message-image-error'));
    const brokenShell = list.querySelector<HTMLElement>(
      '[data-index="1"] .message-image-shell',
    );
    const brokenImg = list.querySelector<HTMLImageElement>(
      '[data-index="1"] img.message-image',
    );
    const readyImg = list.querySelector<HTMLImageElement>(
      '[data-index="2"] img.message-image',
    );
    assert.ok(brokenShell);
    assert.ok(brokenImg);
    assert.ok(readyImg);
    assert.equal(brokenShell.getAttribute("aria-busy"), "true");
    assert.equal(
      brokenImg.closest<HTMLButtonElement>(".message-image-trigger")?.disabled,
      true,
    );
    assert.equal(
      readyImg.closest<HTMLButtonElement>(".message-image-trigger")?.disabled,
      true,
    );

    dispose = observeSessionUserMentionRead({
      api: {
        /** 未読一覧を返す。 */
        getSessionUnreadUserMentions: async () => [...mentions],
        /** 既読になった Turn を記録する。 */
        markSessionUserMentionRead: async (_s, _i, turnId) => {
          ackedTurns.push(turnId);
          mentions = mentions.filter((entry) => entry.turnId !== turnId);
          return true;
        },
        /** 変更購読のダミー。 */
        subscribeUserMentionsChanged: () => () => {},
      },
      sessionId: "main-1",
      incarnationId: "inc-1",
      list,
      assistantMessageIndexes: new Map([
        [1, 0],
        [3, 1],
        [5, 2],
        [7, 3],
        [9, 4],
      ]),
    });

    // 初回: 失敗画像のみの行 0 (turn 41) と読込未完の行 1・2 (turn 42, 43) は消えず、
    // 失敗画像のそばに確定本文がある行 3 (turn 44) と Source 記述の行 4 (turn 45) だけ既読になる。
    await flushFrames();
    assert.deepEqual(ackedTurns, [44, 45]);

    // 行 1 の画像が error になっても（.message-image-error + disabled）既読にならない。
    await act(async () => {
      brokenImg.dispatchEvent(new dom.window.Event("error"));
    });
    assignVisibleRects();
    await flushFrames();
    assert.ok(list.querySelector('[data-index="1"] .message-image-error'));
    assert.deepEqual(ackedTurns, [44, 45]);

    // 行 2 の画像が正常読込完了（load イベント → ready）すると、イベント経由で再確認され turn 43 が既読になる。
    Object.defineProperty(readyImg, "complete", {
      configurable: true,
      value: true,
    });
    Object.defineProperty(readyImg, "naturalWidth", {
      configurable: true,
      value: 320,
    });
    await act(async () => {
      readyImg.dispatchEvent(new dom.window.Event("load"));
    });
    assignVisibleRects();
    await flushFrames();
    assert.deepEqual(ackedTurns, [44, 45, 43]);
    assert.deepEqual(
      mentions.map((entry) => entry.turnId),
      [41, 42],
    );

    await act(async () => {
      root.unmount();
    });
  } finally {
    dispose();
    for (const [key, desc] of saved.entries()) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
});

// @test-value v2
// kind = "regression"
// claim = "PreviewのMermaid操作欄・エラーやコードのコピー操作ボタンだけ可視では既読にせず、図本体やフォールバック原文・コード本体が画面内に入って既読にする"
// oracle = { type = "contract", ref = "ISSUE-644" }
// fault = "Mermaidの倍率/Fit操作欄や描画・画像エラー、コードのコピーボタンを本文と誤認して図や原文が画面外のまま既読にする"
// observable = "図/原文と操作欄/エラーに別座標を与えた際のmarkSessionUserMentionRead呼出とturnId"
// observation_boundary = "component-behavior"
// scope = "MermaidViewport・Mermaidフォールバック・コードブロック操作欄のメンション既読判定"
// lifecycle = "permanent"
// impact = "図やフォールバック原文を見ていないのに操作欄やエラー表示だけで未読メンションが消化される"
// distinction = "送信カードや画像のテストではMermaidViewportのImageZoomControls・imageErrorsやMermaidフォールバック構造を検証できない"
// @end-test-value
/** 実 MermaidViewport とフォールバック・コードブロックで、操作欄／エラーと図／原文の可視範囲を区別して検証する。 */
test("PreviewのMermaid操作欄やエラーだけ可視では既読にせず図本体やフォールバック原文が画面内に入って既読にする", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const keys = [
    "window",
    "document",
    "Node",
    "Element",
    "HTMLElement",
    "SVGElement",
    "HTMLDivElement",
    "HTMLButtonElement",
    "ResizeObserver",
    "MutationObserver",
    "requestAnimationFrame",
    "cancelAnimationFrame",
  ] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }
  /** テスト用の空 ResizeObserver。 */
  class StubResizeObserver {
    /** 監視開始を無視する。 */
    observe() {}
    /** 監視解除を無視する。 */
    unobserve() {}
    /** 全監視解除を無視する。 */
    disconnect() {}
  }
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  /** テスト用 rAF をキューへ積む。 */
  const requestFrame: typeof requestAnimationFrame = (callback) => {
    frames.set(++frameId, callback);
    return frameId;
  };
  /** テスト用 cAF。 */
  const cancelFrame: typeof cancelAnimationFrame = (id) => {
    frames.delete(id);
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    Node: dom.window.Node,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    SVGElement: dom.window.SVGElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    ResizeObserver: StubResizeObserver,
    MutationObserver: dom.window.MutationObserver,
    requestAnimationFrame: requestFrame,
    cancelAnimationFrame: cancelFrame,
  });
  Object.defineProperty(dom.window, "ResizeObserver", {
    value: StubResizeObserver,
  });
  Object.defineProperty(dom.window, "innerHeight", { value: 100 });
  Object.defineProperty(dom.window, "innerWidth", { value: 400 });
  Object.defineProperty(dom.window.document, "hasFocus", {
    /** 前面フォーカス中を返す。 */
    value: () => true,
  });
  Object.defineProperty(dom.window.document, "visibilityState", {
    /** 可視状態を返す。 */
    get: () => "visible" as DocumentVisibilityState,
  });
  dom.window.requestAnimationFrame = requestFrame;
  dom.window.cancelAnimationFrame = cancelFrame;

  /** 上下座標からテスト用矩形を作る。 */
  const box = (top: number, bottom: number) => ({
    top,
    bottom,
    left: 0,
    right: 360,
    width: 360,
    height: Math.max(0, bottom - top),
    x: 0,
    y: top,
    /** テスト未使用。 */
    toJSON: () => ({}),
  });
  /** 予約済み rAF とマイクロタスクを進める。 */
  const flushFrames = async () => {
    for (let round = 0; round < 4; round++) {
      await act(async () => {
        for (let i = 0; i < 6; i++) await Promise.resolve();
        const pending = [...frames.values()];
        frames.clear();
        for (const callback of pending) callback(0);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
    }
  };

  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root: Root = createRoot(container);

  let mentions: UnreadSessionUserMention[] = [
    {
      sessionId: "main-1",
      incarnationId: "inc-1",
      turnId: 61,
      assistantMessageSeq: 1,
    },
    {
      sessionId: "main-1",
      incarnationId: "inc-1",
      turnId: 62,
      assistantMessageSeq: 3,
    },
    {
      sessionId: "main-1",
      incarnationId: "inc-1",
      turnId: 63,
      assistantMessageSeq: 5,
    },
  ];
  const ackedTurns: number[] = [];
  /** 解除関数の初期値。 */
  let dispose = () => {};

  try {
    await act(async () => {
      root.render(
        React.createElement(
          "div",
          { id: "mermaid-list" },
          React.createElement(
            "div",
            { className: "session-message-virtual-row", "data-index": "0" },
            React.createElement(
              "div",
              { "data-message-body": "true" },
              React.createElement(
                "div",
                { className: "message-body rich-text" },
                React.createElement(
                  "div",
                  { className: "message-code-block-shell mermaid" },
                  React.createElement(MermaidViewport, {
                    svg: '<svg viewBox="0 0 240 80"><g><text>Flow A to B</text></g></svg>',
                    imageErrors: [
                      {
                        nodeId: "node-1",
                        target: "missing.png",
                        message: "Image could not be resolved.",
                      },
                    ],
                  }),
                ),
              ),
            ),
          ),
          React.createElement(
            "div",
            { className: "session-message-virtual-row", "data-index": "1" },
            React.createElement(
              "div",
              { "data-message-body": "true" },
              React.createElement(
                "div",
                { className: "message-body rich-text" },
                React.createElement(
                  "div",
                  { className: "message-code-block-shell mermaid" },
                  React.createElement(
                    "div",
                    { className: "message-mermaid fallback" },
                    React.createElement(
                      "p",
                      { className: "message-mermaid-error" },
                      "Syntax error in mermaid diagram.",
                    ),
                    React.createElement(
                      "pre",
                      { className: "message-code-block" },
                      React.createElement(
                        "code",
                        { className: "message-inline-code language-mermaid" },
                        "graph TD\nA --> B",
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
          React.createElement(
            "div",
            { className: "session-message-virtual-row", "data-index": "2" },
            React.createElement(
              "div",
              { "data-message-body": "true" },
              React.createElement(
                "div",
                { className: "message-body rich-text" },
                React.createElement(
                  "div",
                  { className: "message-code-block-shell copyable" },
                  React.createElement(
                    "div",
                    { className: "message-code-block-actions" },
                    React.createElement(
                      "button",
                      {
                        className: "message-code-copy-button",
                        type: "button",
                      },
                      React.createElement("svg", { viewBox: "0 0 24 24" }),
                    ),
                  ),
                  React.createElement(
                    MarkdownPre,
                    null,
                    React.createElement("code", null, "const ready = true;"),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
      await Promise.resolve();
    });

    const list = dom.window.document.getElementById("mermaid-list")!;
    list.getBoundingClientRect = () => box(0, 100);

    let diagramBox = box(-80, -20);
    let fallbackSourceBox = box(120, 180);
    let codeBodyBox = box(120, 180);
    const controlsOrErrorBox = box(10, 40);

    // 行 0: 操作欄(.message-mermaid-controls)と画像エラー(.message-mermaid-error)は画面内、図本体は画面外。
    for (const el of list.querySelectorAll<Element>(
      '[data-index="0"] .message-mermaid-controls, [data-index="0"] .message-mermaid-controls *, [data-index="0"] .message-mermaid-error, [data-index="0"] .message-mermaid-error *',
    )) {
      el.getBoundingClientRect = () => controlsOrErrorBox;
    }
    for (const el of list.querySelectorAll<Element>(
      '[data-index="0"] .message-mermaid-viewport, [data-index="0"] .message-mermaid-canvas, [data-index="0"] svg, [data-index="0"] svg *',
    )) {
      el.getBoundingClientRect = () => diagramBox;
    }

    // 行 1: フォールバックエラーと <pre> 外枠の上端余白だけ画面内、原文 <code> は画面外。
    for (const el of list.querySelectorAll<Element>(
      '[data-index="1"] .message-mermaid-error, [data-index="1"] pre',
    )) {
      el.getBoundingClientRect = () => controlsOrErrorBox;
    }
    for (const el of list.querySelectorAll<Element>('[data-index="1"] code')) {
      el.getBoundingClientRect = () => fallbackSourceBox;
    }

    // 行 2: コピー操作欄(.message-code-block-actions)と <pre> 外枠だけ画面内、コード本体 <code> は画面外。
    for (const el of list.querySelectorAll<Element>(
      '[data-index="2"] .message-code-block-actions, [data-index="2"] .message-code-block-actions *, [data-index="2"] pre',
    )) {
      el.getBoundingClientRect = () => controlsOrErrorBox;
    }
    for (const el of list.querySelectorAll<Element>('[data-index="2"] code')) {
      el.getBoundingClientRect = () => codeBodyBox;
    }

    dispose = observeSessionUserMentionRead({
      api: {
        /** 未読一覧を返す。 */
        getSessionUnreadUserMentions: async () => [...mentions],
        /** 既読になった Turn を記録する。 */
        markSessionUserMentionRead: async (_s, _i, turnId) => {
          ackedTurns.push(turnId);
          mentions = mentions.filter((entry) => entry.turnId !== turnId);
          return true;
        },
        /** 変更購読のダミー。 */
        subscribeUserMentionsChanged: () => () => {},
      },
      sessionId: "main-1",
      incarnationId: "inc-1",
      list,
      assistantMessageIndexes: new Map([
        [1, 0],
        [3, 1],
        [5, 2],
      ]),
    });

    // 操作欄・エラーだけ画面内では 3 件とも既読にならない。
    await flushFrames();
    assert.deepEqual(ackedTurns, []);

    // 行 0 の図本体(<svg>)が画面内に入ると turn 61 だけ既読になる。
    diagramBox = box(10, 60);
    list.dispatchEvent(new dom.window.Event("scroll"));
    await flushFrames();
    assert.deepEqual(ackedTurns, [61]);

    // 行 1 のフォールバック原文が画面内に入ると turn 62 だけ既読になる。
    fallbackSourceBox = box(10, 60);
    list.dispatchEvent(new dom.window.Event("scroll"));
    await flushFrames();
    assert.deepEqual(ackedTurns, [61, 62]);

    // 行 2 のコード本体が画面内に入ると turn 63 が既読になる。
    codeBodyBox = box(10, 60);
    list.dispatchEvent(new dom.window.Event("scroll"));
    await flushFrames();
    assert.deepEqual(ackedTurns, [61, 62, 63]);

    await act(async () => {
      root.unmount();
    });
  } finally {
    dispose();
    for (const [key, desc] of saved.entries()) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
});

// @test-value v2
// kind = "regression"
// claim = "Mermaidフォールバックのpre枠のみ・PDF読込中フレームのみ・HTMLエラーのみでは既読にせず、実テキストRangeや作者の元リンクが画面内に入った時だけ可視と判定する"
// oracle = { type = "contract", ref = "ISSUE-644" }
// fault = "pre枠の矩形やRangeゼロ時の外枠フォールバック、または.message-file-preview-auxiliary内のiframe・Reload・エラー表示だけで既読にする"
// observable = "isConfirmedAssistantBodyVisibleの真偽値（枠/補助領域のみ可視・Range0x0・実原文/元リンク可視の対比）"
// observation_boundary = "component-behavior"
// scope = "Mermaidフォールバック枠のRange厳密判定とMarkdownFilePreviewFrame補助領域の境界除外"
// lifecycle = "permanent"
// impact = "原文や参照リンクを見ていないのに余白枠や読込中iframe・エラー表示だけで未読メンションが消化される"
// distinction = "JSDOMのRange未実装フォールバックだけでは実Chrome相当のRangeゼロ非フォールバックやMarkdownFilePreviewFrameのHTML/PDF補助領域境界を検証できない"
// @end-test-value
/** 本番の isConfirmedAssistantBodyVisible を直接呼び、Mermaid 枠のみ・PDF 読込中・HTML エラーの3例と実本文可視を検証する。 */
test("Mermaid枠のみ・PDF読込中フレームのみ・HTMLエラーのみでは可視にせず実テキストRangeや元リンク表示で可視にする", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const keys = [
    "window",
    "document",
    "Node",
    "Element",
    "HTMLElement",
    "HTMLDivElement",
    "HTMLButtonElement",
  ] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    Node: dom.window.Node,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
  });
  Object.defineProperty(dom.window, "innerHeight", { value: 100 });
  Object.defineProperty(dom.window, "innerWidth", { value: 400 });
  Object.defineProperty(dom.window.document, "hasFocus", {
    /** 前面フォーカス中を返す。 */
    value: () => true,
  });
  Object.defineProperty(dom.window.document, "visibilityState", {
    /** 可視状態を返す。 */
    get: () => "visible" as DocumentVisibilityState,
  });

  /** 上下座標から矩形を作る。 */
  const box = (top: number, bottom: number) => ({
    top,
    bottom,
    left: 0,
    right: 360,
    width: bottom > top ? 360 : 0,
    height: Math.max(0, bottom - top),
    x: 0,
    y: top,
    /** テスト未使用。 */
    toJSON: () => ({}),
  });

  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root: Root = createRoot(container);
  /** テスト用の空コールバック。 */
  const noop = () => {};

  try {
    await act(async () => {
      root.render(
        React.createElement(
          "div",
          { id: "boundary-list" },
          React.createElement(
            "div",
            { className: "session-message-virtual-row", "data-index": "0" },
            React.createElement(
              "div",
              { "data-message-body": "true" },
              React.createElement(
                "div",
                { className: "message-body rich-text" },
                React.createElement(
                  "div",
                  { className: "message-mermaid fallback" },
                  React.createElement(
                    "p",
                    { className: "message-mermaid-error" },
                    "Failed to render Mermaid diagram.",
                  ),
                  React.createElement(
                    "pre",
                    { className: "message-code-block" },
                    React.createElement(
                      "code",
                      { className: "message-inline-code language-mermaid" },
                      "graph TD\nA --> B",
                    ),
                  ),
                ),
              ),
            ),
          ),
          React.createElement(
            "div",
            { className: "session-message-virtual-row", "data-index": "1" },
            React.createElement(
              "div",
              { "data-message-body": "true" },
              React.createElement(
                "div",
                { className: "message-body rich-text" },
                React.createElement("p", null, "PDF 参照の元本文"),
                React.createElement(MarkdownFilePreviewFrame, {
                  path: "docs/report.pdf",
                  href: "docs/report.pdf",
                  link: "report.pdf",
                  format: "PDF",
                  loading: true,
                  reloading: false,
                  onReload: noop,
                  children: [
                    React.createElement("iframe", {
                      key: "frame",
                      title: "Loading PDF",
                      src: "about:blank",
                    }),
                    React.createElement(
                      "span",
                      {
                        key: "placeholder",
                        className: "message-file-preview-placeholder",
                      },
                      "Loading PDF",
                    ),
                  ],
                }),
              ),
            ),
          ),
          React.createElement(
            "div",
            { className: "session-message-virtual-row", "data-index": "2" },
            React.createElement(
              "div",
              { "data-message-body": "true" },
              React.createElement(
                "div",
                { className: "message-body rich-text" },
                React.createElement("p", null, "HTML 参照の元本文"),
                React.createElement(MarkdownFilePreviewFrame, {
                  path: "docs/demo.html",
                  href: "docs/demo.html",
                  link: "demo.html",
                  format: "HTML",
                  loading: false,
                  reloading: false,
                  onReload: noop,
                  children: React.createElement(
                    "span",
                    {
                      className: "message-file-preview-placeholder",
                      role: "alert",
                    },
                    "The HTML file could not be read.",
                  ),
                }),
              ),
            ),
          ),
        ),
      );
    });

    const list = dom.window.document.getElementById("boundary-list")!;
    list.getBoundingClientRect = () => box(0, 100);
    const indexes = new Map([
      [1, 0],
      [3, 1],
      [5, 2],
    ]);

    const visibleBox = box(10, 60);
    const offscreenBox = box(-60, -20);
    const zeroBox = box(0, 0);

    // 1. Mermaid 枠のみ: <pre> 外枠とエラーは画面内、原文 <code> は画面外（Range API なしでも pre 枠へ遡らない）。
    const mermaidPre = list.querySelector<HTMLElement>('[data-index="0"] pre')!;
    const mermaidCode = list.querySelector<HTMLElement>(
      '[data-index="0"] code',
    )!;
    const mermaidError = list.querySelector<HTMLElement>(
      '[data-index="0"] .message-mermaid-error',
    )!;
    mermaidPre.getBoundingClientRect = () => visibleBox;
    mermaidError.getBoundingClientRect = () => visibleBox;
    mermaidCode.getBoundingClientRect = () => zeroBox;
    assert.equal(
      isConfirmedAssistantBodyVisible({
        list,
        assistantMessageIndexes: indexes,
        assistantMessageSeq: 1,
      }),
      false,
    );

    // 実 Chrome 相当で Range 矩形 API がある場合:
    // - Range が画面外または 0x0 なら、外枠 <pre> や <code> が画面内でも絶対にフォールバックしない。
    let mermaidRangeRect = box(120, 160);
    const origCreateRange = dom.window.document.createRange.bind(
      dom.window.document,
    );
    dom.window.document.createRange = () => {
      const range = origCreateRange();
      let selected: Node | null = null;
      const origSelect = range.selectNodeContents.bind(range);
      /** 選択対象ノードを記録する。 */
      range.selectNodeContents = (target: Node) => {
        selected = target;
        origSelect(target);
      };
      /** 対象テキストごとの実 Range 矩形を返す。 */
      range.getClientRects = (() => {
        if (selected === mermaidCode.firstChild) {
          return mermaidRangeRect.height > 0 ? [mermaidRangeRect] : [];
        }
        const parent = selected?.parentElement;
        const rect = parent?.getBoundingClientRect();
        return rect && rect.height > 0 ? [rect] : [];
      }) as unknown as Range["getClientRects"];
      /** 外接矩形を返す。 */
      range.getBoundingClientRect = (() =>
        selected === mermaidCode.firstChild
          ? mermaidRangeRect
          : (selected?.parentElement?.getBoundingClientRect() ??
            zeroBox)) as unknown as Range["getBoundingClientRect"];
      return range;
    };
    mermaidCode.getBoundingClientRect = () => visibleBox;
    assert.equal(
      isConfirmedAssistantBodyVisible({
        list,
        assistantMessageIndexes: indexes,
        assistantMessageSeq: 1,
      }),
      false,
    );
    mermaidRangeRect = zeroBox;
    assert.equal(
      isConfirmedAssistantBodyVisible({
        list,
        assistantMessageIndexes: indexes,
        assistantMessageSeq: 1,
      }),
      false,
    );
    // テキスト Range 自体が画面内に入って初めて可視。
    mermaidRangeRect = box(20, 40);
    assert.equal(
      isConfirmedAssistantBodyVisible({
        list,
        assistantMessageIndexes: indexes,
        assistantMessageSeq: 1,
      }),
      true,
    );

    // 2. PDF 読込中フレームのみ: 補助領域(.message-file-preview-auxiliary: Reload・iframe・Loading)は画面内、元本文・参照リンクは画面外。
    let pdfLinkBox = offscreenBox;
    const pdfParagraph = list.querySelector<HTMLElement>('[data-index="1"] p')!;
    const pdfLink = list.querySelector<HTMLElement>('[data-index="1"] a')!;
    pdfParagraph.getBoundingClientRect = () => offscreenBox;
    pdfLink.getBoundingClientRect = () => pdfLinkBox;
    for (const aux of list.querySelectorAll<Element>(
      '[data-index="1"] .message-file-preview-auxiliary, [data-index="1"] .message-file-preview-auxiliary *',
    )) {
      aux.getBoundingClientRect = () => visibleBox;
    }
    assert.equal(
      isConfirmedAssistantBodyVisible({
        list,
        assistantMessageIndexes: indexes,
        assistantMessageSeq: 3,
      }),
      false,
    );
    // 作者が記述した参照リンクが画面内に入ると可視。
    pdfLinkBox = box(10, 30);
    assert.equal(
      isConfirmedAssistantBodyVisible({
        list,
        assistantMessageIndexes: indexes,
        assistantMessageSeq: 3,
      }),
      true,
    );

    // 3. HTML エラーのみ: 補助領域(.message-file-preview-auxiliary: Reload・エラー表示)は画面内、元本文・参照リンクは画面外。
    let htmlLinkBox = offscreenBox;
    const htmlParagraph =
      list.querySelector<HTMLElement>('[data-index="2"] p')!;
    const htmlLink = list.querySelector<HTMLElement>('[data-index="2"] a')!;
    htmlParagraph.getBoundingClientRect = () => offscreenBox;
    htmlLink.getBoundingClientRect = () => htmlLinkBox;
    for (const aux of list.querySelectorAll<Element>(
      '[data-index="2"] .message-file-preview-auxiliary, [data-index="2"] .message-file-preview-auxiliary *',
    )) {
      aux.getBoundingClientRect = () => visibleBox;
    }
    assert.equal(
      isConfirmedAssistantBodyVisible({
        list,
        assistantMessageIndexes: indexes,
        assistantMessageSeq: 5,
      }),
      false,
    );
    // 作者が記述した参照リンクが画面内に入ると可視。
    htmlLinkBox = box(10, 30);
    assert.equal(
      isConfirmedAssistantBodyVisible({
        list,
        assistantMessageIndexes: indexes,
        assistantMessageSeq: 5,
      }),
      true,
    );

    await act(async () => {
      root.unmount();
    });
  } finally {
    for (const [key, desc] of saved.entries()) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
});
