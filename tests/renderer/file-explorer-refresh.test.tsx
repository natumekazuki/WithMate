import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

import type { LiveSessionRunState } from "../../src-shared/session/runtime-state.js";
import type { SessionLiveIngressApi } from "../../src/chat/runtime/session-window-live-ingress.js";
import { useFileExplorerRefresh } from "../../src/file-explorer/use-file-explorer-refresh.js";

/** 仮想タイマーとライブ通知を使い、ファイル一覧の更新時点と対象タブを操作できるようにする。 */
async function mount(t: TestContext) {
  const dom = new JSDOM("<div id='root'></div>", { pretendToBeVisual: true });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const originals = Object.keys(globals).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  /** 購読開始前には通知先がない。 */
  let listener: Parameters<
    SessionLiveIngressApi["subscribeLiveSessionRun"]
  >[0] = () => {};
  let snapshotReads = 0;
  const api: SessionLiveIngressApi = {
    /** ライブ通知だけで更新できるか判定するため、初期状態の読み出しを数える。 */
    getLiveSessionRun: async () => {
      ++snapshotReads;
      return null;
    },
    /** 更新フックの購読先を保持し、購読終了後は通知を破棄する。 */
    subscribeLiveSessionRun: (next) => {
      listener = next;
      return () => {
        listener = () => {};
      };
    },
  };
  const root = createRoot(dom.window.document.getElementById("root")!);
  let input: Parameters<typeof useFileExplorerRefresh>[0] = {
    api,
    ownerKey: "main-roots",
    relatedSessionIds: ["main", "aux"],
    enabled: true,
    visible: true,
    activeTab: "files",
  };
  let state!: ReturnType<typeof useFileExplorerRefresh>;
  /** 現在の入力で更新フックを実行し、タブごとのリビジョンを記録する。 */
  function Harness() {
    state = useFileExplorerRefresh(input);
    return <output>{JSON.stringify(state.revisions)}</output>;
  }
  /** 選んだ入力だけを更新し、同じフックを再描画してライフサイクルを維持する。 */
  const render = async (patch: Partial<typeof input> = {}) => {
    input = { ...input, ...patch };
    await act(async () => root.render(<Harness />));
  };
  /** Reactの購読と仮想時間を終了させ、DOMのグローバル設定を復元する。 */
  t.after(async () => {
    await act(async () => root.unmount());
    t.mock.timers.reset();
    dom.window.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  await render();
  return {
    render,
    /** 最後の描画で観測されたリビジョンと可視性を取得する。 */
    get state() {
      return state;
    },
    /** ライブ状態のスナップショット要求数を取得する。 */
    get snapshotReads() {
      return snapshotReads;
    },
    /** 通知を集約する待機時間を仮想タイマーで進める。 */
    tick: async (ms = 150) => {
      await act(async () => t.mock.timers.tick(ms));
    },
    /** ウィンドウ復帰時のフォーカス通知を送り、Reactの更新を完了させる。 */
    focus: async () => {
      await act(async () =>
        dom.window.dispatchEvent(new dom.window.Event("focus")),
      );
    },
    /** 文書の可視状態と変更イベントを揃え、ウィンドウの表示復帰を再現する。 */
    documentVisible: async (visible: boolean) => {
      Object.defineProperty(dom.window.document, "visibilityState", {
        configurable: true,
        value: visible ? "visible" : "hidden",
      });
      await act(async () =>
        dom.window.document.dispatchEvent(
          new dom.window.Event("visibilitychange"),
        ),
      );
    },
    /** 対象セッションとTurnを指定し、実行状態または通知の消失を購読経路へ流す。 */
    emit: async (id: string, runState: string | null, turnId = "turn") => {
      const live: LiveSessionRunState | null =
        runState === null
          ? null
          : {
              sessionId: id,
              threadId: "thread",
              turnId,
              runState,
              assistantText: "body",
              steps: [],
              backgroundTasks: [],
              usage: null,
              errorMessage: "",
              approvalRequest: null,
              elicitationRequest: null,
            };
      await act(async () => listener(id, live));
    },
  };
}

/** 関連Turnの終了とフォーカス通知をまとめ、表示中のタブ以外や無関係な実行中イベントを更新しないことを確認する。 */
test("関連turn終端とfocusのburstを表示tabの一度の更新へ集約する", async (t) => {
  const explorer = await mount(t);
  await explorer.tick();
  for (let i = 0; i < 20; ++i) await explorer.emit("main", "running");
  await explorer.emit("unrelated", "idle");
  await explorer.tick();
  assert.deepEqual(explorer.state.revisions, {
    files: 0,
    changes: 0,
    history: 0,
  });
  await explorer.emit("main", "idle");
  await explorer.tick();
  assert.deepEqual(explorer.state.revisions, {
    files: 1,
    changes: 0,
    history: 0,
  });
  await explorer.emit("main", null);
  await explorer.focus();
  await explorer.focus();
  await explorer.tick();
  assert.deepEqual(explorer.state.revisions, {
    files: 2,
    changes: 0,
    history: 0,
  });
  await explorer.render({ activeTab: "changes" });
  await explorer.emit("aux", "running", "failed-turn");
  await explorer.emit("aux", "error", "failed-turn");
  await explorer.tick();
  assert.deepEqual(explorer.state.revisions, {
    files: 2,
    changes: 1,
    history: 0,
  });
  await explorer.emit("main", "running", "canceled-turn");
  await explorer.emit("main", null);
  await explorer.tick();
  assert.deepEqual(explorer.state.revisions, {
    files: 2,
    changes: 2,
    history: 0,
  });
  await explorer.emit("aux", "error", "failed-turn");
  await explorer.emit("main", null);
  await explorer.tick();
  assert.equal(explorer.state.revisions.changes, 2);
  await explorer.emit("main", "running", "next-turn");
  await explorer.emit("main", "idle", "next-turn");
  await explorer.emit("aux", "running", "next-aux-turn");
  await explorer.emit("aux", "error", "next-aux-turn");
  await explorer.focus();
  await explorer.tick();
  assert.equal(explorer.state.revisions.changes, 3);
  assert.equal(explorer.snapshotReads, 0);
});

/** 旧表示先の待機更新を切替時に捨て、非表示・無効化中は更新せず、表示復帰を通知することを確認する。 */
test("非表示とowner/tab変更で待機更新を止め、復帰をpaneへ伝える", async (t) => {
  const explorer = await mount(t);
  await explorer.tick();
  await explorer.focus();
  await explorer.render({ activeTab: "history" });
  await explorer.tick();
  await explorer.focus();
  await explorer.render({ ownerKey: "new-roots", relatedSessionIds: ["new"] });
  await explorer.tick();
  await explorer.documentVisible(false);
  await explorer.emit("new", "idle");
  await explorer.focus();
  await explorer.tick();
  assert.equal(explorer.state.visible, false);
  assert.deepEqual(explorer.state.revisions, {
    files: 0,
    changes: 0,
    history: 0,
  });
  await explorer.documentVisible(true);
  await explorer.focus();
  await explorer.tick();
  assert.equal(explorer.state.visible, true);
  assert.equal(explorer.state.revisions.history, 0);
  await explorer.focus();
  await explorer.tick();
  assert.equal(explorer.state.revisions.history, 1);
  await explorer.render({ visible: false });
  await explorer.emit("new", "error", "later-turn");
  await explorer.focus();
  await explorer.tick();
  assert.equal(explorer.state.revisions.history, 1);
  await explorer.render({ visible: true, enabled: false });
  await explorer.tick();
  await explorer.focus();
  await explorer.emit("new", null);
  await explorer.tick();
  assert.equal(explorer.state.revisions.history, 1);
});
