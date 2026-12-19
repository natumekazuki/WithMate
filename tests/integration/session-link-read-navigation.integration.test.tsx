import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { getSessionIncarnationId } from "../../src-shared/session/session-state.js";
import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import type { UnreadSessionResult } from "../../src-shared/session/session-turn-state.js";
import {
  createSessionWindowDom,
  loadBenchmarkWindowApi,
  loadSessionWindowApp,
} from "../support/session-window-fixture.js";

// @test-value v2
// kind = "contract"
// claim = "Markdown で開いた同じ窓でも、通常の Mentions 遷移を受理し、指定の返信本文が見えた時だけ未読を解除する"
// oracle = { type = "contract", ref = "src/app/SessionWindowApp.tsx: Session navigation and read observation" }
// fault = "Markdown だけで既読になる、または Mentions 遷移後も停止したままになる。モーダル・別世代・見えない返信で早く解除する"
// observable = "実 SessionWindowApp の保存済み本文、Mentions の既読 IPC と対象 Turn"
// observation_boundary = "consumer"
// scope = "Session Window の Markdown 開窓、Mentions 通常遷移、実会話の可視監視"
// lifecycle = "permanent"
// @end-test-value
/** 保存済み返信の見える範囲と二種類の通常購読を使い、実 Window の既読処理を確かめる。 */
test("opening a Session Markdown link preserves unread until a normal Mentions navigation reveals its reply", async () => {
  const { dom, closeDom } = createSessionWindowDom("https");
  const api = loadBenchmarkWindowApi();
  const main = (await api.getSession("benchmark-main"))!;
  const target = {
    kind: "main" as const,
    sessionId: main.id,
    incarnationId: getSessionIncarnationId(main),
  };
  const first = {
    sessionId: main.id,
    turnId: 35,
    assistantMessageSeq: 1,
    incarnationId: target.incarnationId,
  };
  let unread = [first];
  let unreadResult: UnreadSessionResult | null = null;
  const readTurns: number[] = [];
  const readResults: number[] = [];
  let replyTop = 25;
  const document = dom.window.document;
  const element = dom.window.HTMLElement.prototype;
  Object.defineProperty(dom.window, "ResizeObserver", {
    value: globalThis.ResizeObserver,
  });
  Object.defineProperty(document, "hasFocus", {
    /** 開かれた対象 Window が前面にある状態を再現する。 */
    value: () => true,
  });
  Object.defineProperties(element, {
    offsetWidth: {
      /** 仮想リストが参照する実測幅を与える。 */
      get: () => 800,
    },
    offsetHeight: {
      /** 仮想リストの測定が高さ 0 にならないようにする。 */
      get: () => 240,
    },
    clientHeight: {
      /** 中央表示が高さ不足で折りたたまれないようにする。 */
      get: () => 700,
    },
  });
  /** Chromium のスクロール要求を受け取り、矩形の変更はテストで制御する。 */
  element.scrollTo = function () {};
  /** Chromium の要素スクロールをテスト側の矩形と分離する。 */
  element.scrollIntoView = function () {};
  /** JSDOM に実メッセージ一覧と返信本文の可視範囲を与える。 */
  element.getBoundingClientRect = function () {
    const inList = this.closest(".session-message-list");
    const row = this.closest(".session-message-virtual-row");
    if (row?.textContent?.includes("main message 1"))
      return new dom.window.DOMRect(0, replyTop, 400, 42);
    return new dom.window.DOMRect(0, 0, 800, inList ? 240 : 700);
  };
  let openMention: Parameters<WithMateWindowApi["subscribeOpenUserMention"]>[0];
  let openLink: Parameters<
    WithMateWindowApi["subscribeAuxiliarySessionNavigation"]
  >[0];
  let openSchedule: Parameters<
    WithMateWindowApi["subscribeOpenScheduleRunConversation"]
  >[0];
  /** 実 Session Window の Mentions 購読入口に要求を渡す。 */
  api.subscribeOpenUserMention = (listener) => {
    openMention = listener;
    return () => {};
  };
  /** 実 Session Window の開窓時・表示中の共通入口に要求を渡す。 */
  api.subscribeAuxiliarySessionNavigation = (listener) => {
    openLink = listener;
    return () => {};
  };
  /** 予約履歴の Session 名を開く、通常の購読入口を確保する。 */
  api.subscribeOpenScheduleRunConversation = (listener) => {
    openSchedule = listener;
    return () => {};
  };
  /** 未読一覧として、まだ既読確認されていない保存済み返信だけを返す。 */
  api.getSessionUnreadUserMentions = async (id) =>
    id === main.id ? unread : [];
  /** 実際の可視監視から既読 IPC に届いた Turn を記録する。 */
  api.markSessionUserMentionRead = async (_sessionId, _incarnationId, turn) => {
    readTurns.push(turn);
    unread = unread.filter(({ turnId }) => turnId !== turn);
    return true;
  };
  /** テスト中の未読変化は既読 IPC だけで制御する。 */
  api.subscribeUserMentionsChanged = () => () => {};
  /** 通常の未読結果と Mentions は別の既読経路で確認する。 */
  api.getUnreadSessionResult = async (id) =>
    id === main.id ? unreadResult : null;
  /** 予約履歴から遷移後、可視になった通常結果の既読を記録する。 */
  api.markSessionResultRead = async (_id, turn) => {
    readResults.push(turn);
    unreadResult = null;
    return true;
  };
  const linkedNavigation = {
    parentSessionId: main.id,
    auxiliarySessionId: null,
    linkedSession: { mainIncarnationId: target.incarnationId },
  };
  dom.window.history.replaceState(
    null,
    "",
    `?sessionId=${main.id}&linkedSession=${encodeURIComponent(JSON.stringify(linkedNavigation.linkedSession))}`,
  );
  Object.defineProperty(dom.window, "withmate", { value: api });
  const { createRoot } = await import("react-dom/client");
  const App = await loadSessionWindowApp();
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  /** 実画面の effect と可視確認の描画フレームを進める。 */
  const settle = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 45));
    });
  const mention = { target, turnId: first.turnId, assistantMessageSeq: 1 };
  try {
    await act(async () => root.render(<App />));
    await settle();
    assert.match(container.textContent ?? "", /main message 1/);
    assert.deepEqual(readTurns, [], "Markdown の初回表示だけでは既読にしない");
    await act(async () => {
      openLink(linkedNavigation);
      openMention({
        ...mention,
        target: { ...target, incarnationId: "replaced" },
      });
    });
    await settle();
    assert.deepEqual(readTurns, [], "別世代の通常遷移は未読保護を解除しない");

    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    await act(async () => {
      document.body.append(modal);
      openMention(mention);
    });
    await settle();
    assert.deepEqual(readTurns, [], "モーダルで保留中は既読にしない");
    replyTop = 500;
    await act(async () => modal.remove());
    await settle();
    assert.deepEqual(readTurns, [], "受理した返信が画面外なら未読のまま");
    replyTop = 25;
    await act(async () => {
      document
        .querySelector(".session-message-list")!
        .dispatchEvent(new dom.window.Event("scroll"));
    });
    await settle();
    assert.deepEqual(readTurns, [first.turnId]);

    unreadResult = { turnId: 40, assistantMessageSeq: 1 };
    await act(async () => openLink(linkedNavigation));
    await settle();
    assert.deepEqual(
      readResults,
      [],
      "二度目の Markdown 遷移でも通常結果を保護する",
    );
    await act(async () => openSchedule({ target, turnId: null }));
    await settle();
    assert.deepEqual(
      readResults,
      [40],
      "予約履歴の Session 名から開いた後は通常観測に戻る",
    );
  } finally {
    await act(async () => root.unmount());
    closeDom();
  }
});
