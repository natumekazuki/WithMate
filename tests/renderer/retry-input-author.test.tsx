import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import React, { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { SessionTurnQueueRow } from "../../src/chat/conversation/session-turn-queue-row.js";
import { projectSessionTurnQueue } from "../../src/chat/conversation/session-turn-queue-projection.js";
import { SessionMessageColumn } from "../../src/chat/conversation/session-message-column.js";
import { formatLocalPrReviewNotice } from "../../src-shared/local-pr/local-pr-review-notice.js";
import { SessionStorageV6 } from "../../src-electron/session/session-storage-v6.js";
import { SessionTurnQueueStorageV6 } from "../../src-electron/session/session-turn-queue-storage-v6.js";
import { SessionExecutionReadStorage } from "../../src-electron/storage/session-execution-read.js";
import type { ComposerAttachment } from "../../src-shared/session/runtime-state.js";
import {
  executionWindowResultSchemas,
  type ExecutionReadInput,
} from "../../src-shared/session/session-execution-window-contract.js";
import type {
  SessionTurnQueueCapturedInput,
  SessionTurnQueueOrigin,
  SessionTurnQueueReceipt,
} from "../../src-shared/session/session-turn-queue.js";
import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import {
  buildNewSession,
  getSessionIncarnationId,
} from "../../src-shared/session/session-state.js";

const target = {
  kind: "main" as const,
  sessionId: "owner",
  incarnationId: "owner-v1",
};
const origin: SessionTurnQueueOrigin = {
  kind: "gui",
  operation: "send",
  targetSessionId: target.sessionId,
  targetIncarnationId: target.incarnationId,
};
const original: SessionTurnQueueOrigin = {
  ...origin,
  kind: "session",
  actorKind: "main",
  actorSessionId: "sender",
  actorIncarnationId: "sender-v1",
  actorTurnId: "12",
  actorSnapshot: {
    sessionTitle: "Sender Workspace",
    character: { id: "sender", name: "Original Agent", iconPath: "" },
  },
  targetSnapshot: {
    sessionTitle: "Owner Workspace",
    character: { id: "owner", name: "Owner", iconPath: "" },
  },
};
const character = {
  id: "owner",
  name: "Owner",
  iconPath: "",
  description: "",
  roleMarkdown: "",
  notesMarkdown: "",
  updatedAt: "",
  themeColors: { main: "#112233", sub: "#445566" },
};
const settings = captureSessionExecutionOptions(
  buildNewSession({
    id: "owner",
    taskTitle: "Fixture",
    workspacePath: "C:/fixture",
    workspaceLabel: "Fixture",
    branch: "main",
    characterId: character.id,
    character: character.name,
    characterIconPath: "",
    characterThemeColors: character.themeColors,
    approvalMode: "on-request",
  }),
);

// @test-value v2
// kind = "contract"
// claim = "再実行のカードは由来の説明文を足さず、未編集の場合だけ元話者を示す。待機グループ名と旧中断の理由を保持する"
// oracle = { type = "contract", ref = "src-shared/session/session-turn-queue.ts: projectRetryInputAuthor; src/chat/conversation/session-turn-queue-row.tsx" }
// fault = "GUI起点を常に話者とみなす、編集済み再送を元Sessionの原文に見せる、または由来の説明文をカード・読み上げ・tooltipに足す"
// observable = "予約カードの本文・元話者名・リンク、説明文の不在、元の待機グループ名と旧中断理由"
// observation_boundary = "component-behavior"
// scope = "未編集／本文編集した同一の再送予約と旧interruptedカード。providerとIPCは使わない"
// lifecycle = "permanent"
// impact = "相手から新規の依頼が来たか、利用者が編集した再実行かを取り違える"
// distinction = "SQLiteが来歴を分けて保存しても実際にどの話者をカードへ出すかは決まらない"
// @end-test-value
/** 待機カードが元の発言者による再送と利用者自身による編集を区別し、別の再試行キャプションを加えないことを確認する。 */
test("Retry queue cards distinguish a replay from a user edit", async () => {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const prior = Object.keys(globals).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  const root = createRoot(dom.window.document.getElementById("root")!);
  const accepted: SessionTurnQueueCapturedInput = {
    origin,
    provider: "codex",
    workspacePath: "C:/fixture",
    attachments: [],
    retrySource: {
      receiptId: "original",
      turnId: "13",
      origin: original,
      changedSinceAcceptance: false,
    },
    request: {
      userMessage: "Original content",
      clientRequestId: "request",
      submitSource: "retry",
      executionOptions: settings,
    },
  };
  const receipt: SessionTurnQueueReceipt = {
    id: "retry",
    requestId: "request",
    sessionId: target.sessionId,
    incarnationId: target.incarnationId,
    state: "queued",
    captured: accepted,
    accepted,
    dispatched: null,
    turnId: null,
    userMessageSeq: null,
    inputTurnId: null,
    reason: null,
    releasedAt: null,
    queuePosition: 1,
    sequence: 1,
    createdAt: "now",
    updatedAt: "now",
  };
  /** 受理済み入力の更新後も同じ待機カードを描画する。 */
  const renderQueue = (next: SessionTurnQueueReceipt) =>
    root.render(
      <SessionTurnQueueRow
        receipt={next}
        character={character}
        busy={false}
        onCancel={() => {}}
      />,
    );
  /** 本文・発言者・アクセシブル名を観測する対象カードを取得する。 */
  const article = () => dom.window.document.querySelector("article")!;
  /** 再試行の来歴を示す補助キャプションが本文やラベルに現れないことを確かめる。 */
  const assertNoRetryCaption = () => {
    assert.doesNotMatch(
      article().textContent!,
      /Retry requested by you|Previous input from/,
    );
    assert.equal(article().getAttribute("aria-label"), null);
    assert.equal(article().getAttribute("title"), null);
    assert.equal(
      article()
        .querySelector("[data-queue-receipt-id]")
        ?.getAttribute("title") ?? null,
      null,
    );
  };
  try {
    await act(async () => renderQueue(receipt));
    assert.equal(
      article().querySelector(".message-character-name")?.textContent,
      "Original Agent",
    );
    assert.ok(
      article().querySelector(
        'button[aria-label="Open Sender: Sender Workspace"]',
      ),
    );
    assert.match(article().textContent!, /Original content/);
    assertNoRetryCaption();
    assert.ok(
      article().querySelector(
        '[role="group"][aria-label="Queued turn"] button[aria-label="Cancel queued turn"]',
      ),
    );

    const changed = {
      ...accepted,
      request: { ...accepted.request, userMessage: "User edited content" },
    };
    await act(async () =>
      renderQueue({ ...receipt, captured: changed, updatedAt: "edited" }),
    );
    assert.ok(article().classList.contains("user"));
    assert.equal(
      article().querySelector(
        'button[aria-label="Open Sender: Sender Workspace"]',
      ),
      null,
    );
    assert.equal(article().querySelector(".message-character-name"), null);
    assert.match(article().textContent!, /User edited content/);
    assert.doesNotMatch(article().textContent!, /Original content/);
    assertNoRetryCaption();

    await act(async () =>
      renderQueue({
        ...receipt,
        state: "interrupted",
        reason: "Saved outcome unknown",
      }),
    );
    assertNoRetryCaption();
    assert.match(
      dom.window.document.body.textContent ?? "",
      /Saved outcome unknown/,
    );
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of prior)
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
  }
});

// @test-value v2
// kind = "contract"
// claim = "照合できる未編集Retryは待機、実行中、保存済みで元話者・宛先・色を保つ。添付変更と比較不能は保存後も区別し、元発信元と現行Sessionの世代が異なれば保存来歴だけを表示する。受付主体と由来説明は変えない"
// oracle = { type = "contract", ref = "src-shared/session/session-turn-queue.ts: projectRetryInputAuthor; src-electron/storage/session-execution-read.ts" }
// fault = "GUI受付を色の発信元にする、実行から保存への再取得で同じ入力の色を失う、本文だけで部分的な一致を確認扱いする、元入力が編集済みでも今回trueだけで元話者に見せる"
// observable = "SQLiteの軽量読取のGUI origin、true/false/nullと元来歴、実カードの名前・From・宛先・色・本文、同じseqの再取得中の色、表示読取件数と自動Details読取の有無"
// observation_boundary = "component-behavior"
// scope = "分離SQLiteの再送受付から、本番待機カード・会話列をrunning、保存、再openで描画。IPCは同じ保存readerへのfixture接続"
// lifecycle = "permanent"
// impact = "添付を差し替えた方向付けや比較できない本文を、以前の相手から届いた原文と誤認する"
// distinction = "待機カードtestは保存された三値との接続を通らず、履歴reader単体では話者の見え方を確認しない"
// @end-test-value
/** 入力が完全に一致する再試行だけが元の送信者への導線と配色を維持し、保存履歴でも表示を再現することを確認する。 */
test("Retry cards preserve the original sender route and theme only for an exact replay", async () => {
  const directory = await mkdtemp(join(tmpdir(), "withmate-retry-author-"));
  const database = join(directory, "fixture.db");
  const sessions = new SessionStorageV6(database);
  const queue = new SessionTurnQueueStorageV6(database);
  const dom = new JSDOM("<div id='root'></div>", {
    pretendToBeVisual: true,
    url: "http://localhost",
  });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const prior = Object.keys(globals).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    offsetHeight: {
      /** JSDOMでメッセージ領域の高さを測定できるよう固定値を与える。 */
      get: () => 720,
    },
    offsetWidth: {
      /** レイアウトを持たないJSDOMで要素の実幅を代用する。 */
      get: () => 800,
    },
    clientHeight: {
      /** 表示領域の高さを与えて会話行の描画を成立させる。 */
      get: () => 720,
    },
  });
  const container = dom.window.document.getElementById("root")!;
  /** 添付の差し替えを経路や表示名で区別できる、試験用の添付を作る。 */
  const attachment = (id: string): ComposerAttachment => ({
    id,
    kind: "file",
    source: "text",
    absolutePath: join(directory, id),
    displayPath: id,
    workspaceRelativePath: id,
    isOutsideWorkspace: false,
  });
  const content = "Content unchanged across retries";
  try {
    const owner = sessions.insertSession(
      buildNewSession({
        id: target.sessionId,
        taskTitle: "Owner",
        workspacePath: directory,
        workspaceLabel: "Fixture",
        branch: "main",
        characterId: character.id,
        character: character.name,
        characterIconPath: "",
        characterThemeColors: character.themeColors,
        approvalMode: "on-request",
      }),
    );
    const savedTarget = {
      ...target,
      incarnationId: getSessionIncarnationId(owner),
    };
    const savedOrigin = {
      ...origin,
      targetIncarnationId: savedTarget.incarnationId,
    };
    const senderColors = { main: "#e07299", sub: "#9bcdda" };
    const sender = sessions.insertSession(
      buildNewSession({
        id: "sender",
        taskTitle: "Sender Workspace",
        workspacePath: directory,
        workspaceLabel: "Fixture",
        branch: "main",
        characterId: "sender",
        character: "Original Agent",
        characterIconPath: "",
        characterThemeColors: senderColors,
        approvalMode: "on-request",
      }),
    );
    const savedOriginal = {
      ...original,
      actorIncarnationId: sender.incarnationId,
      targetIncarnationId: savedTarget.incarnationId,
    };
    const executionOptions = captureSessionExecutionOptions(owner);
    let seq = 0;
    /** 元メッセージと同じ本文を維持しながら、来歴と添付を変えて受理済み入力を作る。 */
    const enqueue = (
      inputOrigin: SessionTurnQueueOrigin,
      retrySource?: SessionTurnQueueCapturedInput["retrySource"],
      attachments = [attachment("original.txt")],
    ) =>
      queue.enqueue(savedTarget, {
        origin: inputOrigin,
        retrySource,
        provider: owner.provider,
        workspacePath: directory,
        attachments,
        request: {
          userMessage: content,
          clientRequestId: randomUUID(),
          submitSource: retrySource ? "retry" : "composer",
          executionOptions,
        },
      });
    /** 受理済み入力を取得して実行へ移し、後で履歴へ保存するためのTurn IDを返す。 */
    const start = (input: SessionTurnQueueReceipt) => {
      const claimed = queue.claimNext(savedTarget);
      assert.equal(claimed?.id, input.id);
      assert.ok(claimed?.dispatched);
      const running = sessions.appendRunningTurnStart({
        ...savedTarget,
        expectedMessageCount: seq,
        updatedAt: "start",
        userMessage: {
          role: "user",
          text: claimed.dispatched.request.userMessage,
        },
        queuedTurn: {
          queueId: input.id,
          turn: {
            sessionId: target.sessionId,
            phase: "running",
            userMessageSeq: seq,
            provider: owner.provider,
            model: executionOptions.model,
            reasoningEffort: executionOptions.reasoningEffort,
            sandboxMode: executionOptions.codexSandboxMode,
            approvalMode: executionOptions.approvalMode,
            threadId: "",
            createdAt: "start",
            errorMessage: "",
          },
        },
      });
      assert.ok(running.queuedTurn);
      return running.queuedTurn.id;
    };
    /** ユーザー入力に対応する終端を履歴へ追記し、次のテスト入力が別の連番になるようにする。 */
    const finish = (
      input: SessionTurnQueueReceipt,
      id: number,
      phase: "failed" | "completed",
    ) => {
      sessions.appendSessionTerminal({
        ...savedTarget,
        expectedMessageCount: seq + 1,
        assistantMessage: { role: "assistant", text: phase },
        metadata: {
          status: "saved",
          runState: "idle",
          threadId: "",
          updatedAt: "finish",
        },
        terminalCommit: {
          turnId: id,
          sessionId: target.sessionId,
          phase,
          assistantMessageSeq: seq + 1,
          threadId: "",
          errorMessage: "",
          completedAt: "finish",
        },
      });
      const saved = { receiptId: input.id, turnId: String(id), seq };
      seq += 2;
      return saved;
    };
    /** 指定の来歴と添付で入力を作り、必要なら添付だけ差し替えて実行結果を保存する。 */
    const save = (
      inputOrigin: SessionTurnQueueOrigin,
      phase: "failed" | "completed",
      retrySource?: SessionTurnQueueCapturedInput["retrySource"],
      replaceAttachment = false,
      attachments = [attachment("original.txt")],
    ) => {
      const input = enqueue(inputOrigin, retrySource, attachments);
      if (replaceAttachment)
        queue.updateQueued(savedTarget, input.id, {
          userMessage: content,
          attachments: [attachment("replacement.txt")],
        });
      return finish(input, start(input), phase);
    };
    const source = save(savedOriginal, "failed");
    const retrySource = {
      receiptId: source.receiptId,
      turnId: source.turnId,
      origin: savedOriginal,
      changedSinceAcceptance: false,
    };
    // 読み取り時に同じ世代の送信者だけに現在の役割が補われる。
    const displayedRetrySource = {
      ...retrySource,
      origin: {
        ...savedOriginal,
        actorSnapshot: {
          ...savedOriginal.actorSnapshot,
          sessionRole: "standalone",
        },
      },
    };
    const queueEntry = enqueue(savedOrigin, retrySource);
    /** 元の発言者名・色・宛先と送信元への導線がカードに揃うことを確かめる。 */
    const assertOriginalAppearance = () => {
      const senderCard = container.querySelector<HTMLElement>(
        ".message-card.session-origin.has-sender-theme",
      );
      assert.ok(
        senderCard,
        "the exact replay must use the original sender's themed card",
      );
      assert.equal(
        senderCard.style.getPropertyValue("--sender-main"),
        senderColors.main,
      );
      assert.equal(
        container.querySelector(".message-character-name")?.textContent,
        "Original Agent",
      );
      assert.equal(
        senderCard.querySelector(".session-message-mention-label")?.textContent,
        "@Owner",
      );
      assert.ok(
        senderCard.querySelector(
          'button[aria-label="Open Sender: Sender Workspace"]',
        ),
      );
    };
    const readContext = {
      target: savedTarget,
      ownerSessionId: target.sessionId,
    };
    const stageRoot = createRoot(container);
    const stageReader = new SessionExecutionReadStorage(database);
    let holdSavedRead = false;
    let resumeSavedRead: (() => void) | undefined;
    Object.defineProperty(dom.window, "withmate", {
      configurable: true,
      value: {
        /** 送信元を開く操作の存在だけを検証し、ウィンドウの起動は行わない。 */
        openSession: async () => {},
        /** 実ストレージから表示用の来歴を取得し、保存済みメッセージの再読込を保留できるようにする。 */
        readSessionExecution: async (
          _owner: string,
          operation: ExecutionReadInput["operation"],
          request: ExecutionReadInput["request"],
        ) => {
          if (operation !== "read_turn_input_display")
            return { ok: true, items: [], nextCursor: null };
          if (holdSavedRead && "messageSeq" in request)
            await new Promise<void>((resolve) => {
              resumeSavedRead = resolve;
            });
          const result =
            executionWindowResultSchemas.read_turn_input_display.parse(
              stageReader.execute({ target: savedTarget, operation, request }),
            );
          assert.equal(result.origin?.kind, "gui");
          assert.equal(result.retryInputUnchanged, true);
          assert.deepEqual(result.retrySource, displayedRetrySource);
          assert.deepEqual(result.senderTheme, senderColors);
          return result;
        },
      },
    });
    /** 会話表示の検証と無関係な操作は実行しない。 */
    const noop = () => {};
    /** 同じ再試行入力を、待機情報のある実行中と保存履歴に切り替えて描画する。 */
    const liveOrSaved = (receipt?: SessionTurnQueueReceipt) => (
      <SessionMessageColumn
        sessionId={target.sessionId}
        character={character}
        inputReadContext={readContext}
        messages={[{ role: "user", text: content, historyIndex: seqOfRetry }]}
        messageKeys={["resolved-retry"]}
        turnQueueMetadata={
          receipt ? new Map([["resolved-retry", receipt]]) : undefined
        }
        messageListRef={createRef()}
        expandedArtifacts={{}}
        isRunning={!!receipt}
        liveApprovalRequest={null}
        approvalActionRequestId={null}
        liveElicitationRequest={null}
        elicitationActionRequestId={null}
        liveRunAssistantText=""
        hasLiveRunAssistantText={false}
        liveRunErrorMessage=""
        isMessageListFollowing
        onMessageListScroll={noop}
        onToggleArtifact={noop}
        onOpenDiff={noop}
        onResolveLiveApproval={noop}
        onResolveLiveElicitation={noop}
      />
    );
    const seqOfRetry = seq;
    let unchanged: ReturnType<typeof finish>;
    try {
      await act(async () =>
        stageRoot.render(
          <SessionTurnQueueRow
            receipt={queueEntry}
            character={character}
            inputReadContext={readContext}
            busy={false}
            onCancel={noop}
          />,
        ),
      );
      assertOriginalAppearance();
      const id = start(queueEntry);
      const active = queue.getReceiptById(savedTarget, queueEntry.id);
      assert.equal(active?.state, "running");
      await act(async () => stageRoot.render(liveOrSaved(active!)));
      assertOriginalAppearance();
      unchanged = finish(queueEntry, id, "completed");
      holdSavedRead = true;
      await act(async () => stageRoot.render(liveOrSaved()));
      assert.ok(resumeSavedRead, "the exact saved message is now being read");
      assertOriginalAppearance();
      await act(async () => resumeSavedRead?.());
      assertOriginalAppearance();
    } finally {
      await act(async () => stageRoot.unmount());
      stageReader.close();
    }
    const changed = save(savedOrigin, "completed", retrySource, true);
    const unknown = save(savedOrigin, "completed", retrySource);
    const editedSource = save(savedOriginal, "failed", undefined, true);
    const editedRetrySource = {
      ...retrySource,
      receiptId: editedSource.receiptId,
      turnId: editedSource.turnId,
      changedSinceAcceptance: true,
    };
    const retryOfEditedSource = save(
      savedOrigin,
      "completed",
      editedRetrySource,
      false,
      [attachment("replacement.txt")],
    );
    const staleOriginal = {
      ...savedOriginal,
      actorIncarnationId: "old-sender-incarnation",
    };
    const staleSource = save(staleOriginal, "failed");
    const staleRetrySource = {
      ...retrySource,
      receiptId: staleSource.receiptId,
      turnId: staleSource.turnId,
      origin: staleOriginal,
    };
    const stale = save(savedOrigin, "completed", staleRetrySource);
    // 以前に保存された実行には、固定スナップショットだけがあり、比較元が残っていない場合がある。
    const fixture = new DatabaseSync(database);
    try {
      fixture
        .prepare(
          "UPDATE session_turn_queue_v6 SET accepted_json=NULL WHERE id=?",
        )
        .run(unknown.receiptId);
    } finally {
      fixture.close();
    }
    const checks = [
      [unchanged.seq, true],
      [changed.seq, false],
      [unknown.seq, null],
      [retryOfEditedSource.seq, true],
      [stale.seq, true],
    ] as const;
    for (const round of ["saved", "reopened"]) {
      const reader = new SessionExecutionReadStorage(database);
      const history =
        round === "saved" ? sessions : new SessionStorageV6(database);
      const root = createRoot(container);
      const displayReads = new Map<number, boolean | null>();
      const operations: string[] = [];
      Object.defineProperty(dom.window, "withmate", {
        configurable: true,
        value: {
          /** 履歴カードに表示される送信元への導線だけを提供する。 */
          openSession: async () => {},
          /** 各連番のストレージ読取を実行し、再試行入力の一致結果と読取操作を記録する。 */
          readSessionExecution: async (
            _owner: string,
            operation: ExecutionReadInput["operation"],
            request: ExecutionReadInput["request"],
          ) => {
            operations.push(operation);
            if (operation !== "read_turn_input_display")
              return { ok: true, items: [], nextCursor: null };
            const result =
              executionWindowResultSchemas.read_turn_input_display.parse(
                reader.execute({ target: savedTarget, operation, request }),
              );
            const messageSeq =
              "messageSeq" in request ? request.messageSeq : undefined;
            assert.ok(typeof messageSeq === "number");
            assert.equal(result.origin?.kind, "gui");
            assert.deepEqual(
              result.retrySource,
              messageSeq === retryOfEditedSource.seq
                ? { ...editedRetrySource, origin: displayedRetrySource.origin }
                : messageSeq === stale.seq
                  ? staleRetrySource
                  : displayedRetrySource,
            );
            assert.deepEqual(
              result.senderTheme,
              messageSeq === unchanged.seq ? senderColors : null,
            );
            displayReads.set(messageSeq, result.retryInputUnchanged);
            return result;
          },
        },
      });
      try {
        const messages = history
          .getConversationPage(target.sessionId)!
          .messages.filter(({ historyIndex }) =>
            checks.some(([messageSeq]) => messageSeq === historyIndex),
          );
        assert.deepEqual(
          messages.map(({ text }) => text),
          checks.map(() => content),
        );
        /** 保存履歴の表現は固定し、承認やスクロールなどの操作は処理しない。 */
        const noop = () => {};
        await act(async () =>
          root.render(
            <SessionMessageColumn
              sessionId={target.sessionId}
              character={character}
              inputReadContext={{
                target: savedTarget,
                ownerSessionId: target.sessionId,
              }}
              messages={messages}
              messageListRef={createRef()}
              expandedArtifacts={{}}
              isRunning={false}
              liveApprovalRequest={null}
              approvalActionRequestId={null}
              liveElicitationRequest={null}
              elicitationActionRequestId={null}
              liveRunAssistantText=""
              hasLiveRunAssistantText={false}
              liveRunErrorMessage=""
              isMessageListFollowing
              onMessageListScroll={noop}
              onToggleArtifact={noop}
              onOpenDiff={noop}
              onResolveLiveApproval={noop}
              onResolveLiveElicitation={noop}
            />,
          ),
        );
        assert.deepEqual(displayReads, new Map(checks));
        assert.equal(
          operations.filter(
            (operation) => operation === "read_turn_input_display",
          ).length,
          checks.length,
        );
        assert.equal(
          operations.includes("get_execution"),
          false,
          "the rendered card must not read full Details",
        );
        const cards = [...container.querySelectorAll("article")];
        assert.equal(cards.length, checks.length);
        assert.deepEqual(
          cards.map((card) =>
            [...card.querySelectorAll(".message-character-name")].map(
              (node) => node.textContent,
            ),
          ),
          [["Original Agent"], [], [], [], ["Original Agent"]],
        );
        for (const card of cards) {
          assert.doesNotMatch(
            card.textContent!,
            /Retry requested by you|Previous input from|Edited before this Turn started/,
          );
          assert.equal(card.getAttribute("aria-label"), null);
          assert.equal(card.getAttribute("title"), null);
        }
        assert.deepEqual(
          cards.map((card) =>
            Boolean(
              card.querySelector(
                'button[aria-label="Open Sender: Sender Workspace"]',
              ),
            ),
          ),
          [true, false, false, false, true],
        );
        assert.equal(
          cards.at(-1)?.querySelector(".session-message-mention-label")
            ?.textContent,
          "@Owner",
        );
        assertOriginalAppearance();
        assert.equal(container.querySelectorAll(".has-sender-theme").length, 1);
        assert.deepEqual(
          cards.map(
            (card) => card.querySelector("[data-message-body]")?.textContent,
          ),
          checks.map(() => content),
        );
      } finally {
        await act(async () => root.unmount());
        reader.close();
        if (history !== sessions) history.close();
      }
    }
  } finally {
    dom.window.close();
    for (const [key, descriptor] of prior)
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    queue.close();
    sessions.close();
    await rm(directory, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "contract"
// claim = "Main と Auxiliary の両会話で、PR・CI・Schedule・Command の各システム通知および未編集再送が、待機・実行中・保存後の全状態で統一された送信元名を表示し、GUI・編集済み再送の誤表示や Session 送信元の二重表示を起こさない"
// oracle = { type = "contract", ref = "src-shared/session/conversation-page.ts: conversationInputSpeaker; src/chat/conversation/turn-input-details.tsx: TurnInputOriginAvatar" }
// fault = "command 以外のシステム通知が送信元欄を出さない、待機中と保存後で分岐が食い違う、Auxiliary や未編集再送でシステム送信元が落ちる、Session 送信元に二重名が出る"
// observable = "SessionMessageColumn（Main / Auxiliary）の待機行・実行中行・保存後行における .message-character-name と .message-avatar の出力配列"
// observation_boundary = "component-behavior"
// scope = "Main/Aux それぞれの SessionMessageColumn に待機 receipt、実行中 receipt、保存後 read_turn_input_display 応答を渡した描画検証"
// lifecycle = "permanent"
// impact = "Local PR 更新や CI・予約通知の発信元が会話上で空欄になり、コマンド結果とちぐはぐな表示に戻る"
// distinction = "単体カード test は Main/Aux の会話列統合（turnQueueReceipts と turnQueueMetadata と保存後 read の組合せ）を通らない"
// @end-test-value
/** Main と Auxiliary の会話列で、待機・実行中・保存後・再送の全状態にわたってシステム通知の送信元名が揃うことを検証する。 */
test("Main and Auxiliary message columns unify system sender names across queued, running, and saved states", async () => {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const prior = Object.keys(globals).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, value });

  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    offsetHeight: {
      configurable: true,
      /** JSDOMで仮想化リストの高さを計算できるよう固定値を返す。 */
      get: () => 720,
    },
    offsetWidth: {
      configurable: true,
      /** JSDOMで要素の実幅を代用する固定値を返す。 */
      get: () => 800,
    },
    clientHeight: {
      configurable: true,
      /** JSDOMで表示領域の高さを代用する固定値を返す。 */
      get: () => 720,
    },
  });
  const previousScrollIntoView =
    dom.window.HTMLElement.prototype.scrollIntoView;
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};

  const executionOptions = captureSessionExecutionOptions({
    model: "gpt-5.4",
    reasoningEffort: "medium",
    approvalMode: "never",
    codexSandboxMode: "workspace-write",
    codexSpeed: "standard",
    codexReviewer: "user",
    customAgentName: "",
  });
  const mainChar = {
    id: "char-main",
    name: "Owner",
    iconPath: "",
    description: "",
    roleMarkdown: "",
    notesMarkdown: "",
    themeColors: { main: "#123456", sub: "#654321" },
    updatedAt: "now",
  };
  /** ターゲット単位の起点データを組み立てる。 */
  const baseOrigin = (
    kind: SessionTurnQueueOrigin["kind"],
    sessionTarget: { sessionId: string; incarnationId: string },
    extra: Partial<SessionTurnQueueOrigin> = {},
  ): SessionTurnQueueOrigin => ({
    kind,
    operation: "send",
    targetSessionId: sessionTarget.sessionId,
    targetIncarnationId: sessionTarget.incarnationId,
    ...extra,
  });

  /** 待機または実行中の試験用受付データを生成する。 */
  const makeOriginReceipt = (
    id: string,
    sessionTarget:
      | { kind: "main"; sessionId: string; incarnationId: string }
      | {
          kind: "auxiliary";
          sessionId: string;
          incarnationId: string;
          mainSessionId: string;
          mainIncarnationId: string;
        },
    state: "queued" | "running",
    inputOrigin: SessionTurnQueueOrigin,
    bodyText: string,
    retryOrigin?: SessionTurnQueueOrigin,
    userEdited = false,
  ): SessionTurnQueueReceipt => {
    const captured: SessionTurnQueueCapturedInput = {
      origin: inputOrigin,
      provider: "codex",
      workspacePath: "C:/fixture",
      attachments: [],
      ...(retryOrigin
        ? {
            retrySource: {
              receiptId: `${id}-orig`,
              turnId: "1",
              origin: retryOrigin,
              changedSinceAcceptance: false,
              ...(userEdited ? { userEdited: true as const } : {}),
            },
          }
        : {}),
      request: {
        userMessage: bodyText,
        clientRequestId: `req-${id}`,
        submitSource: retryOrigin ? "retry" : "composer",
        executionOptions,
      },
    };
    return {
      id,
      requestId: `req-${id}`,
      sessionId: sessionTarget.sessionId,
      incarnationId: sessionTarget.incarnationId,
      state,
      captured,
      accepted: captured,
      dispatched: null,
      turnId: state === "running" ? "2" : null,
      userMessageSeq: null,
      inputTurnId: state === "running" ? "2" : null,
      reason: null,
      releasedAt: null,
      queuePosition: state === "queued" ? 1 : 0,
      sequence: 1,
      createdAt: "now",
      updatedAt: "now",
    };
  };

  const samplePrId = "00000000-0000-4000-8000-000000000638";
  const sampleRunId = "00000000-0000-4000-8000-000000000639";
  const samplePrExtra = {
    localPrReview: {
      id: "00000000-0000-4000-8000-000000000640",
      prId: samplePrId,
      title: "PR #638 Sender Unification",
      version: 2,
      targetBranch: "refs/heads/feat/v10.0.0",
      targetCommit: null,
      changes: ["approved" as const],
    },
  };
  const prNoticeBody = formatLocalPrReviewNotice(samplePrExtra.localPrReview);
  const ciNoticeBody = `WithMate CI: ${JSON.stringify({
    prId: samplePrId,
    version: 2,
    runId: sampleRunId,
    state: "succeeded",
  })}`;

  /** 検証対象の送信元ケース定義。 */
  type OriginCase = {
    key: string;
    kind: SessionTurnQueueOrigin["kind"];
    retryKind?: SessionTurnQueueOrigin["kind"];
    extra?: Partial<SessionTurnQueueOrigin>;
    retryExtra?: Partial<SessionTurnQueueOrigin>;
    body: (phase: string) => string;
    expectedSender: string | null;
    expectNoPrefixInBody?: string;
    expectPullRequestLink?: boolean;
    userEdited?: boolean;
  };
  const cases: OriginCase[] = [
    {
      key: "pr",
      kind: "local-pr-review",
      extra: samplePrExtra,
      /** 実形式の PR 通知本文を返す。 */
      body: () => prNoticeBody,
      expectedSender: "WithMate Local PR",
      expectNoPrefixInBody: "WithMate Local PR",
      expectPullRequestLink: true,
    },
    {
      key: "ci",
      kind: "local-pr-ci",
      /** 実形式の CI 完了通知本文を返す。 */
      body: () => ciNoticeBody,
      expectedSender: "WithMate CI",
      expectNoPrefixInBody: "WithMate CI",
      expectPullRequestLink: true,
    },
    {
      key: "sched",
      kind: "schedule",
      /** 予約実行本文を返す。 */
      body: (phase) => `${phase}-sched`,
      expectedSender: "WithMate Schedule",
    },
    {
      key: "cmd",
      kind: "command",
      /** コマンド結果本文を返す。 */
      body: (phase) => `### Command Result\n${phase}-cmd`,
      expectedSender: "WithMate Command",
    },
    {
      key: "replay-pr",
      kind: "gui",
      retryKind: "local-pr-review",
      retryExtra: samplePrExtra,
      /** 未編集再送の PR 本文を返す。 */
      body: () => prNoticeBody,
      expectedSender: "WithMate Local PR",
      expectNoPrefixInBody: "WithMate Local PR",
    },
    {
      key: "edited-pr",
      kind: "gui",
      retryKind: "local-pr-review",
      retryExtra: samplePrExtra,
      userEdited: true,
      /** 実形式 (changedSinceAcceptance: false, userEdited: true) の編集済み再送本文を返す。 */
      body: () => prNoticeBody,
      expectedSender: null,
    },
    {
      key: "gui",
      kind: "gui",
      /** GUI 入力本文を返す。 */
      body: (phase) => `${phase}-gui`,
      expectedSender: null,
    },
    {
      key: "session",
      kind: "session",
      extra: {
        actorSessionId: "peer-1",
        actorIncarnationId: "peer-inc-1",
        actorSnapshot: {
          sessionTitle: "Peer Session",
          character: { id: "char-peer", name: "Sender Mate", iconPath: "" },
        },
      },
      /** 他 Session からの指示本文を返す。 */
      body: (phase) => `${phase}-session`,
      expectedSender: "Sender Mate",
    },
  ];
  /** ケース定義から対象会話向けの送信元と再送元を作成する。 */
  const buildCaseOrigin = (
    c: OriginCase,
    sessionTarget: { sessionId: string; incarnationId: string },
  ) => ({
    origin: baseOrigin(c.kind, sessionTarget, c.extra),
    retryOrigin: c.retryKind
      ? baseOrigin(c.retryKind, sessionTarget, c.retryExtra)
      : undefined,
  });

  const mainTarget = {
    kind: "main" as const,
    sessionId: "owner-main",
    incarnationId: "owner-inc",
  };
  const auxTarget = {
    kind: "auxiliary" as const,
    sessionId: "aux-1",
    incarnationId: "aux-inc-1",
    mainSessionId: "owner-main",
    mainIncarnationId: "owner-inc",
  };
  const targets = [
    {
      name: "main",
      target: mainTarget,
      thread: undefined,
    },
    {
      name: "aux",
      target: auxTarget,
      thread: {
        target: auxTarget,
        title: "Aux Thread",
        messageIndexes: [0, 2, 4, 6, 8, 10, 12, 14, 100],
        inboundTurnIds: [],
        sentMessageIndexes: [],
      },
    },
  ];

  try {
    /** 対象カードで送信者名の一致・本文重複なし・リンク保持を検証する。 */
    const assertRow = (
      row: Element,
      c: OriginCase,
      options?: { sourceMode?: boolean },
    ) => {
      const names = [...row.querySelectorAll(".message-character-name")].map(
        (el) => el.textContent,
      );
      if (c.expectedSender === null) {
        assert.deepEqual(names, [], `Expected no sender label for ${c.key}`);
      } else {
        assert.deepEqual(
          names,
          [c.expectedSender],
          `Expected single sender label ${c.expectedSender} for ${c.key}`,
        );
      }
      if (!options?.sourceMode && c.expectNoPrefixInBody) {
        const bodyEl =
          row.querySelector("[data-message-body]") ??
          row.querySelector(".message-card-content");
        const bodyText = bodyEl?.textContent ?? "";
        assert.equal(
          bodyText.includes(c.expectNoPrefixInBody),
          false,
          `Did not expect duplicated prefix ${c.expectNoPrefixInBody} in body: ${bodyText}`,
        );
      }
      if (options?.sourceMode && c.expectNoPrefixInBody) {
        const bodyText =
          row.querySelector("[data-message-body]")?.textContent ?? "";
        assert.ok(
          bodyText.includes(c.expectNoPrefixInBody),
          `Expected preserved prefix ${c.expectNoPrefixInBody} in source mode: ${bodyText}`,
        );
      }
      if (c.key === "edited-pr") {
        const bodyText = row.textContent ?? "";
        assert.ok(
          bodyText.includes("WithMate Local PR · "),
          `Expected unedited user text preserved on edited retry: ${bodyText}`,
        );
      }
      if (c.expectPullRequestLink) {
        assert.ok(
          row.textContent?.includes("Open Pull Request"),
          `Expected Open Pull Request link for ${c.key}: ${row.textContent}`,
        );
      }
    };

    for (const columnCase of targets) {
      for (const [index, c] of cases.entries()) {
        const seq = index * 2;
        const savedBody = c.body(`saved-${columnCase.name}`);
        const built = buildCaseOrigin(c, columnCase.target);
        const retrySource = built.retryOrigin
          ? {
              receiptId: `saved-orig-${c.key}`,
              turnId: `${seq}`,
              origin: built.retryOrigin,
              changedSinceAcceptance: false,
              ...(c.userEdited ? { userEdited: true as const } : {}),
            }
          : undefined;
        const savedDisplay =
          executionWindowResultSchemas.read_turn_input_display.parse({
            ok: true,
            origin: built.origin,
            retryInputUnchanged: built.retryOrigin ? !c.userEdited : null,
            retrySource: retrySource ?? null,
            senderTheme: null,
            receiptId: `saved-receipt-${c.key}`,
            receiptState: "completed",
            turnId: `saved-turn-${c.key}`,
            turnState: "completed",
            isFixedStart: true,
          });

        const queuedBody = c.body(`queued-${columnCase.name}`);
        const queuedReceipt = makeOriginReceipt(
          `queued-${columnCase.name}-${c.key}-${index}`,
          columnCase.target,
          "queued",
          built.origin,
          queuedBody,
          built.retryOrigin,
          c.userEdited ?? false,
        );
        const runningSpacer = makeOriginReceipt(
          `active-spacer-${columnCase.name}`,
          columnCase.target,
          "running",
          baseOrigin("gui", columnCase.target),
          "active-turn",
        );
        // 本番のキュー投影 (projectSessionTurnQueue) で待機行を構築する
        const queuedProjection = projectSessionTurnQueue(
          {
            messages: [{ role: "user", text: savedBody, historyIndex: seq }],
            keys: [`saved-${columnCase.name}-${c.key}`],
            sources: [
              columnCase.target.kind === "main"
                ? { kind: "session", messageIndex: seq }
                : {
                    kind: "auxiliary",
                    sessionId: columnCase.target.sessionId,
                    messageIndex: seq,
                    artifact: undefined,
                  },
            ],
            groups: [null],
          },
          [runningSpacer, queuedReceipt],
          columnCase.target,
          { submissions: [], hasActiveRun: true },
        );

        Object.defineProperty(dom.window, "withmate", {
          configurable: true,
          value: {
            /** 保存済み入力表示のモックを返す。 */
            readSessionExecution: async (
              _owner: string,
              operation: ExecutionReadInput["operation"],
            ) => {
              if (operation !== "read_turn_input_display")
                return { ok: true, items: [], nextCursor: null };
              return savedDisplay;
            },
          },
        });

        // 保存行・本番待機投影行・tail の SessionTurnQueueRow を同時に検証する
        const tailQueueReceipt = makeOriginReceipt(
          `tail-${columnCase.name}-${c.key}-${index}`,
          columnCase.target,
          "queued",
          built.origin,
          queuedBody,
          built.retryOrigin,
          c.userEdited ?? false,
        );
        await act(async () => {
          root.render(
            <SessionMessageColumn
              sessionId={columnCase.target.sessionId}
              conversationChild={
                columnCase.thread
                  ? {
                      ...columnCase.thread,
                      messageIndexes: [seq],
                    }
                  : undefined
              }
              character={mainChar}
              inputReadContext={{
                target: columnCase.target,
                ownerSessionId: columnCase.target.sessionId,
              }}
              messages={queuedProjection.projection.messages}
              messageKeys={queuedProjection.projection.keys}
              turnQueueMetadata={queuedProjection.metadata}
              /** tail 経路の待機/失敗キュー行も描画する。 */
              renderQueueTail={() => (
                <SessionTurnQueueRow
                  receipt={tailQueueReceipt}
                  character={mainChar}
                  busy={false}
                  onCancel={() => {}}
                  inputReadContext={{
                    target: columnCase.target,
                    ownerSessionId: columnCase.target.sessionId,
                  }}
                />
              )}
              messageListRef={createRef()}
              expandedArtifacts={{}}
              isRunning={true}
              liveApprovalRequest={null}
              approvalActionRequestId={null}
              liveElicitationRequest={null}
              elicitationActionRequestId={null}
              liveRunAssistantText=""
              hasLiveRunAssistantText={false}
              liveRunErrorMessage=""
              isMessageListFollowing={true}
              onResolveLiveApproval={() => {}}
              onResolveLiveElicitation={() => {}}
              onMessageListScroll={() => {}}
              onToggleArtifact={() => {}}
              onOpenDiff={() => {}}
            />,
          );
        });
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 15));
        });

        const savedKey = `saved-${columnCase.name}-${c.key}`;
        const waitingKey = `turn-submission-${columnCase.target.incarnationId}-${queuedReceipt.requestId}`;
        const savedRow = container.querySelector(
          `[data-conversation-row-key="${savedKey}"] article.message-row`,
        );
        const waitingRow = container.querySelector(
          `[data-conversation-row-key="${waitingKey}"] article.message-row`,
        );
        const tailRow = container.querySelector(
          'article.message-row[data-message-source="turn-queue"]',
        );
        assert.ok(savedRow, `Missing saved row for ${c.key}`);
        assert.ok(waitingRow, `Missing projected waiting row for ${c.key}`);
        assert.ok(tailRow, `Missing tail queue row for ${c.key}`);
        assertRow(savedRow, c);
        assertRow(waitingRow, c);
        assertRow(tailRow, c);

        // Source 表示モードでは PR・CI 本文の保存原文が保たれることも代表検証する
        if (c.key === "pr" || c.key === "ci") {
          await act(async () => {
            root.render(
              <SessionMessageColumn
                sessionId={columnCase.target.sessionId}
                conversationChild={
                  columnCase.thread
                    ? {
                        ...columnCase.thread,
                        messageIndexes: [seq],
                      }
                    : undefined
                }
                character={mainChar}
                inputReadContext={{
                  target: columnCase.target,
                  ownerSessionId: columnCase.target.sessionId,
                }}
                messages={[
                  { role: "user", text: savedBody, historyIndex: seq },
                ]}
                messageKeys={[savedKey]}
                messageViewMode="source"
                messageListRef={createRef()}
                expandedArtifacts={{}}
                isRunning={false}
                liveApprovalRequest={null}
                approvalActionRequestId={null}
                liveElicitationRequest={null}
                elicitationActionRequestId={null}
                liveRunAssistantText=""
                hasLiveRunAssistantText={false}
                liveRunErrorMessage=""
                isMessageListFollowing={true}
                onResolveLiveApproval={() => {}}
                onResolveLiveElicitation={() => {}}
                onMessageListScroll={() => {}}
                onToggleArtifact={() => {}}
                onOpenDiff={() => {}}
              />,
            );
          });
          await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 15));
          });
          const sourceRow = container.querySelector(
            `[data-conversation-row-key="${savedKey}"] article.message-row`,
          );
          assert.ok(sourceRow, `Missing source-mode row for ${c.key}`);
          assertRow(sourceRow, c, { sourceMode: true });
        }

        // 実行中の入力行 (running receipt) も同じシステム送信者名と重複除去を表示する
        const runningKey = `running-${columnCase.name}-${c.key}`;
        const runningBody = c.body(`running-${columnCase.name}`);
        const runningReceipt = makeOriginReceipt(
          runningKey,
          columnCase.target,
          "running",
          built.origin,
          runningBody,
          built.retryOrigin,
          c.userEdited ?? false,
        );
        await act(async () => {
          root.render(
            <SessionMessageColumn
              sessionId={columnCase.target.sessionId}
              conversationChild={
                columnCase.thread
                  ? {
                      ...columnCase.thread,
                      messageIndexes: [100],
                    }
                  : undefined
              }
              character={mainChar}
              inputReadContext={{
                target: columnCase.target,
                ownerSessionId: columnCase.target.sessionId,
              }}
              messages={[
                { role: "user", text: runningBody, historyIndex: 100 },
              ]}
              messageKeys={[runningKey]}
              turnQueueMetadata={new Map([[runningKey, runningReceipt]])}
              messageListRef={createRef()}
              expandedArtifacts={{}}
              isRunning={true}
              liveApprovalRequest={null}
              approvalActionRequestId={null}
              liveElicitationRequest={null}
              elicitationActionRequestId={null}
              liveRunAssistantText=""
              hasLiveRunAssistantText={false}
              liveRunErrorMessage=""
              isMessageListFollowing={true}
              onResolveLiveApproval={() => {}}
              onResolveLiveElicitation={() => {}}
              onMessageListScroll={() => {}}
              onToggleArtifact={() => {}}
              onOpenDiff={() => {}}
            />,
          );
        });
        const runningRow = container.querySelector(
          `[data-conversation-row-key="${runningKey}"] article.message-row`,
        );
        assert.ok(runningRow, `Missing running row for ${c.key}`);
        assertRow(runningRow, c);
      }
    }
  } finally {
    await act(async () => root.unmount());
    dom.window.HTMLElement.prototype.scrollIntoView = previousScrollIntoView;
    dom.window.close();
    for (const [key, descriptor] of prior)
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
  }
});
