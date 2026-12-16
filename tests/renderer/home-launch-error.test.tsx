import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import type { Root } from "react-dom/client";
import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import {
  buildNewSession,
  type CreateSessionRequest,
} from "../../src-shared/session/session-state.js";
import {
  createDefaultAppSettings,
  getProviderAppSettings,
  type AppSettings,
} from "../../src-shared/settings/provider-settings-state.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// @test-value v2
// kind = "contract"
// claim = "元のProviderが復帰したら、抽選済みの未確認要求は履歴と使用中Windowの再取得が両方失敗しても同じ内容・IDでRetryできる。無効な入力と別内容の新規抽選は通さない"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#home-window; docs/design/ui-design-guidelines.md#読込・空・失敗" }
// fault = "取得失敗で入力を消すか、診断全文を通常面へ出すか、詳細の終了でfocusを失うか、再試行を自動送信/二重送信する"
// observable = "実HomeAppのdialog入力と操作可否、ProviderのTab候補と選択、注意、error詳細の本文とfocus/開閉、Retry busyと作成要求ID、成功後のWindow起動"
// observation_boundary = "component-behavior"
// scope = "HomeApp New Session create rejection and explicit retry"
// lifecycle = "permanent"
// impact = "一時的な取得障害で入力を失い、長い診断が操作を押し出し、成否不明の無確認再送で会話を重複作成する"
// distinction = "action単体や型検査ではHome stateからdialogへの失敗分類、実詳細surfaceと再試行入力の接続を検出できない"
// @end-test-value
/** 作成の成否が不明なら入力を残し、詳細を閉じてもフォーカスを失わず、同じ要求を明示的に再試行できる。 */
test("抽選済みの要求はProvider復帰後に再取得失敗をまたいでRetryできる", async () => {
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
  let rejectFirst!: (error: Error) => void;
  let rejectRetry!: (error: Error) => void;
  const first = new Promise<ReturnType<typeof buildNewSession>>(
    (_resolve, reject) => {
      rejectFirst = reject;
    },
  );
  const retry = new Promise<ReturnType<typeof buildNewSession>>(
    (_resolve, reject) => {
      rejectRetry = reject;
    },
  );
  const requests: CreateSessionRequest[] = [];
  const opened: string[] = [];
  let randomInputsUnavailable = false;
  const failedReads = new Set<"usage" | "open">();
  let notifyOpenWindows!: (ids: string[]) => void;
  let settings = createDefaultAppSettings();
  settings.codingProviderSettings.copilot = {
    ...getProviderAppSettings(settings, "copilot"),
    enabled: true,
  };
  let notifySettings!: (value: AppSettings) => void;
  /** 別ウィンドウでの保存と同じ設定通知をHomeの購読へ届ける。 */
  const enableCodex = async (enabled: boolean, orchestrationAllowed = true) => {
    settings = {
      ...settings,
      codingProviderSettings: {
        ...settings.codingProviderSettings,
        codex: {
          ...getProviderAppSettings(settings, "codex"),
          enabled,
          orchestrationAllowed,
        },
      },
    };
    await act(async () => notifySettings(settings));
  };
  const api: Partial<WithMateWindowApi> = {
    /** 調整一覧には該当する項目も続きのページもない状態にする。 */
    executeCoordination: async () => ({
      items: [],
      total: 0,
      nextOffset: null,
    }),
    /** 調整データは変化しないため、購読の破棄に処理を要しない。 */
    subscribeCoordinationChanged: () => () => {},
    /** 起動前に読み込む既存 Session の要約は提供しない。 */
    getSessionSummary: async () => null,
    /** Mate 未作成の Home として起動する。 */
    getMateState: async () => "not_created",
    /** 保存済み Character 一覧は空にする。 */
    listCharacters: async () => [],
    /** 設定通知の前後で同じ保存済み設定を参照できるようにする。 */
    getAppSettings: async () => settings,
    /** Homeが実際に登録した設定リスナーへ変更を配信する。 */
    subscribeAppSettings: (listener) => {
      notifySettings = listener;
      return () => {};
    },
    /** 元のProviderが無効になっても別候補が残るようにする。 */
    getModelCatalog: async () => ({
      providers: [
        {
          id: "codex",
          label: "Codex",
          defaultModelId: "",
          defaultReasoningEffort: "",
          models: [],
        },
        {
          id: "copilot",
          label: "Copilot",
          defaultModelId: "",
          defaultReasoningEffort: "",
          models: [],
        },
      ],
    }),
    /** 起動中のモデル変更通知を配信しない。 */
    subscribeModelCatalog: () => () => {},
    /** クォータ表示のデータは提供しない。 */
    getProviderQuotaTelemetry: async () => null,
    /** クォータ通知を介さずに起動画面を操作する。 */
    subscribeProviderQuotaTelemetry: () => () => {},
    /** 履歴の再取得と独立して、使用中WindowのSession要約を失敗させる。 */
    listSessionSummaryPage: async (request) => {
      if (request?.scope === "open" && randomInputsUnavailable) {
        failedReads.add("open");
        throw new Error("Open session summaries unavailable");
      }
      return { entries: [], hasMore: false, nextCursor: null };
    },
    /** Main と Auxiliary がともに存在しない Monitor 一覧を返す。 */
    listSessionMonitorPage: async () => ({
      entries: [],
      auxiliarySessions: [],
      managedSubagents: [],
      hasMore: false,
      nextCursor: null,
    }),
    /** 初回の抽選は許可し、再取得時だけ使用履歴を失敗させる。 */
    listSessionCharacterUsage: async () => {
      if (randomInputsUnavailable) {
        failedReads.add("usage");
        throw new Error("Character usage unavailable");
      }
      return [];
    },
    /** 一覧を失効させる通知を配信しない。 */
    subscribeSessionInvalidation: () => () => {},
    /** 進行中のターンの更新は発生させない。 */
    onSessionTurnUpdated: () => () => {},
    /** 作成前に開いている会話はない状態にする。 */
    listOpenSessionWindowIds: async () => [],
    /** Window変更通知から使用中のSession要約を読み直す。 */
    subscribeOpenSessionWindowIds: (listener) => {
      notifyOpenWindows = listener;
      return () => {};
    },
    /** 復元するウィンドウの対象はない状態にする。 */
    getSessionWindowRestoreSet: async () => [],
    /** 復元対象は変わらないため、通知を配信しない。 */
    subscribeSessionWindowRestoreSet: () => () => {},
    /** 進行中の実行はなく、実行状態の通知も配信しない。 */
    subscribeLiveSessionRunStatus: () => () => {},
    /** 元の試行は二度とも成否未確認とし、意図を変更した別の試行で作成を確定する。 */
    createSession: async (input) => {
      requests.push(input);
      if (requests.length === 1) return first;
      if (requests.length === 2) return retry;
      return buildNewSession({
        ...input,
        id: "created",
        workspacePath: "C:/sessions/created",
        workspaceLabel: "Session Folder",
        branch: "",
        approvalMode: "on-request",
      });
    },
    /** 成功後に開こうとした Session ID を記録する。 */
    openSession: async (id) => {
      opened.push(id);
    },
  };
  dom.window.withmate = api as WithMateWindowApi;
  const container = dom.window.document.getElementById("root")!;
  /** 指定範囲のボタンを表示ラベルで探し、存在しなければ失敗とする。 */
  const button = (root: ParentNode, label: string) => {
    const found = Array.from(
      root.querySelectorAll<HTMLButtonElement>("button"),
    ).find((entry) => entry.textContent?.trim() === label);
    assert.ok(found, label);
    return found;
  };
  /** Reactの入力イベントを通じて、表示中の下書きを変更する。 */
  const typeInto = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        dom.window.HTMLInputElement.prototype,
        "value",
      )!.set!.call(input, value);
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  };
  let root: Root | null = null;
  try {
    const { createRoot } = await import("react-dom/client");
    const { default: HomeApp } = await import("../../src/home/HomeApp.js");
    await act(async () => {
      root = createRoot(container);
      root.render(<HomeApp />);
    });
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="New session"]')!
        .click(),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const dialog = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="New Session"]',
    )!;
    const title = dialog.querySelector<HTMLInputElement>(
      "#launch-session-title",
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        dom.window.HTMLInputElement.prototype,
        "value",
      )!.set!.call(title, "Keep My Task");
      title.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      button(dialog, "Session Folder").click();
      button(dialog, "Overall Coordinator").click();
    });
    for (
      let attempt = 0;
      button(dialog, "Start").disabled && attempt < 20;
      attempt += 1
    ) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    }
    assert.equal(button(dialog, "Start").disabled, false);
    await act(async () => button(dialog, "Start").click());
    assert.equal(requests.length, 1);
    assert.ok(requests[0]?.clientRequestId);
    assert.equal(requests[0]?.sessionRole, "overall-coordinator");
    assert.ok(
      dialog.querySelector('[aria-busy="true"] .button-content-spinner'),
    );
    assert.equal(title.readOnly, true);
    assert.equal(
      dialog.querySelector<HTMLInputElement>("#launch-workspace-path")
        ?.readOnly,
      true,
    );
    for (const label of ["Browse", "Session Folder", "Codex", "Standalone"]) {
      assert.equal(button(dialog, label).disabled, true, label);
    }
    assert.equal(button(dialog, "Cancel").disabled, false);
    await enableCodex(false);
    assert.equal(
      button(dialog, "Copilot").getAttribute("aria-selected"),
      "false",
    );
    const detail =
      "Error invoking session:createSession: Model discovery failed. Check the provider connection and try again.";
    await act(async () => rejectFirst(new Error(detail)));
    assert.equal(title.value, "Keep My Task");
    await typeInto(title, "Keep My Task ");
    assert.equal(title.value, "Keep My Task ");
    assert.equal(
      button(dialog, "Session Folder").getAttribute("aria-pressed"),
      "true",
    );
    assert.match(
      dialog.querySelector('.launch-error [role="status"]')?.textContent ?? "",
      /Check Recent Sessions before trying again/,
    );
    assert.equal(dialog.textContent?.includes(detail), false);
    assert.equal(
      [...dialog.querySelectorAll("button")].some(
        (entry) => entry.textContent?.trim() === "Recent Sessions",
      ),
      false,
    );
    assert.equal(button(dialog, "Retry").disabled, true);
    const alternative = button(dialog, "Copilot");
    assert.equal(alternative.tabIndex, 0);
    await act(async () => alternative.focus());
    assert.equal(dom.window.document.activeElement, alternative);
    assert.equal(alternative.getAttribute("aria-selected"), "false");
    assert.equal(button(dialog, "Retry").disabled, true);
    await act(async () => button(dialog, "Retry").click());
    assert.equal(requests.length, 1);
    randomInputsUnavailable = true;
    await act(async () => notifyOpenWindows(["another-window"]));
    await act(async () =>
      dom.window.dispatchEvent(new dom.window.Event("focus")),
    );
    assert.deepEqual(failedReads, new Set(["open", "usage"]));
    await enableCodex(true, false);
    assert.equal(button(dialog, "Retry").disabled, true);
    await act(async () => button(dialog, "Retry").click());
    assert.equal(requests.length, 1, "起点Roleが無効なら再送しない");
    await enableCodex(true);
    assert.equal(button(dialog, "Codex").getAttribute("aria-selected"), "true");
    assert.equal(button(dialog, "Retry").disabled, false);
    await typeInto(
      dialog.querySelector<HTMLInputElement>("#launch-workspace-path")!,
      "C:/unverified",
    );
    assert.equal(button(dialog, "Start").disabled, true);
    await act(async () => button(dialog, "Start").click());
    assert.equal(requests.length, 1, "検証済みのWorkspaceがなければ送信しない");
    await act(async () => button(dialog, "Session Folder").click());
    const trigger = dialog.querySelector<HTMLButtonElement>(
      '[aria-label="Session Creation Details"]',
    )!;
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    await act(async () => trigger.click());
    const panel = dom.window.document.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Session Creation Details"]',
    )!;
    assert.equal(panel.querySelector("p")?.textContent, detail);
    assert.equal(dom.window.document.activeElement, panel);
    await act(async () =>
      panel.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
        }),
      ),
    );
    assert.equal(dom.window.document.getElementById(panel.id), null);
    assert.equal(dom.window.document.activeElement, trigger);
    await act(async () => trigger.click());
    await act(async () =>
      dom.window.document
        .querySelector<HTMLButtonElement>('[aria-label="Close Details"]')!
        .click(),
    );
    assert.equal(dom.window.document.activeElement, trigger);
    await act(async () => trigger.click());
    await act(async () => {
      title.focus();
      title.dispatchEvent(
        new dom.window.MouseEvent("pointerdown", { bubbles: true }),
      );
    });
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    assert.equal(dom.window.document.activeElement, title);
    await act(async () => {
      button(dialog, "Session Folder").click();
      button(dialog, "Codex").click();
      button(dialog, "Overall Coordinator").click();
    });
    await act(async () => button(dialog, "Retry").click());
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1], requests[0]);
    assert.equal(button(dialog, "Retry").disabled, true);
    assert.equal(
      dialog.querySelector('[aria-label="Session Creation Details"]'),
      null,
    );
    assert.equal(title.value, "Keep My Task ");
    await act(async () => button(dialog, "Retry").click());
    assert.equal(requests.length, 2);
    await act(async () => rejectRetry(new Error(detail)));
    await enableCodex(false);
    await typeInto(title, "Different Task");
    assert.equal(button(dialog, "Start").disabled, true);
    assert.equal(
      dialog.querySelector('[aria-label="Session Creation Details"]'),
      null,
    );
    await act(async () => button(dialog, "Copilot").click());
    assert.equal(button(dialog, "Start").disabled, true);
    await act(async () => button(dialog, "Start").click());
    assert.equal(requests.length, 2, "別の入力には新規抽選の準備が必要");
    randomInputsUnavailable = false;
    await act(async () => notifyOpenWindows([]));
    await act(async () =>
      dom.window.dispatchEvent(new dom.window.Event("focus")),
    );
    assert.equal(button(dialog, "Start").disabled, false);
    await act(async () => button(dialog, "Start").click());
    assert.equal(requests.length, 3);
    assert.equal(requests[2]?.taskTitle, "Different Task");
    assert.equal(requests[2]?.provider, "copilot");
    assert.notEqual(requests[2]?.clientRequestId, requests[0]?.clientRequestId);
    assert.deepEqual(opened, ["created"]);
    assert.equal(
      container.querySelector('[aria-label="New Session"][role="dialog"]'),
      null,
    );
  } finally {
    await act(async () => root?.unmount());
    dom.window.close();
    for (const [key, value] of Object.entries(previous))
      Object.defineProperty(globalThis, key, { value, configurable: true });
  }
});
