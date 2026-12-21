import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import type { SessionContextTelemetry } from "../../src-shared/session/runtime-state.js";
import {
  startSessionContextTelemetrySubscription,
  type SessionContextTelemetrySubscriptionApi,
} from "../../src/chat/runtime/session-telemetry-subscription.js";
import type { SessionOwnedContextTelemetry } from "../../src/chat/runtime/session-telemetry-state.js";
import { useSessionTelemetry } from "../../src/chat/runtime/session-window-telemetry-hooks.js";

const sessionTelemetry: SessionContextTelemetry = {
  provider: "copilot",
  sessionId: "session-1",
  updatedAt: "2026-06-10T00:00:00.000Z",
  tokenLimit: 1000,
  currentTokens: 100,
  messagesLength: 2,
};

/** 購読と初回取得の Promise が反映されるまでマイクロタスクを一巡させる。 */
const flushPromises = () =>
  new Promise<void>((resolve) => {
    queueMicrotask(resolve);
  });

/** 会話 ID が同じでも Provider の変更で購読を停止する。 */
test("Copilot の選択時だけ会話コンテキストを取得・購読する", async (t) => {
  const dom = new JSDOM("<div></div>");
  Object.assign(globalThis, {
    window: dom.window,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const root = createRoot(dom.window.document.body.firstElementChild!);
  /** Reactの解除処理がDOMを使えるよう、グローバルの後片付けより先にアンマウントする。 */
  t.after(async () => {
    await act(async () => root.unmount());
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
    dom.window.close();
  });

  const stopContext = t.mock.fn();
  const api = {
    getSessionContextTelemetry: t.mock.fn(async () => sessionTelemetry),
    subscribeSessionContextTelemetry: t.mock.fn(() => stopContext),
  };

  /** 画面全体を起動せず、実際の購読フックを描画サイクルに載せる。 */
  function Telemetry({ providerId }: { providerId: string }) {
    useSessionTelemetry(
      api as unknown as WithMateWindowApi,
      providerId,
      sessionTelemetry.sessionId,
    );
    return null;
  }

  await act(async () =>
    root.render(createElement(Telemetry, { providerId: "copilot" })),
  );
  await act(async () =>
    root.render(createElement(Telemetry, { providerId: "codex" })),
  );
  assert.deepEqual(
    api.getSessionContextTelemetry.mock.calls.map((call) => call.arguments),
    [[sessionTelemetry.sessionId]],
  );
  assert.equal(api.subscribeSessionContextTelemetry.mock.callCount(), 1);
  assert.equal(stopContext.mock.callCount(), 1);
});

/** 会話コンテキスト API がなければ対象会話を空で通知し、解除処理を実行しても更新は増えない。 */
test("startSessionContextTelemetrySubscription は api 不在なら null telemetry を反映して no-op cleanup を返す", () => {
  const updates: SessionOwnedContextTelemetry[] = [];

  const cleanup = startSessionContextTelemetrySubscription({
    api: null,
    sessionId: "session-1",
    enabled: true,
    /** API がないときに反映される会話識別子と空値を記録する。 */
    applySessionContextTelemetry: (state) => updates.push(state),
  });
  cleanup();

  assert.deepEqual(updates, [{ ownerSessionId: "session-1", telemetry: null }]);
});

// @test-value v2
// kind = "contract"
// claim = "disabled sessionのcontext telemetry subscriptionはfetchせずnull telemetryを反映する"
// oracle = { type = "contract", ref = "src/chat/runtime/session-context-telemetry-subscription.ts" }
// fault = "disabled sessionでもcontext telemetry取得を実行する、または初期状態をnullとして通知しない"
// observable = "getSessionContextTelemetry呼び出し回数と適用telemetry state"
// observation_boundary = "public-boundary"
// scope = "session-context-telemetry-subscription disabled session"
// lifecycle = "permanent"
// @end-test-value
/** 無効な会話のコンテキストは取得を行わず空にする。 */
test("startSessionContextTelemetrySubscription は disabled session では fetch せず null telemetry を反映する", () => {
  const updates: SessionOwnedContextTelemetry[] = [];
  let getCallCount = 0;
  const api: SessionContextTelemetrySubscriptionApi = {
    /** 無効化によってコンテキスト取得が省かれることを、API の呼び出し回数で観測する。 */
    getSessionContextTelemetry: async () => {
      getCallCount += 1;
      return sessionTelemetry;
    },
    /** 対象が無効なので購読通知を配信しない。 */
    subscribeSessionContextTelemetry: () => () => undefined,
  };

  const cleanup = startSessionContextTelemetrySubscription({
    api,
    sessionId: "session-1",
    enabled: false,
    /** 会話単位で空になったコンテキストを記録する。 */
    applySessionContextTelemetry: (state) => updates.push(state),
  });
  cleanup();

  assert.equal(getCallCount, 0);
  assert.deepEqual(updates, [{ ownerSessionId: "session-1", telemetry: null }]);
});

// @test-value v2
// kind = "contract"
// claim = "session context telemetryは初回取得と対象session更新を反映する"
// oracle = { type = "contract", ref = "src/chat/runtime/session-telemetry-subscription.ts" }
// fault = "別sessionのtelemetryが表示状態へ混入する"
// observable = "owner session telemetry update sequence"
// observation_boundary = "public-boundary"
// scope = "session-context-telemetry-subscription"
// lifecycle = "permanent"
// @end-test-value
/** 対象会話の初回値と通知だけを反映し、解除後の通知を無視する。 */
test("startSessionContextTelemetrySubscription は初回取得と対象 session の購読更新を反映する", async () => {
  const subscribedTelemetry: SessionContextTelemetry = {
    ...sessionTelemetry,
    updatedAt: "2026-06-10T01:00:00.000Z",
  };
  const updates: SessionOwnedContextTelemetry[] = [];
  const control: {
    subscribedListener:
      | ((sessionId: string, telemetry: SessionContextTelemetry | null) => void)
      | null;
  } = { subscribedListener: null };
  let unsubscribeCount = 0;
  const api: SessionContextTelemetrySubscriptionApi = {
    /** 既知のトークン数を持つ対象会話の初回スナップショットを返す。 */
    getSessionContextTelemetry: async () => sessionTelemetry,
    /** 対象・別会話のイベントを直接発行できるよう購読先を保持し、解除を数える。 */
    subscribeSessionContextTelemetry: (listener) => {
      control.subscribedListener = listener;
      return () => {
        unsubscribeCount += 1;
      };
    },
  };

  const cleanup = startSessionContextTelemetrySubscription({
    api,
    sessionId: "session-1",
    enabled: true,
    /** 会話の初期値と更新値が反映された順に記録する。 */
    applySessionContextTelemetry: (state) => updates.push(state),
  });
  await flushPromises();
  if (control.subscribedListener)
    control.subscribedListener("session-other", subscribedTelemetry);
  if (control.subscribedListener)
    control.subscribedListener("session-1", subscribedTelemetry);
  cleanup();
  if (control.subscribedListener) control.subscribedListener("session-1", null);

  assert.deepEqual(updates, [
    { ownerSessionId: "session-1", telemetry: null },
    { ownerSessionId: "session-1", telemetry: sessionTelemetry },
    { ownerSessionId: "session-1", telemetry: subscribedTelemetry },
  ]);
  assert.equal(unsubscribeCount, 1);
});

// @test-value v2
// kind = "invariant"
// claim = "session telemetry購読更新後の遅い初回取得は新しいtelemetryを巻き戻さない"
// oracle = { type = "contract", ref = "src/chat/runtime/session-telemetry-subscription.ts" }
// fault = "遅い初回nullが購読済みsession telemetryを消去する"
// observable = "applied session telemetry sequence"
// observation_boundary = "public-boundary"
// scope = "session-telemetry-stale-initial"
// lifecycle = "permanent"
// @end-test-value
/** 会話コンテキストの通知が先に届いたら、遅れて取得した空値は反映しない。 */
test("startSessionContextTelemetrySubscription は購読更新後に遅い初回取得で telemetry を巻き戻さない", async () => {
  const subscribedTelemetry: SessionContextTelemetry = {
    ...sessionTelemetry,
    updatedAt: "2026-06-10T01:00:00.000Z",
  };
  const updates: SessionOwnedContextTelemetry[] = [];
  const control: {
    subscribedListener:
      | ((sessionId: string, telemetry: SessionContextTelemetry | null) => void)
      | null;
  } = { subscribedListener: null };
  /** 通知を発行した後に完了させる会話コンテキスト取得の操作。 */
  let resolveTelemetry: (
    telemetry: SessionContextTelemetry | null,
  ) => void = () => undefined;
  const api: SessionContextTelemetrySubscriptionApi = {
    /** 初回の会話コンテキスト取得をテスト側で完了させるまで保留する。 */
    getSessionContextTelemetry: () =>
      new Promise((resolve) => {
        resolveTelemetry = resolve;
      }),
    /** 保留中の取得に先行して、会話コンテキスト更新を配信できるようにする。 */
    subscribeSessionContextTelemetry: (listener) => {
      control.subscribedListener = listener;
      return () => undefined;
    },
  };

  const cleanup = startSessionContextTelemetrySubscription({
    api,
    sessionId: "session-1",
    enabled: true,
    /** 先に届いた通知値が維持されたか反映履歴を集める。 */
    applySessionContextTelemetry: (state) => updates.push(state),
  });
  if (control.subscribedListener)
    control.subscribedListener("session-1", subscribedTelemetry);
  resolveTelemetry(null);
  await flushPromises();
  cleanup();

  assert.deepEqual(updates, [
    { ownerSessionId: "session-1", telemetry: null },
    { ownerSessionId: "session-1", telemetry: subscribedTelemetry },
  ]);
});

// @test-value v2
// kind = "invariant"
// claim = "session telemetry購読更新後の遅い初回失敗は有効なtelemetryをnullへ戻さない"
// oracle = { type = "contract", ref = "src/chat/runtime/session-telemetry-subscription.ts" }
// fault = "初回取得失敗が購読済みsession telemetryをnullで上書きする"
// observable = "applied telemetry after failed initial fetch"
// observation_boundary = "public-boundary"
// scope = "session-telemetry-failed-initial"
// lifecycle = "permanent"
// @end-test-value
/** 有効な会話コンテキストの通知後に初回取得が失敗しても、表示を空に戻さない。 */
test("startSessionContextTelemetrySubscription は購読更新後に遅い初回取得失敗で telemetry を null に戻さない", async () => {
  const subscribedTelemetry: SessionContextTelemetry = {
    ...sessionTelemetry,
    updatedAt: "2026-06-10T01:00:00.000Z",
  };
  const updates: SessionOwnedContextTelemetry[] = [];
  const control: {
    subscribedListener:
      | ((sessionId: string, telemetry: SessionContextTelemetry | null) => void)
      | null;
  } = { subscribedListener: null };
  /** 通知後に初回の会話コンテキスト取得を失敗させる。 */
  let rejectTelemetry: (error: Error) => void = () => undefined;
  const api: SessionContextTelemetrySubscriptionApi = {
    /** 初回取得の失敗を購読の更新より遅らせる。 */
    getSessionContextTelemetry: () =>
      new Promise((_, reject) => {
        rejectTelemetry = reject;
      }),
    /** 取得失敗より先に対象会話の値を配信できるよう通知先を記録する。 */
    subscribeSessionContextTelemetry: (listener) => {
      control.subscribedListener = listener;
      return () => undefined;
    },
  };

  const cleanup = startSessionContextTelemetrySubscription({
    api,
    sessionId: "session-1",
    enabled: true,
    /** 取得失敗後に空値で上書きしなかったか照合する。 */
    applySessionContextTelemetry: (state) => updates.push(state),
  });
  if (control.subscribedListener)
    control.subscribedListener("session-1", subscribedTelemetry);
  rejectTelemetry(new Error("failed"));
  await flushPromises();
  cleanup();

  assert.deepEqual(updates, [
    { ownerSessionId: "session-1", telemetry: null },
    { ownerSessionId: "session-1", telemetry: subscribedTelemetry },
  ]);
});

/** 初回取得が失敗し、更新通知もないときは対象会話に空のコンテキストを反映する。 */
test("startSessionContextTelemetrySubscription は初回取得失敗時に null telemetry を反映する", async () => {
  const updates: SessionOwnedContextTelemetry[] = [];
  const api: SessionContextTelemetrySubscriptionApi = {
    /** 会話コンテキストの取得エラーを即時に返す。 */
    getSessionContextTelemetry: async () => {
      throw new Error("failed");
    },
    /** 取得失敗を覆う購読更新は配信しない。 */
    subscribeSessionContextTelemetry: () => () => undefined,
  };

  const cleanup = startSessionContextTelemetrySubscription({
    api,
    sessionId: "session-1",
    enabled: true,
    /** 初回取得の失敗前後のコンテキスト値を両方記録する。 */
    applySessionContextTelemetry: (state) => updates.push(state),
  });
  await flushPromises();
  cleanup();

  assert.deepEqual(updates, [
    { ownerSessionId: "session-1", telemetry: null },
    { ownerSessionId: "session-1", telemetry: null },
  ]);
});

/** 購読解除後に届いた会話コンテキストの取得成功を無視する。 */
test("startSessionContextTelemetrySubscription は cleanup 後の初回取得結果を反映しない", async () => {
  const updates: SessionOwnedContextTelemetry[] = [];
  /** 解除済みの購読に対応する初回コンテキスト取得を完了する。 */
  let resolveTelemetry: (
    telemetry: SessionContextTelemetry | null,
  ) => void = () => undefined;
  const api: SessionContextTelemetrySubscriptionApi = {
    /** 解除までコンテキスト取得を保留できるようにする。 */
    getSessionContextTelemetry: () =>
      new Promise((resolve) => {
        resolveTelemetry = resolve;
      }),
    /** 取得と破棄の順序だけを確認し、購読イベントは送らない。 */
    subscribeSessionContextTelemetry: () => () => undefined,
  };

  const cleanup = startSessionContextTelemetrySubscription({
    api,
    sessionId: "session-1",
    enabled: true,
    /** 初期の空状態以外にコンテキスト更新がないかを確認する。 */
    applySessionContextTelemetry: (state) => updates.push(state),
  });
  cleanup();
  resolveTelemetry(sessionTelemetry);
  await flushPromises();

  assert.deepEqual(updates, [{ ownerSessionId: "session-1", telemetry: null }]);
});
