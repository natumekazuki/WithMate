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
import { SessionSchedulesControl } from "../../src/chat/composer/session-schedules-control.js";
import {
  compareSchedulesByNextRun,
  formatScheduleRunStatus,
  getActiveRetryAt,
  toScheduleListStateFilter,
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
