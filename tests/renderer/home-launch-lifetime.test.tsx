import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import type { Root } from "react-dom/client";

import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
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
// claim = "通常・成功は表示せず、作成未確認と窓起動失敗を区別し、保存通知がない場合も履歴を読み直して復旧できる"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md New Session dialog / GitHub Issue #753" }
// fault = "古い完了が新しいdialogを閉じる、feedbackやbusyを書き換える、二重作成を許す、作成済みSessionを失うか無断でWindowを開く"
// observable = "HomeAppの入力・選択・フォーカス、ダイアログとHomeの失敗表示、復旧時の作成要求数・遷移先・起動ID"
// observation_boundary = "component-behavior"
// scope = "HomeApp Start→Cancel→再表示と遅延したSession作成の完了"
// lifecycle = "permanent"
// impact = "入力喪失、別試行の誤通知、二重Session作成とfocusの横取りを防ぎ、作成済みデータへの導線を保つ"
// distinction = "同期的なaction testや型検査では検出できないReact再描画をまたぐ要求の所属とUI配線を、制御したPromiseだけで低コストに確認する"
// @end-test-value
/** Cancel 済みの作成結果は次のダイアログの入力・選択・フォーカス・進行状態を変えず、作成済み Session を Home から開けることを確認する。 */
test("閉じたNewの結果と後続操作を分離する", async () => {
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
    response: ReturnType<typeof deferred<Session | null>>;
  }> = [];
  const saved: Session[] = [];
  const opened: string[] = [];
  let recentReadFailure = false;
  let windowResponse: Promise<void> = Promise.resolve();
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
    /** 通知の有無とは独立に、永続済みの Session を一覧用に取得する。 */
    listSessionSummaryPage: async (query) => {
      if (recentReadFailure && query?.scope === "recent") {
        throw new Error("History temporarily unavailable");
      }
      return {
        entries:
          query?.scope === "recent" ? saved.map(projectHomeSessionSummary) : [],
        hasMore: false,
        nextCursor: null,
      };
    },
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
    createSession: ((input: CreateSessionRequest) => {
      const response = deferred<Session | null>();
      requests.push({ input, response });
      return response.promise;
    }) as WithMateWindowApi["createSession"],
    /** 開く対象を記録し、必要なケースではウィンドウ表示の完了を遅らせる。 */
    openSession: async (id) => {
      opened.push(id);
      await windowResponse;
    },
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
  /** 保存と作成応答は別々に観測でき、更新通知がないまま応答を失うこともある。 */
  const saveSession = (request: (typeof requests)[number]) => {
    const session = buildNewSession({
      ...request.input,
      id: `saved-${saved.length}`,
      workspaceLabel: "Session Folder",
      workspacePath: "C:/sessions/test",
      branch: "",
      approvalMode: "on-request",
    });
    saved.push(session);
    return session;
  };
  /** 正常な作成では保存済みの Session を応答でも返す。 */
  const succeed = (request: (typeof requests)[number]) => {
    const session = saveSession(request);
    request.response.resolve(session);
    return session;
  };

  /** 選んだ Home タブを変更し、復旧操作による切り替えも同じDOMから観測する。 */
  const tab = (name: string) =>
    container.querySelector<HTMLButtonElement>(
      `[role="tab"][aria-label="${name}"]`,
    )!;

  /** 通常時は存在しない、ダイアログ外の復旧面を調べる。 */
  const errors = () =>
    container.querySelector('[aria-label="Session Launch Issues"]');

  try {
    const { createRoot } = await import("react-dom/client");
    const { default: HomeApp } = await import("../../src/home/HomeApp.js");
    await act(async () => {
      root = createRoot(container);
      root.render(<HomeApp />);
    });

    assert.equal(errors(), null, "通常時はエラー領域を作らない");
    const toolbar = newSession().parentElement;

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
        assert.equal(
          errors(),
          null,
          "表示中ダイアログのエラーをHomeに重複表示しない",
        );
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
            /Creation Unconfirmed/,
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
        assert.equal(newSession().parentElement, toolbar);
        assert.equal(tab("Monitor").getAttribute("aria-selected"), "true");
        const failure = errors();
        if (outcome === "success" && nextState === "editing") {
          assert.equal(
            failure,
            null,
            "ダイアログを閉じた後の成功は履歴にだけ反映する",
          );
        } else {
          assert.ok(failure);
          assert.match(
            failure.querySelector('[role="status"]')?.textContent ?? "",
            /Creation Unconfirmed/,
          );
          assert.equal(failure.querySelector('[role="alert"]'), null);
          assert.doesNotMatch(failure.textContent ?? "", /Old attempt failed/);
          for (const issueTitle of [
            ...(outcome === "error" ? [`Old ${label}`] : []),
            ...(nextState === "editing" ? [] : [`New ${label}`]),
          ]) {
            const details = button(
              failure,
              `Session Creation Details for ${issueTitle}`,
            );
            await act(async () => details.click());
            const panel = dom.window.document.querySelector(
              '[role="dialog"][aria-label^="Session Creation Details"]',
            );
            assert.ok(panel);
            assert.match(
              panel.textContent ?? "",
              issueTitle.startsWith("Old")
                ? /Old attempt failed/
                : /New attempt failed/,
            );
            await act(async () => details.click());
          }
          await act(async () => button(failure, "Recent Sessions").click());
          assert.equal(
            tab("Recent Sessions").getAttribute("aria-selected"),
            "true",
          );
          assert.equal(requests.length, beforeRequests);
          for (const dismiss of failure.querySelectorAll<HTMLButtonElement>(
            '[aria-label^="Dismiss Launch Issue for "]',
          )) {
            await act(async () => dismiss.click());
          }
          assert.equal(errors(), null);
          await act(async () => tab("Monitor").click());
        }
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

    const normal = await openDraft("Normal success").then(start);
    await act(async () => {
      succeed(normal);
    });
    assert.equal(container.querySelector('[role="dialog"]'), null);
    assert.equal(opened.at(-1), saved.at(-1)?.id);
    assert.equal(
      errors(),
      null,
      "通常成功は窓を開くだけでエラー領域を作らない",
    );

    await openDraft("No creation response in dialog");
    const noResponse = await start();
    await act(async () => noResponse.response.resolve(null));
    assert.match(
      dialog().querySelector('.launch-error [role="status"]')?.textContent ??
        "",
      /Creation Unconfirmed/,
    );
    assert.equal(
      dialog().querySelector('[aria-label="Session Creation Details"]'),
      null,
    );
    assert.equal(button(dialog(), "Retry").disabled, false);
    assert.equal(errors(), null);
    await act(async () => button(dialog(), "Retry").click());
    const retry = requests.at(-1)!;
    assert.equal(retry.input.clientRequestId, noResponse.input.clientRequestId);
    await act(async () => {
      succeed(retry);
    });
    assert.equal(container.querySelector('[role="dialog"]'), null);
    assert.equal(
      errors(),
      null,
      "同じ試行の Retry が成功したら復旧行を残さない",
    );

    for (const resolved of [true, false]) {
      const title = `Cancel during Retry ${resolved}`;
      await openDraft(title);
      const first = await start();
      const stored = saveSession(first);
      await act(async () => first.response.reject(new Error("Response lost")));
      await act(async () => button(dialog(), "Retry").click());
      const retrying = requests.at(-1)!;
      assert.equal(retrying.input.clientRequestId, first.input.clientRequestId);
      await act(async () => button(dialog(), "Cancel").click());
      assert.match(errors()?.textContent ?? "", /Creation Unconfirmed/);
      await act(async () => {
        if (resolved) retrying.response.resolve(stored);
        else retrying.response.reject(new Error("Retry response lost"));
      });
      if (resolved) {
        assert.equal(errors(), null);
      } else {
        const rows = errors()?.querySelectorAll('[role="status"]');
        assert.equal(rows?.length, 1);
        await act(async () =>
          button(errors()!, `Dismiss Launch Issue for ${title}`).click(),
        );
      }
    }

    await openDraft("Creation not confirmed");
    const unconfirmed = await start();
    await act(async () => button(dialog(), "Cancel").click());
    await act(async () => tab("Characters").click());
    const focused = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Create character"]',
    )!;
    assert.ok(focused);
    focused.focus();
    await act(async () => unconfirmed.response.resolve(null));
    const unknownFailure = errors();
    assert.ok(unknownFailure);
    assert.match(
      unknownFailure.querySelector('[role="status"]')?.textContent ?? "",
      /Creation not confirmed: Creation Unconfirmed/,
    );
    assert.equal(unknownFailure.querySelector('[role="alert"]'), null);
    assert.equal(
      unknownFailure.querySelector('[aria-haspopup="dialog"]'),
      null,
    );
    assert.equal(dom.window.document.activeElement, focused);
    assert.equal(tab("Characters").getAttribute("aria-selected"), "true");
    assert.equal(newSession().parentElement, toolbar);
    for (const view of ["Monitor", "Recent Sessions", "Characters"]) {
      await act(async () => tab(view).click());
      assert.equal(
        errors(),
        unknownFailure,
        "タブ切替でHome共通のエラーを作り直さない",
      );
    }
    const beforeRecent = requests.length;
    await act(async () => button(unknownFailure, "Recent Sessions").click());
    assert.equal(tab("Recent Sessions").getAttribute("aria-selected"), "true");
    assert.equal(requests.length, beforeRecent, "履歴確認は作成を再試行しない");
    await act(async () =>
      button(
        unknownFailure,
        "Dismiss Launch Issue for Creation not confirmed",
      ).click(),
    );
    assert.equal(errors(), null);

    for (const { title, handoff } of [
      { title: "Saved before another Start", handoff: "new-input" },
      { title: "Saved without notification", handoff: "before-response" },
      { title: "Saved before render", handoff: "before-render" },
      { title: "Saved before Cancel", handoff: "after-render" },
    ]) {
      const draftTitle = await openDraft(title);
      const unpublished = await start();
      if (handoff === "before-response") {
        await act(async () => button(dialog(), "Cancel").click());
      }
      const unpublishedSession = saveSession(unpublished);
      let superseding: (typeof requests)[number] | undefined;
      await act(async () => {
        unpublished.response.reject(
          new Error("Could not publish saved session"),
        );
        if (handoff === "before-render") {
          // IPC 応答の Promise 連鎖を完了させ、同じ act の描画反映前に閉じる。
          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.equal(dialog().querySelector(".launch-error"), null);
          button(dialog(), "Cancel").click();
        }
      });
      if (handoff === "after-render" || handoff === "new-input") {
        assert.match(
          dialog().querySelector('.launch-error [role="status"]')
            ?.textContent ?? "",
          /Creation Unconfirmed/,
        );
        assert.equal(errors(), null);
        if (handoff === "new-input") {
          await act(async () => {
            Object.getOwnPropertyDescriptor(
              dom.window.HTMLInputElement.prototype,
              "value",
            )!.set!.call(draftTitle, "Different draft");
            draftTitle.dispatchEvent(
              new dom.window.Event("input", { bubbles: true }),
            );
          });
          superseding = await start();
          assert.equal(superseding.input.taskTitle, "Different draft");
          assert.notEqual(
            superseding.input.clientRequestId,
            unpublished.input.clientRequestId,
          );
          assert.ok(errors()?.textContent?.includes(title));
          await act(async () => button(dialog(), "Cancel").click());
        } else {
          await act(async () => button(dialog(), "Cancel").click());
          assert.equal(dom.window.document.activeElement, newSession());
        }
      }
      const recent: HTMLElement = container.querySelector(
        "#home-panel-recentSessions",
      )!;
      assert.ok(!recent.textContent?.includes(title));
      const unpublishedIssue = errors();
      assert.ok(unpublishedIssue, handoff);
      assert.ok(
        unpublishedIssue.textContent?.includes(
          `${title}: Creation Unconfirmed`,
        ),
      );
      assert.doesNotMatch(
        unpublishedIssue.textContent ?? "",
        /Could not publish saved session/,
      );
      const requestsBeforeRecovery = requests.length;
      recentReadFailure = true;
      await act(async () =>
        button(unpublishedIssue, "Recent Sessions").click(),
      );
      assert.match(
        recent.querySelector('[role="alert"]')?.textContent ?? "",
        /History temporarily unavailable/,
      );
      assert.match(recent.textContent ?? "", /Normal success/);
      assert.ok(!recent.textContent?.includes(title));
      recentReadFailure = false;
      await act(async () => button(recent, "Retry").click());
      assert.equal(recent.querySelector('[role="alert"]'), null);
      const recoveredFromHistory = Array.from(
        recent.querySelectorAll<HTMLButtonElement>(".home-session-card-open"),
      ).find((entry) => entry.textContent?.includes(title));
      assert.ok(recoveredFromHistory);
      await act(async () => recoveredFromHistory.click());
      assert.equal(opened.at(-1), unpublishedSession.id);
      assert.equal(requests.length, requestsBeforeRecovery);
      await act(async () =>
        button(unpublishedIssue, `Dismiss Launch Issue for ${title}`).click(),
      );
      if (superseding) {
        const next = superseding;
        await act(async () => {
          succeed(next);
        });
        assert.equal(errors(), null);
      }
      if (handoff === "after-render") {
        await openDraft(title);
        const differentAttempt = await start();
        assert.notEqual(
          differentAttempt.input.clientRequestId,
          unpublished.input.clientRequestId,
        );
        await act(async () => {
          succeed(differentAttempt);
        });
        assert.equal(errors(), null);
      }
    }

    const delayedWindow = deferred<void>();
    windowResponse = delayedWindow.promise;
    await openDraft("Saved before window failure");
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
    assert.equal(dom.window.document.activeElement, nextTitle);
    assert.doesNotMatch(dialog().textContent ?? "", /Window unavailable/);
    await act(async () => button(dialog(), "Cancel").click());
    const recovery = errors();
    assert.ok(recovery);
    assert.match(
      recovery.querySelector('[role="alert"]')?.textContent ?? "",
      /Saved before window failure: Could Not Open Session/,
    );
    assert.doesNotMatch(recovery.textContent ?? "", /Window unavailable/);
    const details = button(
      recovery,
      "Session Window Error Details for Saved before window failure",
    );
    details.focus();
    await act(async () => details.click());
    const panel = dom.window.document.querySelector(
      '[role="dialog"][aria-label^="Session Window Error Details"]',
    );
    assert.ok(panel);
    assert.match(panel.textContent ?? "", /Window unavailable/);
    assert.equal(panel.hasAttribute("aria-modal"), false);
    await act(async () =>
      panel.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
        }),
      ),
    );
    assert.equal(dom.window.document.contains(panel), false);
    assert.equal(dom.window.document.activeElement, details);
    await act(async () => tab("Characters").click());
    assert.equal(errors(), recovery);
    const requestCount = requests.length;
    windowResponse = Promise.resolve();
    await act(async () => button(recovery, "Open Session").click());
    assert.equal(opened.at(-1), recovered.id);
    assert.equal(requests.length, requestCount);
    assert.equal(tab("Characters").getAttribute("aria-selected"), "true");
    assert.equal(errors(), null);
  } finally {
    await act(async () => root?.unmount());
    dom.window.close();
    for (const [key, value] of Object.entries(previous))
      Object.defineProperty(globalThis, key, { value, configurable: true });
  }
});
