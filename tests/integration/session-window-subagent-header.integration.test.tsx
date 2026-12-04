import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createPendingLiveSessionRunState } from "../../src/chat/runtime/session-live-run-state.js";
import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import { getSessionIncarnationId } from "../../src-shared/session/session-state.js";
import {
  createSessionWindowDom,
  loadBenchmarkWindowApi,
  loadSessionWindowApp,
} from "../support/session-window-fixture.js";

/** Main と Auxiliary の各列で、子を開いた列だけを切り替え、戻っても履歴選択と草稿を失わない。 */
test("managed Subagent headers preserve the caller's conversation and draft", async () => {
  const { dom, closeDom } = createSessionWindowDom("http");
  const { document } = dom.window;
  dom.window.localStorage.setItem(
    "withmate:auxiliary-workspace:benchmark-main",
    JSON.stringify({ selectedId: "benchmark-aux-1", widthRatio: 0.5 }),
  );
  Object.defineProperty(dom.window.HTMLElement.prototype, "scrollIntoView", {
    /** DOM fixture では表示領域のサイズを計測しない。 */
    value() {},
  });
  const api = loadBenchmarkWindowApi(["--benchmark-auxiliary-count=2"]);
  const main = (await api.getSession("benchmark-main"))!;
  main.incarnationId = "benchmark-main-incarnation";
  const list = api.listAuxiliarySessions;
  const get = api.getAuxiliarySession;
  const [manual] = await list("benchmark-main");
  const mainChild = { ...manual, id: "managed-main", title: "Main's child" };
  const auxChild = {
    ...manual,
    id: "managed-aux",
    title: "Auxiliary's child",
    runState: "running" as const,
  };
  /** Main に ALL と初期会話を表示し、履歴選択が戻ることを確認する。 */
  api.readSessionExecution = (async (_id: string, operation: string) =>
    operation === "read_conversation_threads"
      ? { ok: true, initialMessageIndexes: [], children: [] }
      : {
          ok: false,
          message: "No saved execution",
        }) as WithMateWindowApi["readSessionExecution"];
  api.getConversationPage = async (id) => ({
    sessionId: id,
    incarnationId:
      id === main.id ? getSessionIncarnationId(main) : manual.createdAt,
    messages: [],
    startIndex: 0,
    totalCount: 0,
  });
  api.listAuxiliarySessions = async (id, caller) =>
    caller
      ? [caller.kind === "main" ? mainChild : auxChild]
      : (await list(id)).map((entry) => ({ ...entry, preview: entry.title }));
  api.getAuxiliarySession = async (id) => {
    const child = [mainChild, auxChild].find((entry) => entry.id === id);
    const original = await get(child ? manual.id : id);
    return child && original ? { ...original, ...child } : original;
  };
  api.getLiveSessionRun = async (id) =>
    id === auxChild.id
      ? {
          ...createPendingLiveSessionRunState({ id, threadId: "" }),
          runState: "running",
          sessionTurnId: "42",
        }
      : null;
  const stops: Parameters<WithMateWindowApi["cancelAuxiliarySessionRun"]>[0][] =
    [];
  api.cancelAuxiliarySessionRun = async (request) => {
    stops.push(request);
  };
  Object.defineProperty(dom.window, "withmate", { value: api });
  const { createRoot } = await import("react-dom/client");
  const App = await loadSessionWindowApp();
  const root = createRoot(document.getElementById("root")!);
  /** 同じラベルが複数ある場合は対象列内から選ぶ。 */
  const find = <T extends Element>(
    selector: string,
    scope: ParentNode = document,
  ): T => {
    const node = scope.querySelector<T>(selector);
    assert.ok(node, selector);
    return node;
  };
  /** ハンドラと非同期表示の更新を待ってから次の操作へ進む。 */
  const click = (node: HTMLElement) => act(async () => node.click());
  try {
    await act(async () => root.render(<App />));
    for (const [caller, other, child] of [
      ["Main", "Auxiliary", mainChild],
      ["Auxiliary", "Main", auxChild],
    ] as const) {
      const selector = `[aria-label="${caller} conversation"]`;
      const otherSelector = `[aria-label="${other} conversation"]`;
      // 既定とは異なる履歴枠を選び、復帰時に選び直されないことを確かめる。
      const originalLabel = find(
        `${selector} .session-switcher-current`,
      ).textContent;
      await click(find<HTMLButtonElement>(`${selector} [aria-label="Next"]`));
      const target = Array.from(
        document.querySelectorAll<HTMLButtonElement>(
          ".concurrent-chat-target-dock button",
        ),
      ).find((button) => button.textContent === caller);
      assert.ok(target);
      await click(target);
      const header = find(selector).parentElement!;
      const opposite = find(otherSelector);
      const selected = find(".session-switcher-current", header).textContent;
      assert.notEqual(selected, originalLabel);
      const message = find<HTMLTextAreaElement>(
        'textarea[aria-label="Message"]',
      );
      const draft = `Draft for ${caller}`;
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          dom.window.HTMLTextAreaElement.prototype,
          "value",
        )!.set!.call(message, draft);
        message.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      });
      await click(find<HTMLButtonElement>('[aria-label="Subagents"]', header));
      await click(
        find<HTMLButtonElement>(".managed-subagent-list > button", header),
      );
      assert.equal(header.querySelector(selector), null);
      assert.equal(
        header.querySelector('[aria-label="Previous"], [aria-label="Next"]'),
        null,
      );
      assert.equal(find(otherSelector), opposite);
      const back = find<HTMLButtonElement>(
        '[aria-label="Back to Caller"]',
        header,
      );
      const heading = find("h2", header);
      assert.equal(back.nextElementSibling, heading);
      assert.equal(heading.textContent, child.title);
      assert.equal(document.activeElement, back);
      assert.equal(
        find<HTMLTextAreaElement>('textarea[aria-label="Message"]').disabled,
        true,
      );
      assert.equal(
        find<HTMLButtonElement>(".composer-send-control button").disabled,
        true,
      );
      if (caller === "Main") {
        await act(async () =>
          back.dispatchEvent(
            new dom.window.KeyboardEvent("keydown", {
              key: "Escape",
              bubbles: true,
            }),
          ),
        );
      } else {
        await click(
          find<HTMLButtonElement>(".session-action-dock-cancel-slot button"),
        );
        assert.equal(stops.at(-1)?.sessionId, child.id);
        await click(back);
      }
      assert.equal(
        find(".session-switcher-current", header).textContent,
        selected,
      );
      assert.equal(
        find<HTMLTextAreaElement>('textarea[aria-label="Message"]').value,
        draft,
      );
      assert.equal(target.getAttribute("aria-pressed"), "true");
      assert.equal(
        document.activeElement,
        find('[aria-label="Subagents"]', header),
      );
    }
  } finally {
    await act(async () => root.unmount());
    closeDom();
  }
});
