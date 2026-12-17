import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import type { LiveSessionRunState } from "../../src-shared/session/runtime-state.js";
import {
  getSessionIncarnationId,
  type Message,
  type Session,
} from "../../src-shared/session/session-state.js";
import type { SessionRole } from "../../src-shared/session/session-role.js";
import {
  createSessionWindowDom,
  loadBenchmarkWindowApi,
  loadSessionWindowApp,
} from "../support/session-window-fixture.js";

/** Session Window の実経路で Main/Auxiliary オーバーレイの適用条件を検証する条件セット。 */
type PaneOverlayScenario = {
  sessionRole: SessionRole;
  mainMessages: Message[];
  auxMessages: Message[];
  mainRunning: boolean;
  auxRunning: boolean;
  withChildThreads: boolean;
  failSentDeliveries?: boolean;
  emptyChildRunning?: boolean;
};

/** 隔離 fixture 上で SessionWindowApp を描画し、操作対象と状態に応じたオーバーレイ有無を検証する。 */
async function withMountedSessionWindow(
  scenario: PaneOverlayScenario,
  run: (controls: {
    document: Document;
    mainTitle: string;
    hasMainOverlay: () => boolean;
    hasAuxOverlay: () => boolean;
    sentReads: string[];
    waitUntil: (predicate: () => boolean, label: string) => Promise<void>;
    selectTarget: (target: "Main" | "Auxiliary") => Promise<void>;
    selectMainThread: (label: string) => Promise<void>;
  }) => Promise<void>,
) {
  const { dom, closeDom } = createSessionWindowDom("http");
  const { document } = dom.window;
  dom.window.localStorage.setItem(
    "withmate:auxiliary-workspace:benchmark-main",
    JSON.stringify({ selectedId: "benchmark-aux-1", widthRatio: 0.5 }),
  );
  Object.defineProperty(dom.window.HTMLElement.prototype, "attachEvent", {
    configurable: true,
    /** DOM fixture のフォーカス切替で旧イベント登録を無操作にする。 */
    value() {},
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, "detachEvent", {
    configurable: true,
    /** DOM fixture のフォーカス切替で旧イベント解除を無操作にする。 */
    value() {},
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, "scrollIntoView", {
    /** DOM fixture では仮想行スクロールを無操作にする。 */
    value() {},
  });
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    offsetHeight: { /** DOM fixture の表示高を固定する。 */ get: () => 720 },
    clientHeight: {
      /** DOM fixture の履歴表示高を固定する。 */ get: () => 720,
    },
  });

  const api = loadBenchmarkWindowApi(["--benchmark-auxiliary-count=1"]);
  const sentReads: string[] = [];
  const baseMain = (await api.getSession("benchmark-main"))!;
  const main: Session = {
    ...baseMain,
    incarnationId: "benchmark-main-incarnation",
    sessionRole: scenario.sessionRole,
    runState: scenario.mainRunning ? "running" : "idle",
    messages: scenario.mainMessages,
    messageCount: scenario.mainMessages.length,
  };
  const [baseAux] = await api.listAuxiliarySessions("benchmark-main");
  assert.ok(baseAux);
  const baseAuxDetail = (await api.getAuxiliarySession(baseAux.id))!;
  assert.ok(baseAuxDetail);
  const auxSummary = {
    ...baseAux,
    runState: scenario.auxRunning ? ("running" as const) : ("idle" as const),
    messageCount: scenario.auxMessages.length,
    preview: scenario.auxMessages.at(-1)?.text ?? "",
  };
  const mainLiveRun: LiveSessionRunState | null = scenario.mainRunning
    ? {
        sessionId: main.id,
        sessionTurnId: "main-turn-1",
        runState: "running",
        threadId: "thread-main",
        assistantText: "Main streaming output",
        steps: [],
        backgroundTasks: [],
        usage: null,
        errorMessage: "",
        approvalRequest: null,
        elicitationRequest: null,
      }
    : null;
  const auxLiveRun: LiveSessionRunState | null = scenario.auxRunning
    ? {
        sessionId: auxSummary.id,
        sessionTurnId: "aux-turn-1",
        runState: "running",
        threadId: "thread-aux",
        assistantText: "Aux streaming output",
        steps: [],
        backgroundTasks: [],
        usage: null,
        errorMessage: "",
        approvalRequest: null,
        elicitationRequest: null,
      }
    : null;

  /** Main の更新済みスナップショットを返す。 */
  api.getSession = async (id) => (id === main.id ? main : null);
  /** Auxiliary 一覧の更新済みスナップショットを返す。 */
  api.listAuxiliarySessions = async (parentId) =>
    parentId === main.id ? [auxSummary] : [];
  /** Auxiliary 詳細の更新済みスナップショットを返す。 */
  api.getAuxiliarySession = async (id) =>
    id === auxSummary.id
      ? {
          ...baseAuxDetail,
          runState: auxSummary.runState,
          messageCount: auxSummary.messageCount,
          preview: auxSummary.preview,
          messages: scenario.auxMessages,
        }
      : null;
  /** 各セッション固有のライブ実行状態を返す。 */
  api.getLiveSessionRun = async (id) =>
    id === main.id ? mainLiveRun : id === auxSummary.id ? auxLiveRun : null;
  /** ライブ実行の購読解除関数を返す。 */
  api.subscribeLiveSessionRun = () => () => {};
  /** 軽量ライブ状態購読の解除関数を返す。 */
  api.subscribeLiveSessionRunStatus = () => () => {};
  /** Main のスレッド投影（Coordinator では子スレッドを含む）と送信履歴の読取結果を返す。 */
  api.readSessionExecution = (async (_owner, operation, request) => {
    if (operation === "list_sent_instruction_cards") {
      sentReads.push(
        (request as { target: { sessionId: string } }).target.sessionId,
      );
      return scenario.failSentDeliveries
        ? { ok: false, message: "Could not load sent messages." }
        : { ok: true, cursors: { receipts: null, steers: null }, items: [] };
    }
    if (operation !== "read_conversation_threads") {
      return { ok: false, message: "unsupported" };
    }
    if (!scenario.withChildThreads) {
      return {
        ok: true,
        initialMessageIndexes: scenario.mainMessages.map(
          (message, index) => message.historyIndex ?? index,
        ),
        children: [],
      };
    }
    return {
      ok: true,
      initialMessageIndexes: scenario.mainMessages
        .filter((message) => (message.historyIndex ?? 0) < 2)
        .map((message) => message.historyIndex ?? 0),
      children: [
        {
          target: {
            kind: "main",
            sessionId: "worker-child-1",
            incarnationId: "worker-child-inc-1",
          },
          title: "Worker Child 1",
          messageIndexes: scenario.mainMessages
            .filter((message) => (message.historyIndex ?? 0) >= 2)
            .map((message) => message.historyIndex ?? 0),
          inboundTurnIds: [],
          sentMessageIndexes: [],
        },
        {
          target: {
            kind: "main",
            sessionId: "worker-child-empty",
            incarnationId: "worker-child-empty-inc",
          },
          title: "Worker Empty",
          messageIndexes: [],
          inboundTurnIds: scenario.emptyChildRunning ? ["main-turn-1"] : [],
          sentMessageIndexes: [],
        },
      ],
    };
  }) as WithMateWindowApi["readSessionExecution"];
  /** 指定セッションとインデックス配列に応じた履歴ページを返す。 */
  api.getConversationPage = async (sessionId, request) => {
    const source =
      sessionId === main.id ? scenario.mainMessages : scenario.auxMessages;
    const messages = request?.messageIndexes
      ? source.filter((item, index) =>
          request.messageIndexes!.includes(item.historyIndex ?? index),
        )
      : source;
    return {
      sessionId,
      incarnationId:
        sessionId === main.id
          ? getSessionIncarnationId(main)
          : auxSummary.createdAt,
      messages,
      startIndex: 0,
      totalCount: messages.length,
    };
  };

  Object.defineProperty(dom.window, "withmate", {
    configurable: true,
    value: api,
  });
  const SessionWindowApp = await loadSessionWindowApp();
  const root = createRoot(document.getElementById("root")!);
  /** 非同期の初期読込と再描画が落ち着くまで描画フレームを進める。 */
  const settle = async () => {
    for (let step = 0; step < 5; step += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
  };
  /** 非同期のページ読込やライブ投影が DOM に反映されるまで待機する。 */
  const waitUntil = async (predicate: () => boolean, label: string) => {
    for (let step = 0; step < 50; step += 1) {
      if (predicate()) return;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    assert.ok(predicate(), `timed out waiting for ${label}`);
  };
  /** Main 本文枠内のオーバーレイ有無を返す。 */
  const hasMainOverlay = () =>
    Boolean(
      document.querySelector(
        ".session-concurrent-chat-main .session-concurrent-chat-message-content .concurrent-chat-target-overlay",
      ),
    );
  /** Auxiliary 本文枠内のオーバーレイ有無を返す。 */
  const hasAuxOverlay = () =>
    Boolean(
      document.querySelector(
        ".session-concurrent-chat-auxiliary .session-concurrent-chat-message-content .concurrent-chat-target-overlay",
      ),
    );
  /** ActionDock の対象切替ボタンで Main または Auxiliary を選択する。 */
  const selectTarget = async (target: "Main" | "Auxiliary") => {
    const button = [
      ...document.querySelectorAll<HTMLButtonElement>(
        '.session-action-dock-content.is-active [aria-label="Chat target"] button',
      ),
    ].find((candidate) => candidate.textContent?.trim() === target);
    assert.ok(button, `target button not found: ${target}`);
    await act(async () => button.click());
    await settle();
  };
  /** Main スイッチャーから指定した枠を選択する。 */
  const selectMainThread = async (label: string) => {
    const trigger = document.querySelector<HTMLButtonElement>(
      ".main-thread-header .session-switcher-current",
    );
    assert.ok(trigger, "main switcher trigger not found");
    await act(async () => trigger.click());
    const option = [
      ...document.querySelectorAll<HTMLButtonElement>(
        ".main-thread-header [role='option']",
      ),
    ].find(
      (candidate) =>
        candidate
          .querySelector(".session-switcher-option-label")
          ?.textContent?.trim() === label,
    );
    assert.ok(option, `main thread option not found: ${label}`);
    await act(async () => option.click());
    await settle();
  };

  try {
    await act(async () => {
      root.render(<SessionWindowApp />);
    });
    await settle();
    await run({
      document,
      mainTitle: main.taskTitle,
      hasMainOverlay,
      hasAuxOverlay,
      sentReads,
      waitUntil,
      selectTarget,
      selectMainThread,
    });
  } finally {
    await act(async () => root.unmount());
    closeDom();
  }
}

// @test-value v2
// kind = "regression"
// claim = "SessionWindowApp の実経路で Standalone / OverallCoordinator、idle / running、ALL / 初期 / 子スレッドの組合せすべてで非選択ペインだけが本文または実行内容に応じて暗くなり、他列の実行状態が漏れない"
// oracle = { type = "contract", ref = "src/chat/conversation/session-message-column.tsx" }
// fault = "OverallCoordinator の子スレッド選択や実行中 Main（未保存メッセージのみ）で Main にオーバーレイが出ない、または Main 実行中に空の Auxiliary へ不要なオーバーレイが出る"
// observable = "SessionWindowApp 上の Main/Auxiliary 各本文領域の .concurrent-chat-target-overlay 有無とスイッチャー・フォーカス操作の維持"
// observation_boundary = "session-window-integration"
// scope = "ISSUE-625 pane selection overlay"
// lifecycle = "permanent"
// @end-test-value
/** Standalone と OverallCoordinator の idle/running・ALL/個別切替で、非選択ペインだけが同じルールで暗くなることを検証する。 */
test("SessionWindowApp はロール・実行状態・スレッド切替によらず非選択ペイン本文だけを暗くする", async () => {
  const populatedMainMessages: Message[] = [
    { role: "user", text: "Initial task", historyIndex: 0 },
    { role: "assistant", text: "Initial response", historyIndex: 1 },
    { role: "user", text: "Child report", historyIndex: 2 },
    { role: "assistant", text: "Child review", historyIndex: 3 },
  ];
  const populatedAuxMessages: Message[] = [
    { role: "user", text: "Aux question", historyIndex: 0 },
    { role: "assistant", text: "Aux answer", historyIndex: 1 },
  ];

  // 1. Standalone (idle): Main/Aux 切替で反対側だけが暗くなる。
  await withMountedSessionWindow(
    {
      sessionRole: "standalone",
      mainMessages: populatedMainMessages.slice(0, 2),
      auxMessages: populatedAuxMessages,
      mainRunning: false,
      auxRunning: false,
      withChildThreads: false,
    },
    async ({ hasMainOverlay, hasAuxOverlay, selectTarget }) => {
      assert.equal(hasMainOverlay(), false);
      assert.equal(hasAuxOverlay(), true);
      await selectTarget("Auxiliary");
      assert.equal(hasMainOverlay(), true);
      assert.equal(hasAuxOverlay(), false);
    },
  );

  // 2. OverallCoordinator (idle & running): ALL・初期枠・子スレッドのいずれでも Aux 選択時は Main が暗くなり、Main 選択時は Aux が暗くなる。
  for (const mainRunning of [false, true]) {
    await withMountedSessionWindow(
      {
        sessionRole: "overall-coordinator",
        mainMessages: populatedMainMessages,
        auxMessages: populatedAuxMessages,
        mainRunning,
        auxRunning: false,
        withChildThreads: true,
      },
      async ({
        document,
        mainTitle,
        hasMainOverlay,
        hasAuxOverlay,
        selectTarget,
        selectMainThread,
      }) => {
        // 初期状態 target=main (ALL): Aux だけが暗くなる。
        assert.equal(hasMainOverlay(), false);
        assert.equal(hasAuxOverlay(), true);

        // target=auxiliary (ALL): Main だけが暗くなる。
        await selectTarget("Auxiliary");
        assert.equal(hasMainOverlay(), true);
        assert.equal(hasAuxOverlay(), false);

        // target=auxiliary のまま Main を初期枠へ切替: Main が暗く保たれる。
        await selectMainThread(mainTitle);
        assert.equal(hasMainOverlay(), true);
        assert.equal(hasAuxOverlay(), false);

        // target=auxiliary のまま Main を子スレッドへ切替: 子スレッドでも Main が暗く保たれ、スイッチャーへフォーカスが戻る。
        await selectMainThread("Worker Child 1");
        assert.equal(hasMainOverlay(), true);
        assert.equal(hasAuxOverlay(), false);
        assert.equal(
          document.activeElement,
          document.querySelector(
            ".main-thread-header .session-switcher-current",
          ),
        );
        assert.equal(
          Boolean(
            document.querySelector(
              ".main-thread-header .concurrent-chat-target-overlay",
            ),
          ),
          false,
        );

        // target=auxiliary のまま Main を空の子スレッドへ切替: 空表示にはオーバーレイを出さない。
        await selectMainThread("Worker Empty");
        assert.equal(hasMainOverlay(), false);
        assert.equal(hasAuxOverlay(), false);

        // target=auxiliary のまま Main を ALL へ戻すと Main が再び暗くなる。
        await selectMainThread("ALL");
        assert.equal(hasMainOverlay(), true);
        assert.equal(hasAuxOverlay(), false);

        // target=main へ戻すと Aux だけが暗くなる。
        await selectTarget("Main");
        assert.equal(hasMainOverlay(), false);
        assert.equal(hasAuxOverlay(), true);
      },
    );
  }

  // 3. OverallCoordinator 実行中（初回 Turn で保存済みメッセージ 0 件）かつ Aux は空・待機:
  //    - target=main では空の Aux に Main の実行状態が漏れず、Aux は暗くならない。
  //    - target=auxiliary では実行中 Main に本文（ライブ実行）があるため Main だけが暗くなる。
  await withMountedSessionWindow(
    {
      sessionRole: "overall-coordinator",
      mainMessages: [],
      auxMessages: [],
      mainRunning: true,
      auxRunning: false,
      withChildThreads: false,
    },
    async ({ hasMainOverlay, hasAuxOverlay, selectTarget }) => {
      assert.equal(hasMainOverlay(), false);
      assert.equal(hasAuxOverlay(), false);
      await selectTarget("Auxiliary");
      assert.equal(hasMainOverlay(), true);
      assert.equal(hasAuxOverlay(), false);
    },
  );

  // 4. Aux 実行中かつ Main は空・待機:
  //    - target=auxiliary では空の Main に Aux の実行状態が漏れず、Main は暗くならない。
  //    - target=main では実行中 Aux だけが暗くなる。
  await withMountedSessionWindow(
    {
      sessionRole: "standalone",
      mainMessages: [],
      auxMessages: [],
      mainRunning: false,
      auxRunning: true,
      withChildThreads: false,
    },
    async ({ hasMainOverlay, hasAuxOverlay, selectTarget }) => {
      assert.equal(hasMainOverlay(), false);
      assert.equal(hasAuxOverlay(), true);
      await selectTarget("Auxiliary");
      assert.equal(hasMainOverlay(), false);
      assert.equal(hasAuxOverlay(), false);
    },
  );

  // 5. 取得失敗は空の本文を暗くせず、その列のヘッダーから再試行できる。
  await withMountedSessionWindow(
    {
      sessionRole: "overall-coordinator",
      mainMessages: populatedMainMessages,
      auxMessages: populatedAuxMessages,
      mainRunning: true,
      auxRunning: false,
      withChildThreads: true,
      failSentDeliveries: true,
    },
    async ({
      document,
      hasMainOverlay,
      hasAuxOverlay,
      sentReads,
      selectTarget,
      selectMainThread,
      waitUntil,
    }) => {
      await selectTarget("Auxiliary");
      await selectMainThread("Worker Empty");
      const body = document.querySelector("#session-main-chat-pane");
      assert.ok(body);
      assert.doesNotMatch(
        body.textContent ?? "",
        /Could not load sent messages|Retry Sent Messages/,
      );
      assert.equal(hasMainOverlay(), false);
      assert.equal(hasAuxOverlay(), false);
      const warning = document.querySelector<HTMLButtonElement>(
        '.main-thread-header button[aria-label="Main Conversation Warnings"]',
      );
      assert.ok(warning);
      await act(async () => warning.click());
      const panel = document.querySelector(
        '[role="dialog"][aria-label="Main Conversation Warnings"]',
      );
      const retry = panel?.querySelector<HTMLButtonElement>(
        'button[aria-label="Retry Sent Messages"]',
      );
      assert.ok(retry);
      const readCount = sentReads.length;
      await act(async () => retry.click());
      await waitUntil(
        () => sentReads.length > readCount,
        "Main sent messages retry",
      );
      assert.deepEqual(sentReads.slice(readCount), ["benchmark-main"]);
      assert.equal(hasMainOverlay(), false);
      await selectMainThread("ALL");
      assert.equal(hasMainOverlay(), true);
      assert.equal(hasAuxOverlay(), false);
      await selectTarget("Main");
      assert.equal(hasMainOverlay(), false);
      assert.equal(hasAuxOverlay(), true);
    },
  );

  // 6. 保存済み本文がない個別枠にその枠の実行中応答だけある場合:
  //    - Aux 選択時にその枠を開くとライブ応答があるため Main が暗くなる。
  //    - 同じ状態で保存済み本文も実行中応答もない初期枠へ切り替えると Main は暗くならない。
  await withMountedSessionWindow(
    {
      sessionRole: "overall-coordinator",
      mainMessages: [],
      auxMessages: [],
      mainRunning: true,
      auxRunning: false,
      withChildThreads: true,
      emptyChildRunning: true,
    },
    async ({
      document,
      mainTitle,
      hasMainOverlay,
      hasAuxOverlay,
      waitUntil,
      selectTarget,
      selectMainThread,
    }) => {
      await selectTarget("Auxiliary");
      await selectMainThread("Worker Empty");
      assert.equal(
        document
          .querySelector(
            ".main-thread-header .session-switcher-current .session-switcher-label",
          )
          ?.textContent?.trim(),
        "Worker Empty",
      );
      await waitUntil(
        () =>
          /Main streaming output/.test(
            document.querySelector("#session-main-chat-pane")?.textContent ??
              "",
          ),
        "Worker Empty live streaming output",
      );
      assert.equal(hasMainOverlay(), true);
      assert.equal(hasAuxOverlay(), false);

      await selectMainThread(mainTitle);
      assert.equal(hasMainOverlay(), false);
      assert.equal(hasAuxOverlay(), false);
    },
  );
});
