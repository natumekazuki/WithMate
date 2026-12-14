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
import type { SessionSummaryInvalidation } from "../../src-shared/session/session-state.js";
import type { SessionScheduleWindowApi } from "../../src-shared/session/session-schedule-window-contract.js";
import { HomeSchedulesPanel } from "../../src/home/HomeSchedulesPanel.js";
import { ScheduleDetailDialog } from "../../src/schedules/ScheduleDetailDialog.js";
import {
  useHomeSchedules,
  type HomeSchedulesApi,
} from "../../src/schedules/use-home-schedules.js";
import { SessionSchedulesControl } from "../../src/chat/composer/session-schedules-control.js";
import {
  formatScheduleDefinitionState,
  formatScheduleRunStatus,
  getActiveRetryAt,
  resolveEffectiveNextAt,
  schedulePromptSummary,
  toScheduleListStateFilter,
  type ScheduleStatusFilter,
} from "../../src/schedules/schedule-projection.js";
import {
  formatLocalDateTime,
  formatLocalTimeZoneForDate,
  formatLocalUtcOffset,
  getLocalDateTimeInputStep,
  getLocalTimeZoneName,
  isSameLocalDateTimeInputValue,
  normalizeLocalDateTimeInputValue,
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
  assert.match(
    formatLocalDateTime(iso),
    /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:00$/,
  );
  assert.equal(getLocalDateTimeInputStep(localInput), undefined);

  const isoWithSeconds = "2026-12-10T09:30:45.000Z";
  const localWithSeconds = toLocalDateTimeInputValue(isoWithSeconds);
  assert.ok(localWithSeconds.endsWith(":45"));
  assert.equal(parseLocalDateTimeInputValue(localWithSeconds), isoWithSeconds);
  assert.match(
    formatLocalDateTime(isoWithSeconds),
    /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:45$/,
  );
  assert.equal(getLocalDateTimeInputStep(localWithSeconds), "1");

  const isoWithMillis = "2026-12-10T09:30:37.125Z";
  const localWithMillis = toLocalDateTimeInputValue(isoWithMillis);
  assert.ok(localWithMillis.endsWith(":37.125"));
  assert.equal(parseLocalDateTimeInputValue(localWithMillis), isoWithMillis);
  assert.match(
    formatLocalDateTime(isoWithMillis),
    /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:37$/,
  );
  assert.equal(getLocalDateTimeInputStep(localWithMillis), "0.001");
  assert.equal(
    normalizeLocalDateTimeInputValue("2030-11-03T01:30:00.12"),
    "2030-11-03T01:30:00.120",
  );
  assert.equal(
    isSameLocalDateTimeInputValue(
      "2030-11-03T01:30:00.12",
      "2030-11-03T01:30:00.120",
    ),
    true,
  );
  assert.equal(
    isSameLocalDateTimeInputValue("2030-11-03T01:30", "2030-11-03T01:30:00"),
    true,
  );
  assert.equal(
    isSameLocalDateTimeInputValue("2030-11-03T01:30:45", "2030-11-03T01:30:00"),
    false,
  );
  assert.equal(normalizeLocalDateTimeInputValue("2030-02-30T01:30"), null);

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

/** 取消済み予約では再試行待ちを次回予定として残さず、定義状態と最新試行状態を混同しないことを確かめる。 */
test("schedule-projection distinguishes canceled schedules from pending retries and separates definition state from run status", () => {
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
    startsAt: null,
    endsAt: null,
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
  assert.equal(resolveEffectiveNextAt(canceledWithRetry), null);
  assert.equal(
    formatScheduleRunStatus(retryingRun, { allowRetrying: false }).label,
    "Failed",
  );
  assert.equal(toScheduleListStateFilter("all"), undefined);
  assert.equal(toScheduleListStateFilter("active"), "active");
  assert.equal(toScheduleListStateFilter("paused"), "paused");
  assert.equal(toScheduleListStateFilter("canceled"), "canceled");

  // 単発予約の最新試行が canceled / completed でも、active 定義自体は "Completed" で上書きしない。
  const activeOnceCanceledTurn: SessionSchedule = {
    ...canceledWithRetry,
    id: randomUUID(),
    state: "active",
    nextAt: null,
    latestRun: {
      ...retryingRun,
      status: "canceled",
      receiptState: "canceled",
      retryAt: null,
    },
  };
  assert.deepEqual(formatScheduleDefinitionState(activeOnceCanceledTurn), {
    label: "No Upcoming Run",
    tone: "muted",
  });
  const activeOnceCompletedTurn: SessionSchedule = {
    ...activeOnceCanceledTurn,
    latestRun: {
      ...retryingRun,
      status: "completed",
      receiptState: "completed",
      retryAt: null,
    },
  };
  assert.deepEqual(formatScheduleDefinitionState(activeOnceCompletedTurn), {
    label: "No Upcoming Run",
    tone: "muted",
  });
  // 別 Turn の後ろで受付待ち・実行中の単発予約も、定義側は今後の予定の有無だけを示し Running と表示しない。
  for (const status of ["queued", "running"] as const) {
    assert.deepEqual(
      formatScheduleDefinitionState({
        ...activeOnceCanceledTurn,
        latestRun: {
          ...retryingRun,
          status,
          receiptState: status,
          turnId: status === "queued" ? null : "12",
          reason: null,
          retryAt: null,
        },
      }),
      { label: "No Upcoming Run", tone: "muted" },
    );
  }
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
    startsAt: null,
    endsAt: null,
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
          ok: true,
          data: {
            items: [schedule],
            total: 1,
            nextOffset: null,
          },
        } as never;
      }
      if (operation === "get") {
        return { ok: true, data: schedule } as never;
      }
      if (operation === "list_runs") {
        return {
          ok: true,
          data: {
            items: [run],
            total: 1,
            nextOffset: null,
          },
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

    // Session 選択欄の All Sessions で絞り込みを解除できる。
    const filter = body.querySelector<HTMLButtonElement>(
      'button[aria-label="Filter By Session"]',
    );
    assert.ok(filter);
    await act(async () => filter.click());
    const allSessionsBtn = Array.from(
      body.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).find((btn) => btn.textContent?.includes("All Sessions"));
    assert.ok(allSessionsBtn);
    await act(async () => {
      allSessionsBtn.click();
    });
    assert.equal(clearedFilter, true);

    // プロンプト行をクリックして詳細モーダルを開き、Run History から Turn 77 ボタンを押す
    const promptBtn = body.querySelector<HTMLButtonElement>(
      ".home-schedule-prompt-button",
    );
    assert.ok(promptBtn);
    await act(async () => {
      promptBtn.click();
    });
    const dialog = body.querySelector('[role="dialog"]');
    assert.ok(dialog);
    assert.ok(dialog.textContent?.includes("Long Running Release Session"));
    assert.ok(dialog.textContent?.includes("Turn 77"));

    const viewTurnBtn = Array.from(dialog.querySelectorAll("button")).find(
      (btn) => btn.getAttribute("aria-label") === "View Turn 77",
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
    startsAt: null,
    endsAt: null,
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
        return { ok: true, data: currentSchedule };
      }
      if (operation === "list_runs") {
        return {
          ok: true,
          data: { items: [], total: 0, nextOffset: null },
        };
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
    startsAt: null,
    endsAt: null,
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
          ok: true as const,
          data: {
            items: slice,
            total: source.length,
            nextOffset:
              offset + slice.length < source.length
                ? offset + slice.length
                : null,
          },
        };
        if (holdLoadMoreOffset !== null && offset === holdLoadMoreOffset) {
          holdLoadMoreOffset = null;
          heldLoadMore = createDeferred();
          return heldLoadMore.promise.then((data) => ({
            ok: true as const,
            data,
          }));
        }
        if (holdActiveRequest && req.state !== "paused" && offset === 0) {
          holdActiveRequest = false;
          heldActivePage = createDeferred();
          return heldActivePage.promise.then((data) => ({
            ok: true as const,
            data,
          }));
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
    const updatedInput = latestHook!.schedules?.[0]?.input;
    assert.ok(updatedInput && "userMessage" in updatedInput);
    assert.equal(updatedInput.userMessage, "active-0-updated");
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
      latestHook!.schedules?.some(
        (s) =>
          "userMessage" in s.input && s.input.userMessage === "stale-extra",
      ),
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
        return {
          ok: true,
          data: req.id === scheduleB.id ? scheduleB : scheduleA,
        };
      }
      if (operation === "list_runs") {
        const req = request as { id: string; offset?: number; limit?: number };
        const offset = req.offset ?? 0;
        const limit = req.limit ?? 20;
        listRunCalls.push({ id: req.id, offset, limit });
        if (shouldHoldOffset !== null && offset === shouldHoldOffset) {
          shouldHoldOffset = null;
          holdNextRunPage = createDeferred();
          return holdNextRunPage.promise.then((data) => ({
            ok: true as const,
            data,
          }));
        }
        const source = req.id === scheduleB.id ? runsB : runsA;
        const slice = source.slice(offset, offset + limit);
        return {
          ok: true,
          data: {
            items: slice,
            total: source.length,
            nextOffset:
              offset + slice.length < source.length
                ? offset + slice.length
                : null,
          },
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
        (btn) => btn.getAttribute("aria-label") === "Load More Run History",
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

/** Active 絞り込み中に Pause した詳細が、遅れた旧一覧や対象が消えた新一覧で巻き戻らず Resume を維持することを確かめる。 */
test("HomeSchedulesPanel keeps paused detail state when stale Active list arrives after Pause", async () => {
  const { dom, cleanup } = setupDom();
  const mainTarget: SessionTarget = {
    kind: "main",
    sessionId: "main-pause",
    incarnationId: "inc-pause",
  };
  const activeCron: SessionSchedule = {
    ...makeScheduleFixture(1, mainTarget, "active", "pause-target"),
    trigger: { kind: "cron", expression: "* * * * *" },
    nextAt: "2027-01-01T16:01:00.000Z",
    latestRun: {
      scheduleId: "00000000-0000-4000-8000-000000000002",
      occurrenceAt: "2027-01-01T16:00:00.000Z",
      attempt: 1,
      firedAt: "2027-01-01T16:00:00.000Z",
      receiptId: "rcpt-retry-1",
      receiptState: "failed",
      turnId: "9",
      status: "failed",
      reason: "Provider error",
      retryAt: "2027-01-01T16:05:00.000Z",
    },
  };
  // 項目4: 毎分Cronで16:00失敗→16:05再試行のとき、16:01ではなく16:05が有効な次回予定になる
  assert.equal(resolveEffectiveNextAt(activeCron), "2027-01-01T16:05:00.000Z");

  const pausedCron: SessionSchedule = {
    ...activeCron,
    state: "paused",
    revision: 2,
    nextAt: null,
    updatedAt: "2027-01-01T16:00:10.000Z",
    latestRun: { ...activeCron.latestRun!, retryAt: null },
  };
  let stored = activeCron;
  let heldStaleList: ReturnType<
    typeof createDeferred<{
      items: SessionSchedule[];
      total: number;
      nextOffset: number | null;
    }>
  > | null = null;
  let heldPauseRuns: ReturnType<
    typeof createDeferred<{
      items: SessionScheduleRun[];
      total: number;
      nextOffset: number | null;
    }>
  > | null = null;
  let holdNextActiveList = false;
  let holdNextRuns = false;
  const changeListeners = new Set<
    Parameters<SessionScheduleWindowApi["subscribeSessionSchedulesChanged"]>[0]
  >();

  const api: SessionScheduleWindowApi = {
    /** Pause 後の遅い旧 Active 一覧と、通知先行で始まった遅い履歴応答を再現する。 */
    executeSessionSchedule: (async (
      operation: SessionScheduleOperation,
      request: unknown,
    ) => {
      if (operation === "list") {
        const req = (request ?? {}) as { state?: SessionSchedule["state"] };
        if (holdNextActiveList && req.state === "active") {
          holdNextActiveList = false;
          heldStaleList = createDeferred();
          return heldStaleList.promise.then((data) => ({
            ok: true as const,
            data,
          }));
        }
        const visible =
          !req.state || stored.state === req.state ? [stored] : [];
        return {
          ok: true,
          data: { items: visible, total: visible.length, nextOffset: null },
        };
      }
      if (operation === "get") {
        return { ok: true, data: stored };
      }
      if (operation === "list_runs") {
        if (holdNextRuns) {
          holdNextRuns = false;
          heldPauseRuns = createDeferred();
          return heldPauseRuns.promise.then((data) => ({
            ok: true as const,
            data,
          }));
        }
        return { ok: true, data: { items: [], total: 0, nextOffset: null } };
      }
      if (operation === "pause") {
        stored = pausedCron;
        holdNextRuns = true;
        for (const listener of changeListeners) {
          listener({
            scheduleId: activeCron.id,
            target: mainTarget,
            reason: "definition",
          });
        }
        return { ok: true, data: pausedCron };
      }
      throw new Error(`Unexpected op: ${operation}`);
    }) as SessionScheduleWindowApi["executeSessionSchedule"],
    /** 空の候補一覧を返す。 */
    listSessionScheduleTargets: async () => [],
    /** 対象の表示情報を返す。 */
    resolveSessionScheduleTargets: async (targets) =>
      targets.map((target) => ({
        target,
        title: "Cron Session",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        exists: true,
        currentIncarnation: true,
      })),
    /** 変更通知の購読リスナーを登録する。 */
    subscribeSessionSchedulesChanged: (listener) => {
      changeListeners.add(listener);
      return () => {
        changeListeners.delete(listener);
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
    // 一覧ヘッダーへ冗長な固定TZ行は置かず、単一日時の入力ラベル用の日付別TZオフセット計算は維持する
    assert.equal(
      dom.window.document.querySelector(".home-schedules-timezone"),
      null,
    );
    assert.ok(
      formatLocalTimeZoneForDate("2027-07-15T16:00:00.000Z").includes("UTC"),
    );

    // Status を Active へ絞り込み、詳細を開く
    const statusSelect = dom.window.document.querySelector<HTMLSelectElement>(
      'select[aria-label="Filter By Status"]',
    );
    assert.ok(statusSelect);
    await act(async () => {
      statusSelect.value = "active";
      statusSelect.dispatchEvent(
        new dom.window.Event("change", { bubbles: true }),
      );
    });
    const promptBtn = dom.window.document.querySelector<HTMLButtonElement>(
      ".home-schedule-prompt-button",
    );
    assert.ok(promptBtn);
    await act(async () => {
      promptBtn.click();
    });

    // Pause 成功後の再取得に遅い旧 Active 一覧が返っても詳細は Paused + Resume を維持する
    holdNextActiveList = true;
    const pauseBtn = Array.from(
      dom.window.document.querySelectorAll<HTMLButtonElement>(
        '[role="dialog"] button',
      ),
    ).find((btn) => btn.getAttribute("aria-label") === "Pause Schedule");
    assert.ok(pauseBtn);
    await act(async () => {
      pauseBtn.click();
    });
    assert.ok(heldStaleList);
    assert.ok(heldPauseRuns);
    assert.ok(
      Array.from(
        dom.window.document.querySelectorAll('[role="dialog"] button'),
      ).some((btn) => btn.getAttribute("aria-label") === "Resume Schedule"),
    );

    // Pause 通知で先に走った遅い履歴応答が後から返っても読込中へ固まらず履歴を描画する
    await act(async () => {
      heldPauseRuns!.resolve({
        items: [pausedCron.latestRun!],
        total: 1,
        nextOffset: null,
      });
    });
    assert.equal(
      dom.window.document.body.textContent?.includes("Loading Run History"),
      false,
    );
    assert.equal(
      dom.window.document.querySelectorAll(".schedule-run-item").length,
      1,
    );

    await act(async () => {
      heldStaleList!.resolve({
        items: [activeCron],
        total: 1,
        nextOffset: null,
      });
    });
    assert.ok(
      Array.from(
        dom.window.document.querySelectorAll('[role="dialog"] button'),
      ).some((btn) => btn.getAttribute("aria-label") === "Resume Schedule"),
    );
  } finally {
    await act(async () => {
      root?.unmount();
    });
    cleanup();
  }
});

/** 結果不明時に同じ ID で照合し、下書き編集で作成 ID を変えず二重作成を防ぎ、競合別編集を自分の成功としないことを確かめる。 */
test("ScheduleDetailDialog reconciles unconfirmed writes by ID without duplicating creation or accepting concurrent edits", async () => {
  const { dom, cleanup } = setupDom();
  const mainTarget: SessionTarget = {
    kind: "main",
    sessionId: "main-unconfirmed",
    incarnationId: "inc-unconfirmed",
  };
  const createdCalls: Array<{ id: string; userMessage: string }> = [];
  let getBehavior:
    | "unknown"
    | "rejected_not_missing"
    | "saved_created"
    | "conflict_edit"
    | "conflict_model_edit"
    | "matched_edit"
    | "auto_paused" = "unknown";
  let lastCreatedSchedule: SessionSchedule | null = null;
  const editSchedule: SessionSchedule = {
    ...makeScheduleFixture(10, mainTarget, "active", "before-edit"),
    input: {
      userMessage: "before-edit-10",
      executionOptions: { model: "model-a" },
    },
  };
  const pauseCronSchedule: SessionSchedule = {
    ...makeScheduleFixture(11, mainTarget, "active", "pause-cron"),
    trigger: { kind: "cron", expression: "0 9 * * *" },
  };
  const mutated: SessionSchedule[] = [];

  const api: SessionScheduleWindowApi = {
    /** 書込結果不明とその後の get 照合をシナリオ別に返す。 */
    executeSessionSchedule: (async (
      operation: SessionScheduleOperation,
      request: unknown,
    ) => {
      if (operation === "create") {
        const req = request as {
          id: string;
          target: SessionTarget;
          trigger: SessionSchedule["trigger"];
          startsAt?: string | null;
          endsAt?: string | null;
          input: SessionSchedule["input"];
        };
        assert.ok("userMessage" in req.input);
        createdCalls.push({ id: req.id, userMessage: req.input.userMessage });
        lastCreatedSchedule = {
          id: req.id,
          target: req.target,
          trigger: req.trigger,
          startsAt: req.startsAt ?? null,
          endsAt: req.endsAt ?? null,
          input: req.input,
          registrar: { kind: "user" },
          state: "active",
          revision: 1,
          nextAt: req.trigger.kind === "once" ? req.trigger.at : null,
          pauseReason: null,
          createdAt: "2026-12-09T00:00:00.000Z",
          updatedAt: "2026-12-09T00:00:00.000Z",
          latestRun: null,
        };
        return {
          ok: false,
          effect: "unknown",
          message: "Lost response after commit.",
        };
      }
      if (operation === "update") {
        return {
          ok: false,
          effect: "unknown",
          message: "Lost response after update commit.",
        };
      }
      if (operation === "pause") {
        return {
          ok: false,
          effect: "unknown",
          message: "Lost response after pause commit.",
        };
      }
      if (operation === "get") {
        if (getBehavior === "unknown") {
          return {
            ok: false,
            effect: "unknown",
            message: "Storage temporarily unavailable.",
          };
        }
        if (getBehavior === "rejected_not_missing") {
          return {
            ok: false,
            effect: "none",
            code: "SESSION_SCHEDULE_REJECTED",
            message: "Rejected.",
          };
        }
        if (getBehavior === "saved_created" && lastCreatedSchedule) {
          return { ok: true, data: lastCreatedSchedule };
        }
        if (getBehavior === "conflict_edit") {
          return {
            ok: true,
            data: {
              ...editSchedule,
              revision: editSchedule.revision + 1,
              input: {
                userMessage: "Concurrent edit by another actor",
                executionOptions: { model: "model-a" },
              },
            },
          };
        }
        if (getBehavior === "conflict_model_edit") {
          return {
            ok: true,
            data: {
              ...editSchedule,
              revision: editSchedule.revision + 1,
              input: {
                userMessage: "My edited prompt",
                executionOptions: { model: "model-b" },
              },
            },
          };
        }
        if (getBehavior === "matched_edit") {
          return {
            ok: true,
            data: {
              ...editSchedule,
              revision: editSchedule.revision + 1,
              input: {
                userMessage: "My edited prompt",
                executionOptions: { model: "model-a" },
              },
            },
          };
        }
        if (getBehavior === "auto_paused") {
          return {
            ok: true,
            data: {
              ...pauseCronSchedule,
              state: "paused",
              revision: pauseCronSchedule.revision + 1,
              nextAt: null,
              pauseReason: "Invalid input.",
            },
          };
        }
      }
      if (operation === "list_runs") {
        return { ok: true, data: { items: [], total: 0, nextOffset: null } };
      }
      throw new Error(`Unexpected op: ${operation}`);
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

  /** テキストエリアへ値を入力して input イベントを発火する。 */
  const setPromptValue = async (value: string) => {
    const el = dom.window.document.querySelector<HTMLTextAreaElement>(
      "#schedule-form-prompt",
    );
    assert.ok(el);
    const setter = Object.getOwnPropertyDescriptor(
      dom.window.HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    assert.ok(setter);
    await act(async () => {
      setter.call(el, value);
      el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  };
  /** フォームを送信する。 */
  const submitForm = async () => {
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

  let root: Root | undefined;
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(dom.window.document.getElementById("root")!);

    // 1. 新規作成が結果不明 & 照合不能 -> 下書き編集後に再押下しても別 ID で二重作成せず同 ID 照合で確定する
    await act(async () => {
      root!.render(
        <ScheduleDetailDialog
          api={api}
          mode={{ kind: "new", initialTarget: mainTarget }}
          targetOptions={[]}
          targetDisplayMap={new Map()}
          targetsPending={false}
          targetsError=""
          onRetryTargets={() => {}}
          onChangeMode={() => {}}
          onMutated={(saved) => mutated.push(saved)}
          onOpenRunConversation={async () => {}}
          onClose={() => {}}
        />,
      );
    });
    await setPromptValue("First attempt prompt");
    await submitForm();
    assert.equal(createdCalls.length, 1);
    assert.ok(
      dom.window.document.body.textContent?.includes("Result Unconfirmed"),
    );

    // 照合 get が NOT_FOUND 以外の確定拒否（REJECTED）でも未保存扱いにせず再作成しない
    getBehavior = "rejected_not_missing";
    await submitForm();
    assert.equal(createdCalls.length, 1);
    assert.equal(mutated.length, 0);
    assert.ok(
      dom.window.document.body.textContent?.includes("Result Unconfirmed"),
    );

    // 結果不明のまま下書きを変えても ID を差し替えず、同 ID 照合で既存コミットを確定する（2回目の create は呼ばれない）
    await setPromptValue("Edited draft while unconfirmed");
    getBehavior = "saved_created";
    await submitForm();
    assert.equal(createdCalls.length, 1);
    assert.equal(mutated.length, 1);
    assert.equal(mutated[0]?.id, createdCalls[0]?.id);
    assert.deepEqual(mutated[0]?.input, {
      userMessage: "First attempt prompt",
    });

    // 2. 編集の結果不明時に競合した別編集（本文違い・executionOptions の model 違い）を自分の成功としない
    mutated.length = 0;
    getBehavior = "conflict_edit";
    await act(async () => {
      root!.render(
        <ScheduleDetailDialog
          api={api}
          mode={{ kind: "edit", schedule: editSchedule }}
          targetOptions={[]}
          targetDisplayMap={new Map()}
          targetsPending={false}
          targetsError=""
          onRetryTargets={() => {}}
          onChangeMode={() => {}}
          onMutated={(saved) => mutated.push(saved)}
          onOpenRunConversation={async () => {}}
          onClose={() => {}}
        />,
      );
    });
    await setPromptValue("My edited prompt");
    await submitForm();
    assert.equal(mutated.length, 0);
    assert.ok(
      dom.window.document.body.textContent?.includes("Result Unconfirmed"),
    );
    assert.equal(
      dom.window.document.querySelector<HTMLTextAreaElement>(
        "#schedule-form-prompt",
      )?.value,
      "My edited prompt",
    );

    getBehavior = "conflict_model_edit";
    await submitForm();
    assert.equal(mutated.length, 0);
    assert.ok(
      dom.window.document.body.textContent?.includes("Result Unconfirmed"),
    );

    // 3. 自分の編集と定義全体が一致する保存結果が照合できたときだけ成功確定する
    getBehavior = "matched_edit";
    await submitForm();
    assert.equal(mutated.length, 1);
    const editedInput = mutated[0]?.input;
    assert.ok(editedInput && "userMessage" in editedInput);
    assert.equal(editedInput.userMessage, "My edited prompt");
    assert.equal(editedInput.executionOptions?.model, "model-a");

    // 4. 手動 Pause の結果不明時に、自動停止（pauseReason 非 null）を自分の手動停止成功としない
    mutated.length = 0;
    getBehavior = "auto_paused";
    await act(async () => {
      root!.render(
        <ScheduleDetailDialog
          api={api}
          mode={{ kind: "detail", schedule: pauseCronSchedule }}
          targetOptions={[]}
          targetDisplayMap={new Map()}
          targetsPending={false}
          targetsError=""
          onRetryTargets={() => {}}
          onChangeMode={() => {}}
          onMutated={(saved) => mutated.push(saved)}
          onOpenRunConversation={async () => {}}
          onClose={() => {}}
        />,
      );
    });
    const pauseBtn = Array.from(
      dom.window.document.querySelectorAll<HTMLButtonElement>(
        '[role="dialog"] button',
      ),
    ).find((btn) => btn.getAttribute("aria-label") === "Pause Schedule");
    assert.ok(pauseBtn);
    await act(async () => {
      pauseBtn.click();
    });
    assert.equal(mutated.length, 0);
    assert.ok(
      dom.window.document.body.textContent?.includes("Result Unconfirmed"),
    );
  } finally {
    await act(async () => {
      root?.unmount();
    });
    cleanup();
  }
});

/** 検索語があるときは 51 件目の一致（Session 名を含む）も 1 件として表示し、無検索時は先頭 1 ページしか読まないことを確かめる。 */
test("useHomeSchedules searches beyond the first page by session name while keeping unfiltered reads paginated", async () => {
  const { dom, cleanup } = setupDom();
  const targets = Array.from({ length: 55 }, (_, i): SessionTarget => ({
    kind: "main",
    sessionId: `sess-${i}`,
    incarnationId: `inc-${i}`,
  }));
  const allSchedules = targets.map((target, i) =>
    makeScheduleFixture(i, target, "active", "routine"),
  );
  const listOffsets: number[] = [];
  let failResolveTargets = false;

  const api: SessionScheduleWindowApi = {
    /** ページ単位で 55 件を返す。 */
    executeSessionSchedule: (async (
      operation: SessionScheduleOperation,
      request: unknown,
    ) => {
      if (operation === "list") {
        const req = (request ?? {}) as { offset?: number; limit?: number };
        const offset = req.offset ?? 0;
        const limit = req.limit ?? 50;
        listOffsets.push(offset);
        const items = allSchedules.slice(offset, offset + limit);
        return {
          ok: true,
          data: {
            items,
            total: allSchedules.length,
            nextOffset:
              offset + items.length < allSchedules.length
                ? offset + items.length
                : null,
          },
        };
      }
      throw new Error(`Unexpected op: ${operation}`);
    }) as SessionScheduleWindowApi["executeSessionSchedule"],
    /** 空の候補一覧を返す。 */
    listSessionScheduleTargets: async () => [],
    /** 51 件目（index 50）の Session 名だけを検索語に一致させ、障害時は例外を投げる。 */
    resolveSessionScheduleTargets: async (reqTargets) => {
      if (failResolveTargets) {
        throw new Error("Target resolution failed.");
      }
      return reqTargets.map((target) => ({
        target,
        title:
          target.sessionId === "sess-50"
            ? "NeedleSession Release Check"
            : `Regular Session ${target.sessionId}`,
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        exists: true,
        currentIncarnation: true,
      }));
    },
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

  let latestHook: ReturnType<typeof useHomeSchedules> | null = null;
  /** 検索語付きの useHomeSchedules を描画するテストハーネス。 */
  function SearchHarness({ searchText }: { searchText: string }) {
    latestHook = useHomeSchedules(api, null, "all", true, searchText);
    return null;
  }

  let root: Root | undefined;
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(dom.window.document.getElementById("root")!);

    // 無検索時: 先頭 1 ページ（offset 0, 50件）だけ取得し全件走査しない
    await act(async () => {
      root!.render(<SearchHarness searchText="" />);
    });
    assert.deepEqual(listOffsets, [0]);
    assert.equal(latestHook!.schedules?.length, 50);
    assert.equal(latestHook!.total, 55);

    // 検索時: 51 件目の Session 名だけが一致しても 1 件と表示する
    await act(async () => {
      root!.render(<SearchHarness searchText="NeedleSession" />);
    });
    assert.equal(latestHook!.total, 1);
    assert.equal(latestHook!.schedules?.length, 1);
    assert.equal(latestHook!.schedules?.[0]?.target.sessionId, "sess-50");

    // 検索中に Session 名解決が失敗したときは 0 件成功へ落とさずエラーを返す
    failResolveTargets = true;
    await act(async () => {
      root!.render(<SearchHarness searchText="NeedleSessionRetry" />);
    });
    assert.equal(latestHook!.pending, false);
    assert.ok(latestHook!.error.includes("Target resolution failed."));
  } finally {
    await act(async () => {
      root?.unmount();
    });
    cleanup();
  }
});

/** 長文・複数段落の Agent プロンプトを一覧要約で安全に畳みつつ上限内に収めることを確かめる。 */
test("schedulePromptSummary collapses multi-line prompts and caps long agent prompts", () => {
  const multiLine =
    "咲季、\nUbuntuの推論機構はNeonに一本化して。\n\n【確定要件】実機のVRAMとRAM計測を残すこと。";
  assert.equal(
    schedulePromptSummary(multiLine),
    "咲季、 Ubuntuの推論機構はNeonに一本化して。 【確定要件】実機のVRAMとRAM計測を残すこと。",
  );

  const longSingleLine = "検証手順を確認する。".repeat(300);
  const capped = schedulePromptSummary(longSingleLine);
  assert.equal(capped.length, 200);
  assert.ok(capped.endsWith("…"));
});

/** ScheduleSessionPicker で Tab/フォーカス移動後の Enter がフォーカス中の候補を確定し、IME 変換中の Enter を誤確定しないことを一覧・新規作成双方で確かめる。 */
test("ScheduleSessionPicker selects the focused option on Enter and ignores Enter during IME composition", async () => {
  const { dom, cleanup } = setupDom();
  const alphaTarget: SessionTarget = {
    kind: "main",
    sessionId: "main-alpha",
    incarnationId: "inc-alpha",
  };
  const betaTarget: SessionTarget = {
    kind: "main",
    sessionId: "main-beta",
    incarnationId: "inc-beta",
  };
  let selectedFilter: SessionTarget | null = alphaTarget;
  const createdRequests: Array<{ target: SessionTarget }> = [];
  const api: SessionScheduleWindowApi = {
    /** 一覧と新規作成の応答を返す。 */
    executeSessionSchedule: (async (
      operation: SessionScheduleOperation,
      request: unknown,
    ) => {
      if (operation === "list") {
        return { ok: true, data: { items: [], total: 0, nextOffset: null } };
      }
      if (operation === "create") {
        const req = request as {
          id: string;
          target: SessionTarget;
          trigger: SessionSchedule["trigger"];
          startsAt?: string | null;
          endsAt?: string | null;
          input: SessionSchedule["input"];
        };
        createdRequests.push({ target: req.target });
        return {
          ok: true,
          data: {
            id: req.id,
            target: req.target,
            trigger: req.trigger,
            input: req.input,
            registrar: { kind: "user" as const },
            state: "active" as const,
            pauseReason: null,
            revision: 1,
            nextAt: req.trigger.kind === "once" ? req.trigger.at : null,
            createdAt: "2026-12-09T00:00:00.000Z",
            updatedAt: "2026-12-09T00:00:00.000Z",
            latestRun: null,
          },
        };
      }
      if (operation === "get" || operation === "list_runs") {
        return {
          ok: true,
          data: { items: [], total: 0, nextOffset: null },
        };
      }
      throw new Error(`Unexpected op: ${operation}`);
    }) as SessionScheduleWindowApi["executeSessionSchedule"],
    /** Alpha と Beta の 2 候補を返す。 */
    listSessionScheduleTargets: async () => [
      {
        target: alphaTarget,
        title: "Alpha Session",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        isOpen: true,
        updatedAt: "2026-12-09T12:00:00.000Z",
      },
      {
        target: betaTarget,
        title: "Beta Session",
        parentTitle: null,
        characterName: "Rin",
        characterIconPath: "",
        isOpen: true,
        updatedAt: "2026-12-09T11:00:00.000Z",
      },
    ],
    /** 対象の表示情報を返す。 */
    resolveSessionScheduleTargets: async (targets) =>
      targets.map((target) => ({
        target,
        title:
          target.sessionId === "main-beta" ? "Beta Session" : "Alpha Session",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        exists: true,
        currentIncarnation: true,
      })),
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

  let root: Root | undefined;
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(dom.window.document.getElementById("root")!);
    /** パネルを再描画する。 */
    const renderPanel = async () => {
      await act(async () => {
        root!.render(
          <HomeSchedulesPanel
            api={api}
            searchText=""
            selectedTarget={selectedFilter}
            onChangeSelectedTarget={(next) => {
              selectedFilter = next;
            }}
          />,
        );
      });
    };
    await renderPanel();

    // 1. 一覧フィルターのピッカー: IME 変換中の Enter は閉じず、Beta にフォーカスして Enter すると Beta を選ぶ
    const filterTrigger = dom.window.document.querySelector<HTMLButtonElement>(
      'button[aria-label="Filter By Session"]',
    );
    assert.ok(filterTrigger);
    await act(async () => {
      filterTrigger.click();
    });
    const searchInput = dom.window.document.querySelector<HTMLInputElement>(
      ".schedule-session-picker-search input",
    );
    assert.ok(searchInput);
    await act(async () => {
      searchInput.dispatchEvent(
        new dom.window.Event("compositionstart", { bubbles: true }),
      );
      searchInput.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    // 変換中はポップオーバーが開いたままで選択も変わらない
    assert.ok(
      dom.window.document.querySelector(".schedule-session-picker-popover"),
    );
    assert.equal(selectedFilter?.sessionId, "main-alpha");
    await act(async () => {
      searchInput.dispatchEvent(
        new dom.window.Event("compositionend", { bubbles: true }),
      );
    });

    const betaFilterBtn = Array.from(
      dom.window.document.querySelectorAll<HTMLButtonElement>(
        ".schedule-session-picker-option",
      ),
    ).find((btn) => btn.textContent?.includes("Beta Session"));
    assert.ok(betaFilterBtn);
    await act(async () => {
      betaFilterBtn.focus();
      const enterEvent = new dom.window.KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      });
      betaFilterBtn.dispatchEvent(enterEvent);
      // ブラウザ標準のボタン Enter 動作（defaultPrevented されないときに click が発火）を検証
      assert.equal(enterEvent.defaultPrevented, false);
      betaFilterBtn.click();
    });
    assert.equal(selectedFilter?.sessionId, "main-beta");

    // 2. 新規作成ダイアログ内のピッカーでも同じ選択規則（Beta フォーカス→Enter で Beta を選択）
    selectedFilter = alphaTarget;
    await renderPanel();
    const newBtn = dom.window.document.querySelector<HTMLButtonElement>(
      'button[aria-label="New Schedule"]',
    );
    assert.ok(newBtn);
    await act(async () => {
      newBtn.click();
    });
    const dialogPickerTrigger =
      dom.window.document.querySelector<HTMLButtonElement>(
        'button[aria-label="Schedule Session"]',
      );
    assert.ok(dialogPickerTrigger);
    await act(async () => {
      dialogPickerTrigger.click();
    });
    const betaDialogBtn = Array.from(
      dom.window.document.querySelectorAll<HTMLButtonElement>(
        ".schedule-session-picker-option",
      ),
    ).find((btn) => btn.textContent?.includes("Beta Session"));
    assert.ok(betaDialogBtn);
    await act(async () => {
      betaDialogBtn.focus();
      const enterEvent = new dom.window.KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      });
      betaDialogBtn.dispatchEvent(enterEvent);
      assert.equal(enterEvent.defaultPrevented, false);
      betaDialogBtn.click();
    });
    assert.ok(dialogPickerTrigger.textContent?.includes("Beta Session"));
  } finally {
    await act(async () => {
      root?.unmount();
    });
    cleanup();
  }
});

/** 外部 Session 遷移で詳細モーダルが閉じて編集中の下書きは保たれること、Session 名リンクの世代付き遷移、ツールバーの TZ 表示、候補の再取得を確かめる。 */
test("HomeSchedulesPanel handles external navigation dialog lifecycle, exact target open, timezone label, and target invalidation", async () => {
  const { dom, cleanup } = setupDom();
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
  const schedA = makeScheduleFixture(0, targetA, "active", "prompt-a");
  let listTargetsCalls = 0;
  let openTargetErrorNext = false;
  const openRequests: Array<{ target: SessionTarget; turnId?: string | null }> =
    [];
  let invalidationListener:
    | Parameters<
        NonNullable<HomeSchedulesApi["subscribeSessionInvalidation"]>
      >[0]
    | null = null;
  let openWindowIdsListener:
    | Parameters<
        NonNullable<HomeSchedulesApi["subscribeOpenSessionWindowIds"]>
      >[0]
    | null = null;

  const api: HomeSchedulesApi = {
    /** list / get / list_runs を返す。 */
    executeSessionSchedule: (async (operation: SessionScheduleOperation) => {
      if (operation === "list") {
        return {
          ok: true,
          data: { items: [schedA], total: 1, nextOffset: null },
        };
      }
      if (operation === "get") {
        return { ok: true, data: schedA };
      }
      if (operation === "list_runs") {
        return { ok: true, data: { items: [], total: 0, nextOffset: null } };
      }
      throw new Error(`Unexpected op: ${operation}`);
    }) as SessionScheduleWindowApi["executeSessionSchedule"],
    /** 候補取得回数を数えて返す。 */
    listSessionScheduleTargets: async () => {
      listTargetsCalls += 1;
      return [
        {
          target: targetA,
          title: "Session A",
          parentTitle: null,
          characterName: "Aoi",
          characterIconPath: "",
          isOpen: true,
          updatedAt: "2026-12-09T12:00:00.000Z",
        },
      ];
    },
    /** 表示メタデータを返す。 */
    resolveSessionScheduleTargets: async (targets: readonly SessionTarget[]) =>
      targets.map((target) => ({
        target,
        title: target.sessionId === "main-b" ? "Session B" : "Session A",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        exists: true,
        currentIncarnation: true,
      })),
    /** 未使用。 */
    subscribeSessionSchedulesChanged: () => () => {},
    /** 未使用。 */
    openHomeSchedules: async () => {},
    /** 未使用。 */
    subscribeOpenHomeSchedules: () => () => {},
    /** 世代付き Session 起動を記録し、障害時は例外を投げる。 */
    openScheduleRunConversation: async (request: {
      target: SessionTarget;
      turnId?: string | null;
    }) => {
      openRequests.push(request);
      if (openTargetErrorNext) {
        openTargetErrorNext = false;
        throw new Error("Target incarnation no longer matches.");
      }
    },
    /** 未使用。 */
    subscribeOpenScheduleRunConversation: () => () => {},
    /** Session 無効化通知リスナーを保持する。 */
    subscribeSessionInvalidation: (listener) => {
      invalidationListener = listener;
      return () => {
        if (invalidationListener === listener) invalidationListener = null;
      };
    },
    /** 開いているウィンドウ集合変更通知リスナーを保持する。 */
    subscribeOpenSessionWindowIds: (listener) => {
      openWindowIdsListener = listener;
      return () => {
        if (openWindowIdsListener === listener) openWindowIdsListener = null;
      };
    },
  };

  let root: Root | undefined;
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(dom.window.document.getElementById("root")!);
    /** パネルを指定の target / navigationToken で描画する。 */
    const renderPanel = async (
      selectedTarget: SessionTarget | null,
      navigationToken: number,
    ) => {
      await act(async () => {
        root!.render(
          <HomeSchedulesPanel
            api={api}
            searchText=""
            selectedTarget={selectedTarget}
            navigationToken={navigationToken}
            onChangeSelectedTarget={() => {}}
          />,
        );
      });
    };

    await renderPanel(targetA, 0);
    // ツールバーに実行環境の IANA TZ 名が表示される
    const tzEl = dom.window.document.querySelector(".home-schedules-tz");
    assert.equal(tzEl?.textContent, getLocalTimeZoneName());

    // Session 名リンクは incarnationId 付きで openScheduleRunConversation を呼び、失敗時はパネル内に alert を出す
    const sessionLink = dom.window.document.querySelector<HTMLButtonElement>(
      ".home-schedule-session-link",
    );
    assert.ok(sessionLink);
    await act(async () => {
      sessionLink.click();
    });
    assert.deepEqual(openRequests, [{ target: targetA, turnId: null }]);

    openTargetErrorNext = true;
    await act(async () => {
      sessionLink.click();
    });
    assert.ok(
      dom.window.document.body.textContent?.includes("Could not open Session."),
    );

    // Session 無効化・ウィンドウ開閉・ピッカー再オープンで候補が再取得される
    const callsAfterMount = listTargetsCalls;
    await act(async () => {
      invalidationListener?.({ scope: "all" });
    });
    assert.equal(listTargetsCalls, callsAfterMount + 1);
    await act(async () => {
      openWindowIdsListener?.([]);
    });
    assert.equal(listTargetsCalls, callsAfterMount + 2);
    const filterTrigger = dom.window.document.querySelector<HTMLButtonElement>(
      'button[aria-label="Filter By Session"]',
    );
    assert.ok(filterTrigger);
    await act(async () => {
      filterTrigger.click();
    });
    assert.equal(listTargetsCalls, callsAfterMount + 3);
    await act(async () => {
      filterTrigger.click();
    });

    // Session A の詳細モーダルを開いた状態で外部 Session B 遷移が来ると、詳細モーダルは閉じる
    const promptBtn = dom.window.document.querySelector<HTMLButtonElement>(
      ".home-schedule-prompt-button",
    );
    assert.ok(promptBtn);
    await act(async () => {
      promptBtn.click();
    });
    assert.ok(dom.window.document.querySelector('[role="dialog"]'));
    await renderPanel(targetB, 1);
    assert.equal(dom.window.document.querySelector('[role="dialog"]'), null);

    // 新規作成ダイアログで本文入力中（dirty）のときは外部遷移でも黙って破棄しない
    const newBtn = dom.window.document.querySelector<HTMLButtonElement>(
      'button[aria-label="New Schedule"]',
    );
    assert.ok(newBtn);
    await act(async () => {
      newBtn.click();
    });
    const promptInput = dom.window.document.querySelector<HTMLTextAreaElement>(
      "#schedule-form-prompt",
    );
    assert.ok(promptInput);
    const setter = Object.getOwnPropertyDescriptor(
      dom.window.HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    assert.ok(setter);
    await act(async () => {
      setter.call(promptInput, "Draft in progress");
      promptInput.dispatchEvent(
        new dom.window.Event("input", { bubbles: true }),
      );
    });
    await renderPanel(targetA, 2);
    assert.ok(dom.window.document.querySelector('[role="dialog"]'));
    assert.equal(
      dom.window.document.querySelector<HTMLTextAreaElement>(
        "#schedule-form-prompt",
      )?.value,
      "Draft in progress",
    );
  } finally {
    await act(async () => {
      root?.unmount();
    });
    cleanup();
  }
});

/** ScheduleDetailDialog が実行設定オーバーライドの表示・解除、単発完了後の管理操作維持、get と list_runs の独立エラー処理を行うことを確かめる。 */
test("ScheduleDetailDialog manages executionOptions override, keeps finished active once schedules editable, and separates get/list_runs errors", async () => {
  const { dom, cleanup } = setupDom();
  const mainTarget: SessionTarget = {
    kind: "main",
    sessionId: "main-detail",
    incarnationId: "inc-detail",
  };
  const scheduleId = randomUUID();
  const completedOnceWithOverride: SessionSchedule = {
    id: scheduleId,
    target: mainTarget,
    trigger: { kind: "once", at: "2026-12-09T12:00:00.000Z" },
    startsAt: null,
    endsAt: null,
    input: {
      userMessage: "Run release check",
      executionOptions: {
        model: "gpt-5.4",
        reasoningEffort: "high",
        codexSpeed: "fast",
      },
    },
    registrar: {
      kind: "main",
      sessionId: "main-detail",
      incarnationId: "inc-detail",
      turnId: "3",
    },
    state: "active",
    pauseReason: null,
    revision: 2,
    nextAt: null,
    createdAt: "2026-12-09T11:00:00.000Z",
    updatedAt: "2026-12-09T12:01:00.000Z",
    latestRun: makeRunFixture(scheduleId, 0, "completed", 200),
  };

  let failGet = true;
  let failListRuns = false;
  let getCalls = 0;
  let listRunsCalls = 0;
  const updatePayloads: Array<Record<string, unknown>> = [];

  const api: SessionScheduleWindowApi = {
    /** get と list_runs の成功・失敗を独立制御し、update 内容を記録する。 */
    executeSessionSchedule: (async (
      operation: SessionScheduleOperation,
      request: unknown,
    ) => {
      if (operation === "get") {
        getCalls += 1;
        if (failGet) {
          return {
            ok: false,
            effect: "unknown",
            message: "Definition refresh failed.",
          };
        }
        return { ok: true, data: completedOnceWithOverride };
      }
      if (operation === "list_runs") {
        listRunsCalls += 1;
        if (failListRuns) {
          return {
            ok: false,
            effect: "unknown",
            message: "Run history load failed.",
          };
        }
        return {
          ok: true,
          data: {
            items: [completedOnceWithOverride.latestRun!],
            total: 1,
            nextOffset: null,
          },
        };
      }
      if (operation === "update") {
        updatePayloads.push(request as Record<string, unknown>);
        const req = request as { input: SessionSchedule["input"] };
        return {
          ok: true,
          data: {
            ...completedOnceWithOverride,
            revision: completedOnceWithOverride.revision + 1,
            input: req.input,
          },
        };
      }
      throw new Error(`Unexpected op: ${operation}`);
    }) as SessionScheduleWindowApi["executeSessionSchedule"],
    /** コマンドへの切替だけを検証するため、実行 API は呼ばれない。 */
    executeScheduledCommand: async () => {
      throw new Error("Unexpected command operation");
    },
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

  let root: Root | undefined;
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(dom.window.document.getElementById("root")!);

    // 1. get が失敗しても list_runs の履歴は表示され、定義だけ個別に再試行できる。
    // また active 単発完了済みでも Edit / Cancel が表示され、Execution 設定が表示される。
    await act(async () => {
      root!.render(
        <ScheduleDetailDialog
          api={api}
          mode={{ kind: "detail", schedule: completedOnceWithOverride }}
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
    const dialog = dom.window.document.querySelector('[role="dialog"]');
    assert.ok(dialog);
    assert.ok(dialog.textContent?.includes("Definition refresh failed."));
    assert.ok(dialog.textContent?.includes("Turn 200"));
    assert.ok(dialog.textContent?.includes("No Upcoming Run"));
    assert.ok(
      dialog.textContent?.includes(
        "model: gpt-5.4 · depth: high · speed: fast",
      ),
    );
    assert.ok(
      Array.from(dialog.querySelectorAll("button")).some(
        (btn) => btn.getAttribute("aria-label") === "Edit Schedule",
      ),
    );
    assert.ok(
      Array.from(dialog.querySelectorAll("button")).some(
        (btn) => btn.getAttribute("aria-label") === "Cancel Schedule",
      ),
    );

    const listRunsBeforeRetry = listRunsCalls;
    failGet = false;
    const retryBtn = Array.from(dialog.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Retry",
    );
    assert.ok(retryBtn);
    await act(async () => {
      retryBtn.click();
    });
    assert.equal(getCalls, 2);
    assert.equal(listRunsCalls, listRunsBeforeRetry);
    assert.equal(
      dialog.textContent?.includes("Definition refresh failed."),
      false,
    );

    // 1b. list_runs が失敗しても定義表示は消えず、履歴だけ個別に再試行できる
    assert.ok("userMessage" in completedOnceWithOverride.input);
    const anotherSchedule: SessionSchedule = {
      ...completedOnceWithOverride,
      id: randomUUID(),
      input: {
        userMessage: "Second schedule prompt",
        executionOptions: completedOnceWithOverride.input.executionOptions,
      },
    };
    failListRuns = true;
    await act(async () => {
      root!.render(
        <ScheduleDetailDialog
          api={api}
          mode={{ kind: "detail", schedule: anotherSchedule }}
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
    const dialogAfterRunsErr =
      dom.window.document.querySelector('[role="dialog"]');
    assert.ok(dialogAfterRunsErr);
    assert.ok(
      dialogAfterRunsErr.textContent?.includes("Run history load failed."),
    );
    assert.ok(
      dialogAfterRunsErr.textContent?.includes("Second schedule prompt"),
    );
    const getCallsBeforeRunsRetry = getCalls;
    failListRuns = false;
    const runsRetryBtn = Array.from(
      dialogAfterRunsErr.querySelectorAll("button"),
    ).find((btn) => btn.textContent?.trim() === "Retry");
    assert.ok(runsRetryBtn);
    await act(async () => {
      runsRetryBtn.click();
    });
    assert.equal(getCalls, getCallsBeforeRunsRetry);
    assert.equal(
      dialogAfterRunsErr.textContent?.includes("Run history load failed."),
      false,
    );
    assert.ok(dialogAfterRunsErr.textContent?.includes("Turn 200"));

    // 2. 編集フォームで "Use Session Default Settings" を有効にして保存すると executionOptions が外れる
    await act(async () => {
      root!.render(
        <ScheduleDetailDialog
          api={api}
          mode={{ kind: "edit", schedule: completedOnceWithOverride }}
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
    const checkbox = dom.window.document.querySelector<HTMLInputElement>(
      '.schedule-checkbox-row input[type="checkbox"]',
    );
    assert.ok(checkbox);
    /** 入力種別を切り替えて、元の Turn の設定欄が出入りすることを確認する。 */
    const switchKind = async (kind: "Command" | "Turn") => {
      const button = Array.from(
        dom.window.document.querySelectorAll("button"),
      ).find((node) => node.textContent?.trim() === kind);
      assert.ok(button);
      await act(async () => button.click());
    };
    await switchKind("Command");
    assert.equal(
      dom.window.document.querySelector(".schedule-checkbox-row"),
      null,
    );
    await switchKind("Turn");
    await act(async () => {
      dom.window.document
        .querySelector<HTMLInputElement>(".schedule-checkbox-row input")!
        .click();
    });
    const form = dom.window.document.querySelector<HTMLFormElement>(
      "#schedule-editor-form",
    );
    assert.ok(form);
    await act(async () => {
      form.dispatchEvent(
        new dom.window.Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    assert.equal(updatePayloads.length, 1);
    assert.deepEqual(updatePayloads[0]?.input, {
      userMessage: "Run release check",
    });

    // 3. executionOptions がない予約の編集フォームには Execution Override 欄を出さない
    await act(async () => {
      root!.render(
        <ScheduleDetailDialog
          api={api}
          mode={{
            kind: "edit",
            schedule: {
              ...completedOnceWithOverride,
              input: { userMessage: "Plain prompt" },
            },
          }}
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
    assert.equal(
      dom.window.document.querySelector(".schedule-checkbox-row"),
      null,
    );
  } finally {
    await act(async () => {
      root?.unmount();
    });
    cleanup();
  }
});

/** 不明な即時受付の再送が拒否されても、同じ下書きの実行 ID を作り直さない。 */
test("an unconfirmed Run keeps its request ID after a rejected replay and across reopening the dialog", async () => {
  const { dom, cleanup } = setupDom();
  const doc = dom.window.document;
  const target: SessionTarget = {
    kind: "main",
    sessionId: "command-main",
    incarnationId: "command-inc",
  };
  const accepted = new Set<string>();
  const requests: string[] = [];
  /** 既存予約や別ウィンドウからの遷移は、このシナリオの対象外。 */
  const empty = async () => [];
  /** 通知購読は登録だけ受け付ける。 */
  const subscribe = () => () => {};
  /** 操作中に別ウィンドウを開くことはない。 */
  const noNavigation = async () => {};
  const api: SessionScheduleWindowApi = {
    executeSessionSchedule: (async () => ({
      ok: true,
      data: { items: [], total: 0, nextOffset: null },
    })) as SessionScheduleWindowApi["executeSessionSchedule"],
    /** 個体を固定し、再送で要求 ID だけが変わる故障を検出する。 */
    listSessionScheduleTargets: async () => [
      {
        target,
        title: "Commands",
        parentTitle: null,
        characterName: "",
        characterIconPath: "",
        isOpen: false,
        updatedAt: "2026-12-09T00:00:00.000Z",
      },
    ],
    resolveSessionScheduleTargets: empty,
    subscribeSessionSchedulesChanged: subscribe,
    openHomeSchedules: noNavigation,
    subscribeOpenHomeSchedules: subscribe,
    openScheduleRunConversation: noNavigation,
    subscribeOpenScheduleRunConversation: subscribe,
    /** 最初の実行は記録して応答を失わせ、次の要求だけを未変更で拒否する。 */
    executeScheduledCommand: async (request) => {
      if (request.operation !== "run") {
        return { ok: true, data: { items: [], nextOffset: null } };
      }
      requests.push(request.requestId);
      assert.deepEqual(request.target, target);
      if (requests.length === 2) {
        return { ok: false, effect: "none", message: "Maintenance" };
      }
      accepted.add(request.requestId);
      if (requests.length === 1) {
        return {
          ok: false,
          effect: "unknown",
          message: "Lost the reply after acceptance",
        };
      }
      return { ok: true, data: undefined };
    },
  };
  let root: Root | undefined;
  /** タブやダイアログの操作を、React の更新が済むまで待つ。 */
  const click = async (selector: string) => {
    const button = doc.querySelector<HTMLButtonElement>(selector);
    assert.ok(button, selector);
    await act(async () => button.click());
  };
  /** ユーザーに見えるボタン名でコマンドの操作を選ぶ。 */
  const button = async (text: string) => {
    const element = Array.from(doc.querySelectorAll("button")).find(
      (node) => node.textContent?.trim() === text,
    );
    assert.ok(element, text);
    await act(async () => element.click());
  };
  /** ダイアログを開き直しても、同じ入力として照合できる下書きを作る。 */
  const draft = async () => {
    await click('[aria-label="New Schedule"]');
    await button("Command");
    await button("Now");
    const setter = Object.getOwnPropertyDescriptor(
      dom.window.HTMLTextAreaElement.prototype,
      "value",
    )!.set!;
    await act(async () => {
      for (const [id, value] of [
        ["schedule-form-prompt", "echo demo"],
        ["schedule-command-cwd", "C:/demo"],
      ]) {
        const field = doc.getElementById(id);
        assert.ok(field);
        setter.call(field, value);
        field.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      }
    });
  };
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(doc.getElementById("root")!);
    await act(async () => {
      root!.render(
        <HomeSchedulesPanel
          api={api}
          searchText=""
          selectedTarget={target}
          onChangeSelectedTarget={() => {}}
        />,
      );
    });
    await draft();
    await button("Run");
    assert.match(
      doc.querySelector('[role="alert"]')?.textContent ?? "",
      /Result Unconfirmed/,
    );
    await click('[aria-label="Close Schedule Dialog"]');
    await draft();
    await button("Run");
    assert.match(
      doc.querySelector('[role="alert"]')?.textContent ?? "",
      /Result Unconfirmed/,
    );
    await button("Run");
    assert.equal(doc.querySelector('[role="dialog"]'), null);
    assert.equal(doc.querySelector('[aria-label="Filter By Status"]'), null);
    assert.deepEqual(requests, [requests[0], requests[0], requests[0]]);
    assert.equal(accepted.size, 1);
    await draft();
    await button("Run");
    assert.notEqual(requests.at(-1), requests[0]);
    assert.equal(accepted.size, 2);
  } finally {
    await act(async () => root?.unmount());
    cleanup();
  }
});

/** 実行一覧では別の予約操作を混ぜず、待機取消と実行停止を取り違えない。 */
test("Command Runs targets each action and prevents a second action while stopping", async () => {
  const { dom, cleanup } = setupDom();
  const doc = dom.window.document;
  const target: SessionTarget = {
    kind: "main",
    sessionId: "actions",
    incarnationId: "saved",
  };
  const base = {
    target,
    source: null,
    cwd: "C:/test",
    resume: "both" as const,
    resultPath: "C:/result.json",
    stdoutPath: "C:/stdout.log",
    stderrPath: "C:/stderr.log",
    acceptedAt: "2030-01-01T00:00:00.000Z",
    startedAt: null,
    finishedAt: null,
    exitCode: null,
    error: null,
  };
  const running = {
    ...base,
    state: "running" as const,
    executionId: randomUUID(),
    command: "Running script",
  };
  const waiting = {
    ...base,
    state: "waiting" as const,
    executionId: randomUUID(),
    command: "Waiting script",
  };
  const stop = createDeferred<void>();
  const firstRead = createDeferred<void>();
  let reads = 0;
  let nextReads = 0;
  const requests: Array<{ operation: string; executionId: string }> = [];
  /** 対象一覧の情報は別のテストから留保せず、実行行だけを描画する。 */
  const empty = async () => [];
  /** 読み取りに必要のない画面遷移を止める。 */
  const noNavigation = async () => {};
  /** 停止操作の完了は executeScheduledCommand の応答と再取得で確認する。 */
  const subscribe = () => () => {};
  const api: SessionScheduleWindowApi = {
    executeSessionSchedule: (async () => ({
      ok: true,
      data: { items: [], total: 0, nextOffset: null },
    })) as SessionScheduleWindowApi["executeSessionSchedule"],
    listSessionScheduleTargets: empty,
    resolveSessionScheduleTargets: empty,
    openHomeSchedules: noNavigation,
    openScheduleRunConversation: noNavigation,
    subscribeOpenHomeSchedules: subscribe,
    subscribeOpenScheduleRunConversation: subscribe,
    subscribeSessionSchedulesChanged: subscribe,
    /** クリックされた操作と対象を記録し、実行中の停止だけ応答を保留する。 */
    executeScheduledCommand: async (request) => {
      if (request.operation === "list") {
        if (request.offset === 50) {
          if (++nextReads === 1)
            return {
              ok: false,
              effect: "none",
              message: "Next page unavailable.",
            };
          return { ok: true, data: { nextOffset: null, items: [] } };
        }
        if (++reads === 1) {
          await firstRead.promise;
          return {
            ok: false,
            effect: "none",
            message: "Command list unavailable.",
          };
        }
        return {
          ok: true,
          data: {
            nextOffset: 50,
            items: [
              { result: running, waitingPosition: null },
              { result: waiting, waitingPosition: 1 },
            ],
          },
        };
      }
      if (request.operation === "run")
        throw new Error("Unexpected command creation");
      requests.push({
        operation: request.operation,
        executionId: request.executionId,
      });
      if (request.operation === "stop") await stop.promise;
      if (request.operation === "reveal")
        return {
          ok: false,
          effect: "none",
          message: "Result path unavailable.",
        };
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
    assert.equal(doc.querySelector('[aria-label="Filter By Status"]'), null);
    assert.ok(doc.querySelector('[aria-label="Loading Command Runs"]'));
    await act(async () => firstRead.resolve());
    assert.match(
      doc.querySelector(".load-error")?.textContent ?? "",
      /Command list unavailable/,
    );
    const retry = doc.querySelector<HTMLButtonElement>(".load-error button")!;
    await act(async () => retry.click());
    const stopButton = doc.querySelector<HTMLButtonElement>(
      '[aria-label^="Stop Command:"]',
    )!;
    const cancelButton = doc.querySelector<HTMLButtonElement>(
      '[aria-label^="Cancel Queued Command:"]',
    )!;
    const reveal = doc.querySelector<HTMLButtonElement>(
      '[aria-label^="Reveal Result in Folder:"]',
    )!;
    await act(async () => stopButton.click());
    assert.equal(stopButton.getAttribute("aria-busy"), "true");
    assert.equal(cancelButton.disabled, true);
    assert.equal(reveal.disabled, true);
    await act(async () => cancelButton.click());
    assert.deepEqual(requests, [
      { operation: "stop", executionId: running.executionId },
    ]);
    await act(async () => stop.resolve());
    await act(async () => cancelButton.click());
    assert.deepEqual(requests.at(-1), {
      operation: "cancel",
      executionId: waiting.executionId,
    });
    await act(async () => reveal.click());
    assert.deepEqual(requests.at(-1), {
      operation: "reveal",
      executionId: running.executionId,
    });
    assert.ok(doc.querySelector('[aria-label="Result Reveal Error Details"]'));
    const next = doc.querySelector<HTMLButtonElement>(
      '[aria-label="Next Command Runs"]',
    )!;
    const previous = doc.querySelector<HTMLButtonElement>(
      '[aria-label="Previous Command Runs"]',
    )!;
    await act(async () => next.click());
    assert.match(
      doc.querySelector(".load-error")?.textContent ?? "",
      /Next page unavailable/,
    );
    assert.equal(previous.disabled, true);
    assert.equal(next.disabled, false);
    assert.ok(doc.querySelector('[aria-label^="Stop Command:"]'));
    await act(async () => next.click());
    assert.equal(nextReads, 2);
    assert.equal(previous.disabled, false);
    assert.equal(next.disabled, true);
    await act(async () => {
      view.value = "schedules";
      view.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    assert.ok(doc.querySelector('[aria-label="Filter By Status"]'));
  } finally {
    firstRead.resolve();
    stop.resolve();
    await act(async () => root?.unmount());
    cleanup();
  }
});

/** 新規作成フォームは本文以外の対象・日時・Cron 変更や結果不明の作成試行も下書きとして外部遷移から保護し、未編集時は閉じることを確かめる。 */
test("HomeSchedulesPanel preserves non-prompt new schedule drafts and pending create reconciliation across external navigation", async () => {
  const { dom, cleanup } = setupDom();
  const targetA: SessionTarget = {
    kind: "main",
    sessionId: "main-new-a",
    incarnationId: "inc-new-a",
  };
  const targetB: SessionTarget = {
    kind: "main",
    sessionId: "main-new-b",
    incarnationId: "inc-new-b",
  };
  const createdCalls: Array<{
    id: string;
    target: SessionTarget;
    trigger: SessionSchedule["trigger"];
    input: SessionSchedule["input"];
  }> = [];
  let savedCreated: SessionSchedule | null = null;
  let createMode: "unknown" | "ok" = "unknown";
  let getCreatedMode: "unknown" | "saved" = "unknown";

  const api: HomeSchedulesApi = {
    /** list / create / get / list_runs の応答を返す。 */
    executeSessionSchedule: (async (
      operation: SessionScheduleOperation,
      request: unknown,
    ) => {
      if (operation === "list") {
        return { ok: true, data: { items: [], total: 0, nextOffset: null } };
      }
      if (operation === "create") {
        const req = request as {
          id: string;
          target: SessionTarget;
          trigger: SessionSchedule["trigger"];
          startsAt?: string | null;
          endsAt?: string | null;
          input: SessionSchedule["input"];
        };
        createdCalls.push(req);
        savedCreated = {
          id: req.id,
          target: req.target,
          trigger: req.trigger,
          startsAt: req.startsAt ?? null,
          endsAt: req.endsAt ?? null,
          input: req.input,
          registrar: { kind: "user" },
          state: "active",
          pauseReason: null,
          revision: 1,
          nextAt: req.trigger.kind === "once" ? req.trigger.at : null,
          createdAt: "2026-12-09T00:00:00.000Z",
          updatedAt: "2026-12-09T00:00:00.000Z",
          latestRun: null,
        };
        if (createMode === "unknown") {
          return {
            ok: false,
            effect: "unknown",
            message: "Lost response after create.",
          };
        }
        return { ok: true, data: savedCreated };
      }
      if (operation === "get") {
        if (getCreatedMode === "saved" && savedCreated) {
          return { ok: true, data: savedCreated };
        }
        return {
          ok: false,
          effect: "unknown",
          message: "Temporary read failure.",
        };
      }
      if (operation === "list_runs") {
        return { ok: true, data: { items: [], total: 0, nextOffset: null } };
      }
      throw new Error(`Unexpected op: ${operation}`);
    }) as SessionScheduleWindowApi["executeSessionSchedule"],
    /** 候補 A / B を返す。 */
    listSessionScheduleTargets: async () => [
      {
        target: targetA,
        title: "Session A",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        isOpen: true,
        updatedAt: "2026-12-09T12:00:00.000Z",
      },
      {
        target: targetB,
        title: "Session B",
        parentTitle: null,
        characterName: "Rin",
        characterIconPath: "",
        isOpen: true,
        updatedAt: "2026-12-09T11:00:00.000Z",
      },
    ],
    /** 表示情報を返す。 */
    resolveSessionScheduleTargets: async (targets) =>
      targets.map((target) => ({
        target,
        title: target.sessionId === "main-new-b" ? "Session B" : "Session A",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        exists: true,
        currentIncarnation: true,
      })),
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

  /** 制御 input / textarea へ値を書き込んで input イベントを発火する。 */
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
  let navToken = 0;
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(dom.window.document.getElementById("root")!);
    /** パネルを指定の target と遷移トークンで描画する。 */
    const renderPanel = async (
      selectedTarget: SessionTarget | null,
      token: number,
    ) => {
      await act(async () => {
        root!.render(
          <HomeSchedulesPanel
            api={api}
            searchText=""
            selectedTarget={selectedTarget}
            navigationToken={token}
            onChangeSelectedTarget={() => {}}
          />,
        );
      });
    };
    /** 新規作成モーダルを開く。 */
    const openNewDialog = async () => {
      const btn = dom.window.document.querySelector<HTMLButtonElement>(
        'button[aria-label="New Schedule"]',
      );
      assert.ok(btn);
      await act(async () => {
        btn.click();
      });
      assert.ok(dom.window.document.querySelector('[role="dialog"]'));
    };
    /** モーダルを閉じる。 */
    const closeDialog = async () => {
      const btn = dom.window.document.querySelector<HTMLButtonElement>(
        'button[aria-label="Close Schedule Dialog"]',
      );
      assert.ok(btn);
      await act(async () => {
        btn.click();
      });
    };

    await renderPanel(targetA, navToken);

    // 1. 未編集の新規フォームは外部遷移で閉じる
    await openNewDialog();
    await renderPanel(targetB, ++navToken);
    assert.equal(
      Boolean(dom.window.document.querySelector('[role="dialog"]')),
      false,
    );

    // 2. 本文が空のまま Once -> Cron だけ変更して外部遷移すると、閉じずに Cron を維持する
    await renderPanel(targetA, ++navToken);
    await openNewDialog();
    const cronToggle = Array.from(
      dom.window.document.querySelectorAll<HTMLButtonElement>(
        ".schedule-trigger-toggle button",
      ),
    ).find((b) => b.textContent?.trim() === "Cron");
    assert.ok(cronToggle);
    await act(async () => {
      cronToggle.click();
    });
    await renderPanel(targetB, ++navToken);
    assert.ok(
      dom.window.document.querySelector('[role="dialog"]'),
      "Once -> Cron change without prompt must stay open on external navigation",
    );
    assert.ok(
      dom.window.document.querySelector("#schedule-form-cron"),
      "Cron input must remain selected after external navigation",
    );
    await closeDialog();

    // 3. 本文が空のまま Once 日時だけ変更して外部遷移しても閉じない
    await renderPanel(targetA, ++navToken);
    await openNewDialog();
    const onceInput = dom.window.document.querySelector<HTMLInputElement>(
      "#schedule-form-once",
    );
    assert.ok(onceInput);
    const customOnce = toLocalDateTimeInputValue("2027-05-01T10:30:00.000Z");
    await setControlValue(onceInput, customOnce);
    await renderPanel(targetB, ++navToken);
    assert.ok(dom.window.document.querySelector('[role="dialog"]'));
    assert.equal(
      dom.window.document.querySelector<HTMLInputElement>("#schedule-form-once")
        ?.value,
      customOnce,
    );
    await closeDialog();

    // 4. 本文が空のまま対象 Session だけ変更して外部遷移しても閉じない
    await renderPanel(targetA, ++navToken);
    await openNewDialog();
    const pickerTrigger = dom.window.document.querySelector<HTMLButtonElement>(
      'button[aria-label="Schedule Session"]',
    );
    assert.ok(pickerTrigger);
    await act(async () => {
      pickerTrigger.click();
    });
    const sessionBOption = Array.from(
      dom.window.document.querySelectorAll<HTMLButtonElement>(
        ".schedule-session-picker-option",
      ),
    ).find((b) => b.textContent?.includes("Session B"));
    assert.ok(sessionBOption);
    await act(async () => {
      sessionBOption.click();
    });
    await renderPanel(targetB, ++navToken);
    assert.ok(dom.window.document.querySelector('[role="dialog"]'));
    assert.ok(pickerTrigger.textContent?.includes("Session B"));
    await closeDialog();

    // 5. 結果不明（pendingCreateAttempt）保持中は外部遷移しても閉じず、同一 ID 照合で確定する
    await renderPanel(targetA, ++navToken);
    await openNewDialog();
    const promptInput = dom.window.document.querySelector<HTMLTextAreaElement>(
      "#schedule-form-prompt",
    );
    assert.ok(promptInput);
    await setControlValue(promptInput, "Pending create prompt");
    const form = dom.window.document.querySelector<HTMLFormElement>(
      "#schedule-editor-form",
    );
    assert.ok(form);
    await act(async () => {
      form.dispatchEvent(
        new dom.window.Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    assert.equal(createdCalls.length, 1);
    assert.ok(
      dom.window.document.body.textContent?.includes("Result Unconfirmed"),
    );
    // 本文を消して未編集相当に戻しても pendingCreateAttempt がある間は外部遷移で閉じない
    await setControlValue(promptInput, "");
    await renderPanel(targetB, ++navToken);
    assert.ok(dom.window.document.querySelector('[role="dialog"]'));
    // 同じフォームから再送信すると新規 create を二重発行せず同 ID 照合で確定する
    await setControlValue(promptInput, "Pending create prompt");
    createMode = "ok";
    getCreatedMode = "saved";
    await act(async () => {
      form.dispatchEvent(
        new dom.window.Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    assert.equal(createdCalls.length, 1);
  } finally {
    await act(async () => {
      root?.unmount();
    });
    cleanup();
  }
});

/** 外部遷移で閉じた詳細・取消ダイアログの保留中 Pause / Resume / Cancel（結果不明後の照合成功含む）が完了しても、一覧反映だけ行い旧詳細を復活・別草稿を上書きしないことを確かめる。 */
test("HomeSchedulesPanel refreshes list on late Pause/Resume/Cancel completion without reopening closed dialog or hijacking new draft", async () => {
  const { dom, cleanup } = setupDom();
  const targetA: SessionTarget = {
    kind: "main",
    sessionId: "main-late-a",
    incarnationId: "inc-late-a",
  };
  const targetB: SessionTarget = {
    kind: "main",
    sessionId: "main-late-b",
    incarnationId: "inc-late-b",
  };
  const schedAId = randomUUID();
  let schedA: SessionSchedule = {
    id: schedAId,
    target: targetA,
    trigger: { kind: "cron", expression: "*/15 * * * *" },
    startsAt: null,
    endsAt: null,
    input: { userMessage: "Session A Cron" },
    registrar: { kind: "user" },
    state: "active",
    pauseReason: null,
    revision: 1,
    nextAt: "2027-01-01T00:15:00.000Z",
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
    latestRun: null,
  };
  const schedB = makeScheduleFixture(1, targetB, "active", "Session B Task");

  let listCalls = 0;
  let pendingPause: ReturnType<
    typeof createDeferred<{ ok: true; data: SessionSchedule }>
  > | null = null;
  let pendingResume: ReturnType<
    typeof createDeferred<
      | { ok: true; data: SessionSchedule }
      | { ok: false; effect: "unknown"; message: string }
    >
  > | null = null;
  let pendingResumeReconcileGet: ReturnType<
    typeof createDeferred<{ ok: true; data: SessionSchedule }>
  > | null = null;
  let pendingCancel: ReturnType<
    typeof createDeferred<{ ok: true; data: SessionSchedule }>
  > | null = null;
  let holdNextGetForReconcile = false;

  const api: HomeSchedulesApi = {
    /** list / get / list_runs と保留可能な pause / resume / cancel を返す。 */
    executeSessionSchedule: (async (
      operation: SessionScheduleOperation,
      request: unknown,
    ) => {
      if (operation === "list") {
        listCalls += 1;
        const req = (request ?? {}) as { target?: SessionTarget };
        const items =
          req.target?.sessionId === "main-late-b"
            ? [schedB]
            : req.target?.sessionId === "main-late-a"
              ? [schedA]
              : [schedA, schedB];
        return {
          ok: true,
          data: { items, total: items.length, nextOffset: null },
        };
      }
      if (operation === "get") {
        if (holdNextGetForReconcile) {
          holdNextGetForReconcile = false;
          pendingResumeReconcileGet = createDeferred();
          return pendingResumeReconcileGet.promise;
        }
        const req = request as { id: string };
        return { ok: true, data: req.id === schedAId ? schedA : schedB };
      }
      if (operation === "list_runs") {
        return { ok: true, data: { items: [], total: 0, nextOffset: null } };
      }
      if (operation === "pause") {
        pendingPause = createDeferred();
        return pendingPause.promise;
      }
      if (operation === "resume") {
        pendingResume = createDeferred();
        return pendingResume.promise;
      }
      if (operation === "cancel") {
        pendingCancel = createDeferred();
        return pendingCancel.promise;
      }
      throw new Error(`Unexpected op: ${operation}`);
    }) as SessionScheduleWindowApi["executeSessionSchedule"],
    /** 候補一覧を返す。 */
    listSessionScheduleTargets: async () => [
      {
        target: targetA,
        title: "Session A",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        isOpen: true,
        updatedAt: "2026-12-09T12:00:00.000Z",
      },
      {
        target: targetB,
        title: "Session B",
        parentTitle: null,
        characterName: "Rin",
        characterIconPath: "",
        isOpen: true,
        updatedAt: "2026-12-09T11:00:00.000Z",
      },
    ],
    /** 表示メタデータを返す。 */
    resolveSessionScheduleTargets: async (targets) =>
      targets.map((target) => ({
        target,
        title: target.sessionId === "main-late-b" ? "Session B" : "Session A",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        exists: true,
        currentIncarnation: true,
      })),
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

  let root: Root | undefined;
  let navToken = 0;
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(dom.window.document.getElementById("root")!);
    /** パネルを指定の target と遷移トークンで描画する。 */
    const renderPanel = async (
      selectedTarget: SessionTarget | null,
      token: number,
    ) => {
      await act(async () => {
        root!.render(
          <HomeSchedulesPanel
            api={api}
            searchText=""
            selectedTarget={selectedTarget}
            navigationToken={token}
            onChangeSelectedTarget={() => {}}
          />,
        );
      });
    };

    // 1. Session A の詳細で Pause を保留 → 外部遷移で Session B を開く → A が閉じる → Pause 成功しても復活せず一覧だけ更新される
    await renderPanel(targetA, navToken);
    const promptABtn = dom.window.document.querySelector<HTMLButtonElement>(
      ".home-schedule-prompt-button",
    );
    assert.ok(promptABtn);
    await act(async () => {
      promptABtn.click();
    });
    const pauseBtn = Array.from(
      dom.window.document.querySelectorAll<HTMLButtonElement>(
        '[role="dialog"] button',
      ),
    ).find((b) => b.getAttribute("aria-label") === "Pause Schedule");
    assert.ok(pauseBtn);
    await act(async () => {
      pauseBtn.click();
    });
    assert.ok(pendingPause);

    await renderPanel(targetB, ++navToken);
    assert.equal(
      Boolean(dom.window.document.querySelector('[role="dialog"]')),
      false,
    );

    const listCallsBeforePauseResolve = listCalls;
    schedA = {
      ...schedA,
      state: "paused",
      revision: 2,
      nextAt: null,
      updatedAt: "2026-12-09T00:05:00.000Z",
    };
    await act(async () => {
      pendingPause!.resolve({ ok: true, data: schedA });
      await pendingPause!.promise;
    });
    assert.equal(
      Boolean(dom.window.document.querySelector('[role="dialog"]')),
      false,
      "Closed Session A detail dialog must not reopen after late Pause resolves",
    );
    assert.ok(
      listCalls > listCallsBeforePauseResolve,
      "List must still refresh after late Pause completes",
    );

    // 2. A の詳細で Resume が結果不明 → 照合 get 待ち中に外部遷移して B で新規草稿を開く → 照合成功しても B の草稿を乗っ取らない
    await renderPanel(targetA, ++navToken);
    const promptABtn2 = dom.window.document.querySelector<HTMLButtonElement>(
      ".home-schedule-prompt-button",
    );
    assert.ok(promptABtn2);
    await act(async () => {
      promptABtn2.click();
    });
    const resumeBtn = Array.from(
      dom.window.document.querySelectorAll<HTMLButtonElement>(
        '[role="dialog"] button',
      ),
    ).find((b) => b.getAttribute("aria-label") === "Resume Schedule");
    assert.ok(resumeBtn);
    holdNextGetForReconcile = true;
    await act(async () => {
      resumeBtn.click();
    });
    assert.ok(pendingResume);
    await act(async () => {
      pendingResume!.resolve({
        ok: false,
        effect: "unknown",
        message: "Lost response after resume.",
      });
      await pendingResume!.promise;
    });
    assert.ok(pendingResumeReconcileGet);

    // B へ遷移して新規フォームを開き草稿を入力
    await renderPanel(targetB, ++navToken);
    assert.equal(
      Boolean(dom.window.document.querySelector('[role="dialog"]')),
      false,
    );
    const newBtn = dom.window.document.querySelector<HTMLButtonElement>(
      'button[aria-label="New Schedule"]',
    );
    assert.ok(newBtn);
    await act(async () => {
      newBtn.click();
    });
    const draftPrompt = dom.window.document.querySelector<HTMLTextAreaElement>(
      "#schedule-form-prompt",
    );
    assert.ok(draftPrompt);
    const setter = Object.getOwnPropertyDescriptor(
      dom.window.HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    assert.ok(setter);
    await act(async () => {
      setter.call(draftPrompt, "Session B New Draft");
      draftPrompt.dispatchEvent(
        new dom.window.Event("input", { bubbles: true }),
      );
    });

    const listCallsBeforeResumeReconcile = listCalls;
    schedA = {
      ...schedA,
      state: "active",
      revision: 3,
      nextAt: "2027-01-01T00:30:00.000Z",
      updatedAt: "2026-12-09T00:10:00.000Z",
    };
    await act(async () => {
      pendingResumeReconcileGet!.resolve({ ok: true, data: schedA });
      await pendingResumeReconcileGet!.promise;
    });
    assert.ok(
      listCalls > listCallsBeforeResumeReconcile,
      "List must refresh when late Resume reconciliation succeeds",
    );
    assert.equal(
      dom.window.document.querySelector<HTMLTextAreaElement>(
        "#schedule-form-prompt",
      )?.value,
      "Session B New Draft",
      "Late Resume reconciliation must not hijack newly opened Session B draft",
    );
    const closeDraftBtn = dom.window.document.querySelector<HTMLButtonElement>(
      'button[aria-label="Close Schedule Dialog"]',
    );
    assert.ok(closeDraftBtn);
    await act(async () => {
      closeDraftBtn.click();
    });

    // 3. A の取消確認で Cancel を保留 → 外部遷移で B へ移動 → Cancel 成功しても復活せず一覧だけ更新される
    await renderPanel(targetA, ++navToken);
    const promptABtn3 = dom.window.document.querySelector<HTMLButtonElement>(
      ".home-schedule-prompt-button",
    );
    assert.ok(promptABtn3);
    await act(async () => {
      promptABtn3.click();
    });
    const cancelBtn = Array.from(
      dom.window.document.querySelectorAll<HTMLButtonElement>(
        '[role="dialog"] button',
      ),
    ).find((b) => b.getAttribute("aria-label") === "Cancel Schedule");
    assert.ok(cancelBtn);
    await act(async () => {
      cancelBtn.click();
    });
    const confirmCancelBtn = Array.from(
      dom.window.document.querySelectorAll<HTMLButtonElement>(
        '[role="dialog"] button',
      ),
    ).find((b) => b.textContent?.trim() === "Cancel Future Runs");
    assert.ok(confirmCancelBtn);
    await act(async () => {
      confirmCancelBtn.click();
    });
    assert.ok(pendingCancel);

    await renderPanel(targetB, ++navToken);
    assert.equal(
      Boolean(dom.window.document.querySelector('[role="dialog"]')),
      false,
    );
    const listCallsBeforeCancelResolve = listCalls;
    schedA = {
      ...schedA,
      state: "canceled",
      revision: 4,
      nextAt: null,
      updatedAt: "2026-12-09T00:15:00.000Z",
    };
    await act(async () => {
      pendingCancel!.resolve({ ok: true, data: schedA });
      await pendingCancel!.promise;
    });
    assert.equal(
      Boolean(dom.window.document.querySelector('[role="dialog"]')),
      false,
      "Closed cancel confirmation must not reopen detail after late Cancel resolves",
    );
    assert.ok(
      listCalls > listCallsBeforeCancelResolve,
      "List must refresh after late Cancel completes",
    );
  } finally {
    await act(async () => {
      root?.unmount();
    });
    cleanup();
  }
});

/** 外部遷移で閉じたダイアログの Pause 失敗・Cancel 結果不明を親パネルに示し、対象予約の詳細を開き直せることを確かめる。 */
test("HomeSchedulesPanel surfaces Pause/Cancel failures that complete after the dialog closed", async () => {
  const { dom, cleanup } = setupDom();
  const targetA: SessionTarget = {
    kind: "main",
    sessionId: "main-fail-a",
    incarnationId: "inc-fail-a",
  };
  const targetB: SessionTarget = {
    kind: "main",
    sessionId: "main-fail-b",
    incarnationId: "inc-fail-b",
  };
  const schedA: SessionSchedule = {
    id: randomUUID(),
    target: targetA,
    trigger: { kind: "cron", expression: "*/15 * * * *" },
    startsAt: null,
    endsAt: null,
    input: { userMessage: "Session A failing cron" },
    registrar: { kind: "user" },
    state: "active",
    pauseReason: null,
    revision: 1,
    nextAt: "2027-01-01T00:15:00.000Z",
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
    latestRun: null,
  };
  const schedB = makeScheduleFixture(1, targetB, "active", "Session B Task");
  let pendingWrite: ReturnType<
    typeof createDeferred<{
      ok: false;
      effect: "none" | "unknown";
      code?: string;
      message: string;
    }>
  > | null = null;
  let failReconcileGet = false;

  const api: HomeSchedulesApi = {
    /** list / get / list_runs と保留可能な pause / cancel を返す。 */
    executeSessionSchedule: (async (
      operation: SessionScheduleOperation,
      request: unknown,
    ) => {
      if (operation === "list") {
        const req = (request ?? {}) as { target?: SessionTarget };
        const items =
          req.target?.sessionId === "main-fail-b" ? [schedB] : [schedA];
        return {
          ok: true,
          data: { items, total: items.length, nextOffset: null },
        };
      }
      if (operation === "get") {
        if (failReconcileGet) {
          return { ok: false, effect: "unknown", message: "Read failed." };
        }
        return { ok: true, data: schedA };
      }
      if (operation === "list_runs") {
        return { ok: true, data: { items: [], total: 0, nextOffset: null } };
      }
      if (operation === "pause" || operation === "cancel") {
        pendingWrite = createDeferred();
        return pendingWrite.promise;
      }
      throw new Error(`Unexpected op: ${operation}`);
    }) as SessionScheduleWindowApi["executeSessionSchedule"],
    /** 候補一覧は空で返す。 */
    listSessionScheduleTargets: async () => [],
    /** 表示メタデータを返す。 */
    resolveSessionScheduleTargets: async (targets) =>
      targets.map((target) => ({
        target,
        title: target.sessionId === "main-fail-b" ? "Session B" : "Session A",
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        exists: true,
        currentIncarnation: true,
      })),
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

  let root: Root | undefined;
  let navToken = 0;
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(dom.window.document.getElementById("root")!);
    /** パネルを指定の target と遷移トークンで描画する。 */
    const renderPanel = async (
      selectedTarget: SessionTarget,
      token: number,
    ) => {
      await act(async () => {
        root!.render(
          <HomeSchedulesPanel
            api={api}
            searchText=""
            selectedTarget={selectedTarget}
            navigationToken={token}
            onChangeSelectedTarget={() => {}}
          />,
        );
      });
    };
    /** 開いているダイアログ内のボタンを表示名で押す。 */
    const clickDialogButton = async (name: string) => {
      const button = Array.from(
        dom.window.document.querySelectorAll<HTMLButtonElement>(
          '[role="dialog"] button',
        ),
      ).find(
        (b) => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === name,
      );
      assert.ok(button, `Missing dialog button ${name}`);
      await act(async () => {
        button.click();
      });
    };
    /** パネルに表示された alert 文言を返す。 */
    const panelAlerts = () =>
      Array.from(
        dom.window.document.querySelectorAll<HTMLElement>(
          '#home-panel-schedules [role="alert"]',
        ),
      ).map((el) => el.textContent ?? "");

    // 1. Pause の版競合が遷移後に返ると、詳細は開き直さずに親パネルへ失敗と対象予約を示す。
    await renderPanel(targetA, navToken);
    await act(async () => {
      dom.window.document
        .querySelector<HTMLButtonElement>(".home-schedule-prompt-button")!
        .click();
    });
    await clickDialogButton("Pause Schedule");
    assert.ok(pendingWrite);
    await renderPanel(targetB, ++navToken);
    assert.equal(
      Boolean(dom.window.document.querySelector('[role="dialog"]')),
      false,
    );
    await act(async () => {
      pendingWrite!.resolve({
        ok: false,
        effect: "none",
        code: "SESSION_SCHEDULE_REJECTED",
        message: "Revision mismatch.",
      });
      await pendingWrite!.promise;
    });
    assert.equal(
      Boolean(dom.window.document.querySelector('[role="dialog"]')),
      false,
    );
    assert.ok(
      panelAlerts().some(
        (text) =>
          text.includes("Pause Failed") &&
          text.includes("Session A failing cron"),
      ),
      `Expected panel alert for late Pause failure, got: ${panelAlerts().join(" | ")}`,
    );
    // 失敗通知の対象予約から詳細を開き直せる。
    const reopen = Array.from(
      dom.window.document.querySelectorAll<HTMLButtonElement>(
        '#home-panel-schedules [role="alert"] button',
      ),
    ).find((b) => b.textContent?.includes("Session A failing cron"));
    assert.ok(reopen);
    await act(async () => {
      reopen.click();
    });
    assert.ok(
      dom.window.document
        .querySelector('[role="dialog"]')
        ?.textContent?.includes("Session A failing cron"),
    );
    assert.equal(
      panelAlerts().some((text) => text.includes("Pause Failed")),
      false,
    );

    // 2. Cancel が結果不明・照合不能のまま遷移後に返ると、汎用エラーでも取消の未確認として親パネルに示す。
    await clickDialogButton("Cancel Schedule");
    await clickDialogButton("Cancel Future Runs");
    assert.ok(pendingWrite);
    await renderPanel(targetA, ++navToken);
    assert.equal(
      Boolean(dom.window.document.querySelector('[role="dialog"]')),
      false,
    );
    failReconcileGet = true;
    await act(async () => {
      pendingWrite!.resolve({
        ok: false,
        effect: "unknown",
        message: "Storage worker connection lost.",
      });
      await pendingWrite!.promise;
    });
    assert.equal(
      Boolean(dom.window.document.querySelector('[role="dialog"]')),
      false,
    );
    assert.ok(
      panelAlerts().some(
        (text) =>
          text.includes("Cancel Unconfirmed") &&
          !text.includes("Cancel Failed") &&
          text.includes("Session A failing cron"),
      ),
      `Expected panel alert for unconfirmed Cancel, got: ${panelAlerts().join(" | ")}`,
    );
  } finally {
    await act(async () => {
      root?.unmount();
    });
    cleanup();
  }
});

/** Session の改名・削除による無効化通知で、影響する予約行と表示名を取り直し、無関係な Session の通知では一覧を読み直さないことを確かめる。 */
test("useHomeSchedules refreshes rows and display names on matching Session invalidation", async () => {
  const { dom, cleanup } = setupDom();
  const target: SessionTarget = {
    kind: "main",
    sessionId: "main-rename",
    incarnationId: "inc-rename",
  };
  let title = "Original Title";
  let items = [makeScheduleFixture(0, target, "active", "rename-check")];
  let listCalls = 0;
  const invalidationListeners = new Set<
    Parameters<NonNullable<HomeSchedulesApi["subscribeSessionInvalidation"]>>[0]
  >();
  /** 登録済みの全リスナーへ Session 無効化通知を配る。 */
  const invalidate = (payload: SessionSummaryInvalidation) => {
    for (const listener of invalidationListeners) listener(payload);
  };
  const api: HomeSchedulesApi = {
    /** 現在の予約一覧を返す。 */
    executeSessionSchedule: (async (operation: SessionScheduleOperation) => {
      if (operation === "list") {
        listCalls += 1;
        return {
          ok: true,
          data: { items, total: items.length, nextOffset: null },
        };
      }
      throw new Error(`Unexpected op: ${operation}`);
    }) as SessionScheduleWindowApi["executeSessionSchedule"],
    /** 候補一覧は空で返す。 */
    listSessionScheduleTargets: async () => [],
    /** 現在の Session 名で表示メタデータを返す。 */
    resolveSessionScheduleTargets: async (targets) =>
      targets.map((value) => ({
        target: value,
        title,
        parentTitle: null,
        characterName: "Aoi",
        characterIconPath: "",
        exists: true,
        currentIncarnation: true,
      })),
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
    /** Session 無効化通知のリスナーを保持する。 */
    subscribeSessionInvalidation: (listener) => {
      invalidationListeners.add(listener);
      return () => {
        invalidationListeners.delete(listener);
      };
    },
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
          selectedTarget={null}
          onChangeSelectedTarget={() => {}}
        />,
      );
    });
    /** 一覧の Session 名リンクの表示を返す。 */
    const linkText = () =>
      dom.window.document.querySelector(".home-schedule-session-link")
        ?.textContent ?? null;
    assert.equal(linkText(), "Original Title");

    // 無関係な Session の無効化では一覧を読み直さない。
    const callsBefore = listCalls;
    await act(async () => {
      invalidate({ scope: "ids", sessionIds: ["unrelated"] });
    });
    assert.equal(listCalls, callsBefore);

    // 対象 Session の改名は一覧の表示名へ反映する。
    title = "Renamed Title";
    await act(async () => {
      invalidate({ scope: "ids", sessionIds: ["main-rename"] });
    });
    assert.equal(linkText(), "Renamed Title");

    // 対象 Session の削除で予約が消えた場合は行を取り除く。
    items = [];
    await act(async () => {
      invalidate({ scope: "ids", sessionIds: ["main-rename"] });
    });
    assert.equal(
      dom.window.document.querySelectorAll(".home-schedule-row").length,
      0,
    );
  } finally {
    await act(async () => {
      root?.unmount();
    });
    cleanup();
  }
});

/** ScheduleDetailDialog と HomeSchedulesPanel で有効期間の作成・変更・解除・秒精度保持・逆転検証・表示を確認する。 */
test("ScheduleDetailDialog creates, edits, preserves precision, clears, and validates schedule active windows", async () => {
  const { dom, cleanup } = setupDom();
  const mainTarget: SessionTarget = {
    kind: "main",
    sessionId: "main-window",
    incarnationId: "inc-window",
  };
  const preciseStart = "2030-08-01T10:00:45.000Z";
  const initialEnd = "2030-12-01T12:00:00.000Z";
  const scheduleId = randomUUID();
  const existingSchedule: SessionSchedule = {
    id: scheduleId,
    target: mainTarget,
    trigger: { kind: "cron", expression: "0 * * * *" },
    startsAt: preciseStart,
    endsAt: initialEnd,
    input: { userMessage: "Windowed cron prompt" },
    registrar: { kind: "user" },
    state: "active",
    pauseReason: null,
    revision: 1,
    nextAt: "2030-08-01T11:00:00.000Z",
    createdAt: "2030-08-01T08:00:00.000Z",
    updatedAt: "2030-08-01T08:00:00.000Z",
    latestRun: null,
  };

  const sentCreates: Array<Record<string, unknown>> = [];
  const sentUpdates: Array<Record<string, unknown>> = [];
  const api: HomeSchedulesApi = {
    /** 予約操作の検証用モック。 */
    executeSessionSchedule: (async (
      operation: SessionScheduleOperation,
      request: unknown,
    ) => {
      if (operation === "list") {
        return {
          ok: true,
          data: { items: [existingSchedule], total: 1, nextOffset: null },
        };
      }
      if (operation === "get") {
        return { ok: true, data: existingSchedule };
      }
      if (operation === "list_runs") {
        return { ok: true, data: { items: [], total: 0, nextOffset: null } };
      }
      if (operation === "create") {
        const req = request as Record<string, unknown>;
        sentCreates.push(req);
        return {
          ok: true,
          data: {
            ...existingSchedule,
            id: String(req.id),
            trigger: req.trigger as SessionSchedule["trigger"],
            startsAt: (req.startsAt as string | null | undefined) ?? null,
            endsAt: (req.endsAt as string | null | undefined) ?? null,
            input: req.input as SessionSchedule["input"],
          },
        };
      }
      if (operation === "update") {
        const req = request as Record<string, unknown>;
        sentUpdates.push(req);
        return {
          ok: true,
          data: {
            ...existingSchedule,
            revision: existingSchedule.revision + 1,
            startsAt:
              req.startsAt !== undefined
                ? (req.startsAt as string | null)
                : existingSchedule.startsAt,
            endsAt:
              req.endsAt !== undefined
                ? (req.endsAt as string | null)
                : existingSchedule.endsAt,
            input:
              (req.input as SessionSchedule["input"]) ?? existingSchedule.input,
          },
        };
      }
      throw new Error(`Unexpected op: ${operation}`);
    }) as SessionScheduleWindowApi["executeSessionSchedule"],
    /** 対象 Session 候補を 1 件返す。 */
    listSessionScheduleTargets: async () => [
      {
        target: mainTarget,
        title: "Window Main",
        parentTitle: null,
        characterName: "Ayame",
        characterIconPath: "",
        isOpen: true,
        updatedAt: "2030-08-01T08:00:00.000Z",
      },
    ],
    /** 表示メタデータを返す。 */
    resolveSessionScheduleTargets: async (targets) =>
      targets.map((target) => ({
        target,
        title: "Window Main",
        parentTitle: null,
        characterName: "Ayame",
        characterIconPath: "",
        exists: true,
        currentIncarnation: true,
      })),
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

  /** React の入力値を DOM イベント経由で変更する。 */
  const setControlValue = async (
    element: HTMLInputElement | HTMLTextAreaElement,
    value: string,
  ) => {
    const prototype =
      element instanceof dom.window.HTMLTextAreaElement
        ? dom.window.HTMLTextAreaElement.prototype
        : dom.window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
    await act(async () => {
      setter?.call(element, value);
      element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      element.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
  };

  let root: Root | undefined;
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(dom.window.document.getElementById("root")!);

    // 1. 一覧に有効期間メタが表示され、詳細画面に Start At / End At が端末タイムゾーンの単一表示で表示される。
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
    const localTimeZoneName = getLocalTimeZoneName();
    const windowMeta = dom.window.document.querySelector(
      ".home-schedule-window",
    );
    assert.equal(
      windowMeta?.textContent,
      `${formatLocalDateTime(preciseStart)} – ${formatLocalDateTime(initialEnd)}`,
    );
    assert.equal(
      windowMeta?.getAttribute("title"),
      `Start ${formatLocalDateTime(preciseStart)} ${localTimeZoneName} · End ${formatLocalDateTime(initialEnd)} ${localTimeZoneName}`,
    );

    const promptButton = dom.window.document.querySelector<HTMLButtonElement>(
      ".home-schedule-prompt-button",
    );
    assert.ok(promptButton);
    await act(async () => {
      promptButton.click();
    });
    /** 詳細ダイアログ内の指定項目行の値を取得する。 */
    const detailPropValue = (label: string) =>
      [
        ...dom.window.document.querySelectorAll<HTMLElement>(
          ".schedule-prop-row",
        ),
      ]
        .find((row) => row.querySelector("dt")?.textContent?.trim() === label)
        ?.querySelector("dd")?.textContent;
    assert.equal(
      detailPropValue("Start At"),
      formatLocalDateTime(preciseStart),
    );
    assert.equal(detailPropValue("End At"), formatLocalDateTime(initialEnd));
    assert.equal(
      detailPropValue("Next Run"),
      formatLocalDateTime("2030-08-01T11:00:00.000Z"),
    );

    // 2. 編集で秒ありの開始日時を保持しつつ、無効な期間（開始＞終了）にすると次回候補を隠し、
    // 終了を Clear で解除すると終了未指定の正常プレビューへ戻り、未変更の startsAt は省略され endsAt: null が送られる。
    const editButton = [
      ...dom.window.document.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.getAttribute("aria-label") === "Edit Schedule");
    assert.ok(editButton);
    await act(async () => {
      editButton.click();
    });
    const editStartInput = dom.window.document.querySelector<HTMLInputElement>(
      "#schedule-form-starts-at",
    )!;
    const editEndInput = dom.window.document.querySelector<HTMLInputElement>(
      "#schedule-form-ends-at",
    )!;
    assert.equal(editStartInput.value, toLocalDateTimeInputValue(preciseStart));
    assert.equal(editStartInput.step, "1");
    assert.equal(editEndInput.step, "");
    const zones = dom.window.document.querySelectorAll(
      "#schedule-form-time-zone",
    );
    assert.equal(zones.length, 1);
    assert.equal(
      zones[0]?.textContent,
      formatLocalTimeZoneForDate(preciseStart),
    );
    const endOffset = formatLocalUtcOffset(new Date(initialEnd));
    assert.equal(
      dom.window.document.querySelector('label[for="schedule-form-ends-at"]')
        ?.textContent,
      endOffset === formatLocalUtcOffset(new Date(preciseStart))
        ? "End At"
        : `End At · ${endOffset}`,
    );
    /** トリガー直下の次回プレビュー欄の文字列を返す。 */
    const triggerPreviewText = () =>
      dom.window.document.querySelector(".schedule-next-preview")
        ?.textContent ?? "";
    assert.equal(
      triggerPreviewText(),
      `Next ${formatLocalDateTime("2030-08-01T11:00:00.000Z")}`,
    );
    const cron = dom.window.document.querySelector<HTMLInputElement>(
      "#schedule-form-cron",
    )!;
    const originalCron = cron.value;
    const winterNext = "2030-12-01T11:00:00.000Z";
    await setControlValue(cron, "0 11 1 12 *");
    assert.equal(
      triggerPreviewText(),
      `Next ${formatLocalDateTime(winterNext)}${endOffset === formatLocalUtcOffset(new Date(preciseStart)) ? "" : ` · ${endOffset}`}`,
    );
    await setControlValue(cron, originalCron);
    await setControlValue(
      editEndInput,
      toLocalDateTimeInputValue("2030-08-01T09:00:00.000Z"),
    );
    assert.equal(triggerPreviewText().includes("Next"), false);
    assert.ok(
      dom.window.document.body.textContent?.includes(
        "Schedule end time must be on or after the start time.",
      ),
    );
    const clearEndButton = dom.window.document.querySelector<HTMLButtonElement>(
      'button[aria-label="Clear End At"]',
    );
    assert.ok(clearEndButton);
    assert.equal(clearEndButton.disabled, false);
    await act(async () => {
      clearEndButton.click();
    });
    assert.equal(clearEndButton.disabled, true);
    assert.equal(
      triggerPreviewText(),
      `Next ${formatLocalDateTime("2030-08-01T11:00:00.000Z")}`,
    );

    const saveButton = [
      ...dom.window.document.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent?.trim() === "Save");
    assert.ok(saveButton);
    await act(async () => {
      saveButton.click();
    });
    assert.equal(sentUpdates.length, 1);
    assert.equal("startsAt" in sentUpdates[0]!, false);
    assert.equal(sentUpdates[0]?.endsAt, null);

    // 2b. 秒ありの開始日時(10:00:45Z)を同じ分の00秒(10:00:00Z)へ直すと変更扱いになり、次回プレビューと保存値が一致する。
    const editAgainButton = [
      ...dom.window.document.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.getAttribute("aria-label") === "Edit Schedule");
    assert.ok(editAgainButton);
    await act(async () => {
      editAgainButton.click();
    });
    const editStartAgain = dom.window.document.querySelector<HTMLInputElement>(
      "#schedule-form-starts-at",
    )!;
    assert.equal(editStartAgain.value, toLocalDateTimeInputValue(preciseStart));
    await setControlValue(
      editStartAgain,
      `${toLocalDateTimeInputValue("2030-08-01T10:00:00.000Z")}:00`,
    );
    assert.equal(
      triggerPreviewText(),
      `Next ${formatLocalDateTime("2030-08-01T10:00:00.000Z")}`,
    );
    const saveAgainButton = [
      ...dom.window.document.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent?.trim() === "Save");
    assert.ok(saveAgainButton);
    await act(async () => {
      saveAgainButton.click();
    });
    assert.equal(sentUpdates.length, 2);
    assert.equal(sentUpdates[1]?.startsAt, "2030-08-01T10:00:00.000Z");

    // 3. 新規作成で逆転範囲は保存を止め、開始=終了に直すと UTC ISO で送信される。
    await act(async () => {
      root!.render(
        <ScheduleDetailDialog
          api={api}
          mode={{ kind: "new", initialTarget: mainTarget }}
          targetOptions={[
            {
              target: mainTarget,
              title: "Window Main",
              parentTitle: null,
              characterName: "Ayame",
              characterIconPath: "",
              isOpen: true,
              updatedAt: "2030-08-01T08:00:00.000Z",
            },
          ]}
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
    const promptTextarea =
      dom.window.document.querySelector<HTMLTextAreaElement>(
        "#schedule-form-prompt",
      )!;
    const cronToggle = [
      ...dom.window.document.querySelectorAll<HTMLButtonElement>(
        ".schedule-trigger-toggle button",
      ),
    ].find((button) => button.textContent?.trim() === "Cron")!;
    await setControlValue(promptTextarea, "Bounded new schedule");
    await act(async () => {
      cronToggle.click();
    });
    const startInput = dom.window.document.querySelector<HTMLInputElement>(
      "#schedule-form-starts-at",
    )!;
    const endInput = dom.window.document.querySelector<HTMLInputElement>(
      "#schedule-form-ends-at",
    )!;
    const localStart = toLocalDateTimeInputValue("2030-09-01T12:00:00.000Z");
    const localEarlier = toLocalDateTimeInputValue("2030-09-01T11:00:00.000Z");
    await setControlValue(startInput, localStart);
    await setControlValue(endInput, localEarlier);
    assert.equal(triggerPreviewText().includes("Next"), false);
    assert.ok(
      dom.window.document.body.textContent?.includes(
        "Schedule end time must be on or after the start time.",
      ),
    );
    const createButton = [
      ...dom.window.document.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent?.trim() === "Create")!;
    await act(async () => {
      createButton.click();
    });
    assert.equal(sentCreates.length, 0);

    // 開始＝終了に揃えると正しい次回が出て送信できる。
    await setControlValue(endInput, localStart);
    assert.equal(
      triggerPreviewText(),
      `Next ${formatLocalDateTime("2030-09-01T12:00:00.000Z")}`,
    );
    await act(async () => {
      createButton.click();
    });
    assert.equal(sentCreates.length, 1);
    assert.equal(sentCreates[0]?.startsAt, "2030-09-01T12:00:00.000Z");
    assert.equal(sentCreates[0]?.endsAt, "2030-09-01T12:00:00.000Z");

    // 4. Chromium の datetime-local 部分入力(value="" かつ validity.badInput=true)で
    // 次回抑止・エラー表示・Clear 維持・dirty 維持・Clear での要素リセットと解除を確認する。
    /** datetime-local の validity.badInput と value を設定して input または keyup イベントを流す。 */
    const setBadDateTimeInput = async (
      element: HTMLInputElement,
      badInput: boolean,
      eventType: "input" | "keyup" = "input",
    ) => {
      const setter = Object.getOwnPropertyDescriptor(
        dom.window.HTMLInputElement.prototype,
        "value",
      )?.set;
      Object.defineProperty(element, "validity", {
        configurable: true,
        value: { ...element.validity, badInput, valid: !badInput },
      });
      await act(async () => {
        setter?.call(element, "");
        element.dispatchEvent(
          eventType === "keyup"
            ? new dom.window.KeyboardEvent("keyup", {
                key: "0",
                bubbles: true,
              })
            : new dom.window.Event("input", { bubbles: true }),
        );
      });
    };

    const dirtyTransitions: boolean[] = [];
    await act(async () => {
      root!.render(
        <ScheduleDetailDialog
          key="new-bad-input"
          api={api}
          mode={{ kind: "new", initialTarget: mainTarget }}
          targetOptions={[
            {
              target: mainTarget,
              title: "Window Main",
              parentTitle: null,
              characterName: "Ayame",
              characterIconPath: "",
              isOpen: true,
              updatedAt: "2030-08-01T08:00:00.000Z",
            },
          ]}
          targetDisplayMap={new Map()}
          targetsPending={false}
          targetsError=""
          onRetryTargets={() => {}}
          onDirtyChange={(dirty) => {
            dirtyTransitions.push(dirty);
          }}
          onChangeMode={() => {}}
          onMutated={() => {}}
          onOpenRunConversation={async () => {}}
          onClose={() => {}}
        />,
      );
    });
    const newEndForBad = dom.window.document.querySelector<HTMLInputElement>(
      "#schedule-form-ends-at",
    )!;
    const clearNewEndBtn = dom.window.document.querySelector<HTMLButtonElement>(
      'button[aria-label="Clear End At"]',
    )!;
    assert.equal(clearNewEndBtn.disabled, true);
    // 空欄から年だけ入力した場合は Chromium が input イベントを出さないため keyup で badInput を検知する。
    await setBadDateTimeInput(newEndForBad, true, "keyup");
    assert.equal(dirtyTransitions.at(-1), true);
    assert.equal(clearNewEndBtn.disabled, false);
    assert.ok(
      dom.window.document.body.textContent?.includes(
        "Enter a valid end date and time.",
      ),
    );
    await act(async () => {
      clearNewEndBtn.click();
    });
    const remountedNewEnd = dom.window.document.querySelector<HTMLInputElement>(
      "#schedule-form-ends-at",
    )!;
    assert.notEqual(remountedNewEnd, newEndForBad);
    assert.equal(clearNewEndBtn.disabled, true);
    assert.equal(dirtyTransitions.at(-1), false);

    // 編集時: End At を不完全入力にすると Next を抑止して保存を止め、Clear End At で無期限プレビューへ戻る。
    await act(async () => {
      root!.render(
        <ScheduleDetailDialog
          api={api}
          mode={{ kind: "edit", schedule: existingSchedule }}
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
    const badEditEnd = dom.window.document.querySelector<HTMLInputElement>(
      "#schedule-form-ends-at",
    )!;
    const clearBadEditEnd =
      dom.window.document.querySelector<HTMLButtonElement>(
        'button[aria-label="Clear End At"]',
      )!;
    await setBadDateTimeInput(badEditEnd, true);
    assert.equal(triggerPreviewText().includes("Next"), false);
    assert.ok(
      dom.window.document.body.textContent?.includes(
        "Enter a valid end date and time.",
      ),
    );
    assert.equal(clearBadEditEnd.disabled, false);
    const saveBlockedBtn = [
      ...dom.window.document.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent?.trim() === "Save")!;
    const updatesBeforeBlocked = sentUpdates.length;
    await act(async () => {
      saveBlockedBtn.click();
    });
    assert.equal(sentUpdates.length, updatesBeforeBlocked);
    await act(async () => {
      clearBadEditEnd.click();
    });
    assert.equal(
      triggerPreviewText(),
      `Next ${formatLocalDateTime("2030-08-01T11:00:00.000Z")}`,
    );

    // 5. ミリ秒末尾ゼロ(.120)を持つ Run At と Start At を編集して Chromium 正規化形式(.12)へ戻しても未変更扱いになる。
    const millisSchedule: SessionSchedule = {
      ...existingSchedule,
      id: randomUUID(),
      trigger: { kind: "once", at: "2030-11-03T06:30:00.120Z" },
      startsAt: "2030-11-03T06:30:00.120Z",
      endsAt: null,
      nextAt: "2030-11-03T06:30:00.120Z",
    };
    await act(async () => {
      root!.render(
        <ScheduleDetailDialog
          api={api}
          mode={{ kind: "edit", schedule: millisSchedule }}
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
    const onceMillisInput = dom.window.document.querySelector<HTMLInputElement>(
      "#schedule-form-once",
    )!;
    const startMillisInput =
      dom.window.document.querySelector<HTMLInputElement>(
        "#schedule-form-starts-at",
      )!;
    const normalizedOnce = toLocalDateTimeInputValue(
      "2030-11-03T06:30:00.120Z",
    ).replace(/0$/, "");
    const shiftedLocal = toLocalDateTimeInputValue("2030-11-03T06:31:00.120Z");
    await setControlValue(onceMillisInput, shiftedLocal);
    await setControlValue(onceMillisInput, normalizedOnce);
    await setControlValue(startMillisInput, shiftedLocal);
    await setControlValue(startMillisInput, normalizedOnce);
    const saveMillisBtn = [
      ...dom.window.document.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent?.trim() === "Save")!;
    const updatesBeforeMillis = sentUpdates.length;
    await act(async () => {
      saveMillisBtn.click();
    });
    assert.equal(sentUpdates.length, updatesBeforeMillis + 1);
    assert.equal("trigger" in sentUpdates.at(-1)!, false);
    assert.equal("startsAt" in sentUpdates.at(-1)!, false);
  } finally {
    await act(async () => {
      root?.unmount();
    });
    cleanup();
  }
});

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
    // 変更通知が届いても削除済み終端履歴に余計な get エラーは重ならず、Reveal は disabled になる。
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
      true,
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
