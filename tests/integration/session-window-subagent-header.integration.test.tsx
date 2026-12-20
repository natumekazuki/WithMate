import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { ManagedSubagentSwitcher } from "../../src/chat/managed-subagent-switcher.js";
import type { SentDelivery } from "../../src/chat/conversation/use-sent-deliveries.js";
import { createPendingLiveSessionRunState } from "../../src/chat/runtime/session-live-run-state.js";
import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import { getSessionIncarnationId } from "../../src-shared/session/session-state.js";
import type { SessionTurnQueueReceipt } from "../../src-shared/session/session-turn-queue.js";
import { MANAGED_SUBAGENT_RESULT_PREFIX } from "../../src-shared/session/managed-subagent-delivery.js";
import { sentInstructionReaderFixture } from "../renderer/sent-instruction-reader-fixture.js";
import {
  createSessionWindowDom,
  loadBenchmarkWindowApi,
  loadSessionWindowApp,
} from "../support/session-window-fixture.js";

/** 取得に失敗しても候補を保持し、別 portal の診断を閉じてから一覧へ戻れる。 */
test("managed Subagent list keeps its candidates and focus through error details and retry", async () => {
  const { dom, closeDom } = createSessionWindowDom("http");
  const { document } = dom.window;
  const api = loadBenchmarkWindowApi(["--benchmark-auxiliary-count=2"]);
  const [child] = await api.listAuxiliarySessions("benchmark-main");
  assert.ok(child);
  const diagnostic = "Managed list fixture was unavailable.";
  const invalidations = new Set<
    Parameters<WithMateWindowApi["subscribeSessionInvalidation"]>[0]
  >();
  let failing = false;
  /** 保存済み候補は変えず、取得要求だけを失敗と回復に切り替える。 */
  api.listAuxiliarySessions = async () => {
    if (failing) throw new Error(diagnostic);
    return [child];
  };
  /** 本番と同じ一覧の再取得入口を押すため、購読先を保持する。 */
  api.subscribeSessionInvalidation = (listener) => {
    invalidations.add(listener);
    return () => invalidations.delete(listener);
  };
  /** 子の実行状態は変えず、一覧の取得結果だけを切り替える。 */
  api.subscribeLiveSessionRunStatus = () => () => {};
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root")!);
  /** 操作名や役割で実際に描画したコントロールを探す。 */
  const find = <T extends HTMLElement>(selector: string): T => {
    const item = document.querySelector<T>(selector);
    assert.ok(item, selector);
    return item;
  };
  /** Escape をフォーカス中の領域から伝播させる。 */
  async function escape(element: HTMLElement) {
    await act(async () => {
      element.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
        }),
      );
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    });
  }
  try {
    await act(async () =>
      root.render(
        <ManagedSubagentSwitcher
          api={api}
          caller={{
            kind: "main",
            sessionId: "benchmark-main",
            incarnationId: "benchmark-incarnation",
          }}
          child={child}
          onSelect={() => assert.fail("list actions must not switch the child")}
        />,
      ),
    );
    const title = find<HTMLButtonElement>(".session-switcher-current");
    await act(async () => {
      title.click();
      failing = true;
      for (const invalidate of invalidations) {
        invalidate({ scope: "ids", sessionIds: ["benchmark-main"] });
      }
    });
    const list = find('[role="listbox"]');
    const option = find('[role="option"]');
    const details = find<HTMLButtonElement>(
      'button[aria-label="Subagent List Error"]',
    );
    assert.match(find('[role="alert"]').textContent!, /Subagent List Error/);
    assert.doesNotMatch(list.textContent!, new RegExp(diagnostic));
    await act(async () => details.click());
    const dialog = find('[role="dialog"]');
    const paragraph = find('[role="dialog"] p');
    assert.equal(paragraph.textContent, diagnostic);
    await act(async () =>
      paragraph.dispatchEvent(
        new dom.window.MouseEvent("pointerdown", { bubbles: true }),
      ),
    );
    assert.ok(list.isConnected);
    const close = find<HTMLButtonElement>(
      'button[aria-label="Close Error Details"]',
    );
    await act(async () => {
      close.dispatchEvent(
        new dom.window.MouseEvent("pointerdown", { bubbles: true }),
      );
      close.click();
    });
    assert.equal(dialog.isConnected, false);
    assert.ok(
      document.activeElement === details,
      "Close restores the details trigger",
    );
    await act(async () => details.click());
    await escape(find('[role="dialog"]'));
    assert.equal(document.querySelector('[role="dialog"]'), null);
    assert.ok(list.isConnected);
    assert.ok(
      document.activeElement === details,
      "Escape restores the details trigger",
    );
    await escape(details);
    assert.equal(list.isConnected, false);
    assert.ok(
      document.activeElement === title,
      "The second Escape restores the list trigger",
    );

    await act(async () => title.click());
    await act(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    });
    const recoveredList = find('[role="listbox"]');
    const retained = find('[role="option"]');
    assert.equal(retained.textContent, option.textContent);
    const retry = find<HTMLButtonElement>('button[aria-label="Retry"]');
    assert.equal(retry.textContent, "↻");
    await act(async () => {
      retry.focus();
      failing = false;
      retry.click();
    });
    assert.equal(recoveredList.querySelector('[role="alert"]'), null);
    assert.ok(
      find('[role="option"]') === retained,
      "The existing candidate stays mounted",
    );
    assert.ok(
      document.activeElement === recoveredList,
      "Retry keeps focus in the list",
    );
  } finally {
    await act(async () => root.unmount());
    closeDom();
  }
});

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
  ];
  const list = api.listAuxiliarySessions;
  const get = api.getAuxiliarySession;
  const [manual] = await list("benchmark-main");
  const mainChild = { ...manual, id: "managed-main", title: "Main's child" };
  const sameTitleChild = { ...mainChild, id: "same-name" };
  const auxChild = {
    ...manual,
    id: "managed-aux",
    title: "Auxiliary's child",
    runState: "running" as const,
  };
  const delivery: SentDelivery & { managedCall: true } = {
    receiptId: "main-child-initial",
    sequence: 1,
    sourceTurnId: "main-turn",
    sourceMessageSeq: 3,
    target: {
      kind: "auxiliary",
      sessionId: mainChild.id,
      incarnationId: mainChild.createdAt,
      mainSessionId: main.id,
      mainIncarnationId: main.incarnationId,
    },
    text: "A task sent to the child.",
    state: "completed",
    managedCall: true,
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
        character: {
          id: "child",
          name: "Child",
          iconPath: "C:/fixtures/returned-child-a.png",
        },
      },
    },
  };
  const resultRows = [
    mainChild,
    sameTitleChild,
    mainChild,
    { ...mainChild, createdAt: "replaced-generation" },
  ].map((child, index) => ({
    childSessionId: child.id,
    childIncarnationId: child.createdAt,
    turnId: String(index + 10),
    requestId: null,
    provider: child.provider,
    title: child.title,
    status: ["failed", "canceled", "completed", "completed"][index],
    response: `Result from managed child ${index + 1}.`,
  }));
  const managedReturns = [resultRows.slice(0, 3), resultRows.slice(3)];
  main.messages.push(
    ...managedReturns.map((rows, index) => ({
      role: "user" as const,
      text: MANAGED_SUBAGENT_RESULT_PREFIX + JSON.stringify(rows),
      historyIndex: index + 1,
      turnInput: {
        turnId: delivery.sourceTurnId,
        nativeTurnId: "native-caller-turn",
        queueId: `managed-return-${index}`,
        state: "confirmed" as const,
        attachments: [],
      },
    })),
    { role: "assistant", text: "The task was sent.", historyIndex: 3 },
  );
  main.messageCount = main.messages.length;
  const childMessages = [
    { role: "user" as const, text: delivery.text, historyIndex: 0 },
    { role: "assistant" as const, text: "Done.", historyIndex: 1 },
  ];
  const secondMessages = [
    {
      role: "assistant" as const,
      text: "Other managed child.",
      historyIndex: 0,
    },
  ];
  const auxiliaryChildMessages: typeof main.messages = [];
  const queueListeners = new Set<
    Parameters<WithMateWindowApi["onSessionTurnQueueChanged"]>[0]
  >();
  const accepted: SessionTurnQueueReceipt[] = [];
  api.listSessionTurnQueue = async (id) =>
    structuredClone(
      accepted.filter(
        ({ sessionId, state }) => sessionId === id && state !== "canceled",
      ),
    );
  api.getSessionTurnQueueReceipt = async (id, requestId) =>
    accepted.find(
      (receipt) => receipt.sessionId === id && receipt.requestId === requestId,
    ) ?? null;
  api.onSessionTurnQueueChanged = (listener) => {
    queueListeners.add(listener);
    return () => queueListeners.delete(listener);
  };
  /** 実行中の子に対する保存済み受付を順番に追加し、履歴更新を伴わず通知する。 */
  const enqueueFollowUp = (text: string) => {
    const sequence = accepted.length + 1;
    const id = `follow-up-${sequence}`;
    const receipt: SessionTurnQueueReceipt = {
      id,
      sessionId: auxChild.id,
      incarnationId: auxChild.createdAt,
      requestId: id,
      sequence,
      queuePosition: sequence,
      state: "queued",
      captured: {
        request: {
          clientRequestId: id,
          userMessage: text,
          executionOptions: captureSessionExecutionOptions(main),
        },
        provider: auxChild.provider,
        workspacePath: main.workspacePath,
        attachments: [],
      },
      turnId: null,
      userMessageSeq: null,
      reason: null,
      releasedAt: null,
      createdAt: auxChild.createdAt,
      updatedAt: auxChild.createdAt,
    };
    accepted.push(receipt);
    for (const listener of queueListeners) listener(auxChild.id);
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
  const savedResultSources = new Map(
    managedReturns.map((rows, index) => [
      JSON.stringify({
        target: {
          kind: "main",
          sessionId: main.id,
          incarnationId: main.incarnationId,
        },
        receiptId: `managed-return-${index}`,
      }),
      rows,
    ]),
  );
  /** Main に ALL と初期会話を表示し、履歴選択が戻ることを確認する。 */
  api.readSessionExecution = (async (
    owner: string,
    operation: string,
    request: unknown,
  ) =>
    operation === "read_conversation_threads"
      ? { ok: true, initialMessageIndexes: [0, 1, 2, 3], children: [] }
      : operation === "read_turn_input_display" &&
          savedResultSources.has(JSON.stringify(request))
        ? {
            ok: true,
            managedResultSenders: [
              {
                childSessionId: sameTitleChild.id,
                childIncarnationId: sameTitleChild.createdAt,
                name: "Other Child",
                iconPath: "C:/fixtures/returned-child-b.png",
                theme: null,
              },
            ],
            origin: {
              kind: "session",
              operation: "send",
              actorKind: "auxiliary",
              actorSessionId: mainChild.id,
              actorIncarnationId: savedResultSources.get(
                JSON.stringify(request),
              )![0].childIncarnationId,
              actorMainSessionId: main.id,
              actorSnapshot: delivery.origin.targetSnapshot,
              targetSessionId: main.id,
              targetIncarnationId: main.incarnationId,
              subagentResults: savedResultSources.get(JSON.stringify(request)),
            },
          }
        : operation === "read_turn_input_display" &&
            owner === main.id &&
            JSON.stringify(request) ===
              JSON.stringify({ target: delivery.target, messageSeq: 0 })
          ? {
              ok: true,
              origin: delivery.origin,
              text: delivery.text,
              managedCall: true,
            }
          : (sentInstructionReaderFixture([delivery], operation, request) ?? {
              ok: false,
              message: "No saved execution",
            })) as WithMateWindowApi["readSessionExecution"];
  /** 同じタイトルの子も、保存 ID に対応する本文で判別する。 */
  const messagesFor = (id: string) =>
    id === main.id
      ? main.messages
      : id === mainChild.id
        ? childMessages
        : id === sameTitleChild.id
          ? secondMessages
          : id === auxChild.id
            ? auxiliaryChildMessages
            : [];
  api.getConversationPage = async (id) => ({
    sessionId: id,
    incarnationId:
      id === main.id ? getSessionIncarnationId(main) : manual.createdAt,
    messages: messagesFor(id),
    startIndex: 0,
    totalCount: messagesFor(id).length,
  });
  const windowsOpened: Parameters<WithMateWindowApi["openSession"]>[] = [];
  api.openSession = async (...args) => {
    windowsOpened.push(args);
  };
  let openInOwner:
    | Parameters<WithMateWindowApi["subscribeAuxiliarySessionNavigation"]>[0]
    | undefined;
  /** 既存の親 Window が Monitor から受け取る操作を再現する。 */
  api.subscribeAuxiliarySessionNavigation = (listener) => {
    openInOwner = listener;
    return () => {};
  };
  api.listAuxiliarySessions = async (id, caller) =>
    caller
      ? caller.kind === "auxiliary"
        ? [auxChild]
        : mainChildCreated
          ? [mainChild, sameTitleChild]
          : []
      : (await list(id)).map((entry) => ({ ...entry, preview: entry.title }));
  api.getAuxiliarySession = async (id) => {
    if (id === auxChild.id && failAuxiliaryChildRead) {
      failAuxiliaryChildRead = false;
      throw new Error("Child history read failed");
    }
    const child = [mainChild, sameTitleChild, auxChild].find(
      (entry) => entry.id === id,
    );
    const original = await get(child ? manual.id : id);
    return child && original
      ? {
          ...original,
          ...child,
          messages: messagesFor(id),
          messageCount: messagesFor(id).length,
        }
      : original;
  };
  let pendingApproval = false;
  const approvals: Parameters<WithMateWindowApi["resolveLiveApproval"]>[] = [];
  /** 実承認をせず、閲覧先のどの要求へ判断が届いたか記録する。 */
  api.resolveLiveApproval = async (...args) => {
    approvals.push(args);
  };
  api.getLiveSessionRun = async (id) =>
    id === auxChild.id
      ? {
          ...createPendingLiveSessionRunState({ id, threadId: "" }),
          runState: "running",
          sessionTurnId: "42",
          approvalRequest: pendingApproval
            ? {
                requestId: "child-approval",
                provider: "codex",
                kind: "shell",
                title: "Review the command",
                summary: "Read a fixture",
                details: "",
                warning: "",
                decisionMode: "direct-decision",
              }
            : null,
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
        assert.equal(find('[role="listbox"]', header).textContent, "");
        await act(async () => {
          mainChildCreated = true;
          for (const listener of invalidationListeners) {
            listener({ scope: "ids", sessionIds: [main.id] });
          }
        });
        assert.deepEqual(
          [...header.querySelectorAll(".session-switcher-option-label")].map(
            (option) => option.textContent,
          ),
          [mainChild.title, sameTitleChild.title],
        );
      } else {
        assert.equal(
          find(
            '[role="option"] .home-monitor-status-icon',
            header,
          ).getAttribute("aria-label"),
          "Running",
        );
        await act(async () => {
          for (const listener of statusListeners) {
            listener(child.id, { runState: "running", approvalPending: true });
          }
        });
        assert.equal(
          find(
            '[role="option"] .home-monitor-status-icon',
            header,
          ).getAttribute("aria-label"),
          "Attention",
        );
      }
      await click(find<HTMLButtonElement>('[role="option"]', header));
      assert.equal(header.querySelector(selector), null);
      assert.equal(find(otherSelector), opposite);
      const back = find<HTMLButtonElement>(
        '[aria-label="Back to Caller"]',
        header,
      );
      assert.equal(back.textContent, "‹");
      const childTitle = find<HTMLButtonElement>(
        ".session-switcher-current",
        header,
      );
      assert.equal(back.nextElementSibling, childTitle.parentElement);
      assert.ok(childTitle.textContent?.includes(child.title));
      const next = find<HTMLButtonElement>('[aria-label="Next"]', header);
      assert.equal(next.disabled, caller === "Auxiliary");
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
        await click(next);
        assert.match(document.body.textContent!, /Other managed child/);
        await click(childTitle);
        await click(find<HTMLButtonElement>('[role="option"]', header));
        assert.match(document.body.textContent!, /A task sent to the child/);
        await click(
          find<HTMLButtonElement>(
            '[aria-label="Collapse all completed messages"]',
          ),
        );
        assert.match(
          find(".message-card.is-collapsed").textContent!,
          /A task sent to the child|Done\./,
        );
        await click(
          find<HTMLButtonElement>(
            `[aria-label="Open Sender: ${main.taskTitle}"]`,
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
        const firstText = "Check the headings next.";
        const secondText = "Then check the figure captions.";
        const thirdText = "Check the page numbers last.";
        /** 選択中の列に表示された待機行だけを拾う。 */
        const queuedRows = () => [
          ...document.querySelectorAll<HTMLElement>("[data-queue-receipt-id]"),
        ];
        /** 待機項目の本文と表示順を、画面上の行から読み取る。 */
        const visibleQueue = () =>
          queuedRows().map((status) => status.closest("article")?.textContent);
        assert.deepEqual(visibleQueue(), []);
        await act(async () => enqueueFollowUp(firstText));
        assert.deepEqual(visibleQueue(), [`${firstText}Queued`]);
        await act(async () => enqueueFollowUp(secondText));
        await act(async () => enqueueFollowUp(thirdText));
        const expected = [firstText, secondText, thirdText].map(
          (text) => `${text}Queued`,
        );
        assert.deepEqual(visibleQueue(), expected);
        assert.ok(
          queuedRows().every((status) => !status.querySelector("button")),
        );

        await click(back);
        assert.deepEqual(visibleQueue(), []);
        assert.doesNotMatch(
          document.body.textContent!,
          /Check the headings next/,
        );
        await click(
          find<HTMLButtonElement>('[aria-label="Subagents"]', header),
        );
        await click(find<HTMLButtonElement>('[role="option"]', header));
        assert.deepEqual(visibleQueue(), expected);

        await act(async () => {
          const [first, second, third] = accepted;
          first.state = "running";
          first.turnId = "43";
          first.userMessageSeq = 0;
          second.state = "canceled";
          third.state = "failed";
          third.reason = "The follow-up could not start.";
          auxiliaryChildMessages.push({
            role: "user",
            text: firstText,
            historyIndex: 0,
          });
          for (const listener of queueListeners) listener(child.id);
          for (const listener of invalidationListeners) {
            listener({ scope: "ids", sessionIds: [main.id] });
          }
        });
        assert.deepEqual(visibleQueue(), []);
        assert.equal(document.body.textContent!.split(firstText).length, 2);
        assert.ok(!document.body.textContent!.includes(secondText));
        assert.match(
          find(".session-run-failure").textContent!,
          /could not start/,
        );
        await click(
          find<HTMLButtonElement>(".session-action-dock-cancel-slot button"),
        );
        assert.equal(stops.at(-1)?.sessionId, child.id);
        await click(
          find<HTMLButtonElement>('[aria-label="Back to Caller"]', header),
        );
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
    assert.equal(link.getAttribute("aria-description"), "Subagent Delivery");
    assert.ok(
      link.querySelector(
        '.session-delivery-symbol [aria-label="Managed Subagent"]',
      ),
    );
    assert.equal(link.textContent, `→${mainChild.title}`);
    await click(link);
    assert.equal(
      find(".managed-subagent-controls .session-switcher-label").textContent,
      mainChild.title,
    );
    assert.equal(find('[aria-label="Auxiliary conversation"]'), opposite);
    assert.deepEqual(windowsOpened, []);
    await click(find<HTMLButtonElement>('[aria-label="Back to Caller"]'));
    assert.equal(find('[aria-label="Auxiliary conversation"]'), opposite);
    const links = [
      ...document.querySelectorAll<HTMLButtonElement>(
        `.managed-subagent-results [aria-label="Open Sender: ${mainChild.title}"]`,
      ),
    ];
    assert.equal(links.length, 4);
    const resultCards = links.map((link) => link.closest(".message-card"));
    assert.equal(new Set(resultCards.slice(0, 3)).size, 3);
    assert.deepEqual(
      resultCards.map((card) => card?.querySelector(".rich-text")?.textContent),
      resultRows.map((result) => result.response),
    );
    const resultRowsRendered = resultCards.map((card) => card?.parentElement);
    assert.equal(new Set(resultRowsRendered.slice(0, 3)).size, 3);
    assert.equal(
      resultRowsRendered[0]?.parentElement,
      resultRowsRendered[1]?.parentElement,
    );
    assert.equal(resultRowsRendered[3]?.tagName, "ARTICLE");
    assert.deepEqual(
      resultRowsRendered.map(
        (row) =>
          row?.querySelector(":scope > .message-character-name")?.textContent,
      ),
      ["Child", "Other Child", "Child", "Child"],
    );
    for (const [index, image] of ["a", "b", "a", "a"].entries()) {
      const avatar = resultRowsRendered[index]?.querySelector(
        ":scope > .message-avatar-stack .message-avatar img",
      );
      assert.ok(
        avatar?.getAttribute("src")?.endsWith(`returned-child-${image}.png`),
      );
    }
    for (const [index, label] of ["Failed", "Stopped"].entries()) {
      const route = links[index]!;
      const status = find(`[role="img"][aria-label="${label}"]`, route);
      assert.equal(status.getAttribute("title"), label);
      assert.equal(
        route.getAttribute("aria-description"),
        `Subagent Delivery; ${label}`,
      );
      assert.equal(route.textContent, `←${mainChild.title}`);
    }
    await click(links[3]!);
    assert.match(
      document.body.textContent!,
      /The Managed Subagent is unavailable/,
    );
    assert.equal(document.querySelector('[aria-label="Back to Caller"]'), null);
    await click(links[0]!);
    assert.match(document.body.textContent!, /Done\./);
    await click(find<HTMLButtonElement>('[aria-label="Back to Caller"]'));
    await click(
      document.querySelectorAll<HTMLButtonElement>(
        `.managed-subagent-results [aria-label="Open Sender: ${mainChild.title}"]`,
      )[1]!,
    );
    assert.match(document.body.textContent!, /Other managed child/);
    assert.deepEqual(windowsOpened, []);
    await click(find<HTMLButtonElement>('[aria-label="Back to Caller"]'));

    const caller = {
      kind: "auxiliary",
      sessionId: manual.id,
      incarnationId: manual.createdAt,
      mainSessionId: main.id,
      mainIncarnationId: getSessionIncarnationId(main),
    } as const;
    /** 同じ保存 ID でも別世代を開かない条件を、IPC 通知を受ける側で確かめる。 */
    const openFromMonitor = (childIncarnationId: string) =>
      act(async () => {
        assert.ok(openInOwner);
        openInOwner({
          parentSessionId: main.id,
          auxiliarySessionId: auxChild.id,
          managedSubagent: { caller, childIncarnationId },
        });
      });
    await openFromMonitor("old-child-incarnation");
    assert.equal(document.querySelector('[aria-label="Back to Caller"]'), null);
    const auxiliary = find(
      '[aria-label="Auxiliary conversation"]',
    ).parentElement!;
    const mainConversation = find('[aria-label="Main conversation"]');
    pendingApproval = true;
    await openFromMonitor(auxChild.createdAt);
    assert.equal(find('[aria-label="Main conversation"]'), mainConversation);
    assert.equal(
      find(".managed-subagent-controls .session-switcher-label", auxiliary)
        .textContent,
      auxChild.title,
    );
    const allow = [
      ...document.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent?.trim() === "Allow Once");
    assert.ok(allow);
    await click(allow);
    assert.deepEqual(
      approvals.map(([sessionId, requestId]) => [sessionId, requestId]),
      [[auxChild.id, "child-approval"]],
    );
    await click(
      find<HTMLButtonElement>(".session-action-dock-cancel-slot button"),
    );
    assert.equal(stops.at(-1)?.sessionId, auxChild.id);
    await click(
      find<HTMLButtonElement>('[aria-label="Back to Caller"]', auxiliary),
    );
    assert.deepEqual(windowsOpened, []);
  } finally {
    await act(async () => root.unmount());
    closeDom();
  }
});
