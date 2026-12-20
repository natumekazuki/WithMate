import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import type { Root } from "react-dom/client";

import type { CharacterCatalogEntry } from "../../src-shared/character/character-catalog.js";
import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import type {
  HomeLocalPrRowsInput,
  LocalPrOverviewItem,
} from "../../src-shared/local-pr/local-pr-overview.js";
import type { ModelCatalogSnapshot } from "../../src-shared/settings/model-catalog.js";
import type { MateStorageState } from "../../src-shared/mate/mate-state.js";
import {
  buildNewSession,
  normalizeSessionSummary,
  projectHomeSessionSummary,
  type CreateSessionRequest,
} from "../../src-shared/session/session-state.js";
import type { AuxiliarySessionSummary } from "../../src-shared/auxiliary/auxiliary-session-state.js";
import type {
  LiveElicitationRequest,
  LiveSessionRunState,
} from "../../src-shared/session/runtime-state.js";
import { projectLiveSessionRunStatus } from "../../src-shared/session/live-session-run-status.js";
import { createDefaultAppSettings } from "../../src-shared/settings/provider-settings-state.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** 起動ダイアログで表示名と選択 ID が一致する有効な Character を用意する。 */
function createCharacter(id: string): CharacterCatalogEntry {
  return {
    id,
    name: id,
    description: "",
    iconFilePath: "",
    theme: { main: "#6f8cff", sub: "#6fb8c7" },
    state: "active",
    createdAt: "",
    updatedAt: "",
    archivedAt: null,
  };
}

/** 非同期データの成功と失敗を、画面操作の前後で任意に発生させる。 */
function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

/** 指定範囲から表示名の一致するボタンを探し、見つからなければ失敗とする。 */
function findButton(container: Element, text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find(
    (candidate) => candidate.textContent?.trim() === text,
  );
  assert.ok(button, `${text} button should exist`);
  return button;
}

/** HomeApp テスト用の JSDOM 環境とグローバル参照を用意し、終了時に元へ戻す。 */
function setupHomeAppDom() {
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    {
      url: "https://withmate.local/",
    },
  );
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousHTMLElement = globalThis.HTMLElement;
  Object.defineProperty(globalThis, "window", {
    value: dom.window,
    configurable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: dom.window.document,
    configurable: true,
  });
  Object.defineProperty(globalThis, "HTMLElement", {
    value: dom.window.HTMLElement,
    configurable: true,
  });
  const rootElement = dom.window.document.getElementById("root");
  assert.ok(rootElement);
  return {
    dom,
    rootElement,
    /** DOM とグローバル参照を元の状態へ復元する。 */
    cleanup() {
      dom.window.close();
      Object.defineProperty(globalThis, "window", {
        value: previousWindow,
        configurable: true,
      });
      Object.defineProperty(globalThis, "document", {
        value: previousDocument,
        configurable: true,
      });
      Object.defineProperty(globalThis, "HTMLElement", {
        value: previousHTMLElement,
        configurable: true,
      });
    },
  };
}

/** 空の一覧・購読・補助状態だけを持つ HomeApp 用の標準 Window API モックを作る。 */
function createIdleHomeWindowApi(
  overrides: Partial<WithMateWindowApi> = {},
): Partial<WithMateWindowApi> {
  return {
    /** 起動済みの Mate を既定値として返す。 */
    getMateState: async () => "active",
    /** 起動時の設定に既定のアプリ設定を用意する。 */
    getAppSettings: async () => createDefaultAppSettings(),
    /** 設定変更イベントの無操作購読を返す。 */
    subscribeAppSettings: () => () => {},
    /** 未表示のプロバイダー使用枠は空として返す。 */
    getProviderQuotaTelemetry: async () => null,
    /** クォータ更新通知の無操作購読を返す。 */
    subscribeProviderQuotaTelemetry: () => () => {},
    /** 最小構成のモデル一覧を返す。 */
    getModelCatalog: async () => ({ providers: [] }),
    /** Character 一覧を空で返す。 */
    listCharacters: async () => [],
    /** 既存会話の履歴を空とする。 */
    listSessionSummaryPage: async () => ({
      entries: [],
      hasMore: false,
      nextCursor: null,
    }),
    /** 稼働一覧に Main と Auxiliary がいない場合を返す。 */
    listSessionMonitorPage: async () => ({
      entries: [],
      auxiliarySessions: [],
      managedSubagents: [],
      hasMore: false,
      nextCursor: null,
    }),
    /** 調整画面の項目は空として返す。 */
    executeCoordination: async () => ({
      items: [],
      total: 0,
      nextOffset: null,
    }),
    /** 調整一覧の変更通知は配信しない。 */
    subscribeCoordinationChanged: () => () => {},
    /** 個別要約の読取から既存会話を返さない。 */
    getSessionSummary: async () => null,
    /** Character の過去の使用状況は用意しない。 */
    listSessionCharacterUsage: async () => [],
    /** 会話一覧の失効通知は発生させない。 */
    subscribeSessionInvalidation: () => () => {},
    /** 既存ターンの進行通知は発生させない。 */
    onSessionTurnUpdated: () => () => {},
    /** 起動前に開いた会話を列挙しない。 */
    listOpenSessionWindowIds: async () => [],
    /** 既存ウィンドウの開閉イベントを発生させない。 */
    subscribeOpenSessionWindowIds: () => () => {},
    /** 再起動から復元するウィンドウはない状態にする。 */
    getSessionWindowRestoreSet: async () => [],
    /** 復元対象の変化は通知しない。 */
    subscribeSessionWindowRestoreSet: () => () => {},
    /** 既存会話の実行通知は配信しない。 */
    subscribeLiveSessionRunStatus: () => () => {},
    ...overrides,
  };
}

// @test-value v2
// kind = "contract"
// claim = "New Sessionは開いた時のCharacter一覧を表示・選択・起動候補に保持し、Homeの遅延取得や再フォーカス取得から分離する"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md New Session dialog / GitHub Issue #745" }
// fault = "Homeの取得開始・成功・失敗が開いているdialogの一覧、選択、focus、scroll、起動候補を上書きする"
// observable = "Home管理一覧の更新とエラー、dialogの選択済みradioとfocus/scroll保持、createSessionのCharacter、再表示後の最新一覧"
// observation_boundary = "component-behavior"
// scope = "HomeAppのCharacter取得とNew Sessionの開閉・開始"
// lifecycle = "permanent"
// impact = "別Windowから戻った際の入力中断や、表示と異なるCharacterでの起動を防ぐ"
// distinction = "dialog単体では検出できないHomeのfocus購読・初回取得・起動要求とのstate結線を検証する"
// @end-test-value
/** 開いている起動ダイアログの選択、入力、フォーカスを Home の一覧再取得から分離し、次回の表示でだけ最新の一覧を使う。 */
test("HomeのCharacter再取得中もNew Sessionの一覧を維持し、再表示時に最新化する", async () => {
  const { dom, rootElement, cleanup } = setupHomeAppDom();

  const initialLoad = createDeferred<CharacterCatalogEntry[]>();
  const focusLoad = createDeferred<CharacterCatalogEntry[]>();
  const failedFocusLoad = createDeferred<CharacterCatalogEntry[]>();
  const openingEntries = [createCharacter("Opening Character")];
  const latestEntries = [createCharacter("Latest Character")];
  let listCalls = 0;
  const requests: CreateSessionRequest[] = [];
  const openedSessionIds: string[] = [];
  const api = createIdleHomeWindowApi({
    /** 初回取得、起動時の一覧、再フォーカス時の成否を呼び出し順に再現する。 */
    listCharacters: async () => {
      listCalls += 1;
      switch (listCalls) {
        case 1:
          return initialLoad.promise;
        case 2:
          return openingEntries;
        case 3:
          return focusLoad.promise;
        case 4:
          return failedFocusLoad.promise;
        default:
          return latestEntries;
      }
    },
    /** Mate が未作成の Home を使用する。 */
    getMateState: async () => "not_created",
    /** 選択できるプロバイダーと既定モデルを一件に固定する。 */
    getModelCatalog: async () => ({
      providers: [
        {
          id: "codex",
          label: "Codex",
          defaultModelId: "gpt-5.4",
          defaultReasoningEffort: "high",
          models: [
            { id: "gpt-5.4", label: "GPT-5.4", reasoningEfforts: ["high"] },
          ],
        },
      ],
    }),
    /** ダイアログのスナップショットから送られた作成要求を保存し、成功した会話を返す。 */
    createSession: async (input) => {
      requests.push(input);
      return buildNewSession({
        ...input,
        id: "created-session",
        workspaceLabel: "Session Folder",
        workspacePath: "C:\\sessions\\created-session",
        branch: "",
        approvalMode: "on-request",
      });
    },
    /** 作成成功後に開く対象の会話 ID を記録する。 */
    openSession: async (id) => {
      openedSessionIds.push(id);
    },
  });
  dom.window.withmate = api as WithMateWindowApi;

  let root: Root | null = null;
  try {
    const { createRoot } = await import("react-dom/client");
    const { default: HomeApp } = await import("../../src/home/HomeApp.js");
    await act(async () => {
      root = createRoot(rootElement);
      root.render(<HomeApp />);
    });
    await act(async () => findButton(rootElement, "Characters").click());
    const homeCharacters = rootElement.querySelector(
      '[role="tabpanel"][aria-label="Characters"]',
    );
    assert.ok(homeCharacters);
    const newSession = rootElement.querySelector<HTMLButtonElement>(
      '[aria-label="New session"]',
    );
    assert.ok(newSession);
    await act(async () => newSession.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const dialog = rootElement.querySelector(
      '[role="dialog"][aria-label="New Session"]',
    );
    assert.ok(dialog);
    const title = dialog.querySelector<HTMLInputElement>(
      "#launch-session-title",
    );
    const trigger = dialog.querySelector<HTMLButtonElement>(
      "#launch-character-trigger",
    );
    assert.ok(title && trigger);
    await act(async () => trigger.click());
    const initialOptions = Array.from(
      dom.window.document.querySelectorAll<HTMLButtonElement>(
        '.home-launch-character-popover [role="option"]',
      ),
    );
    const openingOption = initialOptions.at(-1);
    assert.ok(openingOption);
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        dom.window.HTMLInputElement.prototype,
        "value",
      )!.set!.call(title, "Task");
      title.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      findButton(dialog, "Session Folder").click();
      openingOption.click();
    });
    await act(async () => trigger.click());
    const list = dom.window.document.querySelector<HTMLElement>(
      '.home-launch-character-popover [role="listbox"]',
    );
    const selected = list?.querySelector<HTMLButtonElement>(
      '[aria-selected="true"]',
    );
    assert.ok(list && selected);
    list.scrollTop = 80;
    const searchInput = dom.window.document.querySelector<HTMLInputElement>(
      '[aria-label="Search Characters"]',
    );
    assert.ok(searchInput);
    const start = findButton(dialog, "Start");
    /** 一覧の要素、選択・フォーカス・スクロール、タイトルと起動可否が変化していないことをまとめて確かめる。 */
    const assertDialogStable = () => {
      assert.equal(
        dom.window.document.querySelector(
          '.home-launch-character-popover [role="listbox"]',
        ),
        list,
      );
      assert.equal(list.querySelector('[aria-selected="true"]'), selected);
      assert.equal(
        trigger.querySelector(".home-launch-character-value-text")?.textContent,
        "Opening Character",
      );
      assert.equal(dom.window.document.activeElement, searchInput);
      assert.equal(list.scrollTop, 80);
      assert.equal(title.value, "Task");
      assert.equal(start.disabled, false);
      assert.deepEqual(
        Array.from(list.querySelectorAll("strong"), (node) => node.textContent),
        ["Random", "Opening Character"],
      );
    };
    assertDialogStable();

    await act(async () =>
      initialLoad.resolve([createCharacter("Late Initial Character")]),
    );
    assert.match(homeCharacters.textContent ?? "", /Late Initial Character/);
    assertDialogStable();

    await act(async () =>
      dom.window.dispatchEvent(new dom.window.Event("focus")),
    );
    assert.equal(listCalls, 3);
    assert.ok(
      homeCharacters.querySelector('[aria-label="Loading characters"]'),
    );
    assertDialogStable();
    await act(async () => focusLoad.resolve(latestEntries));
    assert.match(homeCharacters.textContent ?? "", /Latest Character/);
    assertDialogStable();

    await act(async () =>
      dom.window.dispatchEvent(new dom.window.Event("focus")),
    );
    assert.equal(listCalls, 4);
    assertDialogStable();
    await act(async () =>
      failedFocusLoad.reject(new Error("Home catalog refresh failed")),
    );
    assert.match(
      homeCharacters.textContent ?? "",
      /Home catalog refresh failed/,
    );
    assertDialogStable();

    const randomOption =
      list.querySelector<HTMLButtonElement>('[role="option"]');
    assert.ok(randomOption);
    await act(async () => randomOption.click());
    await act(async () => start.click());
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.characterId, "Opening Character");
    assert.equal(requests[0]?.character, "Opening Character");
    assert.deepEqual(openedSessionIds, ["created-session"]);
    assert.equal(rootElement.querySelector('[role="dialog"]'), null);

    await act(async () => newSession.click());
    assert.equal(listCalls, 5);
    const reopenedTrigger = rootElement.querySelector<HTMLButtonElement>(
      '[role="dialog"] #launch-character-trigger',
    );
    assert.ok(reopenedTrigger);
    assert.equal(
      reopenedTrigger.querySelector(".home-launch-character-value-text")
        ?.textContent,
      "Random",
    );
    await act(async () => reopenedTrigger.click());
    const reopenedList = dom.window.document.querySelector(
      '.home-launch-character-popover [role="listbox"]',
    );
    assert.ok(reopenedList);
    assert.deepEqual(
      Array.from(
        reopenedList.querySelectorAll("strong"),
        (node) => node.textContent,
      ),
      ["Random", "Latest Character"],
    );
    assert.match(
      reopenedList.querySelector('[aria-selected="true"]')?.textContent ?? "",
      /Random/,
    );
  } finally {
    await act(async () => root?.unmount());
    cleanup();
  }
});

// @test-value v2
// kind = "contract"
// claim = "Settingsのapp settingsとmodel catalogは個別に読込・回復し、その未完了や失敗で準備済みの操作を塞がずcatalogの購読更新も画面へ反映する"
// oracle = { type = "contract", ref = "docs/design/settings-ui.md#runtime-policy and GitHub Issue #744" }
// fault = "Settingsの初回readを一括待機し、別領域の内容や操作を隠すか、失敗後の再取得またはcatalog購読更新の表示をできなくする"
// observable = "deferred API応答中のSettings section、独立したLoadError/LoadingIndicator、catalog失敗中の保存回数とpayload、Retry後と購読更新後のprovider row"
// observation_boundary = "component-behavior"
// scope = "Settings Window independent initial reads, recovery and model catalog subscription"
// lifecycle = "permanent"
// @end-test-value
/** 設定とモデル一覧を独立して取得し、一方が失敗しても復旧済みの側を操作できる。 */
test("Settingsは独立したreadのpending/error中も準備済み領域を表示・操作できる", async () => {
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    {
      url: "https://withmate.local/?mode=settings",
    },
  );
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousHTMLElement = globalThis.HTMLElement;
  Object.defineProperty(globalThis, "window", {
    value: dom.window,
    configurable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: dom.window.document,
    configurable: true,
  });
  Object.defineProperty(globalThis, "HTMLElement", {
    value: dom.window.HTMLElement,
    configurable: true,
  });

  const firstSettingsLoad =
    createDeferred<ReturnType<typeof createDefaultAppSettings>>();
  const firstCatalogLoad = createDeferred<ModelCatalogSnapshot | null>();
  let settingsCalls = 0;
  let catalogCalls = 0;
  const catalogListeners = new Set<(snapshot: ModelCatalogSnapshot) => void>();
  const savedSettings: ReturnType<typeof createDefaultAppSettings>[] = [];
  const originalSettings = {
    ...createDefaultAppSettings(),
  };
  const catalog: ModelCatalogSnapshot = {
    providers: [
      {
        id: "codex",
        label: "Codex",
        defaultModelId: "gpt-5.4",
        defaultReasoningEffort: "high",
        models: [
          { id: "gpt-5.4", label: "GPT-5.4", reasoningEfforts: ["high"] },
        ],
      },
    ],
  };
  const api: Partial<WithMateWindowApi> = {
    /** 初回設定取得を保留し、再試行には保存済み設定を返す。 */
    getAppSettings: async () => {
      settingsCalls += 1;
      if (settingsCalls === 1) return firstSettingsLoad.promise;
      return originalSettings;
    },
    /** 設定購読による更新は使わず、再試行の取得を観測する。 */
    subscribeAppSettings: () => () => {},
    /** 初回のモデル取得を保留し、再試行には既知の一覧を返す。 */
    getModelCatalog: async () => {
      catalogCalls += 1;
      if (catalogCalls === 1) return firstCatalogLoad.promise;
      return catalog;
    },
    /** 復旧後のモデル更新を配信できるようにモデル購読を記録する。 */
    subscribeModelCatalog: (listener) => {
      catalogListeners.add(listener);
      return () => {
        catalogListeners.delete(listener);
      };
    },
    /** 画面が保持した操作値を保存要求として記録し、そのまま反映する。 */
    updateAppSettings: async (settings) => {
      savedSettings.push(settings);
      return settings;
    },
  };
  dom.window.withmate = api as WithMateWindowApi;
  const rootElement = dom.window.document.getElementById("root");
  assert.ok(rootElement);
  let root: Root | null = null;
  try {
    const [{ default: HomeApp }, { createRoot }] = await Promise.all([
      import("../../src/home/HomeApp.js"),
      import("react-dom/client"),
    ]);
    await act(async () => {
      const mountedRoot = createRoot(rootElement);
      root = mountedRoot;
      mountedRoot.render(<HomeApp />);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    assert.ok(rootElement.querySelector(".settings-window-shell"));
    assert.ok(rootElement.querySelector('[aria-label="Loading app settings"]'));
    assert.ok(
      rootElement.querySelector('[aria-label="Loading model catalog"]'),
    );

    await act(async () =>
      firstSettingsLoad.reject(new Error("Settings unavailable")),
    );
    assert.match(rootElement.textContent ?? "", /Settings unavailable/);
    await act(async () =>
      firstCatalogLoad.reject(new Error("Catalog unavailable")),
    );
    assert.match(rootElement.textContent ?? "", /Catalog unavailable/);

    const settingsRetry =
      rootElement.querySelector<HTMLButtonElement>(".load-error button");
    assert.ok(settingsRetry);
    await act(async () => settingsRetry.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(settingsCalls, 2);
    assert.ok(rootElement.querySelector('[aria-label="Save Settings"]'));

    const appSettingToggle = rootElement.querySelector<HTMLInputElement>(
      ".settings-app-settings-fieldset input[type=checkbox]",
    );
    assert.ok(appSettingToggle);
    await act(async () => appSettingToggle.click());
    await act(async () => findButton(rootElement, "Save Settings").click());
    assert.match(rootElement.textContent ?? "", /Catalog unavailable/);
    assert.equal(savedSettings.length, 1);
    assert.equal(
      savedSettings[0]?.launchAtLoginEnabled,
      !originalSettings.launchAtLoginEnabled,
    );

    const catalogError = Array.from(
      rootElement.querySelectorAll(".load-error"),
    ).find((error) => error.textContent?.includes("Catalog unavailable"));
    const catalogRetry =
      catalogError?.querySelector<HTMLButtonElement>("button");
    assert.ok(catalogRetry);
    await act(async () => catalogRetry.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(catalogCalls, 2);
    assert.ok(rootElement.textContent?.includes("Codex"));

    assert.equal(catalogListeners.size, 1);
    await act(async () => {
      for (const listener of catalogListeners) {
        listener({
          ...catalog,
          providers: catalog.providers.map((provider) => ({
            ...provider,
            label: "Updated Codex",
          })),
        });
      }
    });
    assert.ok(rootElement.textContent?.includes("Updated Codex"));
  } finally {
    await act(async () => root?.unmount());
    dom.window.close();
    Object.defineProperty(globalThis, "window", {
      value: previousWindow,
      configurable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: previousDocument,
      configurable: true,
    });
    Object.defineProperty(globalThis, "HTMLElement", {
      value: previousHTMLElement,
      configurable: true,
    });
  }
});

// @test-value v2
// kind = "contract"
// claim = "Homeの既存Session一覧とopen操作はmate statusの未完了から独立して利用できる"
// oracle = { type = "contract", ref = "GitHub Issue #744" }
// fault = "mate statusをHome全体のgateとして、取得中に既存Sessionを隠すかopen操作を無効にする"
// observable = "mate API readがpendingの間に描画された既存Session rowとopenSession API呼び出し"
// observation_boundary = "component-behavior"
// scope = "Home existing session operations during independent app-state read"
// lifecycle = "permanent"
// @end-test-value
/** Mate 状態・設定・モデル・Character が未取得でも、既存会話は一覧に現れて開ける。 */
test("Homeのmate status read中も既存Sessionを開ける", async () => {
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    {
      url: "https://withmate.local/",
    },
  );
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousHTMLElement = globalThis.HTMLElement;
  Object.defineProperty(globalThis, "window", {
    value: dom.window,
    configurable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: dom.window.document,
    configurable: true,
  });
  Object.defineProperty(globalThis, "HTMLElement", {
    value: dom.window.HTMLElement,
    configurable: true,
  });

  const mateLoad = createDeferred<MateStorageState>();
  const opened: string[] = [];
  const session = buildNewSession({
    id: "existing-during-mate-load",
    taskTitle: "Existing task",
    workspaceLabel: "Workspace",
    workspacePath: "C:\\workspace",
    branch: "main",
    characterId: "character-1",
    character: "Mia",
    characterIconPath: "",
    characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
    approvalMode: "on-request",
  });
  const api: Partial<WithMateWindowApi> = {
    /** 既存会話を開く間は Mate 状態の取得を保留する。 */
    getMateState: () => mateLoad.promise,
    /** 設定も未取得のままにし、一覧の表示を待機させないか調べる。 */
    getAppSettings: async () => new Promise(() => {}),
    /** 設定取得の未完了を購読からも解除しない。 */
    subscribeAppSettings: () => () => {},
    /** モデル一覧を待ち続ける状態でも既存会話を開けるか確かめる。 */
    getModelCatalog: async () => new Promise(() => {}),
    /** モデル変更の通知で取得を完了させない。 */
    subscribeModelCatalog: () => () => {},
    /** Character 一覧も未取得のまま操作を続ける。 */
    listCharacters: async () => new Promise(() => {}),
    /** 既知の会話は最近の一覧だけに含める。 */
    listSessionSummaryPage: async (request) => ({
      entries: request?.scope === "recent" ? [session] : [],
      hasMore: false,
      nextCursor: null,
    }),
    /** 過去の Character 使用状況を表示しない。 */
    listSessionCharacterUsage: async () => [],
    /** 会話一覧はこの操作で外部から失効させない。 */
    subscribeSessionInvalidation: () => () => {},
    /** 既存会話についてターンの更新を発生させない。 */
    onSessionTurnUpdated: () => () => {},
    /** 対象の会話ウィンドウは事前に開いていない。 */
    listOpenSessionWindowIds: async () => [],
    /** ウィンドウの開閉更新はこの操作に割り込ませない。 */
    subscribeOpenSessionWindowIds: () => () => {},
    /** Monitor の項目を空にし、履歴の個別オープンに絞る。 */
    listSessionMonitorPage: async () => ({
      entries: [],
      auxiliarySessions: [],
      managedSubagents: [],
      hasMore: false,
      nextCursor: null,
    }),
    /** 調整項目はない状態で表示する。 */
    executeCoordination: async () => ({
      items: [],
      total: 0,
      nextOffset: null,
    }),
    /** 調整データの変化を配信しない。 */
    subscribeCoordinationChanged: () => () => {},
    /** 選択対象の ID でのみ既存会話の情報を返す。 */
    getSessionSummary: async (id) => (id === session.id ? session : null),
    /** 実行中の会話からの状態変更は配信しない。 */
    subscribeLiveSessionRunStatus: () => () => {},
    /** 復元待ちのウィンドウはないものとする。 */
    getSessionWindowRestoreSet: async () => [],
    /** 復元対象の変更を通知しない。 */
    subscribeSessionWindowRestoreSet: () => () => {},
    /** 既存会話を開く要求の引数を記録する。 */
    openSession: async (id) => {
      opened.push(id);
    },
  };
  dom.window.withmate = api as WithMateWindowApi;
  const rootElement = dom.window.document.getElementById("root");
  assert.ok(rootElement);
  let root: Root | null = null;
  try {
    const [{ default: HomeApp }, { createRoot }] = await Promise.all([
      import("../../src/home/HomeApp.js"),
      import("react-dom/client"),
    ]);
    await act(async () => {
      const mountedRoot = createRoot(rootElement);
      root = mountedRoot;
      mountedRoot.render(<HomeApp />);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
    });

    await act(async () => findButton(rootElement, "Recent Sessions").click());
    assert.ok(rootElement.textContent?.includes("Existing task"));
    const openRow = rootElement.querySelector<HTMLButtonElement>(
      ".home-session-card-open",
    );
    assert.ok(openRow);
    assert.equal(openRow.disabled, false);
    await act(async () => openRow.click());
    assert.deepEqual(opened, ["existing-during-mate-load"]);
    assert.ok(rootElement.querySelector('[aria-label="Loading app state"]'));
  } finally {
    await act(async () => root?.unmount());
    mateLoad.resolve("active");
    dom.window.close();
    Object.defineProperty(globalThis, "window", {
      value: previousWindow,
      configurable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: previousDocument,
      configurable: true,
    });
    Object.defineProperty(globalThis, "HTMLElement", {
      value: previousHTMLElement,
      configurable: true,
    });
  }
});

// @test-value v2
// kind = "contract"
// claim = "HomeのMonitorはopen Windowや履歴pageにない親も専用Monitor snapshotから表示し、quota cacheとlive通知の実行・取消・承認・入力待ち変化をMain/Auxiliaryへ反映する"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#monitor / 共通仕様のlive eventと軽量summary再読込" }
// fault = "Monitorをopen IDsや履歴に制限する、quota経路を失う、実行・承認・入力待ち変化を捨てる、通知payloadをsnapshotの代わりに表示する、または本文更新ごとに再取得する"
// observable = "provider残率とcacheOnly引数、Attention/Running/Stopped sectionの親card、Main/Auxiliaryのaccessible状態、summary API取得回数、unmount後のlive購読数"
// observation_boundary = "component-behavior"
// scope = "HomeAppのlive event購読とMonitor描画（Main/Auxiliary）"
// lifecycle = "permanent"
// impact = "開いている会話の実行状態が古いまま残り、停止確認や実行中会話の識別ができなくなることを防ぐ"
// distinction = "projection単体・型検査・refresher単体では検出できない通知の重複判定からsummary取得と画面更新への結線を、小さなin-memory APIで確認する"
// @end-test-value
/** Home の Monitor が実行通知から専用一覧を再取得し、Main と Auxiliary の稼働・応答待ち・停止を表示する。 */
test("HomeのMonitorはMainとAuxiliaryの実行状態をlive通知から同期する", async () => {
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    {
      url: "https://withmate.local/",
    },
  );
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousHTMLElement = globalThis.HTMLElement;
  Object.defineProperty(globalThis, "window", {
    value: dom.window,
    configurable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: dom.window.document,
    configurable: true,
  });
  Object.defineProperty(globalThis, "HTMLElement", {
    value: dom.window.HTMLElement,
    configurable: true,
  });

  let summary = projectHomeSessionSummary(
    buildNewSession({
      id: "monitor-parent",
      taskTitle: "Monitor task",
      workspaceLabel: "Workspace",
      workspacePath: "C:\\workspace",
      branch: "main",
      characterId: "character-1",
      character: "Mia",
      characterIconPath: "",
      characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
      approvalMode: "on-request",
    }),
  );
  let auxiliary: AuxiliarySessionSummary = {
    id: "monitor-aux",
    parentSessionId: summary.id,
    runState: "idle",
    title: "Auxiliary",
    preview: "Auxiliary task",
    provider: "codex",
    catalogRevision: 1,
    model: "gpt-5.4",
    reasoningEffort: "high",
    approvalMode: "on-request",
    codexSpeed: "standard",
    codexReviewer: "auto-review",
    codexSandboxMode: "danger-full-access",
    customAgentName: "",
    threadId: "",
    displayAfterMessageIndex: null,
    createdAt: "2026-10-07T00:00:00.000Z",
    updatedAt: "2026-10-07T00:00:00.000Z",
  };
  const liveListeners = new Set<
    Parameters<WithMateWindowApi["subscribeLiveSessionRunStatus"]>[0]
  >();
  let summaryReads = 0;
  let monitorReads = 0;
  const quotaReads: Parameters<
    WithMateWindowApi["getProviderQuotaTelemetry"]
  >[] = [];
  const api: Partial<WithMateWindowApi> = {
    /** Mate が未作成でも Monitor の描画を進める。 */
    getMateState: async () => "not_created",
    /** 表示に必要なプロバイダー構成を既定値から返す。 */
    getAppSettings: async () => createDefaultAppSettings(),
    /** Monitor テストでは設定を途中で更新しない。 */
    subscribeAppSettings: () => () => {},
    /** キャッシュ限定で取得したか記録し、使用済み割合から残量を表示できるようにする。 */
    getProviderQuotaTelemetry: async (...args) => {
      quotaReads.push(args);
      return {
        provider: "codex",
        updatedAt: null,
        snapshots: [],
        rateLimits: [
          {
            quotaKey: "codex:primary",
            usedPercentage: 34,
            windowDurationMinutes: 10080,
          },
        ],
      };
    },
    /** 使用枠の取得結果は購読で変更しない。 */
    subscribeProviderQuotaTelemetry: () => () => {},
    /** モデル一覧が未取得のままでも Monitor を表示できるよう保留する。 */
    getModelCatalog: async () => new Promise(() => {}),
    /** モデル一覧の変更通知は発生させない。 */
    subscribeModelCatalog: () => () => {},
    /** Monitor の稼働表示には有効 Character の一覧を必要としない。 */
    listCharacters: async () => [],
    /** 通常の履歴には対象を含めず、本文更新で無駄に取得しないか回数を数える。 */
    listSessionSummaryPage: async (request) => {
      summaryReads += 1;
      return { entries: [], hasMore: false, nextCursor: null };
    },
    /** Character 使用状況は Monitor の分類に加えない。 */
    listSessionCharacterUsage: async () => [],
    /** 会話の一括失効通知は発生させず、実行状態通知から再取得させる。 */
    subscribeSessionInvalidation: () => () => {},
    /** ターン更新通知を送らず、実行通知と履歴取得の区別を保つ。 */
    onSessionTurnUpdated: () => () => {},
    /** 稼働一覧の親会話は開いているウィンドウの集合に含めない。 */
    listOpenSessionWindowIds: async () => [],
    /** 実行状態を変更してもウィンドウの開閉は通知しない。 */
    subscribeOpenSessionWindowIds: () => () => {},
    /** 表示確認にウィンドウの復元を使わない。 */
    getSessionWindowRestoreSet: async () => [],
    /** 復元一覧を変えず、専用の稼働一覧を検証する。 */
    subscribeSessionWindowRestoreSet: () => () => {},
    /** 現在の親と Auxiliary の要約を返し、実行状態の変化による読取回数を数える。 */
    listSessionMonitorPage: async () => {
      monitorReads += 1;
      return {
        entries: [summary],
        auxiliarySessions: [auxiliary],
        managedSubagents: [],
        hasMore: false,
        nextCursor: null,
      };
    },
    /** 調整一覧は空にし、Monitor の分類を独立して観測する。 */
    executeCoordination: async () => ({
      items: [],
      total: 0,
      nextOffset: null,
    }),
    /** 調整の通知を使わずに実行状態の更新を調べる。 */
    subscribeCoordinationChanged: () => () => {},
    /** 個別会話を直接読み込まず、専用の一覧から最新状態を取得させる。 */
    getSessionSummary: async () => null,
    /** 変更の配信と破棄時の解除を確認できるよう、実行状態の購読を記録する。 */
    subscribeLiveSessionRunStatus: (listener) => {
      liveListeners.add(listener);
      return () => {
        liveListeners.delete(listener);
      };
    },
  };
  dom.window.withmate = api as WithMateWindowApi;
  const rootElement = dom.window.document.getElementById("root");
  assert.ok(rootElement);
  /** 指定会話の実行・取消状態だけを持つライブ状態を組み立てる。 */
  const createLiveState = (
    sessionId: string,
    runState: string,
    cancellationState?: LiveSessionRunState["cancellationState"],
  ): LiveSessionRunState => ({
    sessionId,
    threadId: "thread-1",
    runState,
    cancellationState,
    assistantText: "",
    steps: [],
    backgroundTasks: [],
    usage: null,
    errorMessage: "",
    approvalRequest: null,
    elicitationRequest: null,
  });
  /** ライブ状態を軽量な通知データに投影し、登録された購読先へ届ける。 */
  const emitLive = async (
    sessionId: string,
    state: LiveSessionRunState | null,
  ) => {
    await act(async () => {
      const status = projectLiveSessionRunStatus(state);
      for (const listener of liveListeners) listener(sessionId, status);
    });
  };
  /** 対象の分類に親カードが一件だけあり、Main と Auxiliary のアクセシブルな状態が一致することを確かめる。 */
  const assertMonitor = (
    section: "approval" | "running" | "inactive",
    mainLabel: string,
    auxiliaryLabel: string,
  ) => {
    const card = rootElement.querySelector(
      `[aria-labelledby="home-monitor-${section}"] .home-monitor-card`,
    );
    assert.ok(card, `parent card should be in ${section}`);
    assert.ok(
      card.querySelector(`[aria-label="Main ${mainLabel}"]`),
      `Main ${mainLabel}`,
    );
    assert.ok(
      card.querySelector(`[aria-label="Auxiliary ${auxiliaryLabel}: 1"]`),
      `Auxiliary ${auxiliaryLabel}`,
    );
    assert.equal(rootElement.querySelectorAll(".home-monitor-card").length, 1);
  };
  let root: Root | null = null;
  try {
    const [{ default: HomeApp }, { createRoot }] = await Promise.all([
      import("../../src/home/HomeApp.js"),
      import("react-dom/client"),
    ]);
    await act(async () => {
      root = createRoot(rootElement);
      root.render(<HomeApp />);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    assertMonitor("inactive", "Idle", "Idle");
    const quotas = rootElement.querySelector('[aria-label="Provider Quotas"]');
    assert.ok(quotas);
    assert.equal(
      quotas.querySelector(".provider-quota-name")?.textContent,
      "Codex",
    );
    assert.equal(
      quotas.querySelector('[aria-label="Codex remaining quota"]')?.textContent,
      "66%",
    );
    const details = quotas.querySelector(
      '[aria-label="Codex remaining quota details"]',
    );
    assert.ok(details);
    assert.equal(details.querySelector("dt")?.textContent, "7d");
    assert.equal(details.querySelector("dd")?.textContent, "66%");
    assert.deepEqual(quotaReads, [["codex", { cacheOnly: true }]]);
    await emitLive(summary.id, null);

    summary = { ...summary, status: "running", runState: "running" };
    await emitLive(summary.id, createLiveState(summary.id, "running"));
    assertMonitor("running", "Running", "Idle");

    const readsBeforeStreaming = [summaryReads, monitorReads];
    await emitLive(summary.id, {
      ...createLiveState(summary.id, "running"),
      assistantText: "Streaming text",
    });
    assert.deepEqual([summaryReads, monitorReads], readsBeforeStreaming);

    const approvalRequest = {
      requestId: "approval-1",
      provider: "codex",
      kind: "command",
      title: "Command",
      summary: "Run command",
      decisionMode: "direct-decision" as const,
    };
    const pendingMain = {
      ...createLiveState(summary.id, "running"),
      approvalRequest,
    };
    await emitLive(summary.id, pendingMain);
    assertMonitor("running", "Running", "Idle");
    summary = { ...summary, approvalPending: true };
    await emitLive(summary.id, createLiveState(summary.id, "running"));
    await emitLive(summary.id, pendingMain);
    assertMonitor("approval", "Attention", "Idle");
    const readsBeforeApprovalText = [summaryReads, monitorReads];
    await emitLive(summary.id, {
      ...pendingMain,
      assistantText: "More text",
    });
    assert.deepEqual([summaryReads, monitorReads], readsBeforeApprovalText);
    summary = { ...summary, approvalPending: false };
    await emitLive(summary.id, createLiveState(summary.id, "running"));
    assertMonitor("running", "Running", "Idle");

    const questions: LiveElicitationRequest[] = [
      {
        requestId: "native",
        provider: "codex",
        kind: "question",
        mode: "form",
        blocking: true,
        message: "Choose",
        fields: [],
      },
      {
        requestId: "nonblocking",
        provider: "codex",
        kind: "question",
        mode: "form",
        blocking: false,
        message: "Choose",
        fields: [],
      },
      {
        requestId: "async",
        provider: "codex",
        kind: "question",
        mode: "form",
        delivery: "user-message",
        turnId: "turn-1",
        message: "Choose",
        fields: [],
      },
      {
        requestId: "mcp",
        provider: "codex",
        mode: "url",
        message: "Authorize",
        url: "https://example.com/auth",
        fields: [],
      },
    ];
    for (const elicitationRequest of questions) {
      summary = { ...summary, approvalPending: true };
      await emitLive(summary.id, {
        ...createLiveState(summary.id, "running"),
        elicitationRequest,
      });
      assertMonitor("approval", "Attention", "Idle");
      summary = { ...summary, approvalPending: false };
      await emitLive(summary.id, createLiveState(summary.id, "running"));
      assertMonitor("running", "Running", "Idle");
    }

    summary = { ...summary, status: "idle", runState: "idle" };
    await emitLive(summary.id, null);
    assertMonitor("inactive", "Idle", "Idle");

    summary = { ...summary, status: "running", runState: "running" };
    await emitLive(summary.id, createLiveState(summary.id, "running"));
    assertMonitor("running", "Running", "Idle");
    for (const [cancellationState, label] of [
      ["requested", "Canceling"],
      ["terminating", "Waiting For Stop"],
    ] as const) {
      summary = { ...summary, cancellationState };
      await emitLive(
        summary.id,
        createLiveState(summary.id, "running", cancellationState),
      );
      assertMonitor("running", label, "Idle");
    }
    summary = {
      ...summary,
      status: "idle",
      runState: "idle",
      cancellationState: undefined,
    };
    await emitLive(summary.id, {
      ...createLiveState(summary.id, "idle"),
      reasoningText: "Retained reasoning",
    });
    assertMonitor("inactive", "Idle", "Idle");

    await emitLive(auxiliary.id, null);
    auxiliary = { ...auxiliary, runState: "running" };
    await emitLive(auxiliary.id, createLiveState(auxiliary.id, "running"));
    assertMonitor("running", "Idle", "Running");
    auxiliary = { ...auxiliary, approvalPending: true };
    await emitLive(auxiliary.id, {
      ...createLiveState(auxiliary.id, "running"),
      approvalRequest,
    });
    assertMonitor("approval", "Idle", "Attention");
    auxiliary = { ...auxiliary, approvalPending: false };
    await emitLive(auxiliary.id, createLiveState(auxiliary.id, "running"));
    assertMonitor("running", "Idle", "Running");
    for (const elicitationRequest of questions) {
      auxiliary = { ...auxiliary, approvalPending: true };
      await emitLive(auxiliary.id, {
        ...createLiveState(auxiliary.id, "running"),
        elicitationRequests: [elicitationRequest],
      });
      assertMonitor("approval", "Idle", "Attention");
      auxiliary = { ...auxiliary, approvalPending: false };
      await emitLive(auxiliary.id, createLiveState(auxiliary.id, "running"));
      assertMonitor("running", "Idle", "Running");
    }
    auxiliary = { ...auxiliary, runState: "error" };
    await emitLive(auxiliary.id, createLiveState(auxiliary.id, "error"));
    assertMonitor("inactive", "Idle", "Failed");
    auxiliary = { ...auxiliary, runState: "running" };
    await emitLive(auxiliary.id, createLiveState(auxiliary.id, "running"));
    assertMonitor("running", "Idle", "Running");
    auxiliary = { ...auxiliary, runState: "idle" };
    await emitLive(auxiliary.id, null);
    assertMonitor("inactive", "Idle", "Idle");
  } finally {
    await act(async () => root?.unmount());
    assert.equal(liveListeners.size, 0);
    dom.window.close();
    Object.defineProperty(globalThis, "window", {
      value: previousWindow,
      configurable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: previousDocument,
      configurable: true,
    });
    Object.defineProperty(globalThis, "HTMLElement", {
      value: previousHTMLElement,
      configurable: true,
    });
  }
});

// @test-value v2
// kind = "contract"
// claim = "HomeAppは左下PRショートカットからopenHomeLocalPr(undefined)を呼ぶが、右ペインのタブ・検索・PRフィルタ選択を変えず、待機・エラー表示をPR一覧入口と共有しRetryで復帰できる"
// oracle = { type = "contract", ref = "ISSUE-642 Home左下PR窓ショートカット; docs/design/ui-design-guidelines.md#ボタン" }
// fault = "PR指定を付けて現在表示中のPRを切り替えるか、Home側のタブ・検索・PR一覧フィルタ状態を変えるか、連打/両入口での二重起動・エラー二重表示または復帰不能になる"
// observable = "rail-actions順・button属性・focus保持、openHomeLocalPr引数配列、右ペインactiveタブ、検索欄値、Pull Requestsパネル内の選択repoとstatusフィルタ値、両入口のdisabled/aria-busy/spinner共有、単一alertとRetry再呼出後の復帰"
// observation_boundary = "component-behavior"
// scope = "HomeApp HomeHeader Pull Requests shortcut wiring"
// lifecycle = "permanent"
// impact = "開いているPR窓への復帰時にHomeの作業状態とPR窓の表示状態を壊さず、連打や失敗時も破綻しない"
// distinction = "HomeApp全体でタブ・検索・HomeLocalPrPanelとの独立性および2入口間の待機・エラー一元化・Retry復帰をまとめて検証する"
// @end-test-value
/** HomeApp の左下 PR ショートカットが、対象指定なしで PR 窓を開きつつ Home の状態と待機・Retry 復帰を保つ。 */
test("HomeAppの左下PRショートカットはタブやPRフィルタを変えずにopenHomeLocalPr(undefined)を呼ぶ", async () => {
  const { dom, rootElement, cleanup } = setupHomeAppDom();

  const openCalls: unknown[][] = [];
  let pendingOpen: ReturnType<typeof createDeferred<void>> | null = null;
  let shouldFailOpen = false;
  const api = createIdleHomeWindowApi({
    /** Home の PR 一覧で選択維持を確かめるための 1 リポジトリを返す。 */
    listHomeLocalPrs: async () => [
      {
        repositoryId: "repo-1",
        repositoryPath: "C:\\repos\\keep-search\\.git",
        label: "keep-search",
        counts: { open: 1, merged: 1, closed: 0 },
      },
    ],
    /** 選択済みリポジトリの行を空配列で返す。 */
    listHomeLocalPrRows: async () => [],
    /** PR 一覧更新通知は発生させない。 */
    subscribeHomeLocalPrs: () => () => {},
    /** 呼ばれた引数をそのまま記録し、対象指定が渡らないことと待機・失敗復帰を検証する。 */
    openHomeLocalPr: async (...args: unknown[]) => {
      openCalls.push(args);
      if (pendingOpen) {
        await pendingOpen.promise;
        return;
      }
      if (shouldFailOpen) {
        throw new Error("store unavailable");
      }
    },
  });
  dom.window.withmate = api as WithMateWindowApi;

  let root: Root | null = null;
  try {
    const [{ default: HomeApp }, { createRoot }] = await Promise.all([
      import("../../src/home/HomeApp.js"),
      import("react-dom/client"),
    ]);
    await act(async () => {
      root = createRoot(rootElement);
      root.render(<HomeApp />);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const searchInput = rootElement.querySelector<HTMLInputElement>(
      'input[type="search"]',
    );
    assert.ok(searchInput);
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        dom.window.HTMLInputElement.prototype,
        "value",
      )!.set!.call(searchInput, "keep-search");
      searchInput.dispatchEvent(
        new dom.window.Event("input", { bubbles: true }),
      );
    });
    assert.equal(searchInput.value, "keep-search");

    const railActions = rootElement.querySelector(".home-nav-rail-actions");
    assert.ok(railActions);
    assert.deepEqual(
      Array.from(railActions.querySelectorAll("button"), (button) =>
        button.getAttribute("aria-label"),
      ),
      ["Open Pull Requests", "Settings"],
    );
    const shortcut = railActions.querySelector<HTMLButtonElement>(
      ".home-local-pr-window-button",
    );
    assert.ok(shortcut);
    assert.equal(shortcut.type, "button");
    assert.equal(shortcut.disabled, false);
    shortcut.focus();
    assert.equal(dom.window.document.activeElement, shortcut);

    const activeTabBefore = rootElement.querySelector<HTMLButtonElement>(
      '.home-pane-toggle [role="tab"][aria-selected="true"]',
    );
    assert.equal(activeTabBefore?.getAttribute("aria-label"), "Monitor");

    await act(async () => shortcut.click());
    assert.deepEqual(openCalls, [[undefined]]);
    assert.equal(searchInput.value, "keep-search");
    assert.equal(
      rootElement
        .querySelector('.home-pane-toggle [role="tab"][aria-selected="true"]')
        ?.getAttribute("aria-label"),
      "Monitor",
    );

    const prTab = rootElement.querySelector<HTMLButtonElement>(
      '.home-pane-toggle [role="tab"][aria-label="Pull Requests"]',
    );
    assert.ok(prTab);
    await act(async () => prTab.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const repoButton = rootElement.querySelector<HTMLButtonElement>(
      ".home-local-pr-repo",
    );
    assert.ok(repoButton);
    await act(async () => repoButton.click());
    const statusSelect = rootElement.querySelector<HTMLSelectElement>(
      ".home-local-pr-filter",
    );
    assert.ok(statusSelect);
    await act(async () => {
      statusSelect.value = "merged";
      statusSelect.dispatchEvent(
        new dom.window.Event("change", { bubbles: true }),
      );
    });
    assert.equal(statusSelect.value, "merged");

    const panelOpenButton = rootElement.querySelector<HTMLButtonElement>(
      ".home-local-pr-window",
    );
    assert.ok(panelOpenButton);
    pendingOpen = createDeferred<void>();
    await act(async () => {
      shortcut.click();
      shortcut.click();
      panelOpenButton.click();
    });
    assert.equal(openCalls.length, 2);
    assert.equal(shortcut.disabled, true);
    assert.equal(panelOpenButton.disabled, true);
    assert.equal(shortcut.getAttribute("aria-busy"), "true");
    assert.equal(panelOpenButton.getAttribute("aria-busy"), "true");
    assert.ok(shortcut.querySelector(".button-content-spinner"));
    assert.ok(panelOpenButton.querySelector(".button-content-spinner"));

    await act(async () => pendingOpen!.resolve());
    pendingOpen = null;
    assert.equal(shortcut.disabled, false);
    assert.equal(panelOpenButton.disabled, false);
    assert.equal(shortcut.getAttribute("aria-busy"), "false");
    assert.equal(panelOpenButton.getAttribute("aria-busy"), "false");
    assert.equal(shortcut.querySelector(".button-content-spinner"), null);

    assert.deepEqual(openCalls, [[undefined], [undefined]]);
    assert.equal(searchInput.value, "keep-search");
    assert.equal(
      rootElement
        .querySelector('.home-pane-toggle [role="tab"][aria-selected="true"]')
        ?.getAttribute("aria-label"),
      "Pull Requests",
    );
    assert.equal(
      rootElement.querySelector<HTMLSelectElement>(".home-local-pr-filter")
        ?.value,
      "merged",
    );
    assert.equal(
      rootElement.querySelector(".home-local-pr-toolbar h2")?.textContent,
      "keep-search",
    );

    shouldFailOpen = true;
    await act(async () => panelOpenButton.click());
    assert.equal(openCalls.length, 3);
    assert.equal(shortcut.disabled, false);
    assert.equal(panelOpenButton.disabled, false);
    assert.equal(shortcut.getAttribute("aria-busy"), "false");
    const prAlerts = Array.from(
      rootElement.querySelectorAll('[role="alert"]'),
    ).filter((element) =>
      element.textContent?.includes("Could not open Pull Requests."),
    );
    assert.equal(prAlerts.length, 1);
    assert.equal(
      rootElement.querySelector('.home-local-pr-panel [role="alert"]'),
      null,
    );
    shouldFailOpen = false;
    const retry = prAlerts[0]?.querySelector<HTMLButtonElement>("button");
    assert.ok(retry);
    await act(async () => retry.click());
    assert.equal(openCalls.length, 4);
    assert.deepEqual(openCalls, [
      [undefined],
      [undefined],
      [undefined],
      [undefined],
    ]);
    assert.equal(shortcut.disabled, false);
    assert.equal(panelOpenButton.disabled, false);
    assert.equal(
      Array.from(rootElement.querySelectorAll('[role="alert"]')).filter(
        (element) =>
          element.textContent?.includes("Could not open Pull Requests."),
      ).length,
      0,
    );
  } finally {
    await act(async () => root?.unmount());
    cleanup();
  }
});

// @test-value v2
// kind = "contract"
// claim = "Homeの一つの検索語でPreviewsとPull Requestsを絞り込み、選択済みリポジトリと状態を保ったまま解除できる"
// oracle = { type = "contract", ref = "Local PR #658 C Home検索条件" }
// fault = "タブ移動で検索語が消える、非表示項目まで検索する、プレビューの親子かPRの階層・状態・操作先が失われる"
// observable = "共通検索欄、各タブの表示行、PRのリポジトリ見出し・状態セレクトと取得要求、プレビューのフォーカストークン"
// observation_boundary = "component-behavior"
// scope = "HomeAppの共通検索入力からPreviewsとPull Requestsの表示と操作まで"
// lifecycle = "permanent"
// impact = "検索をやり直さずタブを移動でき、絞り込み中も意図したプレビューやPRに戻れる"
// distinction = "パネル単体では共通検索語の引き継ぎ、Clearの即時反映、実際のAPI操作先を同時に確認できない"
// @end-test-value
/** Home の検索語を二つのタブに持ち運び、表示名と階層の絞り込みが元の操作先を変えないことを確認する。 */
test("Homeの共通検索はPreviewsとPull Requestsを絞り込み、PRの階層と状態を保つ", async () => {
  const { dom, rootElement, cleanup } = setupHomeAppDom();
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    attachEvent: {
      /** Clear Search のフォーカス復帰時に JSDOM にない互換イベントの登録を受ける。 */
      value: () => {},
    },
    detachEvent: {
      /** JSDOM にない互換イベントの解除を受ける。 */
      value: () => {},
    },
  });
  const previewTargets: string[] = [];
  const rowReads: HomeLocalPrRowsInput[] = [];
  const openPr = createDeferred<void>();
  const prTargets: unknown[] = [];
  const merged: LocalPrOverviewItem[] = [
    {
      id: "release-pr",
      title: "Release notes",
      state: "merged",
      latestVersion: 1,
      targetBranch: "refs/heads/main",
      approvalRequest: "preparing",
    },
    {
      id: "maintenance-pr",
      title: "Source cleanup",
      state: "merged",
      latestVersion: 1,
      targetBranch: "refs/heads/maintenance",
      approvalRequest: "preparing",
    },
  ];
  dom.window.withmate = createIdleHomeWindowApi({
    /** 検索語がSession名、プレビュー名、非表示のパスだけに一致する三通りを用意する。 */
    listSessionFilePreviewWindows: async () => [
      {
        ownerSessionId: "build",
        session: normalizeSessionSummary({ id: "build", taskTitle: "Build" }),
        previews: [
          {
            token: "release",
            title: "Release notes.md",
            path: "C:/demo/release.md",
          },
          { token: "build-log", title: "Build.log", path: "C:/demo/build.log" },
        ],
      },
      {
        ownerSessionId: "release-review",
        session: normalizeSessionSummary({
          id: "release-review",
          taskTitle: "Release Review",
        }),
        previews: [
          { token: "notes", title: "Notes.md", path: "C:/demo/notes.md" },
        ],
      },
      {
        ownerSessionId: "other",
        session: normalizeSessionSummary({ id: "other", taskTitle: "Other" }),
        previews: [
          { token: "other", title: "Draft.md", path: "C:/release/draft.md" },
        ],
      },
    ],
    /** この操作中はプレビューウィンドウを追加・削除しない。 */
    subscribeSessionFilePreviewWindowsChanged: () => () => {},
    /** 表示上の絞り込み後も元のプレビューにフォーカス要求が届くことを確認する。 */
    focusSessionFilePreviewWindow: async (token) =>
      void previewTargets.push(token),
    /** 比較できる二つのリポジトリの表示名と件数を返す。 */
    listHomeLocalPrs: async () => [
      {
        repositoryId: "release-repo",
        label: "Release Tools",
        repositoryPath: "C:/repos/release/.git",
        counts: { open: 0, merged: 2, closed: 0 },
      },
      {
        repositoryId: "other-repo",
        label: "Other Tools",
        repositoryPath: "C:/repos/other/.git",
        counts: { open: 1, merged: 0, closed: 0 },
      },
    ],
    /** 検索語だけでは選択状態も一覧取得も変わらないことを確認する。 */
    listHomeLocalPrRows: async (request) => {
      rowReads.push(request);
      return request.state === "merged" ? merged : [];
    },
    /** PR の新着を受け取らず、利用者操作だけで描画を変える。 */
    subscribeHomeLocalPrs: () => () => {},
    /** 絞り込み中に開いた PR の完了を保留して、検索解除後も重複起動しないことを確認する。 */
    openHomeLocalPr: async (target) => {
      prTargets.push(target);
      await openPr.promise;
    },
  }) as WithMateWindowApi;

  /** タブまたはその配下のボタンを実際に押す。 */
  const click = async (selector: string) => {
    const button = rootElement.querySelector<HTMLButtonElement>(selector);
    assert.ok(button, selector);
    await act(async () => button.click());
  };
  /** 対象のリストにある表示中の行だけを取得する。 */
  const labels = (selector: string) =>
    Array.from(rootElement.querySelectorAll(selector), (el) =>
      el.textContent?.trim(),
    );
  const previews = ".home-previews-children:not([hidden]) .home-previews-file";
  const prRows = ".home-local-pr-row:not([hidden]) .home-local-pr-open";
  let root: Root | null = null;
  try {
    const [{ default: HomeApp }, { createRoot }] = await Promise.all([
      import("../../src/home/HomeApp.js"),
      import("react-dom/client"),
    ]);
    await act(async () => {
      root = createRoot(rootElement);
      root.render(<HomeApp />);
    });
    const input = rootElement.querySelector<HTMLInputElement>(
      'input[aria-label="Search Home"]',
    )!;
    /** 共通入力を操作し、確定した検索語が対象タブに反映されるまで待つ。 */
    const search = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          dom.window.HTMLInputElement.prototype,
          "value",
        )!.set!.call(input, value);
        input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 320));
      });
    };

    await search("  RELEASE  ");
    await click('[role="tab"][aria-label="Previews"]');
    assert.deepEqual(labels(".home-previews-session strong"), [
      "Build",
      "Release Review",
    ]);
    assert.deepEqual(labels(previews), ["Release notes.md", "Notes.md"]);
    await click(`${previews}[aria-label^="Focus preview: Release notes.md"]`);
    assert.deepEqual(previewTargets, ["release"]);

    await click('[role="tab"][aria-label="Pull Requests"]');
    assert.equal(input.value, "  RELEASE  ");
    assert.deepEqual(labels(".home-local-pr-repo strong"), ["Release Tools"]);
    await click(".home-local-pr-repo");
    const status = rootElement.querySelector<HTMLSelectElement>(
      'select[aria-label="Pull Request Status"]',
    )!;
    await act(async () => {
      status.value = "merged";
      status.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    assert.deepEqual(labels(prRows), ["Release notes"]);
    await click(prRows);
    await search("maintenance");
    assert.deepEqual(labels(prRows), ["Source cleanup"]);
    await search("no match");
    assert.deepEqual(labels(prRows), []);
    assert.deepEqual(labels(".home-local-pr-toolbar h2"), ["Release Tools"]);
    assert.equal(status.value, "merged");
    assert.deepEqual(
      rowReads.map(({ repositoryId, state }) => [repositoryId, state]),
      [
        ["release-repo", "open"],
        ["release-repo", "merged"],
      ],
    );
    await click('[aria-label="Clear Search"]');
    assert.equal(input.value, "");
    assert.equal(dom.window.document.activeElement, input);
    assert.deepEqual(labels(prRows), ["Release notes", "Source cleanup"]);
    const pendingRow = `${prRows}[aria-label="Open Release notes"]`;
    assert.equal(
      rootElement.querySelector<HTMLButtonElement>(pendingRow)?.disabled,
      true,
    );
    await click(pendingRow);
    assert.deepEqual(prTargets, [{ prId: "release-pr" }]);
    await act(async () => openPr.resolve());
    await click('[aria-label="Back To Repositories"]');
    assert.deepEqual(labels(".home-local-pr-repo strong"), [
      "Release Tools",
      "Other Tools",
    ]);
    await click('[role="tab"][aria-label="Previews"]');
    assert.deepEqual(labels(".home-previews-session strong"), [
      "Build",
      "Release Review",
      "Other",
    ]);
  } finally {
    await act(async () => root?.unmount());
    cleanup();
  }
});
