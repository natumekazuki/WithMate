import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import type { Root } from "react-dom/client";
import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import type { SessionCommandResult } from "../../src-shared/session/session-command.js";
import type { OpenHomeSchedulesRequest } from "../../src-shared/session/session-schedule-window-contract.js";
import type { SessionWindowRestoreResult } from "../../src-shared/window/session-window-restore.js";
import { DEFAULT_APPROVAL_MODE } from "../../src-shared/settings/approval-mode.js";
import { createDefaultAppSettings } from "../../src-shared/settings/provider-settings-state.js";
import {
  buildNewSession,
  projectHomeSessionSummary,
  type SessionSummaryInvalidation,
} from "../../src-shared/session/session-state.js";
import { readSessionMonitorPage } from "../../src-electron/session/session-monitor-query.js";
import { SessionWindowBridge } from "../../src-electron/windows/session-window-bridge.js";
import { SessionWindowRestoreService } from "../../src-electron/windows/session-window-restore-service.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** 呼び出し元の復元 API を接続した実際の Home をマウントし、復元操作とエラー表示を観測可能にする。 */
async function mountHome(
  restoreApi: Pick<
    WithMateWindowApi,
    | "getSessionWindowRestoreSet"
    | "subscribeSessionWindowRestoreSet"
    | "restoreSessionWindows"
  > &
    Partial<WithMateWindowApi>,
) {
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { url: "https://withmate.local/" },
  );
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
  };
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
  })) {
    Object.defineProperty(globalThis, key, { value, configurable: true });
  }
  const api: Partial<WithMateWindowApi> = {
    /** Mate は未作成として応答し、復元の検証に別の既存状態を持ち込まない。 */
    getMateState: async () => "not_created",
    /** Character 一覧を空にし、復元操作以外の選択を必要としない状態を作る。 */
    listCharacters: async () => [],
    /** Home 起動に必要な設定を、シナリオ間で共通の既定値から返す。 */
    getAppSettings: async () => createDefaultAppSettings(),
    /** 設定を固定し、この検証中に更新通知を発生させない。 */
    subscribeAppSettings: () => () => {},
    /** カタログの初期読込には、モデル未登録の Codex Provider を返す。 */
    getModelCatalog: async () => ({
      providers: [
        {
          id: "codex",
          label: "Codex",
          defaultModelId: "",
          defaultReasoningEffort: "",
          models: [],
        },
      ],
    }),
    /** カタログを固定し、復元時に Provider の更新を発生させない。 */
    subscribeModelCatalog: () => () => {},
    /** 利用枠は未取得とし、復元対象の読込と無関係な状態を持ち込まない。 */
    getProviderQuotaTelemetry: async () => null,
    /** 利用枠の更新は送らず、購読解除処理だけを返す。 */
    subscribeProviderQuotaTelemetry: () => () => {},
    /** 保存された復元候補とは独立に、通常の Session 一覧は空の最終ページにする。 */
    listSessionSummaryPage: async () => ({
      entries: [],
      hasMore: false,
      nextCursor: null,
    }),
    /** 監視一覧と Auxiliary のデータを空にし、画面の関心を復元操作に絞る。 */
    listSessionMonitorPage: async () => ({
      entries: [],
      auxiliarySessions: [],
      managedSubagents: [],
      hasMore: false,
      nextCursor: null,
    }),
    /** Character 使用状況は空とし、特定の利用履歴に依存させない。 */
    listSessionCharacterUsage: async () => [],
    /** Session 一覧の再取得を誘発する無効化通知は流さない。 */
    subscribeSessionInvalidation: () => () => {},
    /** テスト中にターン更新を送らず、フォーカスや復元通知による更新だけを観測する。 */
    onSessionTurnUpdated: () => () => {},
    /** 起動時点では開いている Session Window がないものとする。 */
    listOpenSessionWindowIds: async () => [],
    /** 通常ウィンドウの状態変更は通知せず、復元候補専用の通知と切り離す。 */
    subscribeOpenSessionWindowIds: () => () => {},
    /** 稼働中の実行通知は流さず、復元候補の処理に影響させない。 */
    subscribeLiveSessionRunStatus: () => () => {},
    /** Coordination の取得は空リストで終え、追加のページ取得を発生させない。 */
    executeCoordination: async () => ({
      items: [],
      total: 0,
      nextOffset: null,
    }),
    /** 復元操作の検証では Coordination の変更を発生させない。 */
    subscribeCoordinationChanged: () => () => {},
    ...restoreApi,
  };
  dom.window.withmate = api as WithMateWindowApi;
  const container = dom.window.document.getElementById("root")!;
  let root: Root | null = null;
  const { createRoot } = await import("react-dom/client");
  const { default: HomeApp } = await import("../../src/home/HomeApp.js");
  await act(async () => {
    root = createRoot(container);
    root.render(<HomeApp />);
  });
  return {
    dom,
    container,
    /** 復元ボタンをラベルで取得し、復元操作自体が描画されていることを保証する。 */
    restoreButton() {
      const button = Array.from(
        container.querySelectorAll<HTMLButtonElement>("button"),
      ).find(
        (candidate) => candidate.textContent?.trim() === "Restore Sessions",
      );
      assert.ok(button);
      return button;
    },
    /** Home をアンマウントして購読を解除し、DOM と入れ替えたグローバルを元に戻す。 */
    async dispose() {
      await act(async () => root?.unmount());
      for (const [key, value] of Object.entries(previous))
        Object.defineProperty(globalThis, key, { value, configurable: true });
      dom.window.close();
    },
  };
}

// @test-value v2
// kind = "contract"
// claim = "HomeのRecent Sessionsから未読数付きのMentionsに移動して返信を開け、Restore待機中に開いた返信の一覧は復元成功でMonitorに置き換わらない"
// oracle = { type = "contract", ref = "Issue #658 A: Restoreの操作優先とMentionsの両立" }
// fault = "Homeの全幅化で未読一覧と返信への遷移が切れる、またはRestore完了が後から選んだ返信の一覧を閉じる"
// observable = "Recent SessionsとMentionsの表示、未読数、返信遷移の対象と位置、Restore後の選択タブ"
// observation_boundary = "component-behavior"
// scope = "HomeAppのMentions・Recent SessionsとRestoreの競合"
// lifecycle = "permanent"
// @end-test-value
/** 復元中に同じタブの返信を開くと、タブ選択が変わらなくてもその操作が優先される。 */
test("Recent SessionsからMentionsで返信を開け、Restore成功後もMentionsを保つ", async () => {
  const target = {
    kind: "main",
    sessionId: "mention-main",
    incarnationId: "mention-incarnation",
  } as const;
  const position = { target, turnId: 12, assistantMessageSeq: 4 };
  const opens: unknown[] = [];
  let completeRestore!: (result: SessionWindowRestoreResult) => void;
  const home = await mountHome({
    /** 返信先とは別の Session を復元対象とする。 */
    getSessionWindowRestoreSet: async () => ["restored"],
    /** 候補変更による再描画はこの操作順に加えない。 */
    subscribeSessionWindowRestoreSet: () => () => {},
    /** 返信への遷移を先に実行できるように復元応答を保留する。 */
    restoreSessionWindows: () =>
      new Promise((resolve) => {
        completeRestore = resolve;
      }),
    /** Monitor の一覧が空でも、独立した未読返信が表示される。 */
    listUnreadUserMentions: async () => [
      {
        ...position,
        completedAt: "2026-12-15T01:00:00.000Z",
        preview: "Review reply",
        chatTitle: "Review",
        characterName: "Reviewer",
        characterIconPath: "",
      },
    ],
    /** Session だけでなく返信位置まで遷移要求に含まれることを観測する。 */
    openUserMention: async (request) => {
      opens.push(request);
    },
  });
  try {
    const recent = home.container.querySelector<HTMLButtonElement>(
      '[role="tab"][aria-label="Recent Sessions"]',
    );
    assert.ok(recent);
    await act(async () => recent.click());
    assert.ok(home.container.querySelector("#home-panel-recentSessions"));

    const mentions = home.container.querySelector<HTMLButtonElement>(
      '[role="tab"][aria-label="Mentions (1 unread)"]',
    );
    assert.ok(mentions);
    await act(async () => mentions.click());
    const panel = home.container.querySelector("#home-panel-mentions");
    const reply = panel?.querySelector<HTMLButtonElement>(
      'button[aria-label^="Open Mention in Review: Review reply"]',
    );
    assert.ok(reply);

    await act(async () => home.restoreButton().click());
    await act(async () => reply.click());
    assert.deepEqual(opens, [position]);
    await act(async () =>
      completeRestore({
        requestedSessionIds: ["restored"],
        openedSessionIds: ["restored"],
        failures: [],
      }),
    );
    assert.equal(mentions.getAttribute("aria-selected"), "true");
    assert.equal(reply.isConnected, true);
  } finally {
    await home.dispose();
  }
});

// @test-value v2
// kind = "contract"
// claim = "Restore成功は待ち時間中のタブ選択、Home検索編集、Schedulesのビュー・絞り込み・予約フォーム、通知によるCommand Run遷移を上書きしない"
// oracle = { type = "contract", ref = "ISSUE-658 A Local PR v1 review" }
// fault = "Restore開始時と現在のタブ名だけを比べるか、通知による遷移を明示選択として扱わない"
// observable = "Homeの選択タブ、Schedulesの選択値、予約フォームの入力、通知が指定するCommand Runの本文、部分失敗の案内"
// observation_boundary = "component-behavior"
// scope = "HomeAppのRestore完了とユーザー操作・Schedules通知の競合"
// lifecycle = "permanent"
// @end-test-value
/** Restoreを保留して、後続の画面選択とコマンド実行詳細を優先することを確かめる。 */
test("Restore待ちのタブ選択・Home検索・Schedulesの操作を保つ", async () => {
  const target = {
    kind: "main",
    sessionId: "notify-main",
    incarnationId: "notify-incarnation",
  } as const;
  const command: SessionCommandResult = {
    target,
    executionId: "bf1a476b-eff4-45e3-86c1-4367c5f12345",
    command: "npm run verify",
    cwd: "C:/demo",
    state: "completed",
    resume: "both",
    source: null,
    exitCode: 0,
    error: null,
    acceptedAt: "2026-12-16T15:00:00.000Z",
    startedAt: "2026-12-16T15:00:01.000Z",
    finishedAt: "2026-12-16T15:00:02.000Z",
    resultPath: "C:/demo/result.json",
    stdoutPath: "C:/demo/stdout.log",
    stderrPath: "C:/demo/stderr.log",
  };
  let completeRestore!: (value: SessionWindowRestoreResult) => void;
  let notify!: (request: OpenHomeSchedulesRequest) => void;
  const pendingIds = ["restored", "missing"];
  const home = await mountHome({
    /** APIが応答する前にタブ操作と通知が届く順序を作る。 */
    restoreSessionWindows: () =>
      new Promise((resolve) => {
        completeRestore = resolve;
      }),
    /** 復元ボタンを操作できるよう保存済みの候補を提供する。 */
    getSessionWindowRestoreSet: async () => pendingIds,
    /** このケースでは別途候補更新のイベントを送らない。 */
    subscribeSessionWindowRestoreSet: () => () => {},
    /** Homeが開いている間に受けた通知を、実際の購読コールバックへ渡す。 */
    subscribeOpenHomeSchedules: (listener) => {
      notify = listener;
      return () => {};
    },
    /** Schedulesの別データは増やさず、通知の対象だけを検証する。 */
    executeSessionSchedule: (async () => ({
      ok: true,
      data: { items: [], total: 0, nextOffset: null },
    })) as WithMateWindowApi["executeSessionSchedule"],
    /** 通知のtargetとexecutionIdで取得した場合にだけ対象コマンドを返す。 */
    executeScheduledCommand: async (request) => {
      if (request.operation === "get") {
        assert.deepEqual(request.target, target);
        assert.equal(request.executionId, command.executionId);
        return { ok: true, data: { result: command, waitingPosition: null } };
      }
      return { ok: true, data: { items: [], nextOffset: null } };
    },
    /** 通知が指定したSessionの表示名を返す。 */
    listSessionScheduleTargets: async () => [
      {
        target,
        title: "Notification Target",
        parentTitle: null,
        characterName: "",
        characterIconPath: "",
        isOpen: false,
        updatedAt: command.finishedAt!,
      },
    ],
    /** このケースの表示名は候補で足りるため、追加の対象は解決しない。 */
    resolveSessionScheduleTargets: async () => [],
    /** 実行詳細を表示している間はコマンドの状態を変更しない。 */
    subscribeSessionSchedulesChanged: () => () => {},
  });
  /** 操作するタブを実際のナビゲーションから選ぶ。 */
  const choose = async (name: string) => {
    const tab = home.container.querySelector<HTMLButtonElement>(
      `[role="tab"][aria-label="${name}"]`,
    );
    assert.ok(tab);
    await act(async () => tab.click());
  };
  /** Homeで選択中の一覧を取得する。 */
  const selected = () =>
    home.container
      .querySelector('[role="tab"][aria-selected="true"]')
      ?.getAttribute("aria-label");
  /** 登録成功と対象別エラーの両方を伴う復元応答を返す。 */
  const finishRestore = async () => {
    await act(async () =>
      completeRestore({
        requestedSessionIds: pendingIds,
        openedSessionIds: ["restored"],
        failures: [{ sessionId: "missing", reason: "missing" }],
      }),
    );
    assert.match(home.container.textContent ?? "", /missing \(Deleted\)/);
  };
  /** 一覧のselectを実際の変更イベントで操作する。 */
  const selectOption = async (label: string, value: string) => {
    const select = home.container.querySelector<HTMLSelectElement>(
      `select[aria-label="${label}"]`,
    );
    assert.ok(select);
    await act(async () => {
      select.value = value;
      select.dispatchEvent(
        new home.dom.window.Event("change", { bubbles: true }),
      );
    });
    return select;
  };
  try {
    await choose("Characters");
    for (const returnViaRecent of [false, true]) {
      await act(async () => home.restoreButton().click());
      if (returnViaRecent) await choose("Recent Sessions");
      await choose("Characters");
      await finishRestore();
      assert.equal(selected(), "Characters");
    }

    await choose("Recent Sessions");
    const search = home.container.querySelector<HTMLInputElement>(
      '[aria-label="Search Sessions And Characters"]',
    );
    assert.ok(search);
    for (const { value, composing } of [
      { value: "Pending search", composing: false },
      { value: "復元中の検索", composing: true },
    ]) {
      await act(async () => home.restoreButton().click());
      search.focus();
      await act(async () => {
        if (composing) {
          search.dispatchEvent(
            new home.dom.window.CompositionEvent("compositionstart", {
              bubbles: true,
            }),
          );
        }
        Object.getOwnPropertyDescriptor(
          home.dom.window.HTMLInputElement.prototype,
          "value",
        )!.set!.call(search, value);
        search.dispatchEvent(
          new home.dom.window.InputEvent("input", {
            bubbles: true,
            isComposing: composing,
          }),
        );
      });
      await finishRestore();
      assert.equal(selected(), "Recent Sessions");
      assert.equal(search.value, value);
      assert.equal(home.dom.window.document.activeElement, search);
      if (composing) {
        await act(async () =>
          search.dispatchEvent(
            new home.dom.window.CompositionEvent("compositionend", {
              bubbles: true,
              data: value,
            }),
          ),
        );
      }
    }

    await choose("Schedules");
    await act(async () => home.restoreButton().click());
    const newSchedule = home.container.querySelector<HTMLButtonElement>(
      '[aria-label="New Schedule"]',
    );
    assert.ok(newSchedule);
    await act(async () => newSchedule.click());
    const prompt = home.container.querySelector<HTMLTextAreaElement>(
      '[aria-label="Schedule Prompt"]',
    );
    assert.ok(prompt);
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        home.dom.window.HTMLTextAreaElement.prototype,
        "value",
      )!.set!.call(prompt, "Keep this schedule draft");
      prompt.dispatchEvent(
        new home.dom.window.Event("input", { bubbles: true }),
      );
    });
    await finishRestore();
    assert.equal(selected(), "Schedules");
    assert.equal(
      home.container.querySelector('[aria-label="Schedule Prompt"]'),
      prompt,
    );
    assert.equal(prompt.value, "Keep this schedule draft");
    await choose("Characters");

    await choose("Schedules");
    await act(async () => home.restoreButton().click());
    const view = await selectOption("Schedules View", "runs");
    await finishRestore();
    assert.equal(selected(), "Schedules");
    assert.ok(view.isConnected);
    assert.equal(view.value, "runs");

    await act(async () => home.restoreButton().click());
    const status = await selectOption("Filter By Status", "errors");
    await finishRestore();
    assert.equal(selected(), "Schedules");
    assert.ok(status.isConnected);
    assert.equal(status.value, "errors");
    assert.equal(view.value, "runs");

    await act(async () => home.restoreButton().click());
    const filter = home.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Filter By Session"]',
    );
    assert.ok(filter);
    await act(async () => filter.click());
    const option = [
      ...home.dom.window.document.querySelectorAll<HTMLElement>(
        '[role="option"]',
      ),
    ].find((entry) => entry.textContent?.includes("Notification Target"));
    assert.ok(option);
    await act(async () => option.click());
    await finishRestore();
    assert.equal(selected(), "Schedules");
    assert.ok(filter.isConnected);
    assert.match(filter.textContent ?? "", /Notification Target/);
    assert.equal(view.value, "runs");
    assert.equal(status.value, "errors");
    await choose("Characters");

    await act(async () => home.restoreButton().click());
    await act(async () => notify({ target, executionId: command.executionId }));
    const detail = home.container.querySelector('[role="dialog"]');
    assert.ok(detail);
    assert.equal(
      detail.querySelector(".schedule-prompt-full")?.textContent,
      command.command,
    );
    await finishRestore();
    assert.equal(selected(), "Schedules");
    assert.equal(home.container.querySelector('[role="dialog"]'), detail);
    assert.equal(
      detail.querySelector(".schedule-prompt-full")?.textContent,
      command.command,
    );
  } finally {
    await home.dispose();
  }
});

// @test-value v2
// kind = "contract"
// claim = "Homeは初期復元候補の取得errorを表示し、障害解消後のfocus再取得で同じserviceの通知・候補・復元操作を回復する"
// oracle = { type = "contract", ref = "docs/features/session-window-restore.md#失敗時の扱い" }
// fault = "読込失敗を0件へ隠すか、回復してもerrorと無効な復元操作を残すか、正常時もfocusごとに再読込する"
// observable = "実Home DOMのerrorとRestore button、serviceのstorage読込回数とopen対象"
// observation_boundary = "consumer"
// scope = "Home restore recovery subscription and focus"
// lifecycle = "permanent"
// impact = "一時障害後もRestore Sessionsが使用できない"
// distinction = "service単体ではHome effectの再取得・通知・feedback・button結線を確認できない"
// @end-test-value
/** 復元候補の取得失敗は操作を無効にして表示し、障害解消後のフォーカスで再取得する。正常になればフォーカスで再読込せず、同じサービスで対象を開く。 */
test("Homeは読込失敗後だけfocusで再取得し、同一serviceの復元操作を回復する", async () => {
  let available = false;
  let loads = 0;
  let onSnapshot: ((sessionIds: string[]) => void) | undefined;
  const opened: string[] = [];
  const service = new SessionWindowRestoreService({
    storage: {
      /** 読込回数を数え、利用可能になるまではストレージ障害を返し、その後は復元待ちの ID を返す。 */
      async loadSnapshot() {
        loads += 1;
        if (!available) throw new Error("Restore storage unavailable");
        return ["pending"];
      },
      /** 候補の読込と消費を検査するため、スナップショットを書き出さない。 */
      async saveSnapshot() {},
    },
    /** 保存済みの ID に対して、復元サービスが扱える Session 要約があるものとする。 */
    getSessionSummary: () => ({}),
    /** 既存ウィンドウの復元状態を空にし、保存候補が監視一覧へ復元されるようにする。 */
    getSessionWindowRestoreStates: () => new Map(),
    /** サービスが監視一覧へ復元した Session ID を、実ウィンドウを開かず記録する。 */
    async restoreMonitorSession(sessionId) {
      opened.push(sessionId);
    },
    /** サービスが発行した候補の最新版をコピーして Home のリスナーへ通知する。 */
    onRestoreSetChanged: (sessionIds) => onSnapshot?.([...sessionIds]),
  });
  const home = await mountHome({
    /** Home での候補取得を、テスト用ストレージに接続した実際の復元サービスへ委譲する。 */
    getSessionWindowRestoreSet: () => service.getSnapshot(),
    /** 候補変更の通知先を保持し、Home の購読解除後は配信しない。 */
    subscribeSessionWindowRestoreSet(listener) {
      onSnapshot = listener;
      return () => {
        onSnapshot = undefined;
      };
    },
    /** Home の復元操作を実サービスのスナップショット復元へ委譲する。 */
    restoreSessionWindows: () => service.restoreSnapshot(),
  });
  try {
    assert.match(
      home.container.textContent ?? "",
      /Restore storage unavailable/,
    );
    assert.equal(home.restoreButton().disabled, true);
    assert.equal(loads, 1);
    available = true;
    await act(async () =>
      home.dom.window.dispatchEvent(new home.dom.window.Event("focus")),
    );
    assert.equal(
      home.container.textContent?.includes("Restore storage unavailable"),
      false,
    );
    assert.equal(home.restoreButton().disabled, false);
    assert.equal(loads, 2);
    await act(async () =>
      home.dom.window.dispatchEvent(new home.dom.window.Event("focus")),
    );
    assert.equal(loads, 2);
    await act(async () => home.restoreButton().click());
    assert.deepEqual(opened, ["pending"]);
    assert.equal(home.restoreButton().disabled, true);
  } finally {
    await home.dispose();
  }
});

// @test-value v2
// kind = "contract"
// claim = "Homeは回復通知後の古い初期取得errorを無視し、対象別復元失敗のfeedbackを通常の候補通知で消さない"
// oracle = { type = "contract", ref = "docs/features/session-window-restore.md#失敗時の扱い" }
// fault = "回復済み候補へ遅延errorを重ねるか、候補通知で対象別failureを隠す"
// observable = "Home DOMのfeedback、Restore button、復元API呼出し数"
// observation_boundary = "consumer"
// scope = "Home restore snapshot notification and stale initial failure"
// lifecycle = "permanent"
// @end-test-value
/** 候補通知で回復してから届いた旧取得エラーは表示せず、個別ウィンドウの復元失敗は、その後の通常の候補通知でも保持する。 */
test("回復通知より古い取得errorを表示せず、対象別復元失敗は候補通知後も残す", async () => {
  let rejectInitial!: (error: Error) => void;
  const initial = new Promise<string[]>((_resolve, reject) => {
    rejectInitial = reject;
  });
  let onSnapshot: ((sessionIds: string[]) => void) | undefined;
  let restores = 0;
  const home = await mountHome({
    /** 初回取得の応答を保留し、候補通知より後に古いエラーを返せるようにする。 */
    getSessionWindowRestoreSet: () => initial,
    /** 回復通知と後続の候補更新を送るリスナーを保持し、解除時に破棄する。 */
    subscribeSessionWindowRestoreSet(listener) {
      onSnapshot = listener;
      return () => {
        onSnapshot = undefined;
      };
    },
    /** 復元失敗と、別の操作で候補がなくなった結果を順に返す。 */
    async restoreSessionWindows() {
      restores += 1;
      if (restores > 1)
        return { requestedSessionIds: [], openedSessionIds: [], failures: [] };
      return {
        requestedSessionIds: ["saved"],
        openedSessionIds: [],
        failures: [{ sessionId: "saved", reason: "open-failed" }],
      };
    },
  });
  try {
    await act(async () => onSnapshot?.(["saved"]));
    await act(async () => rejectInitial(new Error("Stale initial error")));
    assert.equal(
      home.container.textContent?.includes("Stale initial error"),
      false,
    );
    assert.equal(home.restoreButton().disabled, false);
    const charactersTab = home.container.querySelector<HTMLButtonElement>(
      '[role="tab"][aria-label="Characters"]',
    )!;
    await act(async () => charactersTab.click());
    await act(async () => home.restoreButton().click());
    assert.equal(restores, 1);
    assert.equal(charactersTab.getAttribute("aria-selected"), "true");
    assert.match(
      home.container.textContent ?? "",
      /saved \(Could not add to Monitor\)/,
    );
    await act(async () => onSnapshot?.(["saved", "other"]));
    assert.match(
      home.container.textContent ?? "",
      /saved \(Could not add to Monitor\)/,
    );
    await act(async () => home.restoreButton().click());
    assert.equal(restores, 2);
    assert.equal(charactersTab.getAttribute("aria-selected"), "true");
  } finally {
    await home.dispose();
  }
});

// @test-value v2
// kind = "contract"
// claim = "HomeのRestore SessionsはMonitor一覧へ未読状態ごと復元し、成功時はWindowを開かずMonitorへ切り替える"
// oracle = { type = "contract", ref = "docs/features/session-window-restore.md#復元操作" }
// fault = "Restoreで別タブに残る、Windowを生成する、復元した対象や未読状態を表示できない、または行クリックで別Sessionを開く"
// observable = "選択中タブ、openSession呼出し列、Home Monitorのカード一覧と未読表示、Restoreボタン状態"
// observation_boundary = "consumer"
// scope = "Home restore-to-monitor flow with unread state and row open"
// lifecycle = "permanent"
// impact = "復元先が分からない、または再開不要なSessionのWindowまで開いてしまう"
// distinction = "Main単体ではタブ切替・Monitorの再描画・個別openの結線を検証できない"
// @end-test-value
/** 復元の成功後に Monitor へ移り、各行から必要な Window だけ開けることを確かめる。 */
test("HomeのRestore Sessionsは成功時だけMonitorへ切り替え、行から個別openできる", async () => {
  const alpha = projectHomeSessionSummary(
    buildNewSession({
      id: "session-alpha",
      taskTitle: "Alpha Restored",
      workspaceLabel: "demo",
      workspacePath: "/demo",
      branch: "main",
      character: "Luna",
      characterId: "char-1",
      characterIconPath: "",
      characterThemeColors: { main: "#6d88ff", sub: "#9fb5ff" },
      provider: "codex",
      approvalMode: DEFAULT_APPROVAL_MODE,
    }),
  );
  const beta = projectHomeSessionSummary(
    buildNewSession({
      id: "session-beta",
      taskTitle: "Beta Restored",
      workspaceLabel: "demo",
      workspacePath: "/demo",
      branch: "main",
      character: "Sora",
      characterId: "char-2",
      characterIconPath: "",
      characterThemeColors: { main: "#6d88ff", sub: "#9fb5ff" },
      provider: "codex",
      approvalMode: DEFAULT_APPROVAL_MODE,
    }),
  );
  const summaries = new Map([
    [alpha.id, alpha],
    [beta.id, beta],
  ]);
  let onSnapshot: ((sessionIds: string[]) => void) | undefined;
  const invalidationListeners = new Set<
    (payload: SessionSummaryInvalidation) => void
  >();
  const openedSessions: string[] = [];
  let createdWindows = 0;
  let service!: SessionWindowRestoreService;
  const bridge = new SessionWindowBridge({
    /** 復元時にウィンドウ生成が一切呼ばれないことを数える。 */
    createWindow() {
      createdWindows += 1;
      throw new Error("Restore must not create a window");
    },
    /** 会話画面の読込が発生しないことを保証する。 */
    async loadChatEntry() {
      throw new Error("Restore must not load chat");
    },
    /** 復元経路ではウィンドウ用の同期取得を使わない。 */
    getSession: () => null,
    /** 実行中確認を挟まない。 */
    isRunInFlight: () => false,
    /** 終了確認は使わない。 */
    confirmCloseWhileRunning: () => false,
    /** 開窓一覧の配信を無操作にする。 */
    broadcastOpenSessionWindowIds() {},
    /** 監視保持の更新を同じ復元サービスへ保存する。 */
    persistOpenSessionWindowIds: (ids) => service.saveSnapshot(ids),
  });
  service = new SessionWindowRestoreService({
    storage: {
      /** 2件の復元候補を返す。 */
      async loadSnapshot() {
        return [alpha.id, beta.id];
      },
      /** 保存の成否を分離する。 */
      async saveSnapshot() {},
    },
    /** 会話本文を読まず要約の存在だけを返す。 */
    getSessionSummary: (id) => summaries.get(id) ?? null,
    /** 実ブリッジの現在状態を照合する。 */
    getSessionWindowRestoreStates: () => bridge.getSessionWindowRestoreStates(),
    /** Windowを作らず監視一覧へ復元する。 */
    restoreMonitorSession: (id) => bridge.restoreMonitorSession(id),
    /** 監視一覧への復元を Home の購読へ配信する。 */
    onMonitorSessionsRestored: (ids) => {
      for (const listener of invalidationListeners) {
        listener({ scope: "ids", sessionIds: [...ids], detailChanged: false });
      }
    },
    /** 候補変化を Home へ通知する。 */
    onRestoreSetChanged: (ids) => onSnapshot?.([...ids]),
  });

  const home = await mountHome({
    /** 実サービスから初期候補を取得する。 */
    getSessionWindowRestoreSet: () => service.getSnapshot(),
    /** 候補変化の購読を保持する。 */
    subscribeSessionWindowRestoreSet(listener) {
      onSnapshot = listener;
      return () => {
        onSnapshot = undefined;
      };
    },
    /** 実サービスの復元を実行する。 */
    restoreSessionWindows: () => service.restoreSnapshot(),
    /** 復元通知を Monitor フックへ届ける。 */
    subscribeSessionInvalidation(listener) {
      invalidationListeners.add(listener);
      return () => invalidationListeners.delete(listener);
    },
    /** 実ブリッジの監視集合と未読状態を Monitor ページとして返す。 */
    listSessionMonitorPage: (request) =>
      readSessionMonitorPage(
        {
          /** 実ブリッジから重複のない監視対象を返す。 */
          listMonitorSessionIds: () => bridge.listMonitorSessionIds(),
          /** 監視対象 ID に対応する保存済み要約だけを返す。 */
          readSummaries: async (ids) =>
            ids
              .map((id) => summaries.get(id))
              .filter((entry): entry is typeof alpha => Boolean(entry)),
          /** Auxiliary は空とする。 */
          readAuxiliarySummaries: async () => [],
          /** 管理子は空とする。 */
          readManagedSubagents: async () => [],
          /** ライブ実行なしとする。 */
          getLiveSessionRun: () => null,
          /** Alpha にだけ未読結果がある状態を再現する。 */
          hasUnreadResult: (id) => id === alpha.id,
        },
        request,
      ),
    /** 行クリック時に開かれた Session ID だけを記録する。 */
    async openSession(sessionId) {
      openedSessions.push(sessionId);
    },
  });

  try {
    const charactersTab = Array.from(
      home.container.querySelectorAll<HTMLButtonElement>('button[role="tab"]'),
    ).find((button) => button.getAttribute("aria-label") === "Characters");
    const monitorTab = Array.from(
      home.container.querySelectorAll<HTMLButtonElement>('button[role="tab"]'),
    ).find((button) => button.getAttribute("aria-label") === "Monitor");
    assert.ok(charactersTab && monitorTab);

    await act(async () => charactersTab.click());
    assert.equal(charactersTab.getAttribute("aria-selected"), "true");
    assert.equal(home.restoreButton().disabled, false);

    await act(async () => home.restoreButton().click());
    assert.equal(createdWindows, 0);
    assert.deepEqual(openedSessions, []);
    assert.equal(monitorTab.getAttribute("aria-selected"), "true");
    assert.equal(home.restoreButton().disabled, true);

    const rowButtons = Array.from(
      home.container.querySelectorAll<HTMLButtonElement>(
        "#home-panel-monitor .home-monitor-parent-button",
      ),
    );
    const titles = rowButtons.map((button) =>
      button.querySelector(".home-monitor-parent-title")?.textContent?.trim(),
    );
    assert.equal(rowButtons.length, 2);
    assert.deepEqual(
      new Set(titles),
      new Set(["Alpha Restored", "Beta Restored"]),
    );
    const alphaButton = rowButtons.find((button) =>
      button.textContent?.includes("Alpha Restored"),
    );
    const betaButton = rowButtons.find((button) =>
      button.textContent?.includes("Beta Restored"),
    );
    assert.ok(alphaButton && betaButton);
    assert.equal(alphaButton.classList.contains("has-unread-result"), true);
    assert.equal(betaButton.classList.contains("has-unread-result"), false);

    await act(async () => betaButton.click());
    assert.deepEqual(openedSessions, [beta.id]);
  } finally {
    await home.dispose();
  }
});

// @test-value v2
// kind = "contract"
// claim = "前回の有効候補が自動の実行監視で Monitor に表示されていても Home の Restore CTA を無効化せず、Restore 実行で重複なく復元資格を確定できる"
// oracle = { type = "contract", ref = "src/home/HomeApp.tsx; src-electron/windows/session-window-bridge.ts" }
// fault = "Monitor 表示中の ID を Home の Restore CTA から除外し、自動監視中の前回候補を復元できなくする"
// observable = "Restore ボタンの活性状態、Restore 実行後の Monitor 行数・ボタン非活性・Quit 保存候補"
// observation_boundary = "public-boundary"
// scope = "home-restore-cta-with-auto-monitor"
// lifecycle = "permanent"
// impact = "予約実行などで自動監視された前回候補をユーザーが復元・保持できなくなる"
// distinction = "Bridge 単体テストでは HomeApp の pendingSessionWindowRestoreIds フィルタによる CTA 無効化を検出できない"
// @end-test-value
/** 自動監視だけで Monitor に出ている前回候補でも Home の Restore CTA が有効なまま残り、重複なく復元できることを確かめる。 */
test("Homeは自動監視だけでMonitor表示中の前回候補をRestore CTAから除外しない", async () => {
  const alpha = projectHomeSessionSummary(
    buildNewSession({
      id: "auto-monitored-alpha",
      taskTitle: "Auto Monitored Alpha",
      workspaceLabel: "demo",
      workspacePath: "/tmp/demo",
      branch: "",
      characterId: "char-1",
      character: "Luna",
      characterIconPath: "",
      characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
      approvalMode: DEFAULT_APPROVAL_MODE,
    }),
  );
  let onSnapshot: ((sessionIds: string[]) => void) | undefined;
  const invalidationListeners = new Set<
    (payload: SessionSummaryInvalidation) => void
  >();
  let persistedSnapshot: string[] = [alpha.id];
  const writes: Promise<void>[] = [];
  let bridge!: SessionWindowBridge<never>;
  const service = new SessionWindowRestoreService({
    storage: {
      /** 前回の有効候補として Alpha を返す。 */
      async loadSnapshot() {
        return [...persistedSnapshot];
      },
      /** 保存された候補一覧を記録する。 */
      async saveSnapshot(ids) {
        persistedSnapshot = [...ids];
      },
    },
    /** Alpha の要約存在を返す。 */
    getSessionSummary: (id) => (id === alpha.id ? alpha : null),
    /** 実ブリッジの復元状態を渡す。 */
    getSessionWindowRestoreStates: () => bridge.getSessionWindowRestoreStates(),
    /** ウィンドウを作らず実ブリッジへ復元する。 */
    restoreMonitorSession: (id) => bridge.restoreMonitorSession(id),
    /** 復元通知を Home の Monitor 購読へ届ける。 */
    onMonitorSessionsRestored: (ids) => {
      for (const listener of invalidationListeners) {
        listener({ scope: "ids", sessionIds: [...ids], detailChanged: false });
      }
    },
    /** 候補変化を Home へ通知する。 */
    onRestoreSetChanged: (ids) => onSnapshot?.([...ids]),
  });
  bridge = new SessionWindowBridge({
    /** Window は作らない。 */
    createWindow: () => {
      throw new Error("must not create window");
    },
    /** 読込は使わない。 */
    loadChatEntry: async () => undefined,
    /** 会話詳細は不要。 */
    getSession: () => null,
    /** 自動監視で実行中とする。 */
    isRunInFlight: () => true,
    /** 確認は使わない。 */
    confirmCloseWhileRunning: () => false,
    /** 開窓一覧通知は使わない。 */
    broadcastOpenSessionWindowIds() {},
    /** 保存結果を実復元サービスへ渡す。 */
    persistOpenSessionWindowIds: (ids) => {
      const write = service.saveSnapshot(ids);
      writes.push(write);
      return write;
    },
  });

  // 起動直後に予約実行などで Alpha が自動監視に入った状態を再現する。
  bridge.updateSessionMonitorRun(alpha.id, alpha.id, true);

  const home = await mountHome({
    /** 実サービスから未復元候補を取得する。 */
    getSessionWindowRestoreSet: () => service.getSnapshot(),
    /** 候補変化の購読を保持する。 */
    subscribeSessionWindowRestoreSet(listener) {
      onSnapshot = listener;
      return () => {
        onSnapshot = undefined;
      };
    },
    /** 実サービスの復元を実行する。 */
    restoreSessionWindows: () => service.restoreSnapshot(),
    /** 復元通知を Monitor フックへ届ける。 */
    subscribeSessionInvalidation(listener) {
      invalidationListeners.add(listener);
      return () => invalidationListeners.delete(listener);
    },
    /** 実ブリッジの監視一覧を Monitor ページとして返す。 */
    listSessionMonitorPage: (request) =>
      readSessionMonitorPage(
        {
          /** 実ブリッジの監視対象を返す。 */
          listMonitorSessionIds: () => bridge.listMonitorSessionIds(),
          /** Alpha の要約だけを返す。 */
          readSummaries: async (ids) => (ids.includes(alpha.id) ? [alpha] : []),
          /** Auxiliary は空とする。 */
          readAuxiliarySummaries: async () => [],
          /** 管理子は空とする。 */
          readManagedSubagents: async () => [],
          /** ライブ実行状態は簡略化する。 */
          getLiveSessionRun: () => null,
          /** 未読なしとする。 */
          hasUnreadResult: () => false,
        },
        request,
      ),
  });

  try {
    // Monitor に Alpha が表示されていても自動監視だけなので Restore ボタンは有効なまま。
    const initialRows = home.container.querySelectorAll(
      "#home-panel-monitor .home-monitor-parent-button",
    );
    assert.equal(initialRows.length, 1);
    assert.equal(home.restoreButton().disabled, false);

    // Restore 実行後は重複せず 1 行のまま CTA が非活性になり、Quit 保存候補にも残る。
    await act(async () => home.restoreButton().click());
    await Promise.all(writes);
    assert.equal(home.restoreButton().disabled, true);
    assert.equal(
      home.container.querySelectorAll(
        "#home-panel-monitor .home-monitor-parent-button",
      ).length,
      1,
    );
    await bridge.prepareSnapshotForQuit();
    await Promise.all(writes);
    assert.deepEqual(persistedSnapshot, [alpha.id]);
  } finally {
    await home.dispose();
  }
});
