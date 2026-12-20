import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import type { SessionMonitorPageResult } from "../../src-shared/window/withmate-window-types.js";
import {
  buildNewSession,
  projectHomeSessionSummary,
} from "../../src-shared/session/session-state.js";
import {
  fetchHomeSessionMonitorSnapshot,
  useHomeSessionMonitor,
} from "../../src/home/use-home-session-monitor.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** 指定IDで親Sessionのテストデータを生成し、本番と同じ手順でHome用の要約へ投影する。 */
function entry(id: string) {
  return projectHomeSessionSummary(
    buildNewSession({
      id,
      taskTitle: id,
      workspaceLabel: "Workspace",
      workspacePath: "C:\\workspace",
      branch: "",
      characterId: "mia",
      character: "Mia",
      characterIconPath: "",
      characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
      approvalMode: "on-request",
    }),
  );
}

/** 親が一件で次ページを持たないMonitor応答を作る。 */
function page(id: string): SessionMonitorPageResult {
  return {
    entries: [entry(id)],
    auxiliarySessions: [],
    managedSubagents: [],
    nextCursor: null,
    hasMore: false,
  };
}

/** 任意のタイミングで取得結果を解決できるよう、Promiseと解決関数を返す。 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

// @test-value v2
// kind = "contract"
// claim = "Monitor snapshotは100親単位の全pageを連結し、失効した取得では後続pageを要求しない"
// oracle = { type = "contract", ref = "GitHub Issue #876 専用Monitor queryのbounded paging" }
// fault = "最初のpageだけ表示する、cursorを引き継がない、または失効後も追加取得を続ける"
// observable = "API requestのcursor/limitと結合後の親ID、失効後のrequest数"
// observation_boundary = "consumer"
// scope = "Home Monitor snapshot paging"
// lifecycle = "permanent"
// impact = "履歴pageの外にいる実行中Sessionを監視から欠落させない"
// distinction = "型checkや単一pageのHome描画testでは複数pageの取得制御と失効時の中断を確認できない"
// @end-test-value
/** 100件上限のカーソル取得で全ページを連結し、最初の応答待ちに無効化されたときは追加取得も結果適用もしない。 */
test("Monitor snapshotは全pageを結合し、失効後の後続pageを止める", async () => {
  const requests: unknown[] = [];
  const snapshot = await fetchHomeSessionMonitorSnapshot(
    {
      /** 要求を記録し、カーソルの有無で先頭ページと最終ページを返す。 */
      listSessionMonitorPage: async (request) => {
        requests.push(request);
        return request?.cursor
          ? page("z")
          : { ...page("a"), nextCursor: "a", hasMore: true };
      },
    },
    () => true,
  );
  assert.deepEqual(
    snapshot.entries.map(({ id }) => id),
    ["a", "z"],
  );
  assert.deepEqual(requests, [
    { cursor: null, limit: 100 },
    { cursor: "a", limit: 100 },
  ]);
  let current = true;
  let calls = 0;
  const discarded = await fetchHomeSessionMonitorSnapshot(
    {
      /** 最初の取得中に状態を失効させ、次カーソルのある応答を返す。 */
      listSessionMonitorPage: async () => {
        calls += 1;
        current = false;
        return { ...page("obsolete"), nextCursor: "obsolete", hasMore: true };
      },
    },
    () => current,
  );
  assert.equal(calls, 1);
  assert.deepEqual(discarded.entries, []);
});

// @test-value v2
// kind = "contract"
// claim = "Monitor hookはlive状態変化・Session無効化・open ID変更・focusでsnapshotを更新し、通知集中時の旧応答と同状態streamingを捨て、失敗時も既存行と再試行を保持する"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#home-window" }
// fault = "古い応答を適用する、通知ごとに同時取得する、同状態streamingで再取得する、または取得失敗で既存行を消す"
// observable = "hook公開snapshot/status/feedback、API取得数、購読解除数"
// observation_boundary = "component-behavior"
// scope = "Home Monitor hook query lifecycle"
// lifecycle = "permanent"
// impact = "実行監視の古い表示・取得増殖・失敗中のSession到達不能を防ぐ"
// distinction = "pure projectionでは検出できないReact lifecycle・購読・非同期取得・再試行の結線を小さいhook consumerで観測する"
// @end-test-value
/** 初回取得中の通知をまとめて古い応答を捨て、同状態の通知で再取得しない。更新失敗後は既存行を保って再試行でき、終了時には購読を解除する。 */
test("Monitor hookは更新を集約し、stale応答と同状態streamingを除外して失敗後に再試行する", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: "https://withmate.local/",
  });
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  Object.defineProperty(globalThis, "window", {
    value: dom.window,
    configurable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: dom.window.document,
    configurable: true,
  });
  const stale = deferred<SessionMonitorPageResult>();
  const clearResult = deferred<number>();
  let calls = 0;
  let clearCalls = 0;
  /** 初回の遅延応答に続く既定結果を用意し、ケース途中で失敗や復旧へ差し替えられるようにする。 */
  let query = async () => page("latest");
  const live = new Set<
    Parameters<WithMateWindowApi["subscribeLiveSessionRunStatus"]>[0]
  >();
  const invalidations = new Set<
    Parameters<WithMateWindowApi["subscribeSessionInvalidation"]>[0]
  >();
  const turns = new Set<
    Parameters<WithMateWindowApi["onSessionTurnUpdated"]>[0]
  >();
  dom.window.withmate = {
    /** 複数の窓の閉鎖通知が届いてから、残った件数を返す。 */
    clearStoppedSessions: () => {
      clearCalls += 1;
      return clearResult.promise;
    },
    /** 初回だけ取得を待機させ、以降はその時点の動作に委ねながら呼び出し回数を記録する。 */
    listSessionMonitorPage: async () =>
      ++calls === 1 ? stale.promise : query(),
    /** 実行状態通知の購読を保持し、通知の発行と解除後の残数を検査できるようにする。 */
    subscribeLiveSessionRunStatus: (listener) => {
      live.add(listener);
      return () => {
        live.delete(listener);
      };
    },
    /** データ失効通知の購読を保持し、テストから再取得を要求できるようにする。 */
    subscribeSessionInvalidation: (listener) => {
      invalidations.add(listener);
      return () => {
        invalidations.delete(listener);
      };
    },
    /** turn更新購読の登録と破棄を検査可能にする。 */
    onSessionTurnUpdated: (listener) => {
      turns.add(listener);
      return () => {
        turns.delete(listener);
      };
    },
  } as Partial<WithMateWindowApi> as WithMateWindowApi;
  let state!: ReturnType<typeof useHomeSessionMonitor>;
  /** Monitor hookに開いているSession IDを渡し、その結果の行IDをDOMへ表示する。 */
  function Probe({ ids }: { ids: string[] }) {
    state = useHomeSessionMonitor(true, ids);
    return <div>{state.entries.map(({ id }) => id).join(",")}</div>;
  }
  const element = dom.window.document.getElementById("root")!;
  const root = createRoot(element);
  try {
    await act(async () => root.render(<Probe ids={[]} />));
    assert.equal(state.status, "loading");
    await act(async () => {
      for (const listener of invalidations) listener({ scope: "all" });
      dom.window.dispatchEvent(new dom.window.Event("focus"));
    });
    assert.equal(calls, 1);
    await act(async () => stale.resolve(page("obsolete")));
    assert.equal(calls, 2);
    assert.equal(element.textContent, "latest");
    assert.equal(state.status, "loaded");
    query = async () => page("running");
    await act(async () => {
      for (const listener of live) listener("latest", { runState: "running" });
    });
    assert.equal(element.textContent, "running");
    const beforeStreaming = calls;
    await act(async () => {
      for (const listener of live) listener("latest", { runState: "running" });
    });
    assert.equal(calls, beforeStreaming);
    query = async () => {
      throw new Error("Monitor unavailable");
    };
    await act(async () => root.render(<Probe ids={["first", "second"]} />));
    assert.equal(element.textContent, "running");
    assert.equal(state.status, "error");
    assert.equal(state.feedback, "Monitor unavailable");
    query = async () => ({
      ...page("recovered"),
      entries: ["first", "second", "recovered"].map(entry),
    });
    await act(async () => state.refresh());
    assert.equal(element.textContent, "first,second,recovered");
    assert.equal(state.status, "loaded");
    assert.equal(state.feedback, "");
    const beforeClear = calls;
    const targets = state.entries.map(({ id, incarnationId }) => ({
      kind: "main" as const,
      sessionId: id,
      incarnationId: incarnationId!,
    }));
    let clearing!: Promise<void>;
    await act(async () => {
      clearing = state.clear(targets, "except");
      // 同一 tick での二重呼び出しも IPC を重ねない。
      void state.clear(targets, "all");
    });
    await act(async () => root.render(<Probe ids={["second"]} />));
    await act(async () => root.render(<Probe ids={[]} />));
    assert.equal(clearCalls, 1);
    assert.equal(state.clearing, true);
    assert.equal(state.clearingAction, "except");
    assert.equal(calls, beforeClear);
    query = async () => page("recovered");
    await act(async () => {
      clearResult.resolve(1);
      await clearing;
    });
    assert.equal(calls, beforeClear + 1);
    assert.equal(state.clearing, false);
    assert.equal(state.clearingAction, null);
    assert.equal(state.clearError, "Not Cleared (1)");
    assert.equal(element.textContent, "recovered");
    const late = deferred<SessionMonitorPageResult>();
    query = () => late.promise;
    await act(async () => state.refresh());
    await act(async () => root.unmount());
    assert.equal(live.size, 0);
    assert.equal(invalidations.size, 0);
    assert.equal(turns.size, 0);
    await act(async () => late.resolve(page("after-unmount")));
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    Object.defineProperty(globalThis, "window", {
      value: previousWindow,
      configurable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: previousDocument,
      configurable: true,
    });
  }
});
