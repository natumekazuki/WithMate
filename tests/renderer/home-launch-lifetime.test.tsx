import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import type { Root } from "react-dom/client";

import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import type { SessionCommandResult } from "../../src-shared/session/session-command.js";
import type { OpenHomeSchedulesRequest } from "../../src-shared/session/session-schedule-window-contract.js";
import {
  buildNewSession,
  projectHomeSessionSummary,
  type CreateSessionRequest,
  type Session,
} from "../../src-shared/session/session-state.js";
import { createDefaultAppSettings } from "../../src-shared/settings/provider-settings-state.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** 作成やウィンドウ表示の完了時点をテストが指定できる Promise と、その解決・拒否の入口を作る。 */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

/** 処理中も維持されるアクセシブル名か表示名でボタンを探す。 */
function button(container: Element, label: string) {
  const result = Array.from(container.querySelectorAll("button")).find(
    (entry) =>
      entry.getAttribute("aria-label") === label ||
      entry.textContent?.trim() === label,
  );
  assert.ok(result, `${label} button`);
  return result;
}

// @test-value v2
// kind = "invariant"
// claim = "Cancel後の作成結果は別試行を変えずHomeから復旧でき、明示的に開いた結果欄は後続モーダルやフォーカス移動を妨げない"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md New Session dialog / GitHub Issue #753" }
// fault = "古い完了が新しいdialogを閉じる、feedbackやbusyを書き換える、二重作成を許す、作成済みSessionを失うか無断でWindowを開く"
// observable = "HomeAppのtitle・選択・focus・dialog表示、Start/Retryのdisabled/busyと失敗詳細、作成要求数、後続モーダルやフォーカス移動時の結果欄の閉鎖、入口クリックの開閉、Dismiss後のフォーカス"
// observation_boundary = "component-behavior"
// scope = "HomeApp Start→Cancel→再表示と遅延したSession作成の完了"
// lifecycle = "permanent"
// impact = "入力喪失、別試行の誤通知、二重Session作成とfocusの横取りを防ぎ、作成済みデータへの導線を保つ"
// distinction = "同期的なaction testや型検査では検出できないReact再描画をまたぐ要求の所属とUI配線を、制御したPromiseだけで低コストに確認する"
// @end-test-value
/** Cancel 済みの作成結果は次のダイアログの入力・選択・フォーカス・進行状態を変えず、作成済み Session を Home から開けることを確認する。 */
test("閉じたNewの結果と後続操作を分離する", async (context) => {
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { url: "https://withmate.local/" },
  );
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
  };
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

  const requests: Array<{
    input: CreateSessionRequest;
    response: ReturnType<typeof deferred<Session>>;
  }> = [];
  const saved: Session[] = [];
  const opened: string[] = [];
  let windowResponse: Promise<void> = Promise.resolve();
  let notifySchedules!: (request: OpenHomeSchedulesRequest) => void;
  const command: SessionCommandResult = {
    target: {
      kind: "main",
      sessionId: "notification-main",
      incarnationId: "notification-incarnation",
    },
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
  const api: Partial<WithMateWindowApi> = {
    /** 新規作成と無関係な相談一覧には空の結果を返す。 */
    executeCoordination: async () => ({
      items: [],
      total: 0,
      nextOffset: null,
    }),
    /** この試験では相談の更新通知を送らない。 */
    subscribeCoordinationChanged: () => () => {},
    /** 作成済みの Session を ID 指定で引き直し、Recent Sessions からの再開に使えるようにする。 */
    getSessionSummary: async (id) =>
      saved.find((session) => session.id === id) ?? null,
    /** 新規ダイアログで選択する Character を一人用意する。 */
    listCharacters: async () => [
      {
        id: "mia",
        name: "Mia",
        description: "",
        iconFilePath: "",
        state: "active",
        theme: { main: "#6f8cff", sub: "#6fb8c7" },
        createdAt: "",
        updatedAt: "",
        archivedAt: null,
      },
    ],
    /** 既存 Mate 作成に依存せず Home を起動できる状態を返す。 */
    getMateState: async () => "not_created",
    /** 通常の初期設定を使い、新規作成の試行以外にカスタム設定を持ち込まない。 */
    getAppSettings: async () => createDefaultAppSettings(),
    /** 開始試行中に設定変更通知を送らない。 */
    subscribeAppSettings: () => () => {},
    /** プロバイダーの利用枠は未取得として扱う。 */
    getProviderQuotaTelemetry: async () => null,
    /** 利用枠に関する非同期通知を発生させない。 */
    subscribeProviderQuotaTelemetry: () => () => {},
    /** 起動要求が必要とする Codex の既定モデルと推論設定を返す。 */
    getModelCatalog: async () => ({
      revision: 1,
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
    /** 成功した作成を Recent Sessions 用の概要に投影する。 */
    listSessionSummaryPage: async () => ({
      entries: saved.map(projectHomeSessionSummary),
      hasMore: false,
      nextCursor: null,
    }),
    /** Monitor には実行中の Main・Auxiliary を出さない。 */
    listSessionMonitorPage: async () => ({
      entries: [],
      auxiliarySessions: [],
      managedSubagents: [],
      hasMore: false,
      nextCursor: null,
    }),
    /** Character の既存利用を数えない空の状態を返す。 */
    listSessionCharacterUsage: async () => [],
    /** 一覧の別経路からの無効化通知は送らない。 */
    subscribeSessionInvalidation: () => () => {},
    /** テスト中に外部 Turn の状態変化を発生させない。 */
    onSessionTurnUpdated: () => () => {},
    /** 起動時点で既に表示されているウィンドウはないものとする。 */
    listOpenSessionWindowIds: async () => [],
    /** この試験ではウィンドウ一覧の変更通知を送らない。 */
    subscribeOpenSessionWindowIds: () => () => {},
    /** Home が自動的に開き直すウィンドウを用意しない。 */
    getSessionWindowRestoreSet: async () => [],
    /** 復元対象の更新通知を発生させず、明示操作で開く経路だけを確認する。 */
    subscribeSessionWindowRestoreSet: () => () => {},
    /** 新規作成の完了と無関係な live run の通知を送らない。 */
    subscribeLiveSessionRunStatus: () => () => {},
    /** 作成入力と保留結果を対にして残し、旧・新試行を別のタイミングで完了できるようにする。 */
    createSession: (input) => {
      const response = deferred<Session>();
      requests.push({ input, response });
      return response.promise;
    },
    /** 開く対象を記録し、必要なケースではウィンドウ表示の完了を遅らせる。 */
    openSession: async (id) => {
      opened.push(id);
      await windowResponse;
    },
    /** 通常のHomeと同じ購読入口から後続の実行詳細を開く。 */
    subscribeOpenHomeSchedules: (listener) => {
      notifySchedules = listener;
      return () => {};
    },
    /** 予約一覧は空にし、新規フォームと通知された実行だけを観測する。 */
    executeSessionSchedule: (async () => ({
      ok: true,
      data: { items: [], total: 0, nextOffset: null },
    })) as WithMateWindowApi["executeSessionSchedule"],
    /** 通知に含まれる対象と実行IDがそのまま渡った場合だけ実行詳細を返す。 */
    executeScheduledCommand: async (request) => {
      if (request.operation === "get") {
        assert.deepEqual(request.target, command.target);
        assert.equal(request.executionId, command.executionId);
        return { ok: true, data: { result: command, waitingPosition: null } };
      }
      return { ok: true, data: { items: [], nextOffset: null } };
    },
    /** 通知先は表示名を持たないSessionとして扱う。 */
    listSessionScheduleTargets: async () => [],
    /** 通知先の追加メタデータは不要。 */
    resolveSessionScheduleTargets: async () => [],
    /** 実行詳細を検証している間の変更通知は発生させない。 */
    subscribeSessionSchedulesChanged: () => () => {},
  };
  dom.window.withmate = api as WithMateWindowApi;
  const container = dom.window.document.getElementById("root")!;
  let root: Root | null = null;
  /** いま表示されている New Session ダイアログを取得し、旧試行に閉じられていないことを検査できるようにする。 */
  const dialog = () => {
    const element = container.querySelector(
      '[role="dialog"][aria-label="New Session"]',
    );
    assert.ok(element);
    return element;
  };
  /** ダイアログを開く起点ボタンを取り、キャンセル後のフォーカス復帰にも使う。 */
  const newSession = () =>
    container.querySelector<HTMLButtonElement>('[aria-label="New session"]')!;
  /** Character 選択のトリガーボタンを取得する。 */
  const characterTrigger = () =>
    dialog().querySelector<HTMLButtonElement>("#launch-character-trigger")!;
  /** ポップオーバーを開いて fixture の Mia を選択する。 */
  const selectMia = async () => {
    await act(async () => characterTrigger().click());
    const option = Array.from(
      dom.window.document.querySelectorAll<HTMLButtonElement>(
        '.home-launch-character-popover [role="option"]',
      ),
    ).find((entry) => entry.textContent?.includes("Mia"));
    assert.ok(option, "Mia option");
    await act(async () => option.click());
  };
  /** ダイアログを開き、タイトルと Session Folder、Mia を選んで入力へフォーカスを置く。 */
  const openDraft = async (title: string) => {
    newSession().focus();
    await act(async () => newSession().click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const input = dialog().querySelector<HTMLInputElement>(
      "#launch-session-title",
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        dom.window.HTMLInputElement.prototype,
        "value",
      )!.set!.call(input, title);
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      button(dialog(), "Session Folder").click();
    });
    await selectMia();
    input.focus();
    return input;
  };
  /** 同じ描画中に Start を二度押し、実際に作成された要求を返す。 */
  const start = async () => {
    await act(async () => {
      const startButton = button(dialog(), "Start");
      startButton.click();
      startButton.click();
    });
    return requests.at(-1)!;
  };
  /** 要求の内容を保存済み Session にして一覧へ追加し、選んだ試行の Promise を成功させる。 */
  const succeed = (request: (typeof requests)[number]) => {
    const session = buildNewSession({
      ...request.input,
      id: `saved-${saved.length}`,
      workspaceLabel: "Session Folder",
      workspacePath: "C:/sessions/test",
      branch: "",
      approvalMode: "on-request",
    });
    saved.push(session);
    request.response.resolve(session);
    return session;
  };

  /** 選んだ Home タブを変更し、復旧操作による切り替えも同じDOMから観測する。 */
  const tab = (name: string) =>
    container.querySelector<HTMLButtonElement>(
      `[role="tab"][aria-label="${name}"]`,
    )!;

  try {
    const { createRoot } = await import("react-dom/client");
    const { default: HomeApp } = await import("../../src/home/HomeApp.js");
    await act(async () => {
      root = createRoot(container);
      root.render(<HomeApp />);
    });

    for (const outcome of ["success", "error"] as const) {
      for (const nextState of ["editing", "starting", "failed"] as const) {
        const label = `${outcome}/${nextState}`;
        const requestCount = requests.length;
        await openDraft(`Old ${label}`);
        const oldRequest = await start();
        assert.equal(
          requests.length,
          requestCount + 1,
          "同じ描画内の二重Startを拒否する",
        );
        assert.equal(
          button(dialog(), "Start").getAttribute("aria-busy"),
          "true",
        );
        await act(async () => button(dialog(), "Cancel").click());
        assert.ok(
          dom.window.document.activeElement === newSession(),
          "Cancel後に起点へfocusを戻す",
        );
        const title = await openDraft(`New ${label}`);
        const nextRequest = nextState === "editing" ? null : await start();
        if (nextState === "failed") {
          await act(async () =>
            nextRequest!.response.reject(new Error("New attempt failed")),
          );
        }
        title.focus();
        const newDialog = dialog();
        const beforeText = newDialog.textContent;
        const beforeRequests = requests.length;
        await act(async () => {
          if (outcome === "success") succeed(oldRequest);
          else oldRequest.response.reject(new Error("Old attempt failed"));
        });
        assert.ok(dialog() === newDialog, label);
        assert.equal(title.value, `New ${label}`, label);
        assert.equal(dialog().textContent, beforeText, label);
        assert.ok(dom.window.document.activeElement === title, label);
        assert.equal(
          characterTrigger().querySelector(".home-launch-character-value-text")
            ?.textContent,
          "Mia",
          label,
        );
        assert.equal(
          button(dialog(), "Session Folder").getAttribute("aria-pressed"),
          "true",
          label,
        );
        assert.equal(
          button(dialog(), "Codex").getAttribute("aria-selected"),
          "true",
          label,
        );
        assert.equal(opened.length, 0, label);
        assert.equal(requests.length, beforeRequests, label);
        assert.equal(
          button(dialog(), nextState === "failed" ? "Retry" : "Start").disabled,
          nextState === "starting",
          label,
        );
        if (nextState === "starting") {
          assert.equal(
            button(dialog(), "Start").getAttribute("aria-busy"),
            "true",
            label,
          );
          await act(async () => button(dialog(), "Start").click());
          assert.equal(
            requests.length,
            beforeRequests,
            "古いfinallyで二重開始防止を解除しない",
          );
          await act(async () =>
            nextRequest!.response.reject(new Error("New attempt failed")),
          );
        }
        if (nextState !== "editing") {
          assert.match(
            dialog().querySelector('.launch-error [role="status"]')
              ?.textContent ?? "",
            /Check Recent Sessions before trying again/,
          );
          const details = dialog().querySelector<HTMLButtonElement>(
            '[aria-label="Session Creation Details"]',
          );
          assert.ok(details);
          await act(async () => details.click());
          const panel = dom.window.document.querySelector(
            '[role="dialog"][aria-label="Session Creation Details"]',
          );
          assert.ok(panel);
          assert.match(panel.textContent ?? "", /New attempt failed/);
          assert.doesNotMatch(panel.textContent ?? "", /Old attempt failed/);
          await act(async () => details.click());
        }
        await act(async () => button(dialog(), "Cancel").click());
        const result = Array.from(
          container.querySelectorAll(".home-launch-result"),
        ).find((entry) => entry.textContent?.includes(`Old ${label}`));
        assert.ok(result, label);
        assert.equal(tab("Monitor").getAttribute("aria-selected"), "true");
        assert.match(
          result.textContent ?? "",
          outcome === "success"
            ? /Session Created/
            : /Could Not Confirm Session Creation/,
        );
        if (outcome === "error") {
          const details = result.querySelector<HTMLDetailsElement>("details")!;
          assert.equal(details.open, false);
          await act(async () => details.querySelector("summary")!.click());
          assert.equal(details.open, true);
          assert.match(
            details.querySelector("p")?.textContent ?? "",
            /Old attempt failed/,
          );
          await act(async () => button(result, "Recent Sessions").click());
          assert.equal(
            tab("Recent Sessions").getAttribute("aria-selected"),
            "true",
          );
          assert.equal(requests.length, beforeRequests);
          await act(async () => tab("Monitor").click());
        }
        assert.ok(result.querySelector('[role="status"]'));
        await act(async () => button(result, "Dismiss").click());
        assert.equal(result.isConnected, false);
      }
    }

    await act(async () => tab("Recent Sessions").click());
    const savedSession = saved[0]!;
    const row = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".home-session-card-open"),
    ).find((entry) => entry.textContent?.includes(savedSession.taskTitle));
    assert.ok(
      row,
      "閉じた要求で作成したSessionもRecent Sessionsから再開できる",
    );
    await act(async () => row.click());
    assert.deepEqual(opened, [savedSession.id]);

    const delayedWindow = deferred<void>();
    windowResponse = delayedWindow.promise;
    await openDraft("Saved before window failure");
    const resultEntrance = container.querySelector<HTMLButtonElement>(
      'button[aria-label="New Session Results"]',
    )!;
    assert.equal(resultEntrance.disabled, true);
    const opening = await start();
    await act(async () => {
      succeed(opening);
    });
    const recovered = saved.at(-1)!;
    assert.equal(container.querySelector('[role="dialog"]'), null);
    const nextTitle = await openDraft("New draft after success");
    await act(async () =>
      delayedWindow.reject(new Error("Window unavailable")),
    );
    assert.equal(nextTitle.value, "New draft after success");
    assert.ok(dom.window.document.activeElement === nextTitle);
    assert.doesNotMatch(dialog().textContent ?? "", /Window unavailable/);
    await act(async () => button(dialog(), "Cancel").click());
    const recovery = container.querySelector(
      'section[aria-label="New Session Results"]',
    )!;
    assert.equal(resultEntrance.disabled, false);
    assert.equal(recovery.getAttribute("popover"), "auto");
    assert.equal(resultEntrance.getAttribute("popovertarget"), recovery.id);
    assert.ok(resultEntrance.closest(".home-nav-rail-actions"));
    assert.match(recovery.textContent ?? "", /Could Not Open Session/);
    await act(async () => tab("Characters").click());
    assert.equal(recovery.isConnected, true);
    const requestCount = requests.length;
    windowResponse = Promise.resolve();
    await act(async () => button(recovery, "Open Session").click());
    assert.equal(opened.at(-1), recovered.id);
    assert.equal(requests.length, requestCount);
    assert.equal(tab("Characters").getAttribute("aria-selected"), "true");
    assert.equal(recovery.isConnected, false);
    assert.equal(resultEntrance.disabled, true);
    assert.ok(resultEntrance.isConnected);

    for (const title of ["First result", "Second result", "Third result"]) {
      await openDraft(title);
      const pending = await start();
      await act(async () => button(dialog(), "Cancel").click());
      await act(async () =>
        pending.response.reject(new Error("Not confirmed")),
      );
    }
    await act(async () => tab("Schedules").click());
    const panel = container.querySelector<HTMLElement>(
      "section.home-launch-results",
    )!;
    const summary = panel.querySelector<HTMLElement>("summary")!;
    const entry = button(container, "New Session Results");
    const newSchedule = button(container, "New Schedule");
    const closeResult = button(panel, "Close New Session Results");
    let popoverOpen = false;
    let focusWhenHidden: Element | null = null;
    // JSDOMではpopover属性がある間は常にフォーカスできないため、開閉だけを代替する。
    summary.tabIndex = 0;
    panel.hidePopover = () => {
      if (!popoverOpen) return;
      panel.dispatchEvent(new dom.window.Event("beforetoggle"));
      popoverOpen = false;
      focusWhenHidden = dom.window.document.activeElement;
      panel.setAttribute("popover", "auto");
    };
    // JSDOMはpopovertargetの既定の開閉を実行しないため、入口のクリック後の開閉だけを代替する。
    entry.addEventListener("click", () => {
      if (entry.getAttribute("popovertarget") !== panel.id) return;
      if (popoverOpen) {
        panel.hidePopover();
      } else {
        panel.dispatchEvent(new dom.window.Event("beforetoggle"));
        popoverOpen = true;
        panel.removeAttribute("popover");
      }
    });
    /** 結果欄を明示的に開き、内部の詳細へフォーカスする。 */
    const showResult = async () => {
      await act(async () => {
        entry.focus();
        entry.click();
        summary.focus();
      });
      assert.equal(popoverOpen, true);
      assert.ok(
        dom.window.document.activeElement === summary,
        "結果欄の詳細にフォーカスする",
      );
    };
    /** 新しいモーダル内にフォーカスが入るまで通常の初期フォーカスを待つ。 */
    const scheduleModal = async () => {
      const modal = container.querySelector<HTMLElement>(".schedule-dialog");
      assert.ok(modal);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      assert.ok(modal.contains(dom.window.document.activeElement));
      return modal;
    };
    /** 予約ダイアログの既存のEscape経路を使う。 */
    const closeSchedule = async (modal: HTMLElement) => {
      await act(async () =>
        modal.dispatchEvent(
          new dom.window.KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
          }),
        ),
      );
    };
    await showResult();
    // Shift+Tabそのものではなく、既定動作で移る先のフォーカスを再現する。
    await act(async () => entry.focus());
    assert.equal(popoverOpen, false);
    assert.equal(focusWhenHidden === entry, true);
    assert.ok(dom.window.document.activeElement === entry);
    assert.equal(panel.querySelectorAll(".home-launch-result").length, 3);

    await showResult();
    await act(async () => {
      entry.dispatchEvent(
        new dom.window.MouseEvent("mousedown", { bubbles: true }),
      );
      entry.focus();
    });
    assert.equal(popoverOpen, true);
    // Escapeの閉鎖とEnterのボタン起動だけを代替し、その間にマウス解放やフォーカス移動を挟まない。
    await act(async () => panel.hidePopover());
    assert.equal(popoverOpen, false);
    await act(async () => entry.click());
    assert.equal(popoverOpen, true);
    await act(async () => {
      newSchedule.dispatchEvent(
        new dom.window.MouseEvent("mouseup", { bubbles: true }),
      );
    });
    assert.equal(
      popoverOpen,
      true,
      "開き直した結果欄を古い押下の解放で閉じない",
    );
    assert.ok(dom.window.document.activeElement === entry);
    assert.equal(panel.querySelectorAll(".home-launch-result").length, 3);
    await act(async () => entry.click());
    assert.equal(
      popoverOpen,
      false,
      "開き直した後も通常のクリックで閉じられる",
    );

    await showResult();
    await act(async () => {
      entry.dispatchEvent(
        new dom.window.MouseEvent("mousedown", { bubbles: true }),
      );
      entry.focus();
    });
    assert.equal(popoverOpen, true, "クリックに伴うフォーカスだけでは閉じない");
    await act(async () => {
      entry.dispatchEvent(
        new dom.window.MouseEvent("mouseup", { bubbles: true }),
      );
      entry.click();
    });
    assert.equal(popoverOpen, false, "同じクリックで開き直さない");
    assert.ok(dom.window.document.activeElement === entry);

    await showResult();
    await act(async () => {
      entry.dispatchEvent(
        new dom.window.MouseEvent("mousedown", { bubbles: true }),
      );
      entry.focus();
    });
    assert.equal(popoverOpen, true, "押下中はクリックの成立を待つ");
    await act(async () => {
      newSchedule.dispatchEvent(
        new dom.window.MouseEvent("mouseup", { bubbles: true }),
      );
    });
    assert.equal(popoverOpen, false, "入口以外で解放したら見送った閉鎖を行う");
    assert.equal(focusWhenHidden === entry, true);
    assert.ok(dom.window.document.activeElement === entry);
    assert.equal(panel.querySelectorAll(".home-launch-result").length, 3);

    await showResult();
    await act(async () => {
      entry.dispatchEvent(
        new dom.window.MouseEvent("mousedown", { bubbles: true }),
      );
      dom.window.dispatchEvent(new dom.window.Event("blur"));
      entry.focus();
    });
    assert.equal(popoverOpen, false, "ウィンドウを離れた押下を持ち越さない");

    await showResult();
    await act(async () => summary.click());
    assert.equal(popoverOpen, true, "詳細を開く操作では結果欄を閉じない");
    await act(async () => newSchedule.focus());
    assert.equal(popoverOpen, false);
    assert.equal(
      focusWhenHidden === newSchedule,
      true,
      "移動先にフォーカスしてから閉じる",
    );
    assert.ok(
      dom.window.document.activeElement === newSchedule,
      "移動先のフォーカスを奪わない",
    );
    await act(async () => newSchedule.click());
    const form = await scheduleModal();
    assert.ok(form.querySelector('[aria-label="Schedule Prompt"]'));
    await closeSchedule(form);
    assert.ok(panel.isConnected);

    await showResult();
    await act(async () =>
      notifySchedules({
        target: command.target,
        executionId: command.executionId,
      }),
    );
    const commandModal = await scheduleModal();
    assert.equal(popoverOpen, false);
    assert.equal(
      focusWhenHidden === summary,
      true,
      "通知時はモーダルの初期フォーカスより前に閉じる",
    );
    assert.equal(
      commandModal.querySelector(".schedule-prompt-full")?.textContent,
      command.command,
    );
    assert.equal(panel.querySelectorAll(".home-launch-result").length, 3);
    await closeSchedule(commandModal);

    await showResult();
    // JSDOMでは実スクロールを検証せず、標準のフォーカス移動を妨げない呼び出しを確認する。
    const focusClose = context.mock.method(closeResult, "focus");
    const dismissFirst = button(panel, "Dismiss result for First result");
    await act(async () => {
      dismissFirst.focus();
      dismissFirst.click();
    });
    assert.ok(
      dom.window.document.activeElement === closeResult,
      "残る閉じる操作にフォーカスする",
    );
    assert.deepEqual(
      focusClose.mock.calls.map((call) => call.arguments),
      [[]],
    );
    assert.equal(popoverOpen, true);
    await act(async () =>
      button(panel, "Dismiss result for Second result").click(),
    );
    assert.ok(
      dom.window.document.activeElement === closeResult,
      "Dismissにフォーカスがなければ移動しない",
    );
    assert.equal(focusClose.mock.callCount(), 1);
    const dismissLast = button(panel, "Dismiss result for Third result");
    const focusTab = context.mock.method(tab("Schedules"), "focus");
    await act(async () => {
      dismissLast.focus();
      dismissLast.click();
    });
    assert.ok(
      dom.window.document.activeElement === tab("Schedules"),
      "最後の結果を消すと一覧のタブに戻る",
    );
    assert.deepEqual(
      focusTab.mock.calls.map((call) => call.arguments),
      [[{ preventScroll: true }]],
    );
    assert.equal(popoverOpen, false);
    assert.equal(panel.isConnected, false);
  } finally {
    await act(async () => root?.unmount());
    dom.window.close();
    for (const [key, value] of Object.entries(previous))
      Object.defineProperty(globalThis, key, { value, configurable: true });
  }
});
