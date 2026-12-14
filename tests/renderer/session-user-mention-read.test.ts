import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";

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
import { resolveMainMentionJumpFrame } from "../../src/chat/conversation/user-mention-navigation.js";
import { ALL_MAIN_THREADS_ID } from "../../src/chat/conversation/use-main-conversation-threads.js";
import { ConversationMessageColumn } from "../../src/chat/conversation-message-column.js";
import React, { act } from "react";
import type { Root } from "react-dom/client";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** 2件の仮想行とフォーカス・可視位置を制御できる DOM 検証環境を作る。 */
function createHarness() {
  const dom = new JSDOM(
    '<!doctype html><div id="list">' +
      '<div class="session-message-virtual-row" data-index="0"><div data-message-body="true">First mention reply</div></div>' +
      '<div class="session-message-virtual-row" data-index="1"><div data-message-body="true">Second mention reply</div></div>' +
      "</div>",
    { pretendToBeVisual: true },
  );
  const list = dom.window.document.getElementById("list")!;
  const bodies = [...list.querySelectorAll<HTMLElement>("[data-message-body]")];
  const state = {
    focused: true,
    visibilityState: "visible" as DocumentVisibilityState,
    tops: [600, 900],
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
  bodies[0]!.getBoundingClientRect = () => rect(state.tops[0]!, 80);
  bodies[1]!.getBoundingClientRect = () => rect(state.tops[1]!, 80);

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
    /** 既読化を記録し、テスト側の未読配列から取り除く。 */
    markSessionUserMentionRead: async (sessionId, incarnationId, turnId) => {
      acknowledgements.push([sessionId, incarnationId, turnId]);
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
    bodies,
    state,
    acknowledgements,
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
// claim = "複数未読メンションは前面フォーカス・可視タブで確定本文が見えた分だけ個別に既読になり、非フォーカス・非表示・pending・折りたたみpreviewでは消えない"
// oracle = { type = "contract", ref = "ISSUE-644" }
// fault = "読み込み済みや裏表示・折りたたみpreviewで既読になる、または1件見ただけで他の未読メンションまで消える"
// observable = "スクロール・フォーカス・DOM変化に応じた markSessionUserMentionRead の呼出履歴"
// observation_boundary = "component-behavior"
// scope = "同一会話内の複数未読メンションの個別可視既読observer"
// lifecycle = "permanent"
// impact = "未確認のメンション返信が意図せず消える、または閲覧後も残り続ける"
// distinction = "Main単体テストではDOMのviewport交差・折りたたみpreview・pending本文除外を検証できない"
// @end-test-value
/** 複数未読の個別既読と、非フォーカス・非表示・pending・折りたたみ除外を検証する。 */
test("複数未読メンションは見えた確定本文の分だけ個別に既読になる", async () => {
  const h = createHarness();
  try {
    // 初期状態は2件ともviewport外なので既読にならない。
    await h.settle();
    assert.deepEqual(h.acknowledgements, []);

    // 1件目がviewport内でも、非フォーカスまたは非表示なら既読にならない。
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

    // pending 本文や折りたたみプレビューでは既読にならない。
    h.state.visibilityState = "visible";
    h.bodies[0]!.setAttribute("data-pending-message-body", "true");
    h.scroll();
    await h.settle();
    assert.deepEqual(h.acknowledgements, []);

    h.bodies[0]!.removeAttribute("data-pending-message-body");
    const collapsed = h.dom.window.document.createElement("p");
    collapsed.className = "message-collapsed-preview";
    collapsed.textContent = "Collapsed preview";
    h.bodies[0]!.replaceChildren(collapsed);
    await h.settle();
    assert.deepEqual(h.acknowledgements, []);

    // 手動展開して確定本文が見えたら、1件目 (turn 10) だけ既読になり、2件目 (turn 12) は残る。
    h.bodies[0]!.textContent = "Expanded full mention reply";
    await h.settle();
    assert.deepEqual(h.acknowledgements, [["main-1", "inc-1", 10]]);
    assert.deepEqual(
      h.state.mentions.map((item) => item.turnId),
      [12],
    );

    // スクロールして2件目が viewport に入ったら 2 件目も既読になる。
    h.state.tops[1] = 40;
    h.scroll();
    await h.settle();
    assert.deepEqual(h.acknowledgements, [
      ["main-1", "inc-1", 10],
      ["main-1", "inc-1", 12],
    ]);

    // 解除後は新しい未読が来ても既読通知を送らない。
    h.close();
    h.state.mentions = [
      {
        sessionId: "main-1",
        incarnationId: "inc-1",
        turnId: 13,
        assistantMessageSeq: 4,
      },
    ];
    h.emitChanged({ sessionIds: ["main-1"] });
    h.focus();
    h.scroll();
    await h.settle();
    assert.equal(h.acknowledgements.length, 2);
  } finally {
    h.close();
  }
});

// @test-value v2
// kind = "contract"
// claim = "Mainのメンション返信ジャンプはALL表示や一致枠をそのまま維持し、別枠表示中だけ対象seqを含む枠またはALLへ切り替える"
// oracle = { type = "contract", ref = "ISSUE-644" }
// fault = "子Session枠に属するメンションへ飛べない、またはALL表示中や一致枠表示中に不要な枠切替を起こす"
// observable = "resolveMainMentionJumpFrame が返す切替先枠IDまたはnull"
// observation_boundary = "unit-logic"
// scope = "Main会話枠とメンションジャンプの切替判定"
// lifecycle = "permanent"
// impact = "別会話枠にあるメンション返信へ到達できない"
// distinction = "スクロール単体ではMain Conversation Switcherの枠選択ルールを検証できない"
// @end-test-value
/** Main の別会話枠にいるときだけ対象枠または ALL へ切り替える判定を検証する。 */
test("Main会話枠の切替判定は一致枠とALLを維持し別枠時だけ切替先を返す", () => {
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

  // ALL 表示（frameMessageIndexes が未定義）はそのまま維持。
  assert.equal(resolveMainMentionJumpFrame({ projection, seq: 4 }), null);
  // 既に一致する枠を表示中なら切替不要。
  assert.equal(
    resolveMainMentionJumpFrame({
      frameMessageIndexes: [3, 4],
      projection,
      seq: 4,
    }),
    null,
  );
  // 初期枠を表示中に子枠の返信へ飛ぶときは子枠へ切替。
  assert.equal(
    resolveMainMentionJumpFrame({
      frameMessageIndexes: [0, 1, 2],
      projection,
      seq: 4,
    }),
    childKey,
  );
  // 子枠を表示中に初期枠の返信へ飛ぶときは初期枠 ("") へ切替。
  assert.equal(
    resolveMainMentionJumpFrame({
      frameMessageIndexes: [3, 4],
      projection,
      seq: 2,
    }),
    "",
  );
  // どの個別枠にも属さない seq は ALL へ切替。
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
// claim = "ConversationMessageColumnは入力先(isContentActive)がfalseでも可視(canObserveRead=true)なら未読メンションと通常結果の既読監視を有効にし、canObserveRead=falseなら停止する"
// oracle = { type = "contract", ref = "ISSUE-644" }
// fault = "MainとAuxiliaryの左右表示で入力先でない側の既読監視が止まり、見えている本文の未読メンションが消えない"
// observable = "isContentActive=false かつ canObserveRead=true/false に対する getSessionUnreadUserMentions と getUnreadSessionResult の呼出回数"
// observation_boundary = "component-behavior"
// scope = "左右分割表示における入力先と既読可視監視の分離"
// lifecycle = "permanent"
// impact = "左右に並べて閲覧している非アクティブ列のメンション既読が消化されない"
// distinction = "observer単体テストではConversationMessageColumnとisContentActive/canObserveReadの結線を検証できない"
// @end-test-value
/** 入力先でない側でも可視なら既読監視が動き、不可視なら止まることを検証する。 */
test("ConversationMessageColumnは入力先と可視性を分けて既読監視を制御する", async () => {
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
  const api = {
    /** 未読メンション照会回数を記録する。 */
    getSessionUnreadUserMentions: async () => {
      mentionReads += 1;
      return [];
    },
    /** 既読通知のダミー。 */
    markSessionUserMentionRead: async () => true,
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

  /** テスト用の空コールバック。 */
  const noop = () => {};

  /** 指定の入力先・可視性で会話列を描画する要素を作る。 */
  function renderColumn(canObserveRead: boolean) {
    return React.createElement(ConversationMessageColumn, {
      session: {
        id: "aux-1",
        incarnationId: "aux-inc-1",
        messages: [{ role: "assistant", text: "Visible auxiliary reply" }],
        messageCount: 1,
      },
      messageSourceKind: "auxiliary",
      enabled: true,
      canObserveRead,
      api,
      baseProps: {
        sessionId: "aux-1",
        isContentActive: false,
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
        messages: [{ role: "assistant", text: "Visible auxiliary reply" }],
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
    // 不可視 (canObserveRead=false) なら監視は動かない。
    await act(async () => {
      root.render(renderColumn(false));
      await Promise.resolve();
    });
    assert.equal(mentionReads, 0);
    assert.equal(resultReads, 0);

    // 入力先でなくても (isContentActive=false)、可視 (canObserveRead=true) なら監視が始まる。
    await act(async () => {
      root.render(renderColumn(true));
      await Promise.resolve();
    });
    assert.equal(mentionReads, 1);
    assert.equal(resultReads, 1);
  } finally {
    await act(async () => {
      root.unmount();
    });
    Object.assign(globalThis, saved);
    dom.window.close();
  }
});
