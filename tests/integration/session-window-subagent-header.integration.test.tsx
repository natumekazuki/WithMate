import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import type { SentDelivery } from "../../src/chat/conversation/use-sent-deliveries.js";
import { createPendingLiveSessionRunState } from "../../src/chat/runtime/session-live-run-state.js";
import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import { getSessionIncarnationId } from "../../src-shared/session/session-state.js";
import { sentInstructionReaderFixture } from "../renderer/sent-instruction-reader-fixture.js";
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
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    offsetHeight: { /** DOM fixture の表示高を固定する。 */ get: () => 720 },
    clientHeight: {
      /** DOM fixture の履歴の表示範囲を固定する。 */ get: () => 720,
    },
  });
  const api = loadBenchmarkWindowApi(["--benchmark-auxiliary-count=2"]);
  const main = (await api.getSession("benchmark-main"))!;
  main.incarnationId = "benchmark-main-incarnation";
  main.messages = [
    { role: "user", text: "Give the child a task.", historyIndex: 0 },
    { role: "assistant", text: "The task was sent.", historyIndex: 1 },
  ];
  main.messageCount = main.messages.length;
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
  const delivery: SentDelivery = {
    receiptId: "main-child-initial",
    sequence: 1,
    sourceTurnId: "main-turn",
    sourceMessageSeq: 1,
    target: {
      kind: "auxiliary",
      sessionId: mainChild.id,
      incarnationId: mainChild.createdAt,
      mainSessionId: main.id,
      mainIncarnationId: main.incarnationId,
    },
    text: "A task sent to the child.",
    state: "completed",
    origin: {
      kind: "session",
      actorKind: "main",
      actorSessionId: main.id,
      actorIncarnationId: main.incarnationId,
      operation: "send",
      actorSnapshot: {
        sessionTitle: main.taskTitle,
        character: { id: "parent", name: "Parent Agent", iconPath: "" },
      },
      targetSessionId: mainChild.id,
      targetIncarnationId: mainChild.createdAt,
      targetSnapshot: {
        sessionTitle: mainChild.title,
        character: { id: "child", name: "Child", iconPath: "" },
      },
    },
  };
  let mainChildCreated = false;
  let failAuxiliaryChildRead = true;
  const invalidationListeners = new Set<
    Parameters<WithMateWindowApi["subscribeSessionInvalidation"]>[0]
  >();
  const statusListeners = new Set<
    Parameters<WithMateWindowApi["subscribeLiveSessionRunStatus"]>[0]
  >();
  api.subscribeSessionInvalidation = (listener) => {
    invalidationListeners.add(listener);
    return () => invalidationListeners.delete(listener);
  };
  api.subscribeLiveSessionRunStatus = (listener) => {
    statusListeners.add(listener);
    return () => statusListeners.delete(listener);
  };
  /** Main に ALL と初期会話を表示し、履歴選択が戻ることを確認する。 */
  api.readSessionExecution = (async (
    owner: string,
    operation: string,
    request: unknown,
  ) =>
    operation === "read_conversation_threads"
      ? { ok: true, initialMessageIndexes: [0, 1], children: [] }
      : operation === "read_turn_input_display" &&
          owner === main.id &&
          JSON.stringify(request) ===
            JSON.stringify({ target: delivery.target, messageSeq: 0 })
        ? { ok: true, origin: delivery.origin, text: delivery.text }
        : (sentInstructionReaderFixture([delivery], operation, request) ?? {
            ok: false,
            message: "No saved execution",
          })) as WithMateWindowApi["readSessionExecution"];
  const childMessages = [
    { role: "user" as const, text: delivery.text, historyIndex: 0 },
    { role: "assistant" as const, text: "Done.", historyIndex: 1 },
  ];
  api.getConversationPage = async (id) => ({
    sessionId: id,
    incarnationId:
      id === main.id ? getSessionIncarnationId(main) : manual.createdAt,
    messages:
      id === main.id ? main.messages : id === mainChild.id ? childMessages : [],
    startIndex: 0,
    totalCount:
      id === main.id
        ? main.messages.length
        : id === mainChild.id
          ? childMessages.length
          : 0,
  });
  const windowsOpened: Parameters<WithMateWindowApi["openSession"]>[] = [];
  api.openSession = async (...args) => {
    windowsOpened.push(args);
  };
  api.listAuxiliarySessions = async (id, caller) =>
    caller
      ? caller.kind === "auxiliary"
        ? [auxChild]
        : mainChildCreated
          ? [
              {
                ...mainChild,
                initialRequestExcerpt: "A task sent to the child.",
              },
              {
                ...mainChild,
                id: "same-name",
                initialRequestExcerpt: "Another task.",
              },
            ]
          : []
      : (await list(id)).map((entry) => ({ ...entry, preview: entry.title }));
  api.getAuxiliarySession = async (id) => {
    if (id === auxChild.id && failAuxiliaryChildRead) {
      failAuxiliaryChildRead = false;
      throw new Error("Child history read failed");
    }
    const child = [mainChild, auxChild].find((entry) => entry.id === id);
    const original = await get(child ? manual.id : id);
    return child && original
      ? {
          ...original,
          ...child,
          messages: child === mainChild ? childMessages : [],
          messageCount: child === mainChild ? childMessages.length : 0,
        }
      : original;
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
      /** 子を開く前後で、共通操作の表示内容と操作可否を比べる。 */
      const composerControls = () => {
        const composer = find(".composer");
        return [
          ...[
            '[aria-label="Model"]',
            '[aria-label="Approval"]',
            ".composer-instructions-trigger",
            '[aria-label="Attach"]',
            '[title="Template"]',
            '[title="Skill"]',
            '[title="Add Directory"]',
            '[title="Add Directory By Path"]',
          ].map((selector) =>
            find<HTMLButtonElement | HTMLSelectElement>(selector, composer),
          ),
          ...composer.querySelectorAll<HTMLButtonElement | HTMLSelectElement>(
            '[aria-label="Sandbox"], [aria-label="Reasoning depth"], [aria-label="Speed"], [aria-label^="Additional Directories:"], [aria-label="Chat target"] button',
          ),
        ].map((control) => ({
          label: control.getAttribute("aria-label") ?? control.title,
          value:
            control instanceof dom.window.HTMLSelectElement
              ? control.value
              : control.textContent,
          selected: control.getAttribute("aria-pressed"),
          disabled: control.disabled,
        }));
      };
      const callerControls = composerControls();
      await click(find<HTMLButtonElement>('[aria-label="Subagents"]', header));
      if (caller === "Main") {
        assert.match(
          find(".managed-subagent-list", header).textContent!,
          /No Subagents/,
        );
        await act(async () => {
          mainChildCreated = true;
          for (const listener of invalidationListeners) {
            listener({ scope: "ids", sessionIds: [main.id] });
          }
        });
        assert.match(
          find(".managed-subagent-list").textContent!,
          /Another task/,
        );
      } else {
        assert.equal(
          find(".managed-subagent-list small", header).textContent,
          "Running",
        );
        await act(async () => {
          for (const listener of statusListeners) {
            listener(child.id, { runState: "running", approvalPending: true });
          }
        });
        assert.equal(
          find(".managed-subagent-list small", header).textContent,
          "Needs Input",
        );
      }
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
      assert.deepEqual(
        composerControls(),
        callerControls.map((control) => ({ ...control, disabled: true })),
      );
      if (caller === "Main") {
        assert.match(document.body.textContent!, /Parent Agent/);
        await click(
          find<HTMLButtonElement>(
            '[aria-label="Collapse all completed messages"]',
          ),
        );
        assert.match(
          find(".message-card.is-collapsed").textContent!,
          /A task sent to the child|Done\./,
        );
        await act(async () =>
          back.dispatchEvent(
            new dom.window.KeyboardEvent("keydown", {
              key: "Escape",
              bubbles: true,
            }),
          ),
        );
      } else {
        const historyError = find(".conversation-page-feedback");
        assert.equal(
          find('[role="alert"]', historyError).textContent,
          "Child history read failed",
        );
        await click(find<HTMLButtonElement>("button", historyError));
        assert.equal(
          document.querySelector(".conversation-page-feedback"),
          null,
        );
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
      assert.deepEqual(composerControls(), callerControls);
      if (caller === "Main") {
        assert.equal(
          document.querySelector(
            '[aria-label="Expand all completed messages"]',
          ),
          null,
        );
      }
      assert.equal(
        document.activeElement,
        find('[aria-label="Subagents"]', header),
      );
    }
    const opposite = find('[aria-label="Auxiliary conversation"]');
    const link = find<HTMLButtonElement>(
      `[aria-label="Open Recipient: ${mainChild.title}"]`,
    );
    await click(link);
    assert.equal(
      find("h2.managed-subagent-title").textContent,
      mainChild.title,
    );
    assert.equal(find('[aria-label="Auxiliary conversation"]'), opposite);
    assert.deepEqual(windowsOpened, []);
    await click(find<HTMLButtonElement>('[aria-label="Back to Caller"]'));
    assert.equal(find('[aria-label="Auxiliary conversation"]'), opposite);
  } finally {
    await act(async () => root.unmount());
    closeDom();
  }
});
