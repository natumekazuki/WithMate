import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { getSessionIncarnationId } from "../../src-shared/session/session-state.js";
import type { OpenScheduleRunConversationRequest } from "../../src-shared/session/session-schedule-window-contract.js";
import {
  createSessionWindowDom,
  loadBenchmarkWindowApi,
  loadSessionWindowApp,
} from "../support/session-window-fixture.js";

// @test-value v2
// kind = "contract"
// claim = "予約履歴からの Turn 遷移は Window で最後に受理した要求だけが結果を表示し、Turn を指定しない遷移も前の照会を失効させ、購読の張り替え後も最新要求を完了する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/932" }
// fault = "Session 名リンクの遷移で前の Turn 照会を失効させない、または購読の cleanup で受信済みの最新要求の結果を捨てる"
// observable = "実SessionWindowAppの遷移後に表示される Turn 照会エラーの有無"
// observation_boundary = "consumer"
// scope = "SessionWindowApp の subscribeOpenScheduleRunConversation と get_execution 照会。IPCはfixture"
// lifecycle = "permanent"
// @end-test-value
/** 予約履歴からの Turn 遷移で、後から受理した遷移が前の照会結果を失効させ、購読を張り替えても最新要求の結果を表示することを確かめる。 */
test(
  "schedule run navigation applies only the latest accepted request across resubscription",
  { timeout: 15_000 },
  async () => {
    const { dom, closeDom } = createSessionWindowDom("https");
    dom.window.HTMLElement.prototype.scrollIntoView = function () {};
    dom.window.HTMLElement.prototype.scrollTo = function () {};
    const api = loadBenchmarkWindowApi();
    const main = (await api.getSession("benchmark-main"))!;
    const target = {
      kind: "main" as const,
      sessionId: main.id,
      incarnationId: getSessionIncarnationId(main),
    };
    const listeners = new Set<
      (request: OpenScheduleRunConversationRequest) => void
    >();
    let subscriptions = 0;
    api.subscribeOpenScheduleRunConversation = (listener) => {
      subscriptions += 1;
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    };
    /** 現在購読中の全リスナーへ遷移要求を配る。 */
    const navigate = async (request: OpenScheduleRunConversationRequest) => {
      await act(async () => {
        for (const listener of [...listeners]) listener(request);
      });
    };
    const originalListAuxiliarySessions = api.listAuxiliarySessions;
    const baseAuxSummaries = await originalListAuxiliarySessions(main.id);
    let includeNewAuxiliary = false;
    api.listAuxiliarySessions = async (parentSessionId, caller) => {
      const list = await originalListAuxiliarySessions(parentSessionId, caller);
      if (!includeNewAuxiliary || caller) return list;
      const template = list[0] ?? baseAuxSummaries[0];
      if (!template) return list;
      return [
        ...list,
        {
          ...template,
          id: "benchmark-aux-not-loaded",
          title: "Loaded Auxiliary",
          updatedAt: "2026-12-10T21:00:00.000Z",
        },
      ];
    };
    const lookups = new Map<
      string,
      (result: { ok: false; message: string }) => void
    >();
    const readExecution = api.readSessionExecution;
    api.readSessionExecution = (async (
      owner: string,
      operation: string,
      request: unknown,
    ) => {
      if (operation !== "get_execution")
        return readExecution(owner, operation as never, request as never);
      const turnId = (request as { turnId: string }).turnId;
      return new Promise((resolve) => {
        lookups.set(turnId, resolve as never);
      });
    }) as typeof api.readSessionExecution;
    Object.defineProperty(dom.window, "withmate", { value: api });
    const { createRoot } = await import("react-dom/client");
    const App = await loadSessionWindowApp();
    const container = dom.window.document.getElementById("root")!;
    const root = createRoot(container);
    try {
      await act(async () => root.render(<App />));
      assert.ok(listeners.size > 0);

      // 1. Turn 照会中に Turn を指定しない遷移が来たら、前の照会結果は表示しない。
      await navigate({ target, turnId: "70" });
      await navigate({ target, turnId: null });
      await act(async () => {
        lookups.get("70")?.({ ok: false, message: "Stale lookup for 70." });
      });
      assert.doesNotMatch(container.textContent ?? "", /Stale lookup for 70/);

      // 2. 新しい Turn 遷移の後で古い照会が返っても表示せず、最新の照会結果だけを表示する。
      await navigate({ target, turnId: "71" });
      await navigate({ target, turnId: "72" });
      await act(async () => {
        lookups.get("71")?.({ ok: false, message: "Stale lookup for 71." });
      });
      assert.doesNotMatch(container.textContent ?? "", /Stale lookup for 71/);
      await act(async () => {
        lookups.get("72")?.({ ok: false, message: "Latest lookup for 72." });
      });
      assert.match(container.textContent ?? "", /Latest lookup for 72/);

      // 3. 照会中に購読が張り替わっても、受理済みの最新要求の結果は表示する。
      // 一覧に未取得の Auxiliary を選ぶと概要の再取得で選択処理が更新され、遷移の購読が張り替わる。
      const auxTarget = {
        kind: "auxiliary" as const,
        sessionId: "benchmark-aux-not-loaded",
        incarnationId: "aux-inc",
        mainSessionId: target.sessionId,
        mainIncarnationId: target.incarnationId,
      };
      const subscriptionsBefore = subscriptions;
      includeNewAuxiliary = true;
      await navigate({ target: auxTarget, turnId: "73" });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      assert.ok(
        subscriptions > subscriptionsBefore,
        "Auxiliary 概要の再取得後に遷移購読が張り替わること",
      );
      await act(async () => {
        lookups.get("73")?.({ ok: false, message: "Latest lookup for 73." });
      });
      assert.match(container.textContent ?? "", /Latest lookup for 73/);
    } finally {
      await act(async () => root.unmount());
      closeDom();
    }
  },
);
