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
  observeSessionUserMentionRead,
  type SessionUserMentionReadApi,
} from "../../src/chat/conversation/observe-session-user-mention-read.js";
import {
  acceptUserMentionWindowNavigation,
  resolveMainMentionJumpFrame,
} from "../../src/chat/conversation/user-mention-navigation.js";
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
      '<div class="message-body rich-text" id="image-root"><img id="reply-image" alt="Diagram" /></div>' +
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
  dom.window.document.getElementById("reply-image")!.getBoundingClientRect =
    () => replyImageBox;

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

  // 未保存確認で拒否されたら、管理 Subagent 解除・Aux 選択・幅変更を一切行わない。
  const rejectedSteps: string[] = [];
  const rejected = acceptUserMentionWindowNavigation({
    request: auxRequest,
    mainCaller,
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
  assert.equal(rejected, null);
  assert.deepEqual(rejectedSteps, ["confirm-close"]);

  // 受理時は、未保存確認 → 管理 Subagent 解除 → Aux 選択 → 隠れた列の表示、の順で実行する。
  const acceptedSteps: string[] = [];
  const accepted = acceptUserMentionWindowNavigation({
    request: auxRequest,
    mainCaller,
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
    column: "auxiliary",
    sessionId: "aux-2",
    incarnationId: "aux-inc-2",
    seq: 3,
    token: 5,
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
  /** テスト用の空 ResizeObserver。 */
  class StubResizeObserver {
    /** 監視開始を無視する。 */
    observe() {}
    /** 監視解除を無視する。 */
    unobserve() {}
    /** 全監視解除を無視する。 */
    disconnect() {}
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
  const origGetComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  dom.window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
    const base = origGetComputedStyle(el, pseudo);
    return new Proxy(base, {
      /** 最小幅 CSS 変数を返し、広幅(1200px)と単一列(500px)を切り替えられるようにする。 */
      get(target, prop) {
        if (prop === "getPropertyValue") {
          return (name: string) => {
            if (name === "--session-region-min-width") return "360px";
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
      return {
        top: 0,
        bottom: 600,
        left: 0,
        right: columnsWidth,
        width: columnsWidth,
        height: 600,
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
      isActionDockExpanded: false,
      composerProps: createHiddenControlsTextChatComposerProps({
        draft: "",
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
      headerSplitter: null,
      actionDockSplitter: null,
      splitter: null,
      userMentionJump: input.jump,
      concurrentChats: {
        target: input.target,
        /** 入力先切替の呼出を記録する。 */
        onTargetChange: (next) => targetChanges.push(next),
        widthRatio: 0.5,
        onWidthRatioChange: noop,
        main: mainColumnProps,
        mainSession: {
          id: "main-1",
          incarnationId: "main-inc-1",
          messages: [{ role: "assistant", text: "Main tail", historyIndex: 0 }],
          messageCount: 1,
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
  } finally {
    for (const [key, desc] of saved.entries()) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
});
