import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import type { Root } from "react-dom/client";
import type {
  SessionSchedule,
  SessionScheduleChangeEvent,
  SessionScheduleOperation,
  SessionScheduleRun,
} from "../../src-shared/session/session-schedule.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import type { SessionScheduleWindowApi } from "../../src-shared/session/session-schedule-window-contract.js";
import { HomeSchedulesPanel } from "../../src/home/HomeSchedulesPanel.js";
import { ScheduleDetailDialog } from "../../src/schedules/ScheduleDetailDialog.js";
import { useHomeSchedules } from "../../src/schedules/use-home-schedules.js";
import { SessionSchedulesControl } from "../../src/chat/composer/session-schedules-control.js";
import {
  compareSchedulesByNextRun,
  formatScheduleRunStatus,
  getActiveRetryAt,
  toScheduleListStateFilter,
  type ScheduleStatusFilter,
} from "../../src/schedules/schedule-projection.js";
import {
  formatUtcDateTime,
  parseLocalDateTimeInputValue,
  previewScheduleTrigger,
  toLocalDateTimeInputValue,
} from "../../src/schedules/schedule-time.js";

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

/** 固定 TZ を使わずにローカル datetime-local と UTC ISO を往復変換し、共有 Cron 評価で次回 UTC を計算することを確かめる。 */
test("schedule-time converts local datetime inputs without hardcoded timezone and evaluates UTC cron via shared trigger", () => {
  const iso = "2026-12-10T09:30:00.000Z";
  const localInput = toLocalDateTimeInputValue(iso);
  assert.equal(parseLocalDateTimeInputValue(localInput), iso);
  assert.equal(formatUtcDateTime(iso), "2026-12-10 09:30 UTC");

  const cronPreview = previewScheduleTrigger(
    "cron",
    "",
    "0 9 * * 1-5",
    new Date("2026-12-09T08:00:00.000Z"),
  );
  assert.equal(cronPreview.status, "ok");
  if (cronPreview.status === "ok") {
    assert.equal(cronPreview.nextAt, "2026-12-09T09:00:00.000Z");
  }

  const invalidCron = previewScheduleTrigger("cron", "", "H * * * *");
  assert.equal(invalidCron.status, "invalid");
});

/** 取消済み予約では再試行待ちを次回予定として残さず、次回順と状態フィルターが予約定義と実行結果を正しく区別することを確かめる。 */
test("schedule-projection distinguishes canceled schedules from pending retries and sorts by next run", () => {
  const target: SessionTarget = {
    kind: "main",
    sessionId: "s1",
    incarnationId: "inc-1",
  };
  const retryingRun: SessionScheduleRun = {
    scheduleId: randomUUID(),
    occurrenceAt: "2026-12-09T12:00:00.000Z",
    attempt: 1,
    firedAt: "2026-12-09T12:00:00.000Z",
    receiptId: "rec-1",
    receiptState: "failed",
    turnId: "12",
    status: "failed",
    reason: "Provider disconnected",
    retryAt: "2026-12-09T12:05:00.000Z",
  };
  const canceledWithRetry: SessionSchedule = {
    id: retryingRun.scheduleId,
    target,
    trigger: { kind: "once", at: "2026-12-09T12:00:00.000Z" },
    input: { userMessage: "Canceled retry" },
    registrar: { kind: "user" },
    state: "canceled",
    pauseReason: null,
    revision: 2,
    nextAt: null,
    createdAt: "2026-12-09T11:00:00.000Z",
    updatedAt: "2026-12-09T12:01:00.000Z",
    latestRun: retryingRun,
  };
  assert.equal(getActiveRetryAt(canceledWithRetry), null);
  assert.equal(
    formatScheduleRunStatus(retryingRun, { allowRetrying: false }).label,
    "Failed",
  );
  assert.equal(toScheduleListStateFilter("all"), undefined);
  assert.equal(toScheduleListStateFilter("active"), "active");
  assert.equal(toScheduleListStateFilter("paused"), "paused");
  assert.equal(toScheduleListStateFilter("canceled"), "canceled");

  const earlier: SessionSchedule = {
    ...canceledWithRetry,
    id: randomUUID(),
    state: "active",
    nextAt: "2026-12-09T12:10:00.000Z",
    latestRun: null,
  };
  const later: SessionSchedule = {
    ...earlier,
    id: randomUUID(),
    nextAt: "2026-12-09T13:00:00.000Z",
  };
  const sorted = [later, canceledWithRetry, earlier].sort(
    compareSchedulesByNextRun,
  );
  assert.deepEqual(
    sorted.map((item) => item.id),
    [earlier.id, later.id, canceledWithRetry.id],
  );
});

/** HomeSchedulesPanel で一覧表示・All Sessions 解除・詳細表示・履歴の View Turn が実契約どおり動作することを確かめる。 */
test("HomeSchedulesPanel lists schedules, clears session filter with All Sessions, and opens turn conversation from history", async () => {
  const { dom, cleanup } = setupDom();
  const mainTarget: SessionTarget = {
    kind: "main",
    sessionId: "main-1",
    incarnationId: "inc-1",
  };
  const scheduleId = randomUUID();
  const run: SessionScheduleRun = {
    scheduleId,
    occurrenceAt: "2026-12-09T12:00:00.000Z",
    attempt: 1,
    firedAt: "2026-12-09T12:00:01.000Z",
    receiptId: "rec-9",
    receiptState: "completed",
    turnId: "77",
    status: "completed",
    reason: null,
    retryAt: null,
  };
  const schedule: SessionSchedule = {
    id: scheduleId,
    target: mainTarget,
    trigger: { kind: "cron", expression: "*/15 * * * *" },
    input: { userMessage: "Check background task status\nReport to owner." },
    registrar: { kind: "user" },
    state: "active",
    pauseReason: null,
    revision: 1,
    nextAt: "2026-12-09T12:15:00.000Z",
    createdAt: "2026-12-09T11:00:00.000Z",
    updatedAt: "2026-12-09T12:00:05.000Z",
    latestRun: run,
  };

  const openedRuns: Array<{ target: SessionTarget; turnId?: string | null }> =
    [];
  const listCalls: Array<Record<string, unknown>> = [];
  let changeListener: (() => void) | null = null;
  let clearedFilter = false;
  const api: SessionScheduleWindowApi = {
    /** list と list_runs の応答を返す。 */
    executeSessionSchedule: async <K extends SessionScheduleOperation>(
      operation: K,
      request: unknown,
    ) => {
      if (operation === "list") {
        listCalls.push(request as Record<string, unknown>);
        return {
          items: [schedule],
          total: 1,
          nextOffset: null,
        } as never;
      }
      if (operation === "get") {
        return schedule as never;
      }
      if (operation === "list_runs") {
        return {
          items: [run],
          total: 1,
          nextOffset: null,
        } as never;
      }
      throw new Error(`Unexpected op: ${operation}`);
    },
    /** 閉じた Session を含む候補一覧を返す。 */
    listSessionScheduleTargets: async () => [
      {
        target: mainTarget,
        title: "Long Running Release Session",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        isOpen: false,
        updatedAt: "2026-12-09T12:00:00.000Z",
      },
    ],
    /** 対象 Session の表示メタデータを解決する。 */
    resolveSessionScheduleTargets: async (targets) =>
      targets.map((target) => ({
        target,
        title: "Long Running Release Session",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        exists: true,
        currentIncarnation: true,
      })),
    /** 変更購読リスナーを保持して解除関数を返す。 */
    subscribeSessionSchedulesChanged: (listener) => {
      changeListener = listener;
      return () => {
        if (changeListener === listener) changeListener = null;
      };
    },
    /** 未使用。 */
    openHomeSchedules: async () => {},
    /** 未使用。 */
    subscribeOpenHomeSchedules: () => () => {},
    /** 履歴から会話を開く要求を記録する。 */
    openScheduleRunConversation: async (request) => {
      openedRuns.push(request);
    },
    /** 未使用。 */
    subscribeOpenScheduleRunConversation: () => () => {},
  };

  let root: Root | undefined;
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(dom.window.document.getElementById("root")!);
    await act(async () => {
      root!.render(
        <HomeSchedulesPanel
          api={api}
          searchText=""
          selectedTarget={mainTarget}
          onChangeSelectedTarget={(next) => {
            if (next === null) clearedFilter = true;
          }}
          onOpenSession={() => {}}
        />,
      );
    });

    const body = dom.window.document.body;
    assert.ok(body.textContent?.includes("Check background task status"));
    assert.ok(body.textContent?.includes("Long Running Release Session"));

    // Status フィルターを Paused へ切り替えると共有 list へ state: "paused" を渡す
    const statusSelect = body.querySelector<HTMLSelectElement>(
      'select[aria-label="Filter By Status"]',
    );
    assert.ok(statusSelect);
    await act(async () => {
      statusSelect.value = "paused";
      statusSelect.dispatchEvent(
        new dom.window.Event("change", { bubbles: true }),
      );
    });
    assert.equal(listCalls.at(-1)?.state, "paused");

    // 変更通知を受け取ると一覧を再取得する
    const countBeforeNotify = listCalls.length;
    await act(async () => {
      changeListener?.();
    });
    assert.ok(listCalls.length > countBeforeNotify);

    // All Sessions ボタンで絞り込み解除を要求できる
    const allSessionsBtn = Array.from(body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "All Sessions",
    );
    assert.ok(allSessionsBtn);
    await act(async () => {
      allSessionsBtn.click();
    });
    assert.equal(clearedFilter, true);

    // プロンプト行をクリックして詳細モーダルを開き、Run History から View Turn を押す
    const promptBtn = body.querySelector<HTMLButtonElement>(
      ".home-schedule-prompt-button",
    );
    assert.ok(promptBtn);
    await act(async () => {
      promptBtn.click();
    });
    assert.ok(body.textContent?.includes("Schedule Details"));
    assert.ok(body.textContent?.includes("Turn 77"));

    const viewTurnBtn = Array.from(body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "View Turn",
    );
    assert.ok(viewTurnBtn);
    await act(async () => {
      viewTurnBtn.click();
    });
    assert.deepEqual(openedRuns, [{ target: mainTarget, turnId: "77" }]);
  } finally {
    await act(async () => {
      root?.unmount();
    });
    cleanup();
  }
});

/** SessionSchedulesControl が世代込みの target で Home Schedules を開き、Managed Subagent 時は無効化されることを確かめる。 */
test("SessionSchedulesControl opens Home Schedules with exact SessionTarget and respects disabled state", async () => {
  const { dom, cleanup } = setupDom();
  const auxTarget: SessionTarget = {
    kind: "auxiliary",
    sessionId: "aux-1",
    incarnationId: "aux-v1",
    mainSessionId: "main-1",
    mainIncarnationId: "main-v1",
  };
  const opened: Array<{ target?: SessionTarget }> = [];
  let root: Root | undefined;
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(dom.window.document.getElementById("root")!);
    await act(async () => {
      root!.render(
        <SessionSchedulesControl
          api={{
            /** Home Schedules 起動要求を記録する。 */
            openHomeSchedules: async (request) => {
              opened.push(request ?? {});
            },
          }}
          target={auxTarget}
        />,
      );
    });
    const btn = dom.window.document.querySelector<HTMLButtonElement>(
      ".composer-schedules-trigger",
    );
    assert.ok(btn);
    assert.equal(btn.disabled, false);
    await act(async () => {
      btn.click();
    });
    assert.deepEqual(opened, [{ target: auxTarget }]);

    await act(async () => {
      root!.render(
        <SessionSchedulesControl
          api={{
            /** 無効時は呼ばれない。 */
            openHomeSchedules: async () => {
              throw new Error("should not be called");
            },
          }}
          target={auxTarget}
          disabled
        />,
      );
    });
    assert.equal(btn.disabled, true);
  } finally {
    await act(async () => {
      root?.unmount();
    });
    cleanup();
  }
});

/** 編集時に日時欄を変更していない（または元に戻した）場合は trigger を送らず精密な単発日時を保ち、実際に変更した場合だけ送ることを確かめる。 */
test("ScheduleDetailDialog omits trigger on edit unless trigger input changed", async () => {
  const { dom, cleanup } = setupDom();
  const mainTarget: SessionTarget = {
    kind: "main",
    sessionId: "main-precise",
    incarnationId: "inc-precise",
  };
  const preciseAt = "2027-01-15T10:00:37.125Z";
  let currentSchedule: SessionSchedule = {
    id: randomUUID(),
    target: mainTarget,
    trigger: { kind: "once", at: preciseAt },
    input: { userMessage: "Original prompt" },
    registrar: { kind: "user" },
    state: "active",
    revision: 1,
    nextAt: preciseAt,
    pauseReason: null,
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
    latestRun: null,
  };
  const updateRequests: Array<Record<string, unknown>> = [];
  const api: SessionScheduleWindowApi = {
    /** update 要求を記録し、渡された項目だけ反映した予約を返す。 */
    executeSessionSchedule: (async (
      operation: SessionScheduleOperation,
      request: unknown,
    ) => {
      if (operation === "update") {
        const payload = request as {
          trigger?: SessionSchedule["trigger"];
          input?: SessionSchedule["input"];
        };
        updateRequests.push(request as Record<string, unknown>);
        currentSchedule = {
          ...currentSchedule,
          revision: currentSchedule.revision + 1,
          trigger: payload.trigger ?? currentSchedule.trigger,
          nextAt:
            payload.trigger?.kind === "once"
              ? payload.trigger.at
              : currentSchedule.nextAt,
          input: payload.input ?? currentSchedule.input,
        };
        return currentSchedule;
      }
      if (operation === "list_runs") {
        return { items: [], total: 0, offset: 0, limit: 20, nextOffset: null };
      }
      throw new Error(`Unexpected operation: ${operation}`);
    }) as SessionScheduleWindowApi["executeSessionSchedule"],
    /** 未使用。 */
    listSessionScheduleTargets: async () => [],
    /** 未使用。 */
    resolveSessionScheduleTargets: async () => [],
    /** 未使用。 */
    subscribeSessionSchedulesChanged: () => () => {},
    /** 未使用。 */
    openHomeSchedules: async () => {},
    /** 未使用。 */
    subscribeOpenHomeSchedules: () => () => {},
    /** 未使用。 */
    openScheduleRunConversation: async () => {},
    /** 未使用。 */
    subscribeOpenScheduleRunConversation: () => () => {},
  };

  /** React 制御下の input / textarea 値を更新して input イベントを発火する。 */
  const setControlValue = async (
    el: HTMLInputElement | HTMLTextAreaElement,
    value: string,
  ) => {
    const proto =
      el.tagName === "TEXTAREA"
        ? dom.window.HTMLTextAreaElement.prototype
        : dom.window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    assert.ok(setter);
    await act(async () => {
      setter.call(el, value);
      el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  };

  let root: Root | undefined;
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(dom.window.document.getElementById("root")!);
    /** 編集モードのダイアログを描画する。 */
    const renderEdit = async () => {
      await act(async () => {
        root!.render(
          <ScheduleDetailDialog
            api={api}
            mode={{ kind: "edit", schedule: currentSchedule }}
            targetOptions={[]}
            targetDisplayMap={new Map()}
            targetsPending={false}
            targetsError=""
            onRetryTargets={() => {}}
            onChangeMode={() => {}}
            onMutated={() => {}}
            onOpenRunConversation={async () => {}}
            onClose={() => {}}
          />,
        );
      });
    };

    /** 編集フォームを送信して保存処理を実行する。 */
    const submitEdit = async () => {
      const form = dom.window.document.querySelector<HTMLFormElement>(
        "#schedule-editor-form",
      );
      assert.ok(form);
      await act(async () => {
        form.dispatchEvent(
          new dom.window.Event("submit", { bubbles: true, cancelable: true }),
        );
      });
    };

    // 1. 日時欄を触らず本文だけ更新した場合: trigger は送らず元の秒・ミリ秒を保つ
    await renderEdit();
    const promptEl = dom.window.document.querySelector<HTMLTextAreaElement>(
      "#schedule-form-prompt",
    );
    const onceEl = dom.window.document.querySelector<HTMLInputElement>(
      "#schedule-form-once",
    );
    assert.ok(promptEl && onceEl);
    const initialOnceDisplay = onceEl.value;
    assert.equal(initialOnceDisplay, toLocalDateTimeInputValue(preciseAt));
    await setControlValue(promptEl, "Prompt updated without touching date");
    await submitEdit();

    assert.equal(updateRequests.length, 1);
    assert.equal("trigger" in updateRequests[0]!, false);
    assert.deepEqual(updateRequests[0]!.input, {
      userMessage: "Prompt updated without touching date",
    });
    assert.deepEqual(currentSchedule.trigger, { kind: "once", at: preciseAt });

    // 2. 日時欄を一度変えてから元の表示値へ戻して保存した場合も trigger を送らない
    const alteredOnceDisplay = toLocalDateTimeInputValue(
      "2027-01-15T10:15:00.000Z",
    );
    await setControlValue(onceEl, alteredOnceDisplay);
    await setControlValue(onceEl, initialOnceDisplay);
    await setControlValue(promptEl, "Prompt updated after restoring date");
    await submitEdit();

    assert.equal(updateRequests.length, 2);
    assert.equal("trigger" in updateRequests[1]!, false);
    assert.deepEqual(currentSchedule.trigger, { kind: "once", at: preciseAt });

    // 3. 日時欄を実際に別の値へ変更した場合のみ変換した trigger を送る
    await setControlValue(onceEl, alteredOnceDisplay);
    await setControlValue(promptEl, "Prompt updated with new date");
    await submitEdit();

    assert.equal(updateRequests.length, 3);
    assert.deepEqual(updateRequests[2]!.trigger, {
      kind: "once",
      at: parseLocalDateTimeInputValue(alteredOnceDisplay),
    });
  } finally {
    await act(async () => {
      root?.unmount();
    });
    cleanup();
  }
});

/** 遅延解決できる Promise の組を作る。 */
function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** テスト用の予約データを連番で作る。 */
function makeScheduleFixture(
  index: number,
  target: SessionTarget,
  state: SessionSchedule["state"] = "active",
  labelPrefix = "item",
): SessionSchedule {
  const id = `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
  const at = new Date(
    Date.UTC(2027, 0, 1, 0, 0, 0) + index * 60_000,
  ).toISOString();
  return {
    id,
    target,
    trigger: { kind: "once", at },
    input: { userMessage: `${labelPrefix}-${index}` },
    registrar: { kind: "user" },
    state,
    revision: 1,
    nextAt: state === "active" ? at : null,
    pauseReason: null,
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
    latestRun: null,
  };
}

/** テスト用の実行履歴データを連番（新しい順）で作る。 */
function makeRunFixture(
  scheduleId: string,
  index: number,
  status: SessionScheduleRun["status"] = "completed",
  turnPrefix = 1000,
): SessionScheduleRun {
  const occurrenceAt = new Date(
    Date.UTC(2026, 11, 9, 12, 0, 0) - index * 60_000,
  ).toISOString();
  return {
    scheduleId,
    occurrenceAt,
    attempt: 1,
    firedAt: occurrenceAt,
    receiptId: `rcpt-${scheduleId.slice(-4)}-${index}`,
    receiptState: status === "running" ? "running" : "completed",
    turnId: String(turnPrefix + index),
    status,
    reason: null,
    retryAt: null,
  };
}

/** useHomeSchedules が 150 件展開後の通知で 100 件に戻らず、遅い応答やフィルター切替で結果を混ぜないことを確かめる。 */
test("useHomeSchedules preserves expanded pages on queue notification and rejects stale loadMore or filter responses", async () => {
  const { dom, cleanup } = setupDom();
  const mainTarget: SessionTarget = {
    kind: "main",
    sessionId: "main-pages",
    incarnationId: "inc-pages",
  };
  const allActive = Array.from({ length: 151 }, (_, i) =>
    makeScheduleFixture(i, mainTarget, "active", "active"),
  );
  const allPaused = Array.from({ length: 3 }, (_, i) =>
    makeScheduleFixture(200 + i, mainTarget, "paused", "paused"),
  );
  const requestedLimits: number[] = [];
  let changeListener: ((event?: SessionScheduleChangeEvent) => void) | null =
    null;
  let holdLoadMoreOffset: number | null = null;
  let heldLoadMore: ReturnType<
    typeof createDeferred<{
      items: SessionSchedule[];
      total: number;
      nextOffset: number | null;
    }>
  > | null = null;
  let holdActiveRequest = false;
  let heldActivePage: ReturnType<
    typeof createDeferred<{
      items: SessionSchedule[];
      total: number;
      nextOffset: number | null;
    }>
  > | null = null;

  const api: SessionScheduleWindowApi = {
    /** ページ上限内の list 応答を返し、指定条件では遅延 Promise を返して競合を再現する。 */
    executeSessionSchedule: (async (
      operation: SessionScheduleOperation,
      request: unknown,
    ) => {
      if (operation === "list") {
        const req = (request ?? {}) as {
          state?: SessionSchedule["state"];
          offset?: number;
          limit?: number;
        };
        const offset = req.offset ?? 0;
        const limit = req.limit ?? 50;
        requestedLimits.push(limit);
        const source = req.state === "paused" ? allPaused : allActive;
        const slice = source.slice(offset, offset + limit);
        const result = {
          items: slice,
          total: source.length,
          nextOffset:
            offset + slice.length < source.length
              ? offset + slice.length
              : null,
        };
        if (holdLoadMoreOffset !== null && offset === holdLoadMoreOffset) {
          holdLoadMoreOffset = null;
          heldLoadMore = createDeferred();
          return heldLoadMore.promise;
        }
        if (holdActiveRequest && req.state !== "paused" && offset === 0) {
          holdActiveRequest = false;
          heldActivePage = createDeferred();
          return heldActivePage.promise;
        }
        return result;
      }
      throw new Error(`Unexpected operation: ${operation}`);
    }) as SessionScheduleWindowApi["executeSessionSchedule"],
    /** 空の一覧を返す。 */
    listSessionScheduleTargets: async () => [],
    /** 対象の表示情報を返す。 */
    resolveSessionScheduleTargets: async (targets) =>
      targets.map((target) => ({
        target,
        title: "Paged Session",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        exists: true,
        currentIncarnation: true,
      })),
    /** 変更通知リスナーを保持する。 */
    subscribeSessionSchedulesChanged: (listener) => {
      changeListener = listener;
      return () => {
        if (changeListener === listener) changeListener = null;
      };
    },
    /** 未使用。 */
    openHomeSchedules: async () => {},
    /** 未使用。 */
    subscribeOpenHomeSchedules: () => () => {},
    /** 未使用。 */
    openScheduleRunConversation: async () => {},
    /** 未使用。 */
    subscribeOpenScheduleRunConversation: () => () => {},
  };

  let latestHook: ReturnType<typeof useHomeSchedules> | null = null;
  /** useHomeSchedules の最新スナップショットを外部へ公開するテスト用ハーネス。 */
  function HookHarness({
    statusFilter,
  }: {
    statusFilter: ScheduleStatusFilter;
  }) {
    latestHook = useHomeSchedules(api, null, statusFilter, true);
    return null;
  }

  let root: Root | undefined;
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(dom.window.document.getElementById("root")!);
    await act(async () => {
      root!.render(<HookHarness statusFilter="all" />);
    });
    assert.equal(latestHook!.schedules?.length, 50);
    assert.equal(latestHook!.nextOffset, 50);

    // 150件（3ページ）まで展開
    await act(async () => {
      latestHook!.loadMore();
    });
    assert.equal(latestHook!.schedules?.length, 100);
    await act(async () => {
      latestHook!.loadMore();
    });
    assert.equal(latestHook!.schedules?.length, 150);
    assert.equal(latestHook!.nextOffset, 150);

    // queue 通知 1 回: 100 件に戻らず 150 件を保ち、全リクエストの limit も API 上限 100 以下
    allActive[0] = {
      ...allActive[0]!,
      input: { userMessage: "active-0-updated" },
    };
    await act(async () => {
      changeListener?.({ scheduleId: allActive[0]!.id, reason: "queue" });
    });
    assert.equal(latestHook!.schedules?.length, 150);
    assert.equal(latestHook!.nextOffset, 150);
    assert.equal(
      latestHook!.schedules?.[0]?.input.userMessage,
      "active-0-updated",
    );
    assert.equal(new Set(latestHook!.schedules?.map((s) => s.id)).size, 150);
    assert.ok(requestedLimits.every((limit) => limit <= 100));

    // 遅い loadMore(offset: 150) 実行中に queue 通知が先に完了し、後から古い loadMore が返っても混ざらない
    holdLoadMoreOffset = 150;
    await act(async () => {
      latestHook!.loadMore();
    });
    assert.ok(heldLoadMore);
    await act(async () => {
      changeListener?.({ scheduleId: allActive[1]!.id, reason: "queue" });
    });
    assert.equal(latestHook!.schedules?.length, 150);
    assert.equal(latestHook!.loadingMore, false);
    await act(async () => {
      heldLoadMore!.resolve({
        items: [makeScheduleFixture(999, mainTarget, "active", "stale-extra")],
        total: 151,
        nextOffset: null,
      });
    });
    assert.equal(latestHook!.schedules?.length, 150);
    assert.equal(
      latestHook!.schedules?.some((s) => s.input.userMessage === "stale-extra"),
      false,
    );

    // all の遅い更新中に paused へ切り替えたとき、all の応答が後から返っても paused に混ざらない
    holdActiveRequest = true;
    await act(async () => {
      changeListener?.({ scheduleId: allActive[0]!.id, reason: "definition" });
    });
    assert.ok(heldActivePage);
    await act(async () => {
      root!.render(<HookHarness statusFilter="paused" />);
    });
    assert.equal(latestHook!.schedules?.length, 3);
    assert.ok(latestHook!.schedules?.every((s) => s.state === "paused"));
    await act(async () => {
      heldActivePage!.resolve({
        items: allActive.slice(0, 50),
        total: allActive.length,
        nextOffset: 50,
      });
    });
    assert.equal(latestHook!.schedules?.length, 3);
    assert.ok(latestHook!.schedules?.every((s) => s.state === "paused"));
  } finally {
    await act(async () => {
      root?.unmount();
    });
    cleanup();
  }
});

/** ScheduleDetailDialog の履歴が別予約通知を無視し、同予約通知で展開済みページを保ち、遅い追加ページや対象切替で混入しないことを確かめる。 */
test("ScheduleDetailDialog filters notifications by scheduleId, keeps expanded history pages, and discards stale responses", async () => {
  const { dom, cleanup } = setupDom();
  const mainTarget: SessionTarget = {
    kind: "main",
    sessionId: "main-hist",
    incarnationId: "inc-hist",
  };
  let scheduleA = makeScheduleFixture(1, mainTarget, "active", "schedule-a");
  const scheduleB = makeScheduleFixture(2, mainTarget, "active", "schedule-b");
  let runsA = Array.from({ length: 45 }, (_, i) =>
    makeRunFixture(scheduleA.id, i, "completed", 100),
  );
  const runsB = Array.from({ length: 3 }, (_, i) =>
    makeRunFixture(scheduleB.id, i, "completed", 500),
  );
  const listRunCalls: Array<{ id: string; offset: number; limit: number }> = [];
  let changeListener: ((event?: SessionScheduleChangeEvent) => void) | null =
    null;
  let holdNextRunPage: ReturnType<
    typeof createDeferred<{
      items: SessionScheduleRun[];
      total: number;
      nextOffset: number | null;
    }>
  > | null = null;
  let shouldHoldOffset: number | null = null;
  const modeChanges: SessionSchedule[] = [];

  const api: SessionScheduleWindowApi = {
    /** 予約定義と実行履歴のページを返し、指定 offset では遅延 Promise で競合を再現する。 */
    executeSessionSchedule: (async (
      operation: SessionScheduleOperation,
      request: unknown,
    ) => {
      if (operation === "get") {
        const req = request as { id: string };
        return req.id === scheduleB.id ? scheduleB : scheduleA;
      }
      if (operation === "list_runs") {
        const req = request as { id: string; offset?: number; limit?: number };
        const offset = req.offset ?? 0;
        const limit = req.limit ?? 20;
        listRunCalls.push({ id: req.id, offset, limit });
        if (shouldHoldOffset !== null && offset === shouldHoldOffset) {
          shouldHoldOffset = null;
          holdNextRunPage = createDeferred();
          return holdNextRunPage.promise;
        }
        const source = req.id === scheduleB.id ? runsB : runsA;
        const slice = source.slice(offset, offset + limit);
        return {
          items: slice,
          total: source.length,
          nextOffset:
            offset + slice.length < source.length
              ? offset + slice.length
              : null,
        };
      }
      throw new Error(`Unexpected operation: ${operation}`);
    }) as SessionScheduleWindowApi["executeSessionSchedule"],
    /** 未使用。 */
    listSessionScheduleTargets: async () => [],
    /** 未使用。 */
    resolveSessionScheduleTargets: async () => [],
    /** 変更通知リスナーを保持する。 */
    subscribeSessionSchedulesChanged: (listener) => {
      changeListener = listener;
      return () => {
        if (changeListener === listener) changeListener = null;
      };
    },
    /** 未使用。 */
    openHomeSchedules: async () => {},
    /** 未使用。 */
    subscribeOpenHomeSchedules: () => () => {},
    /** 未使用。 */
    openScheduleRunConversation: async () => {},
    /** 未使用。 */
    subscribeOpenScheduleRunConversation: () => () => {},
  };

  let root: Root | undefined;
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(dom.window.document.getElementById("root")!);
    /** 指定予約の詳細ダイアログを描画する。 */
    const renderDetail = async (schedule: SessionSchedule) => {
      await act(async () => {
        root!.render(
          <ScheduleDetailDialog
            api={api}
            mode={{ kind: "detail", schedule }}
            targetOptions={[]}
            targetDisplayMap={new Map()}
            targetsPending={false}
            targetsError=""
            onRetryTargets={() => {}}
            onChangeMode={(next) => {
              if (next.kind === "detail") modeChanges.push(next.schedule);
            }}
            onMutated={() => {}}
            onOpenRunConversation={async () => {}}
            onClose={() => {}}
          />,
        );
      });
    };

    /** 表示中の履歴項目数を返す。 */
    const getRunCount = () =>
      dom.window.document.querySelectorAll(".schedule-run-item").length;
    /** 表示中の履歴項目から Turn 番号一覧を順に取得する。 */
    const getRunTurnLabels = () =>
      Array.from(
        dom.window.document.querySelectorAll(".schedule-run-item"),
      ).map((item) => item.textContent?.match(/Turn \d+/)?.[0] ?? "");

    // 初回 20 件 -> Load More で 40 件（2 ページ）展開
    await renderDetail(scheduleA);
    assert.equal(getRunCount(), 20);
    /** 履歴の Load More ボタンを取得する。 */
    const loadMoreBtn = () =>
      Array.from(dom.window.document.querySelectorAll("button")).find(
        (btn) => btn.textContent?.trim() === "Load More",
      );
    assert.ok(loadMoreBtn());
    await act(async () => {
      loadMoreBtn()!.click();
    });
    assert.equal(getRunCount(), 40);

    // 1. 無関係な別予約（scheduleB）からの通知では再取得されず 40 件のまま
    const callsBeforeOther = listRunCalls.length;
    await act(async () => {
      changeListener?.({ scheduleId: scheduleB.id, reason: "queue" });
    });
    assert.equal(listRunCalls.length, callsBeforeOther);
    assert.equal(getRunCount(), 40);

    // 2. この予約（scheduleA）の queue 通知では最新定義と 40 件（2 ページ）を保って更新される（重複・欠落なし）
    const newLatestRun = makeRunFixture(scheduleA.id, -1, "running", 900);
    runsA = [newLatestRun, ...runsA];
    scheduleA = {
      ...scheduleA,
      updatedAt: "2026-12-09T12:05:00.000Z",
      latestRun: newLatestRun,
    };
    await act(async () => {
      changeListener?.({ scheduleId: scheduleA.id, reason: "queue" });
    });
    assert.equal(getRunCount(), 40);
    assert.equal(modeChanges.at(-1)?.latestRun?.status, "running");
    const refreshedTurns = getRunTurnLabels();
    assert.equal(new Set(refreshedTurns).size, 40);
    assert.equal(refreshedTurns[0], "Turn 899");
    assert.equal(refreshedTurns[1], "Turn 100");
    assert.equal(refreshedTurns[39], "Turn 138");

    // 3. 3ページ目（offset: 40）の Load More が遅延している間に同予約の通知が先に完了し、
    //    後から古い offset: 40 応答が返っても破棄されて混入・重複しない
    shouldHoldOffset = 40;
    await act(async () => {
      loadMoreBtn()!.click();
    });
    assert.ok(holdNextRunPage);
    await act(async () => {
      changeListener?.({ scheduleId: scheduleA.id, reason: "fire" });
    });
    assert.equal(getRunCount(), 40);
    await act(async () => {
      holdNextRunPage!.resolve({
        items: [makeRunFixture(scheduleA.id, 999, "failed", 7777)],
        total: runsA.length,
        nextOffset: null,
      });
    });
    assert.equal(getRunCount(), 40);
    assert.equal(
      dom.window.document.body.textContent?.includes("Turn 8776"),
      false,
    );

    // 4. scheduleA の遅い履歴取得中に scheduleB へ切り替えたとき、scheduleA の応答が混入しない
    shouldHoldOffset = 0;
    await act(async () => {
      changeListener?.({ scheduleId: scheduleA.id, reason: "queue" });
    });
    assert.ok(holdNextRunPage);
    await renderDetail(scheduleB);
    assert.equal(getRunCount(), 3);
    assert.ok(dom.window.document.body.textContent?.includes("Turn 500"));
    await act(async () => {
      holdNextRunPage!.resolve({
        items: [makeRunFixture(scheduleA.id, 888, "failed", 8888)],
        total: 1,
        nextOffset: null,
      });
    });
    assert.equal(getRunCount(), 3);
    assert.equal(
      dom.window.document.body.textContent?.includes("Turn 9776"),
      false,
    );
  } finally {
    await act(async () => {
      root?.unmount();
    });
    cleanup();
  }
});
