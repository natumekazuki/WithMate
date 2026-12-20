import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import type { Root } from "react-dom/client";
import type {
  SessionSchedule,
  SessionScheduleOperation,
  SessionScheduleRun,
} from "../../src-shared/session/session-schedule.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import type { SessionScheduleWindowApi } from "../../src-shared/session/session-schedule-window-contract.js";
import { HomeSchedulesPanel } from "../../src/home/HomeSchedulesPanel.js";

/** JSDOM をセットアップして後片付け関数を返す。 */
function setupDom() {
  const dom = new JSDOM("<div id='root'></div>");
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { value, configurable: true });
  }
  return {
    dom,
    /** 差し替えたグローバル定義を元へ戻す。 */
    cleanup: () => {
      for (const [key, desc] of previous) {
        if (desc) Object.defineProperty(globalThis, key, desc);
        else delete (globalThis as Record<string, unknown>)[key];
      }
      dom.window.close();
    },
  };
}

/** Command Runs から 1 実行の詳細を開き、長文全文・コピー・Main/Aux 区別・待機順位更新・対象のみの操作と Escape 閉鎖を確認する。 */
test("Command Runs opens command run detail with copy, live updates, scoped actions, and Escape close", async () => {
  const { dom, cleanup } = setupDom();
  const doc = dom.window.document;
  const auxTarget: SessionTarget = {
    kind: "auxiliary",
    sessionId: "aux-detail-1",
    incarnationId: "aux-inc-1",
    mainSessionId: "main-detail-1",
    mainIncarnationId: "main-inc-1",
  };
  const otherTarget: SessionTarget = {
    kind: "main",
    sessionId: "main-other-1",
    incarnationId: "main-other-inc-1",
  };
  const longCommand = [
    "node scripts/long-check.mjs \\",
    "  --suite integration,renderer \\",
    "  --output C:/demo/report.json",
  ].join("\n");
  const waitingId = randomUUID();
  const failedId = randomUUID();

  let currentWaitingState: {
    result: import("../../src-shared/session/session-command.js").SessionCommandResult;
    waitingPosition: number | null;
  } = {
    result: {
      command: longCommand,
      cwd: "C:/demo/project",
      resume: "failure",
      executionId: waitingId,
      resultPath: "C:/demo/result.json",
      stdoutPath: "C:/demo/stdout.log",
      stderrPath: "C:/demo/stderr.log",
      target: auxTarget,
      source: null,
      state: "waiting",
      exitCode: null,
      acceptedAt: "2030-02-01T01:00:00.000Z",
      startedAt: null,
      finishedAt: null,
      error: null,
    },
    waitingPosition: 2,
  };
  const failedResult: import("../../src-shared/session/session-command.js").SessionCommandResult =
    {
      command: "npm run broken",
      cwd: "C:/demo/missing",
      resume: "both",
      executionId: failedId,
      resultPath: "C:/demo/failed/result.json",
      stdoutPath: "C:/demo/failed/stdout.log",
      stderrPath: "C:/demo/failed/stderr.log",
      target: otherTarget,
      source: null,
      state: "start_failed",
      exitCode: null,
      acceptedAt: "2030-02-01T00:30:00.000Z",
      startedAt: "2030-02-01T00:30:02.000Z",
      finishedAt: "2030-02-01T00:30:03.000Z",
      error: "ENOENT: cwd missing",
    };

  const listeners = new Set<() => void>();
  const actions: Array<{
    operation: string;
    executionId: string;
    target: SessionTarget;
  }> = [];
  const copied: string[] = [];
  const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
    globalThis.navigator,
    "clipboard",
  );
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: {
      /** コピーされたコマンド全文を記録する。 */
      writeText: async (text: string) => {
        copied.push(text);
      },
    },
  });

  const api: SessionScheduleWindowApi = {
    executeSessionSchedule: (async () => ({
      ok: true,
      data: { items: [], total: 0, nextOffset: null },
    })) as SessionScheduleWindowApi["executeSessionSchedule"],
    /** Main と Auxiliary の表示候補を返す。 */
    listSessionScheduleTargets: async () => [
      {
        target: auxTarget,
        title: "Checks",
        parentTitle: "Main Pipeline",
        characterName: "Aoi",
        characterIconPath: "",
        isOpen: true,
        updatedAt: "2030-02-01T01:00:00.000Z",
      },
      {
        target: otherTarget,
        title: "Other Main",
        parentTitle: null,
        characterName: "Rin",
        characterIconPath: "",
        isOpen: true,
        updatedAt: "2030-02-01T00:30:00.000Z",
      },
    ],
    /** テスト対象は候補から解決するため空配列を返す。 */
    resolveSessionScheduleTargets: async () => [],
    /** 状態変更イベント購読を管理する。 */
    subscribeSessionSchedulesChanged: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** 未使用の画面遷移。 */
    openHomeSchedules: async () => {},
    /** 未使用の遷移購読。 */
    subscribeOpenHomeSchedules: () => () => {},
    /** 未使用の会話起動。 */
    openScheduleRunConversation: async () => {},
    /** 未使用の会話遷移購読。 */
    subscribeOpenScheduleRunConversation: () => () => {},
    /** 一覧・単件取得・操作を模倣する。 */
    executeScheduledCommand: async (request) => {
      if (request.operation === "list") {
        return {
          ok: true,
          data: {
            items: [
              currentWaitingState,
              { result: failedResult, waitingPosition: null },
            ],
            nextOffset: null,
          },
        };
      }
      if (request.operation === "get") {
        if (request.executionId === waitingId) {
          return { ok: true, data: currentWaitingState };
        }
        if (request.executionId === failedId) {
          return {
            ok: true,
            data: { result: failedResult, waitingPosition: null },
          };
        }
        return { ok: false, effect: "none", message: "Not found." };
      }
      if (request.operation === "run") {
        throw new Error("Unexpected run");
      }
      actions.push({
        operation: request.operation,
        executionId: request.executionId,
        target: request.target,
      });
      if (request.operation === "cancel" && request.executionId === waitingId) {
        currentWaitingState = {
          result: {
            ...currentWaitingState.result,
            state: "canceled",
            finishedAt: "2030-02-01T01:01:00.000Z",
          },
          waitingPosition: null,
        };
      }
      if (request.operation === "stop" && request.executionId === waitingId) {
        currentWaitingState = {
          result: {
            ...currentWaitingState.result,
            state: "stopping",
          },
          waitingPosition: null,
        };
      }
      return { ok: true, data: undefined };
    },
  };

  let root: Root | undefined;
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(doc.getElementById("root")!);
    await act(async () => {
      root!.render(
        <HomeSchedulesPanel
          api={api}
          searchText=""
          selectedTarget={null}
          onChangeSelectedTarget={() => {}}
        />,
      );
    });
    const view = doc.querySelector<HTMLSelectElement>(
      'select[aria-label="Schedules View"]',
    )!;
    await act(async () => {
      view.value = "runs";
      view.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });

    const promptButtons = doc.querySelectorAll<HTMLButtonElement>(
      '[aria-label="Command Runs"] .home-schedule-prompt-button',
    );
    assert.equal(promptButtons.length, 2);

    // 1 件目 (Auxiliary・待機中) の本文クリックで詳細を開く
    await act(async () => {
      promptButtons[0]!.click();
    });
    const dialog = doc.querySelector<HTMLElement>('[role="dialog"]')!;
    assert.ok(dialog);
    assert.equal(dialog.querySelector("h2")?.textContent, "Command Run");
    assert.match(
      dialog.querySelector(".schedule-dialog-subtitle")?.textContent ?? "",
      /Main Pipeline \/ Checks · Auxiliary/,
    );
    assert.equal(
      dialog.querySelector(".schedule-status-badge")?.textContent,
      "Queued #2",
    );
    assert.equal(
      dialog.querySelector(".schedule-prompt-full")?.textContent,
      longCommand,
    );
    assert.match(dialog.textContent ?? "", /C:\/demo\/project/);
    assert.match(dialog.textContent ?? "", /On Failure/);

    // コピー操作で改行を含む全文がクリップボードへ渡る
    const copyButton = dialog.querySelector<HTMLButtonElement>(
      '[aria-label="Copy Command"]',
    )!;
    await act(async () => {
      copyButton.click();
    });
    assert.deepEqual(copied, [longCommand]);

    // 結果フォルダ表示は選択中の実行 ID のみを対象にする
    const revealButton = dialog.querySelector<HTMLButtonElement>(
      '[aria-label="Reveal Result in Folder"]',
    )!;
    await act(async () => {
      revealButton.click();
    });
    assert.deepEqual(actions.at(-1), {
      operation: "reveal",
      executionId: waitingId,
      target: auxTarget,
    });

    // 変更通知により待機中 -> 実行中へ更新され、操作ボタンも Stop Command へ切り替わる
    currentWaitingState = {
      result: {
        ...currentWaitingState.result,
        state: "running",
        startedAt: "2030-02-01T01:00:10.000Z",
      },
      waitingPosition: null,
    };
    await act(async () => {
      for (const listener of listeners) listener();
    });
    assert.equal(
      dialog.querySelector(".schedule-status-badge")?.textContent,
      "Running",
    );
    const stopButton = dialog.querySelector<HTMLButtonElement>(
      '[aria-label="Stop Command"]',
    )!;
    assert.ok(stopButton);
    await act(async () => {
      stopButton.click();
    });
    assert.deepEqual(actions.at(-1), {
      operation: "stop",
      executionId: waitingId,
      target: auxTarget,
    });
    assert.equal(
      dialog.querySelector(".schedule-status-badge")?.textContent,
      "Stopping",
    );
    assert.equal(
      dialog.querySelector<HTMLButtonElement>('[aria-label="Stop Command"]')
        ?.disabled,
      true,
    );

    // 完了通知で Exit Code と Finished が表示され、Stop ボタンは消える
    currentWaitingState = {
      result: {
        ...currentWaitingState.result,
        state: "completed",
        exitCode: 0,
        finishedAt: "2030-02-01T01:02:00.000Z",
      },
      waitingPosition: null,
    };
    await act(async () => {
      for (const listener of listeners) listener();
    });
    assert.equal(
      dialog.querySelector(".schedule-status-badge")?.textContent,
      "Exit 0",
    );
    assert.match(dialog.textContent ?? "", /Exit Code/);
    assert.equal(dialog.querySelector('[aria-label="Stop Command"]'), null);

    // Escape で閉じる
    await act(async () => {
      dialog.querySelector<HTMLElement>(".schedule-dialog")!.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
        }),
      );
    });
    assert.equal(doc.querySelector('[role="dialog"]'), null);

    // 2 件目 (Main・エラーあり) を開いて Main 表記と Error 欄を確認する
    await act(async () => {
      doc
        .querySelectorAll<HTMLButtonElement>(
          '[aria-label="Command Runs"] .home-schedule-prompt-button',
        )[1]!
        .click();
    });
    const failedDialog = doc.querySelector<HTMLElement>('[role="dialog"]')!;
    assert.match(
      failedDialog.querySelector(".schedule-dialog-subtitle")?.textContent ??
        "",
      /Other Main · Main/,
    );
    assert.equal(
      failedDialog.querySelector(".schedule-prop-error")?.textContent,
      "ENOENT: cwd missing",
    );
  } finally {
    if (originalClipboardDescriptor) {
      Object.defineProperty(
        globalThis.navigator,
        "clipboard",
        originalClipboardDescriptor,
      );
    } else {
      Reflect.deleteProperty(globalThis.navigator, "clipboard");
    }
    await act(async () => root?.unmount());
    cleanup();
  }
});

/** 予約詳細の実行履歴から Command Runs ページ外の 1 実行詳細を開き、定義と区別して表示しつつ元の予約定義へ戻れることを確かめる。 */
test("Schedule detail history opens command run detail via single-item get and returns to schedule definition", async () => {
  const { dom, cleanup } = setupDom();
  const doc = dom.window.document;
  const target: SessionTarget = {
    kind: "main",
    sessionId: "sched-cmd-main",
    incarnationId: "sched-cmd-inc",
  };
  const scheduleId = randomUUID();
  const historicalExecId = randomUUID();
  const schedule: SessionSchedule = {
    id: scheduleId,
    target,
    trigger: { kind: "cron", expression: "0 * * * *" },
    startsAt: null,
    endsAt: null,
    input: {
      command: "echo current-definition-command",
      cwd: "C:/demo/current-cwd",
      resume: "success",
    },
    registrar: { kind: "user" },
    state: "active",
    pauseReason: null,
    revision: 3,
    nextAt: "2030-03-01T02:00:00.000Z",
    createdAt: "2030-03-01T00:00:00.000Z",
    updatedAt: "2030-03-01T01:30:00.000Z",
    latestRun: null,
  };
  const historicalResult: import("../../src-shared/session/session-command.js").SessionCommandResult =
    {
      command: "echo earlier-executed-command",
      cwd: "C:/demo/earlier-cwd",
      resume: "failure",
      executionId: historicalExecId,
      resultPath: "C:/demo/earlier/result.json",
      stdoutPath: "C:/demo/earlier/stdout.log",
      stderrPath: "C:/demo/earlier/stderr.log",
      target,
      source: null,
      state: "waiting",
      exitCode: null,
      acceptedAt: "2030-03-01T01:00:00.000Z",
      startedAt: null,
      finishedAt: null,
      error: null,
    };
  const getCalls: Array<{ target: SessionTarget; executionId: string }> = [];

  const api: SessionScheduleWindowApi = {
    /** 予約一覧・定義取得・実行履歴取得に応答する。 */
    executeSessionSchedule: (async (operation: SessionScheduleOperation) => {
      if (operation === "list") {
        return {
          ok: true,
          data: { items: [schedule], total: 1, nextOffset: null },
        };
      }
      if (operation === "get") {
        return { ok: true, data: schedule };
      }
      if (operation === "list_runs") {
        return {
          ok: true,
          data: {
            items: [
              {
                scheduleId,
                occurrenceAt: "2030-03-01T01:00:00.000Z",
                attempt: 1,
                firedAt: "2030-03-01T01:00:00.000Z",
                receiptId: null,
                receiptState: null,
                turnId: null,
                status: "queued",
                reason: null,
                retryAt: null,
                executionId: historicalExecId,
                // commandResult がない場合や Command Runs ページ外でも単件 get から取得できることを検証する
              },
            ],
            total: 1,
            nextOffset: null,
          },
        };
      }
      throw new Error(`Unexpected op: ${operation}`);
    }) as SessionScheduleWindowApi["executeSessionSchedule"],
    /** 対象 Session の候補を返す。 */
    listSessionScheduleTargets: async () => [
      {
        target,
        title: "Nightly Builder",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        isOpen: true,
        updatedAt: "2030-03-01T01:00:00.000Z",
      },
    ],
    /** 予約対象の表示情報を解決する。 */
    resolveSessionScheduleTargets: async () => [
      {
        target,
        title: "Nightly Builder",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        exists: true,
        currentIncarnation: true,
      },
    ],
    /** 未使用の変更購読。 */
    subscribeSessionSchedulesChanged: () => () => {},
    /** 未使用の遷移。 */
    openHomeSchedules: async () => {},
    /** 未使用の遷移購読。 */
    subscribeOpenHomeSchedules: () => () => {},
    /** 未使用の会話起動。 */
    openScheduleRunConversation: async () => {},
    /** 未使用の会話遷移購読。 */
    subscribeOpenScheduleRunConversation: () => () => {},
    /** Command Runs list は空（ページ外・絞り込み外）だが、単件 get で対象実行と順位を返す。 */
    executeScheduledCommand: async (request) => {
      if (request.operation === "list") {
        return { ok: true, data: { items: [], nextOffset: null } };
      }
      if (request.operation === "get") {
        getCalls.push({
          target: request.target,
          executionId: request.executionId,
        });
        return {
          ok: true,
          data: { result: historicalResult, waitingPosition: 1 },
        };
      }
      return { ok: true, data: undefined };
    },
  };

  let root: Root | undefined;
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(doc.getElementById("root")!);
    await act(async () => {
      root!.render(
        <HomeSchedulesPanel
          api={api}
          searchText=""
          selectedTarget={null}
          onChangeSelectedTarget={() => {}}
        />,
      );
    });

    // 予約行から予約詳細を開く
    await act(async () => {
      doc
        .querySelector<HTMLButtonElement>(".home-schedule-prompt-button")!
        .click();
    });
    assert.equal(
      doc.querySelector('[role="dialog"] h2')?.textContent,
      "Nightly Builder",
    );
    assert.equal(
      doc.querySelector('[role="dialog"] .schedule-prompt-full')?.textContent,
      "echo current-definition-command",
    );

    // 履歴の View Command Run ボタンから実行詳細へ遷移
    const viewRunButton = doc.querySelector<HTMLButtonElement>(
      '[aria-label^="View Command Run:"]',
    )!;
    assert.ok(viewRunButton);
    await act(async () => {
      viewRunButton.click();
    });
    assert.deepEqual(getCalls, [{ target, executionId: historicalExecId }]);

    const dialog = doc.querySelector<HTMLElement>('[role="dialog"]')!;
    assert.equal(dialog.querySelector("h2")?.textContent, "Command Run");
    assert.equal(
      dialog.querySelector(".schedule-status-badge")?.textContent,
      "Queued #1",
    );
    // 現在の予約定義ではなく、その 1 回の実行情報が区別されて表示される
    assert.equal(
      dialog.querySelector(".schedule-prompt-full")?.textContent,
      "echo earlier-executed-command",
    );
    assert.match(dialog.textContent ?? "", /C:\/demo\/earlier-cwd/);
    assert.match(dialog.textContent ?? "", /On Failure/);

    // Escape で予約詳細へ戻る（ダイアログ自体は閉じない）
    await act(async () => {
      dialog.querySelector<HTMLElement>(".schedule-dialog")!.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
        }),
      );
    });
    assert.equal(
      doc.querySelector('[role="dialog"] h2')?.textContent,
      "Nightly Builder",
    );
    assert.equal(
      doc.querySelector('[role="dialog"] .schedule-prompt-full')?.textContent,
      "echo current-definition-command",
    );

    // もう一度開いて Back to Schedule ボタンでも予約詳細へ戻れる
    await act(async () => {
      doc
        .querySelector<HTMLButtonElement>('[aria-label^="View Command Run:"]')!
        .click();
    });
    assert.equal(
      doc.querySelector('[role="dialog"] h2')?.textContent,
      "Command Run",
    );
    await act(async () => {
      doc
        .querySelector<HTMLButtonElement>('[aria-label="Back to Schedule"]')!
        .click();
    });
    assert.equal(
      doc.querySelector('[role="dialog"] h2')?.textContent,
      "Nightly Builder",
    );
  } finally {
    await act(async () => root?.unmount());
    cleanup();
  }
});

/** 操作ボタンが処理中・無効化・消滅してもフォーカスをダイアログ内に保ち、activeElement からの Escape・待機取消・応答不明の自動解消が機能することを確かめる。 */
test("Command run detail preserves keyboard focus for Escape across copy, reveal, cancel, stop, and reconciles unknown stop replies", async () => {
  const { dom, cleanup } = setupDom();
  const doc = dom.window.document;
  const target: SessionTarget = {
    kind: "main",
    sessionId: "main-focus-1",
    incarnationId: "inc-focus-1",
  };
  const waitingId = randomUUID();
  const runningId = randomUUID();
  let waitingState: {
    result: import("../../src-shared/session/session-command.js").SessionCommandResult;
    waitingPosition: number | null;
  } = {
    result: {
      command: "echo waiting-cmd",
      cwd: "C:/demo/work",
      resume: "both",
      executionId: waitingId,
      resultPath: "C:/demo/waiting/result.json",
      stdoutPath: "C:/demo/waiting/stdout.log",
      stderrPath: "C:/demo/waiting/stderr.log",
      target,
      source: null,
      state: "waiting",
      exitCode: null,
      acceptedAt: "2030-04-01T00:00:00.000Z",
      startedAt: null,
      finishedAt: null,
      error: null,
    },
    waitingPosition: 1,
  };
  let runningState: {
    result: import("../../src-shared/session/session-command.js").SessionCommandResult;
    waitingPosition: number | null;
  } = {
    result: {
      command: "echo running-cmd",
      cwd: "C:/demo/work",
      resume: "both",
      executionId: runningId,
      resultPath: "C:/demo/running/result.json",
      stdoutPath: "C:/demo/running/stdout.log",
      stderrPath: "C:/demo/running/stderr.log",
      target,
      source: null,
      state: "running",
      exitCode: null,
      acceptedAt: "2030-04-01T00:00:00.000Z",
      startedAt: "2030-04-01T00:00:02.000Z",
      finishedAt: null,
      error: null,
    },
    waitingPosition: null,
  };
  const listeners = new Set<() => void>();
  let stopUnknownOnce = true;

  const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
    globalThis.navigator,
    "clipboard",
  );
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: {
      /** クリップボード書込成功を返す。 */
      writeText: async () => {},
    },
  });

  const api: SessionScheduleWindowApi = {
    executeSessionSchedule: (async () => ({
      ok: true,
      data: { items: [], total: 0, nextOffset: null },
    })) as SessionScheduleWindowApi["executeSessionSchedule"],
    /** 対象 Session 候補を返す。 */
    listSessionScheduleTargets: async () => [
      {
        target,
        title: "Focus Main",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        isOpen: true,
        updatedAt: "2030-04-01T00:00:00.000Z",
      },
    ],
    /** 空配列を返す。 */
    resolveSessionScheduleTargets: async () => [],
    /** 通知購読を管理する。 */
    subscribeSessionSchedulesChanged: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** 未使用遷移。 */
    openHomeSchedules: async () => {},
    /** 未使用購読。 */
    subscribeOpenHomeSchedules: () => () => {},
    /** 未使用会話起動。 */
    openScheduleRunConversation: async () => {},
    /** 未使用会話購読。 */
    subscribeOpenScheduleRunConversation: () => () => {},
    /** 一覧・単件取得・取消・停止応答不明を模擬する。 */
    executeScheduledCommand: async (request) => {
      if (request.operation === "list") {
        return {
          ok: true,
          data: { items: [runningState, waitingState], nextOffset: null },
        };
      }
      if (request.operation === "get") {
        if (request.executionId === waitingId) {
          return { ok: true, data: waitingState };
        }
        return { ok: true, data: runningState };
      }
      if (request.operation === "cancel" && request.executionId === waitingId) {
        waitingState = {
          result: {
            ...waitingState.result,
            state: "canceled",
            finishedAt: "2030-04-01T00:01:00.000Z",
          },
          waitingPosition: null,
        };
        return { ok: true, data: undefined };
      }
      if (request.operation === "stop" && request.executionId === runningId) {
        if (stopUnknownOnce) {
          stopUnknownOnce = false;
          // 応答が失われてもサーバー側にはまだ未反映の瞬間を再現し、次の通知で stopping を確認する。
          return {
            ok: false,
            effect: "unknown",
            message: "Lost reply after stop request.",
          };
        }
        return { ok: true, data: undefined };
      }
      return { ok: true, data: undefined };
    },
  };

  /** 現在フォーカス中の実要素へ Escape キーを送り、モーダルが反応するか確かめる。 */
  const pressEscapeOnActiveElement = async () => {
    const active = doc.activeElement as HTMLElement | null;
    assert.ok(active, "activeElement must exist");
    await act(async () => {
      active.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
        }),
      );
    });
  };

  let root: Root | undefined;
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(doc.getElementById("root")!);
    await act(async () => {
      root!.render(
        <HomeSchedulesPanel
          api={api}
          searchText=""
          selectedTarget={null}
          onChangeSelectedTarget={() => {}}
        />,
      );
    });
    const view = doc.querySelector<HTMLSelectElement>(
      'select[aria-label="Schedules View"]',
    )!;
    await act(async () => {
      view.value = "runs";
      view.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });

    // 1. 待機実行を開き、Copy -> Reveal -> Cancel の各操作後にフォーカスがモーダル内に留まり activeElement からの Escape で閉じられる。
    await act(async () => {
      doc
        .querySelectorAll<HTMLButtonElement>(
          '[aria-label="Command Runs"] .home-schedule-prompt-button',
        )[1]!
        .click();
    });
    const copyBtn = doc.querySelector<HTMLButtonElement>(
      '[role="dialog"] [aria-label="Copy Command"]',
    )!;
    await act(async () => {
      copyBtn.focus();
      copyBtn.click();
    });
    assert.equal(doc.activeElement, copyBtn);

    const revealBtn = doc.querySelector<HTMLButtonElement>(
      '[role="dialog"] [aria-label="Reveal Result in Folder"]',
    )!;
    await act(async () => {
      revealBtn.focus();
      revealBtn.click();
    });
    assert.equal(doc.activeElement, revealBtn);

    const cancelBtn = doc.querySelector<HTMLButtonElement>(
      '[role="dialog"] [aria-label="Cancel Queued Command"]',
    )!;
    await act(async () => {
      cancelBtn.focus();
      cancelBtn.click();
    });
    assert.equal(
      doc.querySelector('[role="dialog"] .schedule-status-badge')?.textContent,
      "Canceled",
    );
    assert.equal(
      doc.querySelector('[role="dialog"] [aria-label="Cancel Queued Command"]'),
      null,
    );
    assert.ok(
      doc.querySelector(".schedule-dialog")?.contains(doc.activeElement),
    );
    await pressEscapeOnActiveElement();
    assert.equal(doc.querySelector('[role="dialog"]'), null);

    // 2. 実行中コマンドで Stop が effect: "unknown" を返したら Result Unconfirmed を表示し、
    //    後続の再取得で stopping が確定したらエラーを解消し、disabled 後も activeElement からの Escape が届く。
    await act(async () => {
      doc
        .querySelectorAll<HTMLButtonElement>(
          '[aria-label="Command Runs"] .home-schedule-prompt-button',
        )[0]!
        .click();
    });
    const stopBtn = doc.querySelector<HTMLButtonElement>(
      '[role="dialog"] [aria-label="Stop Command"]',
    )!;
    await act(async () => {
      stopBtn.focus();
      stopBtn.click();
    });
    assert.match(
      doc.querySelector('[role="dialog"] [role="alert"]')?.textContent ?? "",
      /Result Unconfirmed/,
    );
    assert.ok(
      doc.querySelector(".schedule-dialog")?.contains(doc.activeElement),
    );

    runningState = {
      result: { ...runningState.result, state: "stopping" },
      waitingPosition: null,
    };
    await act(async () => {
      for (const listener of listeners) listener();
    });
    assert.equal(
      doc.querySelector('[role="dialog"] .schedule-status-badge')?.textContent,
      "Stopping",
    );
    assert.equal(doc.querySelector('[role="dialog"] [role="alert"]'), null);
    assert.equal(
      doc.querySelector<HTMLButtonElement>(
        '[role="dialog"] [aria-label="Stop Command"]',
      )?.disabled,
      true,
    );
    assert.ok(
      doc.querySelector(".schedule-dialog")?.contains(doc.activeElement),
    );
    await pressEscapeOnActiveElement();
    assert.equal(doc.querySelector('[role="dialog"]'), null);
  } finally {
    if (originalClipboardDescriptor) {
      Object.defineProperty(
        globalThis.navigator,
        "clipboard",
        originalClipboardDescriptor,
      );
    } else {
      Reflect.deleteProperty(globalThis.navigator, "clipboard");
    }
    await act(async () => root?.unmount());
    cleanup();
  }
});

/** 履歴2ページ目から実行詳細へ往復した際に展開ページと元の行フォーカスを維持し、削除済み終端履歴では不要な get エラーを出さず Reveal を無効化することを確かめる。 */
test("Schedule history preserves expanded pages and focus on return, and stale terminal command snapshots stay clean", async () => {
  const { dom, cleanup } = setupDom();
  const doc = dom.window.document;
  const activeTarget: SessionTarget = {
    kind: "main",
    sessionId: "hist-page-main",
    incarnationId: "hist-page-inc",
  };
  const removedTarget: SessionTarget = {
    kind: "main",
    sessionId: "removed-main",
    incarnationId: "removed-inc",
  };
  const scheduleId = randomUUID();
  const schedule: SessionSchedule = {
    id: scheduleId,
    target: activeTarget,
    trigger: { kind: "cron", expression: "0 * * * *" },
    startsAt: null,
    endsAt: null,
    input: { command: "echo build", cwd: "C:/demo", resume: "both" },
    registrar: { kind: "user" },
    state: "active",
    pauseReason: null,
    revision: 1,
    nextAt: "2030-05-01T01:00:00.000Z",
    createdAt: "2030-05-01T00:00:00.000Z",
    updatedAt: "2030-05-01T00:00:00.000Z",
    latestRun: null,
  };
  const page1Runs: SessionScheduleRun[] = Array.from({ length: 20 }, (_, i) => {
    const executionId = randomUUID();
    const at = new Date(Date.UTC(2030, 4, 1, 0, 20 - i, 0)).toISOString();
    return {
      scheduleId,
      occurrenceAt: at,
      attempt: 1,
      firedAt: at,
      receiptId: null,
      receiptState: null,
      turnId: null,
      status: "completed",
      reason: null,
      retryAt: null,
      executionId,
      commandResult: {
        command: `echo run-${i + 1}`,
        cwd: "C:/demo",
        resume: "both",
        executionId,
        resultPath: `C:/demo/${executionId}/result.json`,
        stdoutPath: `C:/demo/${executionId}/stdout.log`,
        stderrPath: `C:/demo/${executionId}/stderr.log`,
        target: activeTarget,
        source: null,
        state: "completed",
        exitCode: 0,
        acceptedAt: at,
        startedAt: at,
        finishedAt: at,
        error: null,
      },
    };
  });
  const twentyFirstId = randomUUID();
  const page2At = "2030-05-01T00:00:00.000Z";
  const page2Run: SessionScheduleRun = {
    scheduleId,
    occurrenceAt: page2At,
    attempt: 1,
    firedAt: page2At,
    receiptId: null,
    receiptState: null,
    turnId: null,
    status: "completed",
    reason: null,
    retryAt: null,
    executionId: twentyFirstId,
    commandResult: {
      command: "echo run-21-page-2",
      cwd: "C:/demo",
      resume: "both",
      executionId: twentyFirstId,
      resultPath: `C:/demo/${twentyFirstId}/result.json`,
      stdoutPath: `C:/demo/${twentyFirstId}/stdout.log`,
      stderrPath: `C:/demo/${twentyFirstId}/stderr.log`,
      target: activeTarget,
      source: null,
      state: "completed",
      exitCode: 0,
      acceptedAt: page2At,
      startedAt: page2At,
      finishedAt: page2At,
      error: null,
    },
  };
  const removedExecId = randomUUID();
  const removedResult: import("../../src-shared/session/session-command.js").SessionCommandResult =
    {
      command: "echo archived-run",
      cwd: "C:/demo/old",
      resume: "both",
      executionId: removedExecId,
      resultPath: "C:/demo/old/result.json",
      stdoutPath: "C:/demo/old/stdout.log",
      stderrPath: "C:/demo/old/stderr.log",
      target: removedTarget,
      source: null,
      state: "completed",
      exitCode: 0,
      acceptedAt: "2030-04-20T00:00:00.000Z",
      startedAt: "2030-04-20T00:00:01.000Z",
      finishedAt: "2030-04-20T00:00:02.000Z",
      error: null,
    };
  const listeners = new Set<() => void>();
  let removedGetCalls = 0;

  const api: SessionScheduleWindowApi = {
    /** 予約詳細と 2 ページ分の履歴を返す。 */
    executeSessionSchedule: (async (
      operation: SessionScheduleOperation,
      request: unknown,
    ) => {
      if (operation === "list") {
        return {
          ok: true,
          data: { items: [schedule], total: 1, nextOffset: null },
        };
      }
      if (operation === "get") {
        return { ok: true, data: schedule };
      }
      if (operation === "list_runs") {
        const offset = (request as { offset?: number }).offset ?? 0;
        if (offset === 0) {
          return {
            ok: true,
            data: { items: page1Runs, total: 21, nextOffset: 20 },
          };
        }
        return {
          ok: true,
          data: { items: [page2Run], total: 21, nextOffset: null },
        };
      }
      throw new Error(`Unexpected op: ${operation}`);
    }) as SessionScheduleWindowApi["executeSessionSchedule"],
    /** 現役対象のみ返す。 */
    listSessionScheduleTargets: async () => [
      {
        target: activeTarget,
        title: "History Main",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        isOpen: true,
        updatedAt: "2030-05-01T00:00:00.000Z",
      },
    ],
    /** 現役対象と削除済み対象の表示情報を解決する。 */
    resolveSessionScheduleTargets: async (targets) =>
      targets.map((target) =>
        target.sessionId === removedTarget.sessionId
          ? {
              target,
              title: "Deleted Main",
              parentTitle: null,
              characterName: "Rin",
              characterIconPath: "",
              exists: false,
              currentIncarnation: false,
            }
          : {
              target,
              title: "History Main",
              parentTitle: null,
              characterName: "Aoi",
              characterIconPath: "",
              exists: true,
              currentIncarnation: true,
            },
      ),
    /** 通知購読を管理する。 */
    subscribeSessionSchedulesChanged: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** 未使用遷移。 */
    openHomeSchedules: async () => {},
    /** 未使用購読。 */
    subscribeOpenHomeSchedules: () => () => {},
    /** 未使用会話起動。 */
    openScheduleRunConversation: async () => {},
    /** 未使用会話購読。 */
    subscribeOpenScheduleRunConversation: () => () => {},
    /** Command Runs 一覧と単件取得を模擬する。削除済み個体の get は拒否を返す。 */
    executeScheduledCommand: async (request) => {
      if (request.operation === "list") {
        return {
          ok: true,
          data: {
            items: [{ result: removedResult, waitingPosition: null }],
            nextOffset: null,
          },
        };
      }
      if (request.operation === "get") {
        if (request.target.sessionId === removedTarget.sessionId) {
          removedGetCalls += 1;
          return {
            ok: false,
            effect: "none",
            message: "The target Session was replaced or deleted.",
          };
        }
        return {
          ok: true,
          data: { result: page2Run.commandResult!, waitingPosition: null },
        };
      }
      return { ok: true, data: undefined };
    },
  };

  let root: Root | undefined;
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(doc.getElementById("root")!);
    await act(async () => {
      root!.render(
        <HomeSchedulesPanel
          api={api}
          searchText=""
          selectedTarget={null}
          onChangeSelectedTarget={() => {}}
        />,
      );
    });

    // 1. 予約詳細を開いて履歴 2 ページ目を読み込み、21 件目の実行詳細を開いて Back で戻る。
    await act(async () => {
      doc
        .querySelector<HTMLButtonElement>(".home-schedule-prompt-button")!
        .click();
    });
    assert.equal(doc.querySelectorAll(".schedule-run-item").length, 20);
    await act(async () => {
      doc
        .querySelector<HTMLButtonElement>(
          '[aria-label="Load More Run History"]',
        )!
        .click();
    });
    assert.equal(doc.querySelectorAll(".schedule-run-item").length, 21);

    const viewButtons = doc.querySelectorAll<HTMLButtonElement>(
      '[aria-label^="View Command Run:"]',
    );
    const twentyFirstLabel = viewButtons[20]!.getAttribute("aria-label")!;
    await act(async () => {
      viewButtons[20]!.click();
    });
    assert.equal(
      doc.querySelector('[role="dialog"] .schedule-prompt-full')?.textContent,
      "echo run-21-page-2",
    );

    await act(async () => {
      doc
        .querySelector<HTMLButtonElement>('[aria-label="Back to Schedule"]')!
        .click();
    });
    const focusDeadline = Date.now() + 500;
    while (
      doc.activeElement?.getAttribute("aria-label") !== twentyFirstLabel &&
      Date.now() < focusDeadline
    ) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
    assert.equal(doc.querySelectorAll(".schedule-run-item").length, 21);
    assert.equal(
      doc.activeElement?.getAttribute("aria-label"),
      twentyFirstLabel,
    );

    // ダイアログを閉じて Command Runs の削除済み終端履歴を開く。
    await act(async () => {
      doc
        .querySelector<HTMLButtonElement>(
          '[aria-label="Close Schedule Dialog"]',
        )!
        .click();
    });
    const view = doc.querySelector<HTMLSelectElement>(
      'select[aria-label="Schedules View"]',
    )!;
    await act(async () => {
      view.value = "runs";
      view.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    await act(async () => {
      doc
        .querySelector<HTMLButtonElement>(
          '[aria-label="Command Runs"] .home-schedule-prompt-button',
        )!
        .click();
    });
    // 削除済みの終端履歴は変更対象から外れ、ログの参照はできる。
    const callsBeforeNotify = removedGetCalls;
    await act(async () => {
      for (const listener of listeners) listener();
    });
    assert.equal(removedGetCalls, callsBeforeNotify);
    assert.equal(doc.querySelector('[role="dialog"] .load-error'), null);
    assert.equal(
      doc.querySelector('[role="dialog"] .schedule-prompt-full')?.textContent,
      "echo archived-run",
    );
    assert.match(
      doc.querySelector('[role="dialog"] .schedule-dialog-subtitle')
        ?.textContent ?? "",
      /Removed Session/,
    );
    assert.equal(
      doc.querySelector<HTMLButtonElement>(
        '[role="dialog"] [aria-label="Reveal Result in Folder"]',
      )?.disabled,
      false,
    );
  } finally {
    await act(async () => root?.unmount());
    cleanup();
  }
});

/** 待機から実行中へ遷移した際に Cancel ボタンが別要素へ置き換わり、離鍵で Stop が誤発火しないことを確かめる。 */
test("CommandRunDetail and CommandRuns replace the control button across waiting to running so cancel key-up cannot stop the run", async () => {
  const { dom, cleanup } = setupDom();
  const doc = dom.window.document;
  const target: SessionTarget = {
    kind: "main",
    sessionId: "main-transition",
    incarnationId: "inc-transition",
  };
  let runState: "waiting" | "running" = "waiting";
  /** 現在の状態に応じたコマンド実行結果を組み立てる。 */
  const makeCurrentResult = (): NonNullable<
    SessionScheduleRun["commandResult"]
  > => ({
    executionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01",
    command: "npm run build:all",
    cwd: "C:/demo/repo",
    resume: "both",
    resultPath: "C:/demo/repo/result.json",
    stdoutPath: "C:/demo/repo/stdout.log",
    stderrPath: "C:/demo/repo/stderr.log",
    target,
    source: null,
    state: runState,
    exitCode: null,
    acceptedAt: "2030-05-02T00:00:00.000Z",
    startedAt: runState === "running" ? "2030-05-02T00:00:01.000Z" : null,
    finishedAt: null,
    error: null,
  });
  const listeners = new Set<() => void>();
  const dispatchedOps: string[] = [];

  const api: SessionScheduleWindowApi = {
    /** 空の予約一覧を返す。 */
    executeSessionSchedule: (async (operation: SessionScheduleOperation) => {
      if (operation === "list") {
        return { ok: true, data: { items: [], total: 0, nextOffset: null } };
      }
      throw new Error(`Unexpected op: ${operation}`);
    }) as SessionScheduleWindowApi["executeSessionSchedule"],
    /** 対象 Session 候補を返す。 */
    listSessionScheduleTargets: async () => [
      {
        target,
        title: "Transition Main",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        isOpen: true,
        updatedAt: "2030-05-02T00:00:00.000Z",
      },
    ],
    /** 対象 Session の表示情報を返す。 */
    resolveSessionScheduleTargets: async (targets) =>
      targets.map((entry) => ({
        target: entry,
        title: "Transition Main",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        exists: true,
        currentIncarnation: true,
      })),
    /** 変更通知を購読する。 */
    subscribeSessionSchedulesChanged: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** 未使用遷移。 */
    openHomeSchedules: async () => {},
    /** 未使用購読。 */
    subscribeOpenHomeSchedules: () => () => {},
    /** 未使用会話起動。 */
    openScheduleRunConversation: async () => {},
    /** 未使用会話購読。 */
    subscribeOpenScheduleRunConversation: () => () => {},
    /** 状態遷移前後の一覧・単件取得と cancel/stop 要求を記録する。 */
    executeScheduledCommand: async (request) => {
      dispatchedOps.push(request.operation);
      const current = makeCurrentResult();
      const waitingPosition = runState === "waiting" ? 1 : null;
      if (request.operation === "list") {
        return {
          ok: true,
          data: {
            items: [{ result: current, waitingPosition }],
            nextOffset: null,
          },
        };
      }
      if (request.operation === "get") {
        return { ok: true, data: { result: current, waitingPosition } };
      }
      return { ok: true, data: undefined };
    },
  };

  let root: Root | undefined;
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(doc.getElementById("root")!);
    await act(async () => {
      root!.render(
        <HomeSchedulesPanel
          api={api}
          searchText=""
          selectedTarget={null}
          onChangeSelectedTarget={() => {}}
        />,
      );
    });

    const view = doc.querySelector<HTMLSelectElement>(
      'select[aria-label="Schedules View"]',
    )!;
    await act(async () => {
      view.value = "runs";
      view.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });

    // 1) CommandRuns 一覧側: waiting → running で Cancel ボタンが別要素へ置き換わる。
    const listCancelBtn = doc.querySelector<HTMLButtonElement>(
      '[aria-label="Command Runs"] [aria-label^="Cancel Queued Command:"]',
    )!;
    assert.ok(listCancelBtn);
    await act(async () => {
      runState = "running";
      for (const listener of listeners) listener();
    });
    const listStopBtn = doc.querySelector<HTMLButtonElement>(
      '[aria-label="Command Runs"] [aria-label^="Stop Command:"]',
    )!;
    assert.ok(listStopBtn);
    assert.equal(listCancelBtn.isConnected, false);
    assert.notEqual(listStopBtn, listCancelBtn);
    const opsBeforeDetachedListClick = dispatchedOps.length;
    await act(async () => {
      listCancelBtn.click();
    });
    assert.equal(dispatchedOps.length, opsBeforeDetachedListClick);

    // 2) CommandRunDetail 側: waiting で Cancel にフォーカス中に running へ遷移。
    runState = "waiting";
    await act(async () => {
      for (const listener of listeners) listener();
    });
    await act(async () => {
      doc
        .querySelector<HTMLButtonElement>(
          '[aria-label="Command Runs"] .home-schedule-prompt-button',
        )!
        .click();
    });
    const detailCancelBtn = doc.querySelector<HTMLButtonElement>(
      '[role="dialog"] [aria-label="Cancel Queued Command"]',
    )!;
    assert.ok(detailCancelBtn);
    await act(async () => {
      detailCancelBtn.focus();
    });
    assert.equal(doc.activeElement, detailCancelBtn);

    await act(async () => {
      runState = "running";
      for (const listener of listeners) listener();
    });
    const detailStopBtn = doc.querySelector<HTMLButtonElement>(
      '[role="dialog"] [aria-label="Stop Command"]',
    )!;
    assert.ok(detailStopBtn);
    assert.equal(detailCancelBtn.isConnected, false);
    assert.notEqual(detailStopBtn, detailCancelBtn);
    const opsBeforeDetachedDetailClick = dispatchedOps.length;
    await act(async () => {
      detailCancelBtn.click();
    });
    assert.equal(dispatchedOps.length, opsBeforeDetachedDetailClick);
    assert.equal(dispatchedOps.includes("stop"), false);

    // アンマウント後もフォーカスはモーダル内の退避先へ移り、activeElement への Escape で閉じられる。
    const dialog = doc.querySelector<HTMLElement>(".schedule-dialog")!;
    assert.equal(dialog.contains(doc.activeElement), true);
    assert.notEqual(doc.activeElement, detailStopBtn);
    await act(async () => {
      doc.activeElement!.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
        }),
      );
    });
    assert.equal(doc.querySelector('[role="dialog"]'), null);
  } finally {
    await act(async () => root?.unmount());
    cleanup();
  }
});

/** Retry で LoadError が消えた場合と外部通知で Stop ボタンが無効化された場合も、ダイアログ内にフォーカスを保ち Escape が届くことを確かめる。 */
test("CommandRunDetail keeps dialog focus for Escape after Retry removes LoadError and after external stopping disables the focused Stop button", async () => {
  const { dom, cleanup } = setupDom();
  const doc = dom.window.document;
  const target: SessionTarget = {
    kind: "main",
    sessionId: "main-focus-escape",
    incarnationId: "inc-focus-escape",
  };
  let currentState: "waiting" | "running" | "stopping" = "waiting";
  let failNextGet = true;
  const executionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01";
  /** 現在の状態に応じたコマンド実行結果を組み立てる。 */
  const makeCurrentResult = (): NonNullable<
    SessionScheduleRun["commandResult"]
  > => ({
    executionId,
    command: "npm run test:watch",
    cwd: "C:/demo/repo",
    resume: "both",
    resultPath: "C:/demo/repo/result.json",
    stdoutPath: "C:/demo/repo/stdout.log",
    stderrPath: "C:/demo/repo/stderr.log",
    target,
    source: null,
    state: currentState,
    exitCode: null,
    acceptedAt: "2030-05-03T00:00:00.000Z",
    startedAt: currentState === "waiting" ? null : "2030-05-03T00:00:01.000Z",
    finishedAt: null,
    error: null,
  });
  const schedule: SessionSchedule = {
    id: randomUUID(),
    target,
    trigger: { kind: "cron", expression: "0 * * * *" },
    startsAt: null,
    endsAt: null,
    input: {
      command: "npm run test:watch",
      cwd: "C:/demo/repo",
      resume: "both",
    },
    registrar: { kind: "user" },
    state: "active",
    pauseReason: null,
    revision: 1,
    nextAt: "2030-05-03T01:00:00.000Z",
    createdAt: "2030-05-03T00:00:00.000Z",
    updatedAt: "2030-05-03T00:00:00.000Z",
    latestRun: null,
  };
  const historyRun: SessionScheduleRun = {
    scheduleId: schedule.id,
    occurrenceAt: "2030-05-03T00:00:00.000Z",
    attempt: 1,
    firedAt: "2030-05-03T00:00:00.500Z",
    receiptId: null,
    receiptState: null,
    status: "queued",
    turnId: null,
    reason: null,
    retryAt: null,
    executionId,
    commandResult: makeCurrentResult(),
  };
  const listeners = new Set<() => void>();

  const api: SessionScheduleWindowApi = {
    /** 予約定義と履歴 1 件を返す。 */
    executeSessionSchedule: (async (operation: SessionScheduleOperation) => {
      if (operation === "list") {
        return {
          ok: true,
          data: { items: [schedule], total: 1, nextOffset: null },
        };
      }
      if (operation === "get") {
        return { ok: true, data: schedule };
      }
      if (operation === "list_runs") {
        return {
          ok: true,
          data: { items: [historyRun], total: 1, nextOffset: null },
        };
      }
      throw new Error(`Unexpected op: ${operation}`);
    }) as SessionScheduleWindowApi["executeSessionSchedule"],
    /** 対象 Session 候補を返す。 */
    listSessionScheduleTargets: async () => [
      {
        target,
        title: "Focus Main",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        isOpen: true,
        updatedAt: "2030-05-03T00:00:00.000Z",
      },
    ],
    /** 対象 Session の表示情報を返す。 */
    resolveSessionScheduleTargets: async (targets) =>
      targets.map((entry) => ({
        target: entry,
        title: "Focus Main",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        exists: true,
        currentIncarnation: true,
      })),
    /** 変更通知を購読する。 */
    subscribeSessionSchedulesChanged: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** 未使用遷移。 */
    openHomeSchedules: async () => {},
    /** 未使用購読。 */
    subscribeOpenHomeSchedules: () => () => {},
    /** 未使用会話起動。 */
    openScheduleRunConversation: async () => {},
    /** 未使用会話購読。 */
    subscribeOpenScheduleRunConversation: () => () => {},
    /** 初回 get を失敗させ、Retry で同じ待機状態を返す。 */
    executeScheduledCommand: async (request) => {
      if (request.operation === "get") {
        if (failNextGet) {
          failNextGet = false;
          return {
            ok: false,
            effect: "none",
            message: "Temporary read error",
          };
        }
        return {
          ok: true,
          data: {
            result: makeCurrentResult(),
            waitingPosition: currentState === "waiting" ? 1 : null,
          },
        };
      }
      if (request.operation === "list") {
        return {
          ok: true,
          data: {
            items: [
              {
                result: makeCurrentResult(),
                waitingPosition: currentState === "waiting" ? 1 : null,
              },
            ],
            nextOffset: null,
          },
        };
      }
      return { ok: true, data: undefined };
    },
  };

  let root: Root | undefined;
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(doc.getElementById("root")!);
    await act(async () => {
      root!.render(
        <HomeSchedulesPanel
          api={api}
          searchText=""
          selectedTarget={null}
          onChangeSelectedTarget={() => {}}
        />,
      );
    });

    // 1) History から開いて get 失敗 → Retry で同じ waiting のまま成功してもフォーカスが body に落ちない。
    await act(async () => {
      doc
        .querySelector<HTMLButtonElement>(".home-schedule-prompt-button")!
        .click();
    });
    await act(async () => {
      doc
        .querySelector<HTMLButtonElement>('[aria-label^="View Command Run:"]')!
        .click();
    });
    const retryBtn = doc.querySelector<HTMLButtonElement>(
      '[role="dialog"] .load-error button',
    )!;
    assert.ok(retryBtn);
    await act(async () => {
      retryBtn.focus();
    });
    assert.equal(doc.activeElement, retryBtn);
    await act(async () => {
      retryBtn.click();
    });
    assert.equal(doc.querySelector('[role="dialog"] .load-error button'), null);
    const dialog = doc.querySelector<HTMLElement>(".schedule-dialog")!;
    assert.equal(dialog.contains(doc.activeElement), true);
    assert.equal(
      doc.activeElement?.getAttribute("aria-label"),
      "Back to Schedule",
    );

    // activeElement からの Escape で予約詳細へ戻れる。
    await act(async () => {
      doc.activeElement!.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
        }),
      );
    });
    assert.equal(
      doc.querySelector('[role="dialog"] h2')?.textContent,
      "Focus Main",
    );

    // 2) running の詳細で Stop Command にフォーカス中、外部通知で stopping になって disabled になってもフォーカスを退避する。
    currentState = "running";
    await act(async () => {
      doc
        .querySelector<HTMLButtonElement>('[aria-label^="View Command Run:"]')!
        .click();
    });
    const stopBtn = doc.querySelector<HTMLButtonElement>(
      '[role="dialog"] [aria-label="Stop Command"]',
    )!;
    assert.ok(stopBtn);
    await act(async () => {
      stopBtn.focus();
    });
    assert.equal(doc.activeElement, stopBtn);

    await act(async () => {
      currentState = "stopping";
      for (const listener of listeners) listener();
    });
    const disabledStopBtn = doc.querySelector<HTMLButtonElement>(
      '[role="dialog"] [aria-label="Stop Command"]',
    )!;
    assert.equal(disabledStopBtn.disabled, true);
    assert.notEqual(doc.activeElement, disabledStopBtn);
    assert.equal(
      doc.querySelector(".schedule-dialog")!.contains(doc.activeElement),
      true,
    );
    assert.equal(
      doc.activeElement?.getAttribute("aria-label"),
      "Back to Schedule",
    );

    // 3) 別の有効な操作（Copy Command）へ移したフォーカスは外部通知でも奪われない。
    const copyBtn = doc.querySelector<HTMLButtonElement>(
      '[role="dialog"] [aria-label="Copy Command"]',
    )!;
    await act(async () => {
      copyBtn.focus();
    });
    await act(async () => {
      for (const listener of listeners) listener();
    });
    assert.equal(doc.activeElement, copyBtn);

    // Escape で予約詳細へ戻れる。
    await act(async () => {
      doc.activeElement!.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
        }),
      );
    });
    assert.equal(
      doc.querySelector('[role="dialog"] h2')?.textContent,
      "Focus Main",
    );
  } finally {
    await act(async () => root?.unmount());
    cleanup();
  }
});

/** Pause Schedule の応答待ち中は履歴の View Command Run が無効化され、遷移で結果を見失わないことを確かめる。 */
test("ScheduleDetailDialog disables View Command Run while Pause Schedule is in flight", async () => {
  const { dom, cleanup } = setupDom();
  const doc = dom.window.document;
  const target: SessionTarget = {
    kind: "main",
    sessionId: "main-pause-guard",
    incarnationId: "inc-pause-guard",
  };
  let schedule: SessionSchedule = {
    id: randomUUID(),
    target,
    trigger: { kind: "cron", expression: "0 * * * *" },
    startsAt: null,
    endsAt: null,
    input: {
      command: "npm run nightly",
      cwd: "C:/demo/repo",
      resume: "failure",
    },
    registrar: { kind: "user" },
    state: "active",
    pauseReason: null,
    revision: 1,
    nextAt: "2030-05-04T01:00:00.000Z",
    createdAt: "2030-05-04T00:00:00.000Z",
    updatedAt: "2030-05-04T00:00:00.000Z",
    latestRun: null,
  };
  const runResult: NonNullable<SessionScheduleRun["commandResult"]> = {
    executionId: "cccccccc-cccc-4ccc-8ccc-cccccccccc01",
    command: "npm run nightly",
    cwd: "C:/demo/repo",
    resume: "failure",
    resultPath: "C:/demo/repo/result.json",
    stdoutPath: "C:/demo/repo/stdout.log",
    stderrPath: "C:/demo/repo/stderr.log",
    target,
    source: null,
    state: "completed",
    exitCode: 0,
    acceptedAt: "2030-05-04T00:00:00.000Z",
    startedAt: "2030-05-04T00:00:01.000Z",
    finishedAt: "2030-05-04T00:00:02.000Z",
    error: null,
  };
  const historyRun: SessionScheduleRun = {
    scheduleId: schedule.id,
    occurrenceAt: "2030-05-04T00:00:00.000Z",
    attempt: 1,
    firedAt: "2030-05-04T00:00:00.500Z",
    receiptId: null,
    receiptState: null,
    status: "completed",
    turnId: null,
    reason: null,
    retryAt: null,
    executionId: runResult.executionId,
    commandResult: runResult,
  };
  let resolvePause:
    ((value: { ok: true; data: SessionSchedule }) => void) | null = null;

  const api: SessionScheduleWindowApi = {
    /** pause の応答をテスト側で保留できるモック API。 */
    executeSessionSchedule: (async (operation: SessionScheduleOperation) => {
      if (operation === "list") {
        return {
          ok: true,
          data: { items: [schedule], total: 1, nextOffset: null },
        };
      }
      if (operation === "get") {
        return { ok: true, data: schedule };
      }
      if (operation === "list_runs") {
        return {
          ok: true,
          data: { items: [historyRun], total: 1, nextOffset: null },
        };
      }
      if (operation === "pause") {
        return new Promise<{ ok: true; data: SessionSchedule }>((resolve) => {
          resolvePause = resolve;
        });
      }
      throw new Error(`Unexpected op: ${operation}`);
    }) as SessionScheduleWindowApi["executeSessionSchedule"],
    /** 対象 Session 候補を返す。 */
    listSessionScheduleTargets: async () => [
      {
        target,
        title: "Pause Guard Main",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        isOpen: true,
        updatedAt: "2030-05-04T00:00:00.000Z",
      },
    ],
    /** 対象 Session の表示情報を返す。 */
    resolveSessionScheduleTargets: async (targets) =>
      targets.map((entry) => ({
        target: entry,
        title: "Pause Guard Main",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        exists: true,
        currentIncarnation: true,
      })),
    /** 変更通知購読のスタブ。 */
    subscribeSessionSchedulesChanged: () => () => {},
    /** 未使用遷移。 */
    openHomeSchedules: async () => {},
    /** 未使用購読。 */
    subscribeOpenHomeSchedules: () => () => {},
    /** 未使用会話起動。 */
    openScheduleRunConversation: async () => {},
    /** 未使用会話購読。 */
    subscribeOpenScheduleRunConversation: () => () => {},
    /** 単件実行詳細取得のスタブ。 */
    executeScheduledCommand: async () => ({
      ok: true,
      data: { result: runResult, waitingPosition: null },
    }),
  };

  let root: Root | undefined;
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(doc.getElementById("root")!);
    await act(async () => {
      root!.render(
        <HomeSchedulesPanel
          api={api}
          searchText=""
          selectedTarget={null}
          onChangeSelectedTarget={() => {}}
        />,
      );
    });

    await act(async () => {
      doc
        .querySelector<HTMLButtonElement>(".home-schedule-prompt-button")!
        .click();
    });
    const viewBtn = doc.querySelector<HTMLButtonElement>(
      '[aria-label^="View Command Run:"]',
    )!;
    assert.equal(viewBtn.disabled, false);

    // Pause Schedule の応答待ち中は View Command Run が無効化され、遷移しない。
    await act(async () => {
      doc
        .querySelector<HTMLButtonElement>('[aria-label="Pause Schedule"]')!
        .click();
    });
    assert.equal(viewBtn.disabled, true);
    await act(async () => {
      viewBtn.click();
    });
    assert.equal(
      doc.querySelector('[role="dialog"] h2')?.textContent,
      "Pause Guard Main",
    );

    // Pause 応答完了後は再び有効になる。
    schedule = { ...schedule, state: "paused" };
    await act(async () => {
      resolvePause!({ ok: true, data: schedule });
    });
    assert.equal(
      doc.querySelector<HTMLButtonElement>('[aria-label^="View Command Run:"]')!
        .disabled,
      false,
    );
  } finally {
    await act(async () => root?.unmount());
    cleanup();
  }
});

/** 完了通知の target + executionId 遷移は二重の 1 件一覧を作らず共通の CommandRunDetail を直接開き、未保存フォーム保護と別個体切替も維持することを確かめる。 */
test("HomeSchedulesPanel opens shared CommandRunDetail directly from notification executionId without duplicate single-item list and protects dirty drafts", async () => {
  const { dom, cleanup } = setupDom();
  const doc = dom.window.document;
  const mainTarget: SessionTarget = {
    kind: "main",
    sessionId: "main-notify",
    incarnationId: "main-notify-inc",
  };
  const auxTarget: SessionTarget = {
    kind: "auxiliary",
    sessionId: "aux-notify",
    incarnationId: "aux-notify-inc",
    mainSessionId: mainTarget.sessionId,
    mainIncarnationId: mainTarget.incarnationId,
  };
  const mainExecId = "dddddddd-dddd-4ddd-8ddd-dddddddddd01";
  const auxExecId = "dddddddd-dddd-4ddd-8ddd-dddddddddd02";
  const mainResult: NonNullable<SessionScheduleRun["commandResult"]> = {
    executionId: mainExecId,
    command: "npm.cmd run verify -- --target main",
    cwd: "C:/demo/main",
    resume: "both",
    resultPath: "C:/demo/main/result.json",
    stdoutPath: "C:/demo/main/stdout.log",
    stderrPath: "C:/demo/main/stderr.log",
    target: mainTarget,
    source: null,
    state: "completed",
    exitCode: 0,
    acceptedAt: "2030-05-05T00:00:00.000Z",
    startedAt: "2030-05-05T00:00:01.000Z",
    finishedAt: "2030-05-05T00:00:02.000Z",
    error: null,
  };
  const auxResult: NonNullable<SessionScheduleRun["commandResult"]> = {
    executionId: auxExecId,
    command: 'pwsh -NoProfile -Command "Get-Date"',
    cwd: "C:/demo/aux",
    resume: "failure",
    resultPath: "C:/demo/aux/result.json",
    stdoutPath: "C:/demo/aux/stdout.log",
    stderrPath: "C:/demo/aux/stderr.log",
    target: auxTarget,
    source: null,
    state: "waiting",
    exitCode: null,
    acceptedAt: "2030-05-05T00:05:00.000Z",
    startedAt: null,
    finishedAt: null,
    error: null,
  };
  const getCalls: Array<{ target: SessionTarget; executionId: string }> = [];

  const api: SessionScheduleWindowApi = {
    /** 空の予約一覧を返す。 */
    executeSessionSchedule: (async (operation: SessionScheduleOperation) => {
      if (operation === "list") {
        return { ok: true, data: { items: [], total: 0, nextOffset: null } };
      }
      throw new Error(`Unexpected op: ${operation}`);
    }) as SessionScheduleWindowApi["executeSessionSchedule"],
    /** Main と Auxiliary の両候補を返す。 */
    listSessionScheduleTargets: async () => [
      {
        target: mainTarget,
        title: "Notify Main",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        isOpen: true,
        updatedAt: "2030-05-05T00:00:00.000Z",
      },
      {
        target: auxTarget,
        title: "Notify Aux",
        parentTitle: "Notify Main",
        characterName: "Aoi",
        characterIconPath: "",
        isOpen: true,
        updatedAt: "2030-05-05T00:05:00.000Z",
      },
    ],
    /** Main と Auxiliary の表示情報を解決する。 */
    resolveSessionScheduleTargets: async (targets) =>
      targets.map((entry) =>
        entry.kind === "auxiliary"
          ? {
              target: entry,
              title: "Notify Aux",
              parentTitle: "Notify Main",
              characterName: "Aoi",
              characterIconPath: "",
              exists: true,
              currentIncarnation: true,
            }
          : {
              target: entry,
              title: "Notify Main",
              parentTitle: null,
              characterName: "Aoi",
              characterIconPath: "",
              exists: true,
              currentIncarnation: true,
            },
      ),
    /** 変更通知購読のスタブ。 */
    subscribeSessionSchedulesChanged: () => () => {},
    /** 未使用遷移。 */
    openHomeSchedules: async () => {},
    /** 未使用購読。 */
    subscribeOpenHomeSchedules: () => () => {},
    /** 未使用会話起動。 */
    openScheduleRunConversation: async () => {},
    /** 未使用会話購読。 */
    subscribeOpenScheduleRunConversation: () => () => {},
    /** 単件 get と検索語の影響を受ける list を模擬する。 */
    executeScheduledCommand: async (request) => {
      if (request.operation === "list") {
        // 検索語が一致しない一覧でも、単件 get で対象実行を直接開けることを検証する。
        return { ok: true, data: { items: [], nextOffset: null } };
      }
      if (request.operation === "get") {
        getCalls.push({
          target: request.target,
          executionId: request.executionId,
        });
        if (
          request.target.kind === "main" &&
          request.executionId === mainExecId
        ) {
          return {
            ok: true,
            data: { result: mainResult, waitingPosition: null },
          };
        }
        if (
          request.target.kind === "auxiliary" &&
          request.executionId === auxExecId
        ) {
          return { ok: true, data: { result: auxResult, waitingPosition: 2 } };
        }
        return { ok: false, effect: "none", message: "Not found" };
      }
      return { ok: true, data: undefined };
    },
  };

  let root: Root | undefined;
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(doc.getElementById("root")!);

    // 1) 初回マウント時に完了通知から target + executionId を受け取ると、CommandRunDetail が直接開く。
    await act(async () => {
      root!.render(
        <HomeSchedulesPanel
          api={api}
          searchText="unmatched-filter-query"
          selectedTarget={mainTarget}
          executionId={mainExecId}
          navigationToken={1}
          onChangeSelectedTarget={() => {}}
        />,
      );
    });
    const viewSelect = doc.querySelector<HTMLSelectElement>(
      'select[aria-label="Schedules View"]',
    )!;
    assert.deepEqual(
      Array.from(viewSelect.options).map((option) => option.value),
      ["schedules", "runs"],
    );
    assert.equal(viewSelect.value, "runs");
    assert.equal(
      doc.querySelector('[role="dialog"] h2')?.textContent,
      "Command Run",
    );
    assert.equal(
      doc.querySelector('[role="dialog"] .schedule-prompt-full')?.textContent,
      mainResult.command,
    );
    assert.deepEqual(getCalls, [
      { target: mainTarget, executionId: mainExecId },
    ]);

    // 2) 詳細を閉じると背景には対象絞り込み済みの Command Runs 一覧が残る。
    await act(async () => {
      doc
        .querySelector<HTMLButtonElement>(
          '[aria-label="Close Command Run Dialog"]',
        )!
        .click();
    });
    assert.equal(doc.querySelector('[role="dialog"]'), null);
    assert.equal(viewSelect.value, "runs");
    assert.ok(doc.querySelector('[aria-label="Command Runs"]'));

    // 3) 未保存の新規予約フォーム編集中に別実行の通知遷移が来ても、下書きを消さず維持する。
    await act(async () => {
      doc
        .querySelector<HTMLButtonElement>('[aria-label="New Schedule"]')!
        .click();
    });
    const promptInput = doc.querySelector<HTMLTextAreaElement>(
      '[role="dialog"] textarea',
    )!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        dom.window.HTMLTextAreaElement.prototype,
        "value",
      )!.set!;
      setter.call(promptInput, "keep unsaved draft");
      promptInput.dispatchEvent(
        new dom.window.Event("input", { bubbles: true }),
      );
    });
    await act(async () => {
      root!.render(
        <HomeSchedulesPanel
          api={api}
          searchText=""
          selectedTarget={auxTarget}
          executionId={auxExecId}
          navigationToken={2}
          onChangeSelectedTarget={() => {}}
        />,
      );
    });
    assert.equal(
      doc.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')?.value,
      "keep unsaved draft",
    );
    assert.equal(getCalls.length, 1);

    // 4) フォームを閉じた後の Auxiliary 通知遷移では、別個体を取り違えず Auxiliary の詳細と待機順位を開く。
    await act(async () => {
      doc
        .querySelector<HTMLButtonElement>(
          '[aria-label="Close Schedule Dialog"]',
        )!
        .click();
    });
    await act(async () => {
      root!.render(
        <HomeSchedulesPanel
          api={api}
          searchText=""
          selectedTarget={auxTarget}
          executionId={auxExecId}
          navigationToken={3}
          onChangeSelectedTarget={() => {}}
        />,
      );
    });
    assert.equal(
      doc.querySelector('[role="dialog"] h2')?.textContent,
      "Command Run",
    );
    assert.equal(
      doc.querySelector('[role="dialog"] .schedule-status-badge')?.textContent,
      "Queued #2",
    );
    assert.match(
      doc.querySelector('[role="dialog"] .schedule-dialog-subtitle')
        ?.textContent ?? "",
      /Notify Main \/ Notify Aux · Auxiliary/,
    );
    assert.deepEqual(getCalls.at(-1), {
      target: auxTarget,
      executionId: auxExecId,
    });
  } finally {
    await act(async () => root?.unmount());
    cleanup();
  }
});

/** 実行 A の詳細を開いたまま別の完了通知で実行 B へ切り替えても、A の本文・遅延操作・フォーカスを引き継がず Escape が届くことを確かめる。 */
test("HomeSchedulesPanel isolates state, async actions, and Escape focus when notification switches from command A to command B", async () => {
  const { dom, cleanup } = setupDom();
  const doc = dom.window.document;
  const targetA: SessionTarget = {
    kind: "main",
    sessionId: "main-a",
    incarnationId: "inc-a",
  };
  const targetB: SessionTarget = {
    kind: "main",
    sessionId: "main-b",
    incarnationId: "inc-b",
  };
  const execA = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee01";
  const execB = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeee02";
  const resultA: NonNullable<SessionScheduleRun["commandResult"]> = {
    executionId: execA,
    command: "echo command-a-body",
    cwd: "C:/demo/a",
    resume: "both",
    resultPath: "C:/demo/a/result.json",
    stdoutPath: "C:/demo/a/stdout.log",
    stderrPath: "C:/demo/a/stderr.log",
    target: targetA,
    source: null,
    state: "completed",
    exitCode: 18,
    acceptedAt: "2030-05-06T00:00:00.000Z",
    startedAt: "2030-05-06T00:00:01.000Z",
    finishedAt: "2030-05-06T00:00:02.000Z",
    error: null,
  };
  const resultB: NonNullable<SessionScheduleRun["commandResult"]> = {
    executionId: execB,
    command: "echo command-b-body",
    cwd: "C:/demo/b",
    resume: "success",
    resultPath: "C:/demo/b/result.json",
    stdoutPath: "C:/demo/b/stdout.log",
    stderrPath: "C:/demo/b/stderr.log",
    target: targetB,
    source: null,
    state: "completed",
    exitCode: 0,
    acceptedAt: "2030-05-06T00:05:00.000Z",
    startedAt: "2030-05-06T00:05:01.000Z",
    finishedAt: "2030-05-06T00:05:02.000Z",
    error: null,
  };
  let resolveRevealA:
    ((value: { ok: false; effect: "none"; message: string }) => void) | null =
    null;
  const retriedIds: string[] = [];
  const retryReads: string[] = [];
  let resolveRetry: ((ok: boolean) => void) | null = null;
  let resolveGetB:
    | ((value: {
        ok: true;
        data: {
          result: NonNullable<SessionScheduleRun["commandResult"]>;
          waitingPosition: null;
        };
      }) => void)
    | null = null;

  const api: SessionScheduleWindowApi = {
    /** 空の予約一覧を返す。 */
    executeSessionSchedule: (async (operation: SessionScheduleOperation) => {
      if (operation === "list") {
        return { ok: true, data: { items: [], total: 0, nextOffset: null } };
      }
      throw new Error(`Unexpected op: ${operation}`);
    }) as SessionScheduleWindowApi["executeSessionSchedule"],
    /** A と B の候補を返す。 */
    listSessionScheduleTargets: async () => [
      {
        target: targetA,
        title: "Session A",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        isOpen: true,
        updatedAt: "2030-05-06T00:00:00.000Z",
      },
      {
        target: targetB,
        title: "Session B",
        parentTitle: null,
        characterName: "Ren",
        characterIconPath: "",
        isOpen: true,
        updatedAt: "2030-05-06T00:05:00.000Z",
      },
    ],
    /** A と B の表示情報を返す。 */
    resolveSessionScheduleTargets: async (targets) =>
      targets.map((entry) => ({
        target: entry,
        title: entry.sessionId === "main-a" ? "Session A" : "Session B",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        exists: true,
        currentIncarnation: true,
      })),
    /** 変更通知購読のスタブ。 */
    subscribeSessionSchedulesChanged: () => () => {},
    /** 未使用遷移。 */
    openHomeSchedules: async () => {},
    /** 未使用購読。 */
    subscribeOpenHomeSchedules: () => () => {},
    /** 未使用会話起動。 */
    openScheduleRunConversation: async () => {},
    /** 未使用会話購読。 */
    subscribeOpenScheduleRunConversation: () => () => {},
    /** A の reveal と B の get を遅延制御する。 */
    executeScheduledCommand: async (request) => {
      if (request.operation === "list") {
        return { ok: true, data: { items: [], nextOffset: null } };
      }
      if (request.operation === "get") {
        if (request.executionId === execA) {
          return { ok: true, data: { result: resultA, waitingPosition: null } };
        }
        if (retriedIds.includes(request.executionId)) {
          retryReads.push(request.executionId);
          return {
            ok: true,
            data: {
              result: {
                ...resultA,
                executionId: request.executionId,
                exitCode: 27,
                resultPath: "C:/demo/new/result.json",
                retryOf: execA,
              },
              waitingPosition: null,
            },
          };
        }
        return new Promise((resolve) => {
          resolveGetB = resolve;
        });
      }
      if (request.operation === "reveal" && request.executionId === execA) {
        return new Promise((resolve) => {
          resolveRevealA = resolve;
        });
      }
      if (request.operation === "retry") {
        assert.equal(request.executionId, execA);
        retriedIds.push(request.requestId);
        return new Promise((resolve) => {
          resolveRetry = (ok) =>
            resolve(
              ok
                ? {
                    ok: true,
                    data: {
                      executionId: request.requestId,
                      resultPath: "C:/demo/new/result.json",
                    },
                  }
                : { ok: false, effect: "none", message: "Retry rejected" },
            );
        });
      }
      return { ok: true, data: undefined };
    },
  };

  let root: Root | undefined;
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(doc.getElementById("root")!);

    // 1) A の詳細を開き、遅延する Reveal を開始した上で Copy Command にフォーカスする。
    await act(async () => {
      root!.render(
        <HomeSchedulesPanel
          api={api}
          searchText=""
          selectedTarget={targetA}
          executionId={execA}
          navigationToken={1}
          onChangeSelectedTarget={() => {}}
        />,
      );
    });
    assert.equal(
      doc.querySelector('[role="dialog"] .schedule-prompt-full')?.textContent,
      "echo command-a-body",
    );
    await act(async () => {
      doc
        .querySelector<HTMLButtonElement>(
          '[role="dialog"] [aria-label="Reveal Result in Folder"]',
        )!
        .click();
    });
    const copyA = doc.querySelector<HTMLButtonElement>(
      '[role="dialog"] [aria-label="Copy Command"]',
    )!;
    await act(async () => {
      copyA.focus();
    });
    assert.equal(doc.activeElement, copyA);

    // 2) A を閉じずに B の完了通知を開くと、即座に B の表示へ切り替わり A の本文は残らない。
    await act(async () => {
      root!.render(
        <HomeSchedulesPanel
          api={api}
          searchText=""
          selectedTarget={targetB}
          executionId={execB}
          navigationToken={2}
          onChangeSelectedTarget={() => {}}
        />,
      );
    });
    assert.match(
      doc.querySelector('[role="dialog"] .schedule-dialog-subtitle')
        ?.textContent ?? "",
      /Session B · Main/,
    );
    assert.equal(
      doc.querySelector('[role="dialog"] .schedule-prompt-full'),
      null,
    );

    // 3) A の遅延 Reveal 失敗と B の get 成功を返し、B へ A のエラーが漏れず Escape で閉じられることを確認する。
    await act(async () => {
      resolveRevealA!({
        ok: false,
        effect: "none",
        message: "Late reveal failure for A",
      });
      resolveGetB!({
        ok: true,
        data: { result: resultB, waitingPosition: null },
      });
    });
    assert.equal(
      doc.querySelector('[role="dialog"] .schedule-prompt-full')?.textContent,
      "echo command-b-body",
    );
    assert.equal(doc.querySelector('[role="dialog"] [role="alert"]'), null);
    const dialog = doc.querySelector<HTMLElement>(".schedule-dialog")!;
    assert.equal(dialog.contains(doc.activeElement), true);
    await act(async () => {
      doc.activeElement!.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
        }),
      );
    });
    assert.equal(doc.querySelector('[role="dialog"]'), null);

    /** 通知経由で詳細の選択を変え、受付の遅着時にも同じ経路を通す。 */
    const open = (target: SessionTarget, id: string, token: number) =>
      act(async () => {
        root!.render(
          <HomeSchedulesPanel
            api={api}
            searchText=""
            selectedTarget={target}
            executionId={id}
            navigationToken={token}
            onChangeSelectedTarget={() => {}}
          />,
        );
      });
    /** 画面上の操作ボタンで再実行・閉じるを実行する。 */
    const click = (label: string) =>
      act(async () => {
        doc
          .querySelector<HTMLButtonElement>(
            `[role="dialog"] [aria-label="${label}"]`,
          )!
          .click();
      });
    await open(targetA, execA, 3);
    await click("Retry Command");
    await act(async () => resolveRetry!(false));
    assert.match(
      doc.querySelector('[role="alert"]')?.textContent ?? "",
      /Could not retry command/,
    );
    assert.deepEqual(retryReads, []);
    await click("Retry Command");
    await act(async () => resolveRetry!(true));
    assert.deepEqual(retryReads, [retriedIds.at(-1)]);
    assert.match(
      doc.querySelector('[role="dialog"]')?.textContent ?? "",
      /Exit 27/,
    );

    await open(targetA, execA, 4);
    await click("Retry Command");
    await click("Close Command Run Dialog");
    await act(async () => resolveRetry!(true));
    assert.equal(doc.querySelector('[role="dialog"]'), null);
    assert.equal(retryReads.length, 1);

    await open(targetA, execA, 5);
    await click("Retry Command");
    await open(targetB, execB, 6);
    await act(async () => {
      resolveGetB!({
        ok: true,
        data: { result: resultB, waitingPosition: null },
      });
      resolveRetry!(true);
    });
    assert.equal(
      doc.querySelector('[role="dialog"] .schedule-prompt-full')?.textContent,
      "echo command-b-body",
    );
    assert.equal(retryReads.length, 1);
  } finally {
    await act(async () => root?.unmount());
    cleanup();
  }
});

/** 予約 A の Pause 応答待ち中に完了通知で実行 B を開いた場合、A の遅い成功・失敗応答が B の詳細を上書きせず背景更新・背景エラーへ回ることを確かめる。 */
test("HomeSchedulesPanel routes late Pause results to background instead of hijacking notification CommandRunDetail", async () => {
  const { dom, cleanup } = setupDom();
  const doc = dom.window.document;
  const targetA: SessionTarget = {
    kind: "main",
    sessionId: "main-pause-late-a",
    incarnationId: "inc-pause-late-a",
  };
  const targetB: SessionTarget = {
    kind: "main",
    sessionId: "main-pause-late-b",
    incarnationId: "inc-pause-late-b",
  };
  let scheduleA: SessionSchedule = {
    id: randomUUID(),
    target: targetA,
    trigger: { kind: "cron", expression: "0 * * * *" },
    startsAt: null,
    endsAt: null,
    input: { command: "echo schedule-a", cwd: "C:/demo/a", resume: "both" },
    registrar: { kind: "user" },
    state: "active",
    pauseReason: null,
    revision: 1,
    nextAt: "2030-05-07T01:00:00.000Z",
    createdAt: "2030-05-07T00:00:00.000Z",
    updatedAt: "2030-05-07T00:00:00.000Z",
    latestRun: null,
  };
  const execB = "ffffffff-ffff-4fff-8fff-ffffffffff01";
  const resultB: NonNullable<SessionScheduleRun["commandResult"]> = {
    executionId: execB,
    command: "echo command-b-from-notify",
    cwd: "C:/demo/b",
    resume: "both",
    resultPath: "C:/demo/b/result.json",
    stdoutPath: "C:/demo/b/stdout.log",
    stderrPath: "C:/demo/b/stderr.log",
    target: targetB,
    source: null,
    state: "completed",
    exitCode: 0,
    acceptedAt: "2030-05-07T00:10:00.000Z",
    startedAt: "2030-05-07T00:10:01.000Z",
    finishedAt: "2030-05-07T00:10:02.000Z",
    error: null,
  };
  let resolvePause:
    | ((
        value:
          | { ok: true; data: SessionSchedule }
          | { ok: false; effect: "none"; message: string },
      ) => void)
    | null = null;

  const api: SessionScheduleWindowApi = {
    /** Pause 応答を保留し、成功・失敗の両ケースを検証する。 */
    executeSessionSchedule: (async (operation: SessionScheduleOperation) => {
      if (operation === "list") {
        return {
          ok: true,
          data: { items: [scheduleA], total: 1, nextOffset: null },
        };
      }
      if (operation === "get") {
        return { ok: true, data: scheduleA };
      }
      if (operation === "list_runs") {
        return { ok: true, data: { items: [], total: 0, nextOffset: null } };
      }
      if (operation === "pause") {
        return new Promise<
          | { ok: true; data: SessionSchedule }
          | { ok: false; effect: "none"; message: string }
        >((resolve) => {
          resolvePause = resolve;
        });
      }
      throw new Error(`Unexpected op: ${operation}`);
    }) as SessionScheduleWindowApi["executeSessionSchedule"],
    /** A と B の候補を返す。 */
    listSessionScheduleTargets: async () => [
      {
        target: targetA,
        title: "Schedule A",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        isOpen: true,
        updatedAt: "2030-05-07T00:00:00.000Z",
      },
      {
        target: targetB,
        title: "Command B",
        parentTitle: null,
        characterName: "Ren",
        characterIconPath: "",
        isOpen: true,
        updatedAt: "2030-05-07T00:10:00.000Z",
      },
    ],
    /** A と B の表示情報を返す。 */
    resolveSessionScheduleTargets: async (targets) =>
      targets.map((entry) => ({
        target: entry,
        title:
          entry.sessionId === "main-pause-late-a" ? "Schedule A" : "Command B",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        exists: true,
        currentIncarnation: true,
      })),
    /** 変更通知購読のスタブ。 */
    subscribeSessionSchedulesChanged: () => () => {},
    /** 未使用遷移。 */
    openHomeSchedules: async () => {},
    /** 未使用購読。 */
    subscribeOpenHomeSchedules: () => () => {},
    /** 未使用会話起動。 */
    openScheduleRunConversation: async () => {},
    /** 未使用会話購読。 */
    subscribeOpenScheduleRunConversation: () => () => {},
    /** 実行 B の単件取得に応答する。 */
    executeScheduledCommand: async (request) => {
      if (request.operation === "list") {
        return { ok: true, data: { items: [], nextOffset: null } };
      }
      if (request.operation === "get" && request.executionId === execB) {
        return { ok: true, data: { result: resultB, waitingPosition: null } };
      }
      return { ok: true, data: undefined };
    },
  };

  let root: Root | undefined;
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(doc.getElementById("root")!);
    await act(async () => {
      root!.render(
        <HomeSchedulesPanel
          api={api}
          searchText=""
          selectedTarget={null}
          navigationToken={0}
          onChangeSelectedTarget={() => {}}
        />,
      );
    });

    // 1) 予約 A を開いて Pause を押し、応答待ち中に実行 B の完了通知を開く。
    await act(async () => {
      doc
        .querySelector<HTMLButtonElement>(".home-schedule-prompt-button")!
        .click();
    });
    await act(async () => {
      doc
        .querySelector<HTMLButtonElement>('[aria-label="Pause Schedule"]')!
        .click();
    });
    await act(async () => {
      root!.render(
        <HomeSchedulesPanel
          api={api}
          searchText=""
          selectedTarget={targetB}
          executionId={execB}
          navigationToken={1}
          onChangeSelectedTarget={() => {}}
        />,
      );
    });
    assert.equal(
      doc.querySelector('[role="dialog"] h2')?.textContent,
      "Command Run",
    );

    // 遅い Pause 成功応答が届いても B の詳細を維持し、A の予約画面へ戻らない。
    scheduleA = { ...scheduleA, state: "paused", revision: 2 };
    await act(async () => {
      resolvePause!({ ok: true, data: scheduleA });
    });
    assert.equal(
      doc.querySelector('[role="dialog"] h2')?.textContent,
      "Command Run",
    );
    assert.equal(
      doc.querySelector('[role="dialog"] .schedule-prompt-full')?.textContent,
      "echo command-b-from-notify",
    );

    // 2) 同様に遅い Pause 失敗応答は親パネルの背景失敗通知へ送られる。
    await act(async () => {
      doc
        .querySelector<HTMLButtonElement>(
          '[aria-label="Close Command Run Dialog"]',
        )!
        .click();
    });
    scheduleA = { ...scheduleA, state: "active", revision: 2 };
    await act(async () => {
      root!.render(
        <HomeSchedulesPanel
          api={api}
          searchText=""
          selectedTarget={null}
          navigationToken={2}
          onChangeSelectedTarget={() => {}}
        />,
      );
    });
    await act(async () => {
      doc
        .querySelector<HTMLButtonElement>(".home-schedule-prompt-button")!
        .click();
    });
    await act(async () => {
      doc
        .querySelector<HTMLButtonElement>('[aria-label="Pause Schedule"]')!
        .click();
    });
    await act(async () => {
      root!.render(
        <HomeSchedulesPanel
          api={api}
          searchText=""
          selectedTarget={targetB}
          executionId={execB}
          navigationToken={3}
          onChangeSelectedTarget={() => {}}
        />,
      );
    });
    await act(async () => {
      resolvePause!({
        ok: false,
        effect: "none",
        message: "Schedule revision conflict",
      });
    });
    assert.equal(
      doc.querySelector('[role="dialog"] h2')?.textContent,
      "Command Run",
    );
    assert.match(
      doc.querySelector(".home-schedules-feedback [role='alert']")
        ?.textContent ?? "",
      /Pause Failed/,
    );
  } finally {
    await act(async () => root?.unmount());
    cleanup();
  }
});
