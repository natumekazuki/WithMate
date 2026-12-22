import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { SessionStorage } from "../../src-electron/session/session-storage.js";
import { SessionTurnStorage } from "../../src-electron/session/session-turn-storage.js";
import { SessionTurnQueueStorage } from "../../src-electron/session/session-turn-queue-storage.js";
import { SessionExecutionReadStorage } from "../../src-electron/storage/session-execution-read.js";
import {
  buildNewSession,
  getSessionIncarnationId,
  projectHomeSessionSummary,
} from "../../src-shared/session/session-state.js";
import {
  captureRetryExecutionOptions,
  captureSessionExecutionOptions,
} from "../../src-shared/session/session-execution-options.js";
import {
  assertCapturedComposerAttachmentsAvailable,
  resolveComposerPreview,
} from "../../src-electron/files/composer-attachments.js";
import { projectProviderOutput } from "../../src-shared/session/provider-output.js";
import {
  executionOperationResultSchemas,
  type ExecutionReadOperation,
} from "../../src-shared/session/session-execution-read.js";
import { executionWindowResultSchemas } from "../../src-shared/session/session-execution-window-contract.js";
import { AuxiliarySessionStorage } from "../../src-electron/auxiliary/auxiliary-session-storage.js";
import { captureSessionTurnQueueDisplay } from "../../src-shared/session/session-turn-queue.js";
import type { RetryFailedSessionTurnRequest } from "../../src-shared/session/session-turn-queue.js";
import { MANAGED_SUBAGENT_RESULT_PREFIX } from "../../src-shared/session/managed-subagent-delivery.js";
import { projectConversationBatch } from "../../src-electron/storage/conversation-projection-worker.js";
import { MainSessionTurnQueueFacade } from "../../src-electron/app/main-session-turn-queue-facade.js";
import { SessionTurnQueueService } from "../../src-electron/session/session-turn-queue-service.js";
import { registerSessionRuntimeHandlers } from "../../src-electron/ipc/session-runtime.js";
import { createDefaultAppSettings } from "../../src-shared/settings/provider-settings-state.js";
import type { SessionTurnQueueStore } from "../../src-shared/session/session-turn-queue.js";
import type { MainIpcSessionRuntimeDeps } from "../../src-electron/ipc/contracts.js";
import type { IpcMainInvokeEvent } from "electron";
import { conversationThreadsResultSchema } from "../../src-shared/session/conversation-threads.js";
import type { SessionReply } from "../../src-shared/session/session-reply.js";
import { initiatingReply } from "../../src-electron/session/initiating-reply.js";
import { registerSessionExecutionHandlers } from "../../src-electron/ipc/session-execution.js";
import type { IpcHandleRegistrar } from "../../src-electron/ipc/contracts.js";
import { WITHMATE_READ_SESSION_EXECUTION_CHANNEL } from "../../src-shared/ipc/withmate-ipc-channels.js";
import { SessionResultReadService } from "../../src-electron/session/session-result-read-service.js";
import { readSessionMonitorPage } from "../../src-electron/session/session-monitor-query.js";

/** 一つの一時データベースに実行・キュー・発言のストアを開き、検証後にすべて閉じる。 */
async function fixture(
  action: (context: {
    sessions: SessionStorage;
    turns: SessionTurnStorage;
    queue: SessionTurnQueueStorage;
    read: SessionExecutionReadStorage;
    auxiliary: AuxiliarySessionStorage;
    directory: string;
  }) => void | Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), "withmate-execution-read-"));
  const db = join(directory, "app.db");
  const sessions = new SessionStorage(db),
    turns = new SessionTurnStorage(db),
    queue = new SessionTurnQueueStorage(db),
    read = new SessionExecutionReadStorage(db);
  const auxiliary = new AuxiliarySessionStorage(db);
  try {
    await action({ sessions, turns, queue, read, auxiliary, directory });
  } finally {
    auxiliary.close();
    read.close();
    queue.close();
    turns.close();
    sessions.close();
    await rm(directory, { recursive: true, force: true });
  }
}
/** 世代や会話の帰属を検査するため、識別子と作業領域を固定した基本 Session を作る。 */
function session() {
  return buildNewSession({
    id: "read-main",
    taskTitle: "Read",
    workspaceLabel: "workspace",
    workspacePath: "C:/workspace",
    branch: "main",
    characterId: "unknown",
    character: "Unknown",
    characterIconPath: "",
    characterThemeColors: { main: "#112233", sub: "#445566" },
    approvalMode: "on-request",
  });
}

/** Main と Monitor で終了結果の未読を共有し、会話の最新時刻は保存された該当スレッドの活動から求める。 */
test("Main thread projection and Monitor share terminal unread state while recency comes from saved thread activity", async () => {
  await fixture(async ({ sessions, turns, queue, read }) => {
    const main = sessions.insertSession({
      ...session(),
      sessionRole: "overall-coordinator",
      rootSessionId: "read-main",
      messages: [
        { role: "user", text: "source" },
        { role: "assistant", text: "source answer" },
      ],
    });
    /** メタデータの更新時刻と会話時刻を区別できるよう、更新済みの直接の子を保存する。 */
    const makeChild = (id: string) =>
      sessions.insertSession({
        ...session(),
        id,
        sessionRole: "executor",
        parentSessionId: main.id,
        createdBySessionId: main.id,
        rootSessionId: main.id,
        updatedAt: "2099-01-07T00:00:00Z",
      });
    const [a, b, c] = ["A", "B", "C"].map(makeChild);
    /** Main の対象を識別子と現在の世代を含む形式にそろえる。 */
    const target = (s: typeof main) => ({
      kind: "main" as const,
      sessionId: s.id,
      incarnationId: getSessionIncarnationId(s),
    });
    const owner = target(main);
    /** 送信元の発言番号と応答を持つ完了ターンを記録する。 */
    const turn = (seq: number) =>
      turns.createSessionTurn({
        sessionId: main.id,
        provider: main.provider,
        model: main.model,
        reasoningEffort: main.reasoningEffort,
        approvalMode: main.approvalMode,
        phase: "completed",
        userMessageSeq: seq,
        assistantMessageSeq: seq + 1,
        threadId: "",
        errorMessage: "",
        createdAt: "2099-01-01T00:00:00Z",
      });
    /** 送信元と宛先の世代、および任意の送信元ターンを受付に保存する。 */
    const send = (
      actor: typeof main,
      recipient: typeof main,
      actorTurnId?: string,
    ) =>
      queue.enqueue(target(recipient), {
        request: {
          userMessage: "fixture input",
          clientRequestId: randomUUID(),
          executionOptions: captureSessionExecutionOptions(recipient),
        },
        provider: recipient.provider,
        workspacePath: recipient.workspacePath,
        attachments: [],
        origin: {
          kind: "session",
          operation: "send",
          actorKind: "main",
          actorSessionId: actor.id,
          actorIncarnationId: target(actor).incarnationId,
          actorTurnId,
          targetSessionId: recipient.id,
          targetIncarnationId: target(recipient).incarnationId,
        },
      });
    const outgoing = send(main, a, String(turn(0).id));
    const incoming = send(b, main);
    queue.claimNext(owner);
    queue.markStarted(owner, incoming.id, {
      turnId: String(turn(2).id),
      userMessageSeq: 2,
    });
    queue.settle(owner, incoming.id, "completed");
    const savedAt = "2099-01-02T00:00:00Z";
    const incomingSaved = sessions.updateSession({
      ...main,
      updatedAt: "2099-01-01T00:00:00Z",
      messages: [...main.messages, { role: "user", text: "child B report" }],
    });
    sessions.updateSession({
      ...incomingSaved,
      updatedAt: savedAt,
      messages: [
        ...incomingSaved.messages,
        { role: "assistant", text: "parent response" },
      ],
    });
    const service = new SessionResultReadService(() => {});
    /** 終了結果の未読を既読状態サービスの正本から判定する。 */
    const hasUnreadResult = (id: string) =>
      service.getUnreadResult(id) !== null;
    /** Monitor のページを同じ未読サービスから計算する。 */
    const monitor = () =>
      readSessionMonitorPage({
        hasUnreadResult,
        /** Monitor に調べさせる三つの子を指定する。 */ listMonitorSessionIds:
          () => [a.id, b.id, c.id],
        /** 子の保存概要をホーム表示用の項目へ変換して返す。 */
        readSummaries: async () => [a, b, c].map(projectHomeSessionSummary),
        /** Main の候補だけを比較するため Auxiliary の概要は返さない。 */ readAuxiliarySummaries:
          async () => [],
        /** この比較には管理子を含めない。 */
        readManagedSubagents: async () => [],
        /** 実行中の状態ではなく保存済み結果だけを検証する。 */ getLiveSessionRun:
          () => null,
      });
    const handlers = new Map<
      string,
      Parameters<IpcHandleRegistrar["handle"]>[1]
    >();
    const window = {} as NonNullable<
      ReturnType<
        Parameters<
          typeof registerSessionExecutionHandlers
        >[1]["resolveEventWindow"]
      >
    >;
    const mainFrame = {};
    const event = {
      senderFrame: mainFrame,
      sender: {
        mainFrame,
        /** 認可を検査する IPC の送信元を生存中として扱う。 */ isDestroyed:
          () => false,
      },
    } as unknown as IpcMainInvokeEvent;
    registerSessionExecutionHandlers(
      {
        /** 登録された実行照会の IPC ハンドラーを後から呼べるように保持する。 */ handle:
          (channel, handler) => {
            handlers.set(channel, handler);
          },
      },
      {
        /** イベントが指定のウィンドウから来たものとして照合させる。 */
        resolveEventWindow: () => window,
        /** 所有する Main だけにイベント送信元と同じウィンドウを返す。 */ resolveSessionWindow:
          (id) => (id === main.id ? window : null),
        hasUnreadResult,
        /** 実行照会 IPC の入力を実 SQLite 読み取りへ渡す。 */ readExecution:
          async (input) => read.execute(input),
      },
    );
    /** 所有ウィンドウの文脈から、指定した対象へのスレッド照会を実行する。 */
    const invoke = (target: typeof owner) =>
      handlers.get(WITHMATE_READ_SESSION_EXECUTION_CHANNEL)!(
        event,
        main.id,
        "read_conversation_threads",
        { target },
      );
    /** 公開スキーマで照会の応答を解釈し、子の候補一覧を返す。 */
    const snapshot = async () =>
      conversationThreadsResultSchema.parse(await invoke(owner)).children;
    await assert.rejects(
      Promise.resolve().then(() => invoke(target(a))),
      /owning Session/,
    );
    service.recordResult({
      sessionId: a.id,
      turnId: 2,
      phase: "completed",
      assistantMessageSeq: 1,
      threadId: "",
      errorMessage: "",
      completedAt: savedAt,
    });
    const updated = await snapshot();
    assert.deepEqual(
      updated.map(({ target, lastActivityAt, hasUnreadResult }) => [
        target.sessionId,
        lastActivityAt,
        hasUnreadResult,
      ]),
      [
        [a.id, Date.parse(outgoing.createdAt), true],
        [b.id, Date.parse(savedAt), false],
        [c.id, undefined, false],
      ],
    );
    assert.equal(
      (await monitor()).entries.find(({ id }) => id === a.id)?.hasUnreadResult,
      true,
    );
    assert.equal(
      service.markRead(a.id, 2),
      true,
      "both projections left the result unread",
    );
    assert.equal(
      (await monitor()).entries.find(({ id }) => id === a.id)?.hasUnreadResult,
      false,
    );
    assert.deepEqual(
      await snapshot(),
      updated.map((child) => ({ ...child, hasUnreadResult: false })),
    );
  });
});

/** 選択された古い失敗ターンだけを再試行し、現在の実行、既存の順番、元の本文を保持することを IPC から確認する。 */
test("IPC retries saved failures before and after Turn start without rerunning the original receipt", async () => {
  await fixture(async (stores) => {
    const { sessions, turns, queue, read, directory, auxiliary } = stores;
    const saved = sessions.insertSession({
      ...session(),
      sessionRole: "overall-coordinator",
      rootSessionId: "read-main",
      workspacePath: directory,
      model: "current-model",
      reasoningEffort: "medium",
      messages: [
        { role: "user", text: "fixed instruction" },
        { role: "assistant", text: "failed response", runFailure: "failed" },
      ],
    });
    const owner = {
      sessionId: saved.id,
      incarnationId: getSessionIncarnationId(saved),
    };
    const target = { kind: "main" as const, ...owner };
    const auxiliarySaved = auxiliary.upsertAuxiliarySession({
      ...captureSessionExecutionOptions(saved),
      id: "retry-aux",
      parentSessionId: saved.id,
      provider: saved.provider,
      catalogRevision: saved.catalogRevision,
      title: "Retry Auxiliary",
      runState: "idle",
      threadId: "",
      messages: [],
      composerDraft: "",
      displayAfterMessageIndex: null,
      createdAt: "2026-12-11T00:00:00.000Z",
      updatedAt: "2026-12-11T00:00:00.000Z",
    });
    const auxTarget = {
      kind: "auxiliary" as const,
      sessionId: auxiliarySaved.id,
      incarnationId: auxiliarySaved.createdAt,
      mainSessionId: owner.sessionId,
      mainIncarnationId: owner.incarnationId,
    };
    const agent = sessions.insertSession({
      ...session(),
      id: "sender",
      taskTitle: "Sender",
      sessionRole: "executor",
      rootSessionId: saved.id,
      parentSessionId: saved.id,
      createdBySessionId: saved.id,
    });
    const peer = {
      kind: "main" as const,
      sessionId: agent.id,
      incarnationId: getSessionIncarnationId(agent),
    };
    const sourceOrigin = {
      kind: "session" as const,
      operation: "send" as const,
      targetSessionId: owner.sessionId,
      targetIncarnationId: owner.incarnationId,
      actorKind: "main" as const,
      actorSessionId: peer.sessionId,
      actorIncarnationId: peer.incarnationId,
      actorTurnId: "91",
      actorSnapshot: {
        sessionTitle: "Sender",
        character: { id: "sender-character", name: "Sender", iconPath: "" },
      },
    };
    const original = queue.enqueue(owner, {
      request: {
        userMessage: "fixed instruction",
        clientRequestId: randomUUID(),
        executionOptions: captureSessionExecutionOptions(saved),
      },
      provider: saved.provider,
      workspacePath: saved.workspacePath,
      attachments: [],
      origin: sourceOrigin,
    });
    const turnBase = {
      sessionId: saved.id,
      provider: saved.provider,
      model: saved.model,
      reasoningEffort: saved.reasoningEffort,
      approvalMode: saved.approvalMode,
      threadId: "",
      errorMessage: "",
      createdAt: "2026-12-11T00:00:00.000Z",
    };
    const failed = turns.createSessionTurn({
      ...turnBase,
      phase: "running",
      userMessageSeq: 0,
    });
    queue.claimNext(owner);
    queue.markStarted(owner, original.id, {
      turnId: String(failed.id),
      userMessageSeq: 0,
    });
    turns.updateSessionTurn(failed.id, {
      ...turnBase,
      phase: "failed",
      userMessageSeq: 0,
      assistantMessageSeq: 1,
    });
    queue.settle(owner, original.id, "failed", "failed");
    await writeFile(join(directory, "old.txt"), "Old attachment");
    await writeFile(join(directory, "new.txt"), "New attachment");
    const interruptedText = "Original request @old.txt";
    const preview = await resolveComposerPreview(saved, interruptedText);
    assert.equal(preview.attachments.length, 1);
    const pending = queue.enqueue(owner, {
      request: {
        userMessage: interruptedText,
        clientRequestId: randomUUID(),
        executionOptions: {
          ...captureSessionExecutionOptions(saved),
          model: "captured-model",
          approvalMode: "never",
          codexSandboxMode: "danger-full-access",
          codexSpeed: "fast",
        },
      },
      provider: saved.provider,
      workspacePath: saved.workspacePath,
      attachments: preview.attachments,
      origin: sourceOrigin,
    });
    assert.equal(queue.claimNext(owner)?.id, pending.id);
    const interrupted = queue.settle(
      owner,
      pending.id,
      "interrupted",
      "Stopped before start",
    );
    assert.equal(interrupted.turnId, null);
    assert.equal(interrupted.userMessageSeq, null);
    /** 画面から送った別の入力を実キューに追加し、再試行との順序を観測する。 */
    const enqueueGui = (userMessage: string) =>
      queue.enqueue(owner, {
        request: {
          userMessage,
          clientRequestId: randomUUID(),
          executionOptions: captureSessionExecutionOptions(saved),
        },
        provider: saved.provider,
        workspacePath: saved.workspacePath,
        attachments: [],
        origin: {
          kind: "gui",
          operation: "send",
          targetSessionId: owner.sessionId,
          targetIncarnationId: owner.incarnationId,
        },
      });
    const runningReceipt = enqueueGui("later instruction");
    assert.equal(queue.claimNext(owner)?.id, runningReceipt.id);
    const running = sessions.appendRunningTurnStart({
      ...owner,
      expectedMessageCount: 2,
      updatedAt: new Date(
        Date.parse(interrupted.createdAt) + 1000,
      ).toISOString(),
      userMessage: { role: "user", text: "later instruction" },
      queuedTurn: {
        queueId: runningReceipt.id,
        turn: {
          ...turnBase,
          createdAt: new Date(
            Date.parse(interrupted.createdAt) + 1000,
          ).toISOString(),
          sandboxMode: captureSessionExecutionOptions(saved).codexSandboxMode,
          phase: "running",
          userMessageSeq: 2,
        },
      },
    });
    const later = running.queuedTurn;
    assert.ok(later);
    assert.equal(sessions.getSession(saved.id)?.runState, "running");
    const earlierQueued = enqueueGui("already waiting");
    let capturedModelAvailable = true;
    const store = new Proxy(queue, {
      /** 同期ストレージのメソッドを結合し、非同期キューポートとして呼び出せるようにする。 */ get(
        instance,
        key,
      ) {
        const value = Reflect.get(instance, key);
        return typeof value === "function"
          ? async (...args: unknown[]) => value.apply(instance, args)
          : value;
      },
    }) as unknown as SessionTurnQueueStore;
    const serviceDispatches: string[] = [];
    const service = new SessionTurnQueueService({
      store,
      /** 実行中ターンがあるものとして、再試行の自動起動を抑える。 */ isRunInFlight:
        () => true,
      /** 意図しない再試行の起動を記録し、起きた場合は失敗させる。 */ dispatch:
        async (receipt) => {
          serviceDispatches.push(receipt.id);
          throw new Error("This fixture advances dispatch explicitly.");
        },
    });
    const facade = new MainSessionTurnQueueFacade({
      /** 保存処理の世代が実行中に失効しない条件を置く。 */ assertActive() {},
      /** 新規受付が禁止されていない条件で再試行を検証する。 */ assertAccepting() {},
      /** 実 SQLite に保存された Session を参照する。 */ getSession: async (
        id,
      ) =>
        id === auxiliarySaved.id
          ? { ...saved, id, incarnationId: auxiliarySaved.createdAt }
          : sessions.getSession(id),
      /** 再試行設定の検証にアプリの既定値を返す。 */
      getAppSettings: async () => createDefaultAppSettings(),
      /** 保存済み作業領域に対する外部の検証を省略する。 */ validateWorkspace:
        async () => {},
      /** 保存時と同じモデルと推論強度を候補に持つプロバイダーを返す。 */
      validateProvider: async () => ({
        provider: {
          id: "codex",
          label: "Codex",
          defaultModelId: saved.model,
          defaultReasoningEffort: saved.reasoningEffort,
          models: [
            {
              id: saved.model,
              label: "Model",
              reasoningEfforts: [saved.reasoningEffort],
            },
            ...(capturedModelAvailable
              ? [
                  {
                    id: "captured-model",
                    label: "Captured model",
                    reasoningEfforts: [saved.reasoningEffort],
                  },
                ]
              : []),
          ],
        },
      }),
      /** 直接再送は保存済みの添付を使い、編集時だけ本文から添付を解決する。 */
      preview: async (session, text) => {
        assert.notEqual(text, interruptedText);
        return resolveComposerPreview(session, text);
      },
      validateRetryAttachments: assertCapturedComposerAttachmentsAvailable,
      /** 指定の受付に対応する実行結果を実ストレージから読み、公開スキーマで解釈する。 */
      readRetryExecution: async (input) =>
        executionOperationResultSchemas.get_execution.parse(
          read.execute({
            target: input.target,
            operation: "get_execution",
            request: { target: input.target, receiptId: input.receiptId },
          }),
        ),
      store,
      service,
    });
    const handlers = new Map<
      string,
      (event: IpcMainInvokeEvent, ...args: any[]) => any
    >();
    const window = {},
      frame = {},
      sender = {
        mainFrame: frame,
        /** 画面からの再試行要求の送信元が稼働中だと報告する。 */ isDestroyed:
          () => false,
      };
    const deps = {
      queue: {
        retryFailedSessionTurn: facade.retryFailedSessionTurn.bind(facade),
      },
      /** 再試行イベントの送信元を既知のウィンドウに固定する。 */ resolveEventWindow:
        () => window,
      /** 再試行を許可する Main が同じウィンドウを所有する状態を作る。 */ resolveSessionWindow:
        () => window,
      /** Auxiliary の受付も同じ親ウィンドウの所有権チェックを通す。 */
      getAuxiliarySessionStatus: async (id: string) =>
        id === auxiliarySaved.id ? auxiliarySaved : null,
    } as unknown as MainIpcSessionRuntimeDeps;
    registerSessionRuntimeHandlers(
      {
        /** 登録した再試行 IPC を画面なしで実行できるように保存する。 */ handle:
          (channel, handler) => {
            handlers.set(channel, handler);
          },
      },
      deps,
    );
    try {
      const request: RetryFailedSessionTurnRequest = {
        target,
        receiptId: original.id,
        turnId: String(failed.id),
        clientRequestId: randomUUID(),
      };
      /** 同じ要求の再送や一部を差し替えた再試行を同じ IPC に送る。 */
      const retry = (input = request) =>
        handlers.get("withmate:retry-failed-session-turn")!(
          { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent,
          input.target.sessionId,
          input,
        );
      const result = await retry();
      assert.equal((await retry()).id, result.id);
      assert.equal(result.state, "queued");
      assert.equal(
        queue.getReceiptById(owner, runningReceipt.id)?.state,
        "running",
      );
      assert.deepEqual(
        queue
          .listActive(owner)
          .filter(({ state }) => state === "queued")
          .map(({ id }) => id),
        [earlierQueued.id, result.id],
      );
      assert.equal(queue.claimNext(owner), null);
      assert.deepEqual(serviceDispatches, []);
      assert.equal(result.captured.request.userMessage, "fixed instruction");
      assert.equal(result.captured.origin.kind, "gui");
      assert.deepEqual(result.captured.request.mainConversationFrame, peer);
      assert.deepEqual(
        queue.listActive(owner).find(({ id }) => id === result.id)?.captured
          .request.mainConversationFrame,
        peer,
      );
      assert.deepEqual(result.captured.retrySource.origin, sourceOrigin);
      assert.equal(result.captured.retrySource.turnId, String(failed.id));
      assert.deepEqual(
        sessions.getSession(saved.id)?.messages.map((message) => message.text),
        ["fixed instruction", "failed response", "later instruction"],
      );
      assert.equal(queue.getReceiptById(owner, original.id)?.state, "failed");
      const reread = executionOperationResultSchemas.get_execution.parse(
        read.execute({
          target,
          operation: "get_execution",
          request: { target, receiptId: result.id },
        }),
      );
      assert.equal(reread.retrySource?.receiptId, original.id);
      const beforeStart = {
        ...request,
        receiptId: pending.id,
        turnId: null,
        clientRequestId: randomUUID(),
      };
      const resent = await retry(beforeStart);
      assert.equal((await retry(beforeStart)).id, resent.id);
      assert.equal(resent.captured.request.userMessage, interruptedText);
      assert.deepEqual(resent.captured.attachments, preview.attachments);
      assert.equal(
        resent.captured.request.executionOptions.model,
        "captured-model",
      );
      assert.equal(resent.captured.request.executionOptions.codexSpeed, "fast");
      assert.equal(
        resent.captured.request.executionOptions.approvalMode,
        saved.approvalMode,
      );
      assert.equal(
        resent.captured.request.executionOptions.codexSandboxMode,
        saved.codexSandboxMode,
      );
      assert.equal(resent.captured.retrySource.turnId, null);
      assert.deepEqual(resent.captured.request.mainConversationFrame, peer);
      await facade.cancelQueuedSessionTurn(saved.id, resent.id);
      capturedModelAvailable = false;
      const unavailable = await retry({
        ...beforeStart,
        clientRequestId: randomUUID(),
      });
      assert.equal(unavailable.state, "rejected");
      assert.match(unavailable.reason, /Model: captured-model/);
      const editRequest = {
        ...beforeStart,
        clientRequestId: randomUUID(),
        edit: {
          userMessage: "Edited request @new.txt",
          replyTo: null,
          executionOptions: captureRetryExecutionOptions(
            captureSessionExecutionOptions(saved),
          ),
        },
      };
      const editedBeforeStart = await retry(editRequest);
      assert.equal((await retry(editRequest)).id, editedBeforeStart.id);
      assert.equal(
        editedBeforeStart.captured.request.userMessage,
        editRequest.edit.userMessage,
      );
      assert.equal(
        editedBeforeStart.captured.attachments[0].displayPath,
        "new.txt",
      );
      assert.equal(
        editedBeforeStart.captured.request.executionOptions.model,
        saved.model,
      );
      assert.equal(
        (
          await retry({
            ...beforeStart,
            receiptId: runningReceipt.id,
            clientRequestId: randomUUID(),
          })
        ).state,
        "rejected",
      );
      assert.equal(
        queue.listActive(owner).find(({ id }) => id === pending.id)
          ?.displayBeforeMessageSeq,
        2,
      );
      sessions.appendSessionTerminal({
        ...owner,
        expectedMessageCount: 3,
        assistantMessage: { role: "assistant", text: "later response" },
        metadata: {
          status: "saved",
          runState: "idle",
          threadId: "",
          updatedAt: "later-finished",
        },
        terminalCommit: {
          turnId: later.id,
          sessionId: saved.id,
          phase: "completed",
          assistantMessageSeq: 3,
          threadId: "",
          errorMessage: "",
          completedAt: "later-finished",
        },
      });
      assert.equal(
        queue.getReceiptById(owner, runningReceipt.id)?.state,
        "completed",
      );
      /** 次に起動される受付と会話枠を照合し、本文と終了結果を実ストレージで確定する。 */
      const run = (
        id: string,
        seq: number,
        text: string,
        frame?: typeof peer,
      ) => {
        const claimed = queue.claimNext(owner);
        assert.equal(claimed?.id, id);
        assert.ok(claimed?.dispatched);
        assert.deepEqual(
          claimed.dispatched.request.mainConversationFrame,
          frame,
        );
        assert.equal(claimed.dispatched.request.userMessage, text);
        const running = sessions.appendRunningTurnStart({
          ...owner,
          expectedMessageCount: seq,
          updatedAt: "retry-start",
          userMessage: {
            role: "user",
            text: claimed.dispatched.request.userMessage,
          },
          queuedTurn: {
            queueId: id,
            turn: {
              ...turnBase,
              sandboxMode: saved.codexSandboxMode,
              phase: "running",
              userMessageSeq: seq,
            },
          },
        });
        assert.ok(running.queuedTurn);
        sessions.appendSessionTerminal({
          ...owner,
          expectedMessageCount: seq + 1,
          assistantMessage: { role: "assistant", text: "retried response" },
          metadata: {
            status: "saved",
            runState: "idle",
            threadId: "",
            updatedAt: "retry-finished",
          },
          terminalCommit: {
            turnId: running.queuedTurn.id,
            sessionId: saved.id,
            phase: "completed",
            assistantMessageSeq: seq + 1,
            threadId: "",
            errorMessage: "",
            completedAt: "retry-finished",
          },
        });
        assert.equal(queue.getReceiptById(owner, id)?.state, "completed");
      };
      run(earlierQueued.id, 4, "already waiting");
      run(result.id, 6, "fixed instruction", peer);
      run(editedBeforeStart.id, 8, editRequest.edit.userMessage, peer);
      const edited = await retry({
        ...request,
        clientRequestId: randomUUID(),
      });
      queue.updateQueued(owner, edited.id, {
        userMessage: "edited by user",
        attachments: [],
      });
      run(edited.id, 10, "edited by user", peer);
      assert.equal(
        queue.listActive(owner).find(({ id }) => id === pending.id)
          ?.displayBeforeMessageSeq,
        2,
      );
      assert.deepEqual(queue.getReceiptById(owner, pending.id), interrupted);
      /** 指定した会話スレッドに属する保存済み発言の正本番号を取得する。 */
      const list = (thread?: typeof target | null) =>
        (
          executionOperationResultSchemas.list_messages.parse(
            read.execute({
              target,
              operation: "list_messages",
              request: { target, thread },
            }),
          ).items as { seq: number }[]
        ).map(({ seq }) => seq);
      assert.deepEqual(list(peer), [0, 1, 6, 7, 8, 9, 10, 11]);
      assert.deepEqual(list(null), [2, 3, 4, 5]);
      assert.deepEqual(list(), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
      assert.deepEqual(
        sessions
          .getSession(saved.id)
          ?.messages.slice(0, 4)
          .map((message) => message.text),
        [
          "fixed instruction",
          "failed response",
          "later instruction",
          "later response",
        ],
      );
      assert.deepEqual(
        queue.getReceiptById(owner, original.id)?.accepted,
        original.accepted,
      );
      const editedExecution =
        executionOperationResultSchemas.get_execution.parse(
          read.execute({
            target,
            operation: "get_execution",
            request: { target, receiptId: edited.id },
          }),
        );
      assert.equal(editedExecution.origin?.kind, "gui");
      assert.equal(
        editedExecution.retrySource?.origin.actorSessionId,
        peer.sessionId,
      );
      assert.equal(editedExecution.inputs.entry?.comparison, "changed");

      const auxSource = queue.enqueue(auxTarget, {
        ...interrupted.captured,
        request: {
          ...interrupted.captured.request,
          clientRequestId: randomUUID(),
          submitSource: "retry",
          executionOptions: captureSessionExecutionOptions(auxiliarySaved),
        },
        origin: {
          ...sourceOrigin,
          targetSessionId: auxTarget.sessionId,
          targetIncarnationId: auxTarget.incarnationId,
        },
      });
      assert.equal(queue.claimNext(auxTarget)?.id, auxSource.id);
      queue.settle(auxTarget, auxSource.id, "failed", "Failed before start");
      const auxRequest = {
        ...editRequest,
        target: auxTarget,
        receiptId: auxSource.id,
        clientRequestId: randomUUID(),
      };
      const auxEdited = await retry(auxRequest);
      assert.equal(auxEdited.state, "queued", auxEdited.reason);
      assert.equal((await retry(auxRequest)).id, auxEdited.id);
      assert.equal(auxEdited.captured.attachments[0].displayPath, "new.txt");
      assert.equal(
        queue.getReceipt(auxTarget, auxRequest.clientRequestId)?.id,
        auxEdited.id,
      );
    } finally {
      await service.close();
    }
  });
});

/** 初回入力、キュー経由の追加入力、直接入力で、それぞれが指定した返信参照を保持する。 */
test("saved start, queued Steer and direct Steer retain their own reply references", async () => {
  await fixture(({ sessions, turns, queue, read }) => {
    const seeded = sessions.insertSession({
      ...session(),
      messages: [
        { role: "user", text: "original user" },
        { role: "assistant", text: "original final answer" },
      ],
    });
    const owner = {
      sessionId: seeded.id,
      incarnationId: getSessionIncarnationId(seeded),
    };
    const target = { kind: "main" as const, ...owner };
    const base = {
      sessionId: seeded.id,
      provider: seeded.provider,
      model: seeded.model,
      reasoningEffort: seeded.reasoningEffort,
      approvalMode: seeded.approvalMode,
      sandboxMode: seeded.codexSandboxMode,
      threadId: "",
      errorMessage: "",
      createdAt: "start",
    };
    const earlier = turns.createSessionTurn({
      ...base,
      phase: "completed",
      userMessageSeq: 0,
      assistantMessageSeq: 1,
    });
    /** 任意の返信参照を持つ本文を、現在の Session のキューに追加する。 */
    const request = (userMessage: string, replyTo?: SessionReply) =>
      queue.enqueue(owner, {
        provider: seeded.provider,
        workspacePath: seeded.workspacePath,
        attachments: [],
        request: {
          userMessage,
          clientRequestId: randomUUID(),
          executionOptions: captureSessionExecutionOptions(seeded),
          ...(replyTo ? { replyTo } : {}),
        },
      });
    const finalReply = {
      target,
      seq: 1,
      finalAnswerTurnId: String(earlier.id),
    };
    const first = request("start reply", finalReply);
    queue.claimNext(owner);
    const started = sessions.appendRunningTurnStart({
      ...owner,
      updatedAt: "running",
      expectedMessageCount: 2,
      userMessage: { role: "user", text: "start reply", replyTo: finalReply },
      queuedTurn: {
        queueId: first.id,
        turn: { ...base, phase: "running", userMessageSeq: 2 },
      },
    });
    assert.ok(started.queuedTurn);
    const turnId = started.queuedTurn.id;
    const queueReply = { target, seq: 0 };
    const pending = request("queued reply", queueReply);
    const edited = queue.updateQueued(owner, pending.id, {
      userMessage: "edited queued reply",
      attachments: [],
    });
    assert.deepEqual(edited.captured.request.replyTo, queueReply);
    queue.claimForInput(owner, pending.id, "native");
    sessions.appendSessionSteer({
      ...owner,
      expectedMessageCount: 3,
      turnId,
      updatedAt: "additional",
      queuedInput: { queueId: pending.id, inputTurnId: "native" },
      userMessage: {
        role: "user",
        text: "edited queued reply",
        replyTo: queueReply,
      },
    });
    const receiptReply = { target, receiptId: first.id };
    sessions.beginSessionSteer({
      ...owner,
      expectedMessageCount: 4,
      turnId,
      nativeTurnId: "native",
      updatedAt: "direct",
      attachments: [],
      userMessage: {
        role: "user",
        text: "direct reply",
        replyTo: receiptReply,
      },
    });
    sessions.settleSessionSteer({
      ...owner,
      turnId,
      messageSeq: 4,
      state: "confirmed",
      updatedAt: "confirmed",
      expectedMessageCount: 5,
    });
    const ordinary = request("# Reply To\n\nseq: 9");
    assert.equal(
      queue.getReceipt(owner, ordinary.requestId)?.accepted?.request.replyTo,
      undefined,
    );
    assert.deepEqual(
      queue.getReceipt(owner, first.requestId)?.accepted?.request.replyTo,
      finalReply,
    );
    assert.deepEqual(
      queue.getReceipt(owner, pending.requestId)?.dispatched?.request.replyTo,
      queueReply,
    );
    const history = sessions.getConversationPage(seeded.id)!;
    assert.deepEqual(
      history.messages.map(({ text, historyIndex, replyTo }) => [
        historyIndex,
        text,
        replyTo,
      ]),
      [
        [0, "original user", undefined],
        [1, "original final answer", undefined],
        [2, "start reply", finalReply],
        [3, "edited queued reply", queueReply],
        [4, "direct reply", receiptReply],
      ],
    );
    const saved = executionOperationResultSchemas.get_message.parse(
      read.execute({
        target,
        operation: "get_message",
        request: { target, seq: finalReply.seq },
      }),
    );
    assert.equal(saved.text, "original final answer");
    assert.equal(
      String((saved.turn as { id: number }).id),
      finalReply.finalAnswerTurnId,
    );
    const accepted = executionOperationResultSchemas.get_execution_input.parse(
      read.execute({
        target,
        operation: "get_execution_input",
        request: { ...receiptReply, stage: "original" },
      }),
    );
    assert.deepEqual(
      [accepted.receiptId, accepted.text],
      [first.id, "start reply"],
    );
  });
});

/** 失敗ターンの再試行元をキューに保存し、実行照会でも同じ由来が得られることを確認する。 */
test("failed Turn retry provenance survives queue storage and execution reads", async () => {
  await fixture(({ sessions, queue, read }) => {
    const saved = sessions.insertSession(session());
    const owner = {
      sessionId: saved.id,
      incarnationId: getSessionIncarnationId(saved),
    };
    const target = { kind: "main" as const, ...owner };
    const gui = {
      kind: "gui" as const,
      operation: "send" as const,
      targetSessionId: saved.id,
      targetIncarnationId: owner.incarnationId,
    };
    const original = {
      ...gui,
      kind: "session" as const,
      actorKind: "main" as const,
      actorSessionId: "source",
      actorIncarnationId: "source-inc",
      actorTurnId: "12",
      actorSnapshot: {
        sessionTitle: "Source",
        character: { id: "character", name: "Sender", iconPath: "" },
      },
    };
    const retrySource = {
      receiptId: "old-receipt",
      turnId: "42",
      origin: original,
      changedSinceAcceptance: true,
    };
    const stored = queue.enqueue(owner, {
      request: {
        userMessage: "fixed instruction",
        clientRequestId: randomUUID(),
        executionOptions: captureSessionExecutionOptions(saved),
      },
      provider: saved.provider,
      workspacePath: saved.workspacePath,
      attachments: [],
      origin: gui,
      retrySource,
    });
    const result = executionOperationResultSchemas.get_execution.parse(
      read.execute({
        target,
        operation: "get_execution",
        request: { target, receiptId: stored.id },
      }),
    );
    assert.deepEqual(result.origin, gui);
    assert.deepEqual(result.retrySource, retrySource);
  });
});

/** 子ごとの表示アイコンを保持し、実行の完了を一覧候補の状態に反映する。 */
test("Main child candidates keep their own avatar and reflect run completion", async () => {
  await fixture(({ sessions, read }) => {
    const parent = sessions.insertSession({
      ...session(),
      characterId: "parent-agent",
      character: "Parent",
      characterIconPath: "C:/fixture/parent.png",
      sessionRole: "overall-coordinator",
    });
    const child = {
      ...session(),
      sessionRole: "executor" as const,
      rootSessionId: parent.id,
      parentSessionId: parent.id,
      createdBySessionId: parent.id,
      updatedAt: "2026-11-23T00:00:00.000Z",
    };
    const running = sessions.insertSession({
      ...child,
      id: "child-B",
      taskTitle: "Child B",
      characterId: "child-b-agent",
      character: "Reviewer",
      characterIconPath: "C:/fixture/reviewer.png",
      runState: "running",
    });
    sessions.insertSession({
      ...child,
      id: "child-A",
      taskTitle: "Child A",
      characterId: "child-a-agent",
      character: "Writer",
      characterIconPath: "",
    });
    const target = {
      kind: "main" as const,
      sessionId: parent.id,
      incarnationId: getSessionIncarnationId(parent),
    };
    /** スレッド投影を読み直し、子の識別子から最新の候補を比較できるようにする。 */
    const candidates = () =>
      new Map(
        conversationThreadsResultSchema
          .parse(
            read.execute({
              target,
              operation: "read_conversation_threads",
              request: { target },
            }),
          )
          .children.map(({ target: childTarget, character, isProcessing }) => [
            childTarget.sessionId,
            { character, isProcessing },
          ]),
      );
    const writer = {
      character: { name: "Writer", iconPath: "" },
      isProcessing: false,
    };
    const reviewer = {
      character: { name: "Reviewer", iconPath: "C:/fixture/reviewer.png" },
      isProcessing: false,
    };
    assert.deepEqual(
      candidates(),
      new Map([
        ["child-A", writer],
        ["child-B", { ...reviewer, isProcessing: true }],
      ]),
    );
    sessions.updateSession({
      ...running,
      runState: "idle",
      updatedAt: "2026-11-23T00:01:00.000Z",
    });
    assert.deepEqual(
      candidates(),
      new Map([
        ["child-A", writer],
        ["child-B", reviewer],
      ]),
    );
  });
});

/**
 * Main が作成した子だけを相手枠に含め、相手を特定できない履歴は初期枠に残す。
 * GUI からの Steer は予約分も含め、実際の対象 Turn の枠を引き継ぐ。Agent の追加入力にはこの規則を適用しない。
 */
test("Main conversation frames keep only created children and preserve unattributed history in the initial frame", async () => {
  await fixture(({ sessions, turns, queue, read }) => {
    const parent = sessions.insertSession({
      ...session(),
      id: "parent",
      sessionRole: "overall-coordinator",
      rootSessionId: "parent",
    });
    const main = sessions.insertSession({
      ...session(),
      sessionRole: "task-coordinator",
      rootSessionId: parent.id,
      parentSessionId: parent.id,
      createdBySessionId: parent.id,
    });
    const [a, b, c] = ["A", "B", "C"].map((id) =>
      sessions.insertSession({
        ...session(),
        id,
        taskTitle: `Child ${id}`,
        sessionRole: "executor",
        rootSessionId: parent.id,
        parentSessionId: main.id,
        createdBySessionId: main.id,
      }),
    );
    const sibling = sessions.insertSession({
      ...session(),
      id: "sibling",
      sessionRole: "task-coordinator",
      rootSessionId: parent.id,
      parentSessionId: parent.id,
      createdBySessionId: parent.id,
    });
    /** キューの保存操作に必要な直接所有者の識別子と世代を抽出する。 */
    const owner = (s: typeof main) => ({
      sessionId: s.id,
      incarnationId: getSessionIncarnationId(s),
    });
    /** 保存上の所有者をスレッド選択用の Main 参照に変換する。 */
    const select = (s: typeof main) => ({ kind: "main" as const, ...owner(s) });
    const target = select(main);
    /** 任意の送信元ターンと世代を記録し、古い世代も再現できる受付を作る。 */
    const send = (
      actor: typeof main,
      recipient: typeof main,
      actorTurnId?: string,
      actorIncarnationId = getSessionIncarnationId(actor),
    ) =>
      queue.enqueue(owner(recipient), {
        request: {
          userMessage: "identical text",
          clientRequestId: randomUUID(),
          executionOptions: captureSessionExecutionOptions(recipient),
        },
        attachments: [],
        provider: recipient.provider,
        workspacePath: recipient.workspacePath,
        origin: {
          kind: "session",
          operation: "send",
          actorKind: "main",
          actorSessionId: actor.id,
          actorIncarnationId,
          actorTurnId,
          targetSessionId: recipient.id,
          targetIncarnationId: getSessionIncarnationId(recipient),
        },
      });
    const base = {
      sessionId: main.id,
      provider: main.provider,
      model: main.model,
      reasoningEffort: main.reasoningEffort,
      approvalMode: main.approvalMode,
      threadId: "",
      errorMessage: "",
      createdAt: "now",
      phase: "running" as const,
    };
    const fromA = send(a, main);
    const mainTurn = turns.createSessionTurn({ ...base, userMessageSeq: 0 });
    const turnId = String(mainTurn.id);
    queue.claimNext(owner(main));
    queue.markStarted(owner(main), fromA.id, { turnId, userMessageSeq: 0 });
    const toA = send(main, a, turnId);
    const toB = send(main, b, turnId);
    const toParent = send(main, parent, turnId);
    const fromB = send(b, main);
    sessions.updateSession({
      ...main,
      runState: "running",
      messages: [{ role: "user", text: "identical text" }],
    });
    queue.claimForInput(owner(main), fromB.id, "native-main-turn");
    sessions.appendSessionSteer({
      ...owner(main),
      expectedMessageCount: 1,
      turnId: mainTurn.id,
      userMessage: { role: "user", text: "identical text" },
      updatedAt: "input",
      queuedInput: { queueId: fromB.id, inputTurnId: "native-main-turn" },
    });
    const active = queue.listActive(owner(main));
    assert.deepEqual(initiatingReply(target, select(a), turnId, active), {
      target,
      seq: 0,
    });
    assert.equal(initiatingReply(target, select(b), turnId, active), undefined);
    assert.equal(
      initiatingReply(
        target,
        { ...select(a), incarnationId: "old-incarnation" },
        turnId,
        active,
      ),
      undefined,
    );
    assert.equal(initiatingReply(target, select(a), "9999", active), undefined);
    const additional = queue.getReceipt(owner(main), fromB.requestId)!;
    assert.equal(
      initiatingReply(target, select(b), turnId, [additional]),
      undefined,
    );
    /** 保存済み会話から現在のスレッド投影を取得する。 */
    const projection = () =>
      conversationThreadsResultSchema.parse(
        read.execute({
          target,
          operation: "read_conversation_threads",
          request: { target },
        }),
      );
    const live = projection();
    assert.deepEqual(
      live.children
        .map(({ target }) => target)
        .sort((x, y) => x.sessionId.localeCompare(y.sessionId)),
      [select(a), select(b), select(c)],
    );
    assert.deepEqual(
      live.children.find((child) => child.target.sessionId === b.id)
        ?.sentMessageIndexes,
      [0],
    );
    assert.deepEqual(live.initialMessageIndexes, []);
    turns.updateSessionTurn(mainTurn.id, {
      ...base,
      phase: "completed",
      userMessageSeq: 0,
      assistantMessageSeq: 2,
    });
    queue.settle(owner(main), fromA.id, "completed");
    /** 送信元の識別子と世代を指定し、発言と応答を保存済みの実行に結び付ける。 */
    const bind = (
      actor: typeof main,
      userMessageSeq: number,
      assistantMessageSeq: number | undefined,
      incarnationId?: string,
    ) => {
      const receipt = send(actor, main, undefined, incarnationId);
      const turn = turns.createSessionTurn({ ...base, userMessageSeq });
      queue.claimNext(owner(main));
      queue.markStarted(owner(main), receipt.id, {
        turnId: String(turn.id),
        userMessageSeq,
      });
      queue.settle(owner(main), receipt.id, "completed");
      turns.updateSessionTurn(turn.id, {
        ...base,
        phase: "completed",
        userMessageSeq,
        assistantMessageSeq,
      });
      return String(turn.id);
    };
    const steerSourceTurnId = bind(parent, 3, undefined);
    const steer = {
      role: "user" as const,
      text: "identical text",
      turnInput: {
        turnId: "22",
        nativeTurnId: "native",
        state: "confirmed" as const,
        attachments: [],
        origin: {
          kind: "session" as const,
          operation: "steer" as const,
          actorKind: "main" as const,
          actorSessionId: main.id,
          actorIncarnationId: target.incarnationId,
          actorTurnId: steerSourceTurnId,
          targetSessionId: b.id,
          targetIncarnationId: getSessionIncarnationId(b),
        },
      },
    };
    sessions.updateSession({ ...b, messages: [steer] });
    bind(a, 4, undefined, "deleted-incarnation");
    bind(b, 5, 6);
    bind(sibling, 7, undefined);
    sessions.updateSession({
      ...main,
      messages: [
        { role: "user", text: "identical text" },
        { role: "user", text: "identical text" },
        { role: "assistant", text: "reply from the starting input" },
        { role: "user", text: "parent" },
        { role: "user", text: "identical text" },
        { role: "user", text: "B report" },
        { role: "assistant", text: "B report response" },
        { role: "user", text: "identical text" },
        { role: "user", text: "unattributed supervisor input" },
        ...Array.from({ length: 65 }, () => ({
          role: "assistant" as const,
          text: "unlinked legacy",
        })),
      ],
    });
    const history = projection();
    assert.deepEqual(history.initialMessageIndexes, [
      3,
      4,
      7,
      8,
      ...Array.from({ length: 65 }, (_, i) => i + 9),
    ]);
    const saved = new Map(
      history.children.map((thread) => [thread.target.sessionId, thread]),
    );
    assert.deepEqual([...saved.keys()].sort(), [a.id, b.id, c.id]);
    assert.deepEqual(saved.get("A")?.messageIndexes, [0, 2]);
    assert.deepEqual(saved.get("B")?.messageIndexes, [1, 5, 6]);
    assert.deepEqual(saved.get("B")?.sentMessageIndexes, [2, 3]);
    const {
      character: _character,
      isProcessing: _isProcessing,
      ...untouched
    } = saved.get("C")!;
    assert.deepEqual(untouched, {
      target: select(c),
      title: "Child C",
      sessionRole: "executor",
      messageIndexes: [],
      inboundTurnIds: [],
      sentMessageIndexes: [],
    });
    const exact = executionOperationResultSchemas.list_sent_deliveries.parse(
      read.execute({
        target,
        operation: "list_sent_deliveries",
        request: { target, messageSeqs: [2] },
      }),
    );
    assert.deepEqual(
      exact.items.map(({ receiptId, sourceMessageSeq }) => [
        receiptId,
        sourceMessageSeq,
      ]),
      [
        [toA.id, 2],
        [toB.id, 2],
        [toParent.id, 2],
      ],
    );
    const direct = executionOperationResultSchemas.list_sent_steers.parse(
      read.execute({
        target,
        operation: "list_sent_steers",
        request: { target, messageSeqs: [3] },
      }),
    );
    assert.deepEqual(
      direct.items.map(({ target, messageSeq, sourceMessageSeq }) => [
        target,
        messageSeq,
        sourceMessageSeq,
      ]),
      [[select(b), 0, 3]],
    );
    assert.ok(sessions.getConversationPage(main.id)!.startIndex > 2);
    assert.deepEqual(
      sessions
        .getConversationPage(main.id, { messageIndexes: [1, 2, 67] })!
        .messages.map(({ historyIndex, text }) => [historyIndex, text]),
      [
        [1, "identical text"],
        [2, "reply from the starting input"],
        [67, "unlinked legacy"],
      ],
    );
    const now = turns.createSessionTurn({ ...base, userMessageSeq: 74 });
    const start = send(b, main);
    assert.equal(queue.claimNext(target)?.id, start.id);
    queue.markStarted(target, start.id, {
      turnId: String(now.id),
      userMessageSeq: 74,
    });
    const continued = queue.enqueue(target, {
      origin: {
        kind: "gui",
        operation: "send",
        targetSessionId: main.id,
        targetIncarnationId: target.incarnationId,
      },
      attachments: [],
      provider: main.provider,
      workspacePath: main.workspacePath,
      request: {
        userMessage: "identical text",
        submitSource: "composer",
        mainConversationFrame: select(a),
        clientRequestId: randomUUID(),
        executionOptions: captureSessionExecutionOptions(main),
      },
    });
    sessions.updateSession({
      ...sessions.getSession(main.id)!,
      runState: "running",
      messages: [
        ...sessions.getSession(main.id)!.messages,
        { role: "user", text: "identical text" },
      ],
    });
    const directInput = {
      ...target,
      turnId: now.id,
      nativeTurnId: "native-live",
      expectedMessageCount: 75,
      updatedAt: "now",
      attachments: [],
      userMessage: { role: "user" as const, text: "identical text" },
    };
    sessions.beginSessionSteer(directInput);
    assert.deepEqual(
      projection().children.find(({ target }) => target.sessionId === b.id)
        ?.messageIndexes,
      [1, 5, 6, 74, 75],
    );
    sessions.settleSessionSteer({
      ...directInput,
      expectedMessageCount: 76,
      messageSeq: 75,
      state: "confirmed",
    });
    queue.claimForInput(target, continued.id, "native-live");
    sessions.appendSessionSteer({
      ...directInput,
      expectedMessageCount: 76,
      queuedInput: { queueId: continued.id, inputTurnId: "native-live" },
    });
    /** 枠の指定なし、初期枠、特定の相手について発言の正本番号を取得する。 */
    const list = (thread?: ReturnType<typeof select> | null) =>
      (
        executionOperationResultSchemas.list_messages.parse(
          read.execute({
            target,
            operation: "list_messages",
            request: { target, thread, limit: 100 },
          }),
        ).items as { seq: number }[]
      )
        .map(({ seq }) => seq)
        .filter((seq) => seq >= 74);
    assert.deepEqual(list(select(b)), [74, 75, 76]);
    assert.deepEqual(list(select(a)), []);
    assert.deepEqual(list(null), []);
    assert.deepEqual(list(), [74, 75, 76]);
  });
});

/** 画面からの送信を最初に確定した相手枠へ表示し、正しい世代と応答を指す返信だけで帰属を引き継ぐ。 */
test("Main GUI history projects fixed affinity and follows only exact preview.3 replies", async () => {
  await fixture(({ sessions, turns, queue, read }) => {
    const main = sessions.insertSession({
      ...session(),
      sessionRole: "overall-coordinator",
      rootSessionId: "read-main",
    });
    const [a, b] = ["a", "b"].map((id) =>
      sessions.insertSession({
        ...session(),
        id,
        sessionRole: "executor",
        rootSessionId: main.id,
        parentSessionId: main.id,
        createdBySessionId: main.id,
      }),
    );
    /** 返信参照と枠選択の両方で使える、現行世代付き Main 参照を作る。 */
    const targetOf = (s: typeof main) => ({
      kind: "main" as const,
      sessionId: s.id,
      incarnationId: getSessionIncarnationId(s),
    });
    const target = targetOf(main);
    const base = {
      sessionId: main.id,
      provider: main.provider,
      model: main.model,
      reasoningEffort: main.reasoningEffort,
      approvalMode: main.approvalMode,
      threadId: "",
      errorMessage: "",
      createdAt: "now",
      phase: "completed" as const,
    };
    const messages: typeof main.messages = [];
    /** 送信元・返信・相手枠・再試行の各条件を変え、受付と完了ターンのある履歴を組み立てる。 */
    const addTurn = (
      text: string,
      options: {
        from?: typeof main;
        replyTo?: SessionReply;
        frame?: ReturnType<typeof targetOf> | null;
        retry?: boolean;
      } = {},
    ) => {
      const seq = messages.length;
      const { from, replyTo, frame, retry } = options;
      const origin = {
        kind: from ? ("session" as const) : ("gui" as const),
        operation: "send" as const,
        targetSessionId: target.sessionId,
        targetIncarnationId: target.incarnationId,
        ...(from
          ? {
              actorKind: "main" as const,
              actorSessionId: from.id,
              actorIncarnationId: getSessionIncarnationId(from),
            }
          : {}),
      };
      const item = queue.enqueue(target, {
        origin,
        attachments: [],
        provider: main.provider,
        workspacePath: main.workspacePath,
        request: {
          userMessage: text,
          clientRequestId: randomUUID(),
          executionOptions: captureSessionExecutionOptions(main),
          submitSource: retry ? "retry" : "composer",
          replyTo,
          mainConversationFrame: frame,
        },
      });
      const turn = turns.createSessionTurn({
        ...base,
        userMessageSeq: seq,
        assistantMessageSeq: seq + 1,
      });
      assert.equal(queue.claimNext(target)?.id, item.id);
      queue.markStarted(target, item.id, {
        turnId: String(turn.id),
        userMessageSeq: seq,
      });
      queue.settle(target, item.id, "completed");
      messages.push(
        { role: "user", text, replyTo },
        { role: "assistant", text: "Response: " + text },
      );
      return String(turn.id);
    };
    const inbound = addTurn("Child report", { from: a });
    addTurn("Preview.3 reply", {
      replyTo: { target, seq: 1, finalAnswerTurnId: inbound },
    });
    const otherAnswer = addTurn("Preview.3 reply chain", {
      replyTo: { target, seq: 3 },
    });
    addTurn("Wrong final answer", {
      replyTo: { target, seq: 1, finalAnswerTurnId: otherAnswer },
    });
    addTurn("Old incarnation", {
      replyTo: { target: { ...target, incarnationId: "old" }, seq: 1 },
    });
    addTurn("Preview.3 without reply");
    addTurn("Send in peer B", { frame: targetOf(b) });
    const cross = addTurn("Send from ALL in reply to A", {
      frame: targetOf(a),
      replyTo: { target, seq: 1 },
    });
    addTurn("Send from ALL without reply", { frame: null });
    addTurn("Retry is not a new GUI affinity", {
      retry: true,
      replyTo: { target, seq: 1 },
    });
    sessions.updateSession({ ...main, messages });
    /** 投影が元の履歴番号、本文、返信を書き換えていないかを調べるための読み取りを行う。 */
    const snapshot = () =>
      sessions
        .getConversationPage(main.id)!
        .messages.map(({ historyIndex, text, replyTo }) => ({
          historyIndex,
          text,
          replyTo,
        }));
    const before = snapshot();
    const projection = conversationThreadsResultSchema.parse(
      read.execute({
        target,
        operation: "read_conversation_threads",
        request: { target },
      }),
    );
    assert.deepEqual(
      projection.initialMessageIndexes,
      [6, 7, 8, 9, 10, 11, 16, 17, 18, 19],
    );
    /** 生成された投影から、指定の子に対応する相手枠を取り出す。 */
    const child = (id: string) =>
      projection.children.find(({ target }) => target.sessionId === id)!;
    assert.deepEqual(child(a.id).messageIndexes, [0, 1, 2, 3, 4, 5, 14, 15]);
    assert.ok(child(a.id).inboundTurnIds.includes(cross));
    assert.deepEqual(child(b.id).messageIndexes, [12, 13]);
    /** 会話枠と範囲を指定して、公開の履歴照会を直接実行する。 */
    const list = (
      params: {
        thread?: ReturnType<typeof targetOf> | null;
        limit?: number;
        offset?: number;
      } = {},
    ) =>
      read.execute({
        target,
        operation: "list_messages",
        request: { target, ...params },
      });
    /** 履歴照会の成功を確認し、返された発言の正本番号を取り出す。 */
    const seqs = (result: ReturnType<typeof list>) => {
      assert.ok(result.ok);
      return (result.items as { seq: number }[]).map(({ seq }) => seq);
    };
    const page = list({ thread: targetOf(a), limit: 2, offset: 5 });
    assert.ok(page.ok);
    assert.deepEqual(page.window, { fromSeq: 0, toSeq: 19 });
    assert.deepEqual(
      [page.total, page.offset, page.nextOffset, seqs(page)],
      [8, 5, 7, [5, 14]],
    );
    assert.deepEqual(seqs(list({ thread: targetOf(a), offset: 7 })), [15]);
    assert.deepEqual(
      seqs(list({ thread: targetOf(b) })),
      child(b.id).messageIndexes,
    );
    assert.deepEqual(
      seqs(list({ thread: null })),
      projection.initialMessageIndexes,
    );
    assert.deepEqual(
      seqs(list()),
      messages.map((_, seq) => seq),
    );
    assert.match(
      JSON.stringify(
        list({ thread: { ...targetOf(a), incarnationId: "old" } }),
      ),
      /EXECUTION_THREAD_UNAVAILABLE/,
    );
    assert.match(
      JSON.stringify(list({ thread: target })),
      /EXECUTION_THREAD_UNAVAILABLE/,
    );
    const single = read.execute({
      target,
      operation: "get_message",
      request: { target, seq: 14 },
    });
    assert.ok(single.ok);
    assert.equal(single.text, "Send from ALL in reply to A");
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(
      before.map(({ historyIndex }) => historyIndex),
      messages.map((_, seq) => seq),
    );
  });
});

/** 送信した直接入力の厳密な対象と全文を保存し、四種類の状態をページをまたいで判別できることを確認する。 */
test("outgoing direct Steers retain exact identity, full text and four states across pages", async () => {
  await fixture(({ sessions, turns, read }) => {
    const sender = sessions.insertSession({
      ...session(),
      id: "source",
      taskTitle: "Original Source",
      messages: [
        { role: "user", text: "request" },
        { role: "assistant", text: "answer" },
        { role: "user", text: "later" },
      ],
    });
    const base = {
      sessionId: sender.id,
      provider: sender.provider,
      model: sender.model,
      reasoningEffort: sender.reasoningEffort,
      approvalMode: sender.approvalMode,
      threadId: "",
      errorMessage: "",
      createdAt: "now",
      phase: "running" as const,
    };
    const source = turns.createSessionTurn({ ...base, userMessageSeq: 0 });
    const later = turns.createSessionTurn({ ...base, userMessageSeq: 2 });
    const recipient = sessions.insertSession({ ...session(), id: "recipient" });
    const recipientIncarnation = getSessionIncarnationId(recipient);
    const origin = {
      kind: "session" as const,
      operation: "steer" as const,
      actorKind: "main" as const,
      actorSessionId: sender.id,
      actorIncarnationId: getSessionIncarnationId(sender),
      actorTurnId: String(source.id),
      actorSnapshot: captureSessionTurnQueueDisplay(sender),
      targetSessionId: "recipient",
      targetIncarnationId: recipientIncarnation,
    };
    const states = ["pending", "confirmed", "unknown", "not-sent"] as const;
    const messages = Array.from({ length: 24 }, (_, index) => ({
      role: "user" as const,
      text: `${index}: ${"Full instruction ".repeat(40)}`,
      turnInput: {
        turnId: "999",
        nativeTurnId: "native-target",
        attachments: [],
        state: states[index % 4],
        origin,
      },
    }));
    sessions.updateSession({
      ...recipient,
      messages: [
        ...messages,
        ...[
          { actorSessionId: "other" },
          { actorIncarnationId: "old" },
          { actorTurnId: String(later.id) },
          { targetIncarnationId: "old" },
          { targetSessionId: "other" },
        ].map((patch) => ({
          ...messages[0],
          text: "not in this source range",
          turnInput: {
            ...messages[0].turnInput,
            origin: { ...origin, ...patch },
          },
        })),
        {
          ...messages[0],
          text: "GUI input",
          turnInput: { ...messages[0].turnInput, origin: undefined },
        },
      ],
    });
    sessions.patchSessionMetadata(sender.id, getSessionIncarnationId(sender), {
      title: "Renamed Source",
    });
    const target = {
      kind: "main" as const,
      sessionId: sender.id,
      incarnationId: getSessionIncarnationId(sender),
    };
    /** 確定済み発言を使わず、実行中の送信元ターンから直接入力の一覧を取得する。 */
    const call = (extra: object = {}) =>
      executionOperationResultSchemas.list_sent_steers.parse(
        read.execute({
          target,
          operation: "list_sent_steers",
          request: {
            target,
            messageSeqs: [],
            liveTurnIds: [String(source.id)],
            limit: 20,
            ...extra,
          },
        }),
      );
    const first = call();
    assert.equal(first.items.length, 20);
    const next = call({ cursor: first.nextCursor });
    assert.equal(next.nextCursor, null);
    const all = [...first.items, ...next.items];
    assert.deepEqual(
      all.map((item) => [
        item.messageSeq,
        item.text,
        item.state,
        item.sourceMessageSeq,
      ]),
      messages.map((message, seq) => [
        seq,
        message.text,
        message.turnInput.state,
        null,
      ]),
    );
    assert.ok(
      all.every(
        (item) =>
          item.target.sessionId === "recipient" &&
          item.target.incarnationId === recipientIncarnation &&
          item.origin.actorSnapshot?.sessionTitle === "Original Source",
      ),
    );
    turns.updateSessionTurn(source.id, {
      ...base,
      phase: "completed",
      userMessageSeq: 0,
      assistantMessageSeq: 1,
    });
    const saved = call({ messageSeqs: [0, 1], liveTurnIds: [] });
    assert.deepEqual(
      saved.items.map((item) => [item.sequence, item.sourceMessageSeq]),
      first.items.map((item) => [item.sequence, 1]),
    );
    assert.equal(call({ messageSeqs: [], liveTurnIds: [] }).items.length, 0);
    assert.equal(call({ liveTurnIds: [String(later.id)] }).items.length, 1);
  });
});

/** 受信した本文の送信者とテーマを、対応する正確な保存済み受付から求める。 */
test("incoming sender and theme follow the exact saved receipt", async () => {
  await fixture(({ sessions, queue, turns, read }) => {
    const sender = sessions.insertSession({
      ...session(),
      id: "sender",
      characterId: "sender-character",
      character: "Sender",
      characterThemeColors: { main: "#ff8c3c", sub: "#f6ebef" },
    });
    const recipient = sessions.insertSession({
      ...session(),
      messages: [
        { role: "user", text: "from sender" },
        { role: "user", text: "from user" },
      ],
    });
    const owner = {
      sessionId: recipient.id,
      incarnationId: getSessionIncarnationId(recipient),
    };
    const target = { kind: "main" as const, ...owner };
    const origin = {
      kind: "session" as const,
      operation: "send" as const,
      actorKind: "main" as const,
      actorSessionId: sender.id,
      actorIncarnationId: getSessionIncarnationId(sender),
      actorSnapshot: captureSessionTurnQueueDisplay(sender),
      targetSessionId: recipient.id,
      targetIncarnationId: owner.incarnationId,
    };
    /** セッションと画面それぞれの送信元を指定して受信側の受付を作る。 */
    const send = (
      text: string,
      source:
        | typeof origin
        | {
            kind: "gui";
            operation: "send";
            targetSessionId: string;
            targetIncarnationId: string;
          },
    ) =>
      queue.enqueue(owner, {
        request: {
          userMessage: text,
          clientRequestId: randomUUID(),
          executionOptions: captureSessionExecutionOptions(recipient),
        },
        provider: recipient.provider,
        workspacePath: recipient.workspacePath,
        attachments: [],
        origin: source,
      });
    const receipt = send("from sender", origin);
    /** 受付 ID と発言番号のどちらからでも受信実行の詳細を取得する。 */
    const get = (request: { receiptId: string } | { messageSeq: number }) =>
      executionOperationResultSchemas.get_execution.parse(
        read.execute({
          target,
          operation: "get_execution",
          request: { target, ...request },
        }),
      );
    assert.deepEqual(
      get({ receiptId: receipt.id }).senderTheme,
      sender.characterThemeColors,
    );
    const turn = turns.createSessionTurn({
      sessionId: recipient.id,
      phase: "running",
      provider: recipient.provider,
      model: recipient.model,
      reasoningEffort: recipient.reasoningEffort,
      approvalMode: recipient.approvalMode,
      threadId: "",
      errorMessage: "",
      userMessageSeq: 0,
      createdAt: "2026-11-17T00:00:00Z",
    });
    queue.claimNext(owner);
    queue.markStarted(owner, receipt.id, {
      turnId: String(turn.id),
      userMessageSeq: 0,
    });
    queue.settle(owner, receipt.id, "completed");
    const gui = send("from user", {
      kind: "gui",
      operation: "send",
      targetSessionId: recipient.id,
      targetIncarnationId: owner.incarnationId,
    });
    const userTurn = turns.createSessionTurn({
      sessionId: recipient.id,
      phase: "running",
      provider: recipient.provider,
      model: recipient.model,
      reasoningEffort: recipient.reasoningEffort,
      approvalMode: recipient.approvalMode,
      threadId: "",
      errorMessage: "",
      userMessageSeq: 1,
      createdAt: "2026-11-17T00:00:00Z",
    });
    queue.claimNext(owner);
    queue.markStarted(owner, gui.id, {
      turnId: String(userTurn.id),
      userMessageSeq: 1,
    });
    const rows = sessions.readConversationQueryBatch(recipient.id, -1);
    const nav = projectConversationBatch({
      cacheScope: "sender-test",
      provider: recipient.provider,
      rows,
      query: { kind: "navigator", filter: "all" },
      offset: 0,
      countBefore: 0,
    });
    assert.deepEqual(
      nav.items.map((item) => ("speaker" in item ? item.speaker : null)),
      [{ kind: "agent", name: "Sender", iconPath: "" }, { kind: "user" }],
    );
    assert.deepEqual(
      get({ messageSeq: 0 }).senderTheme,
      sender.characterThemeColors,
    );
    const stale = send("stale", {
      ...origin,
      actorIncarnationId: "other-generation",
    });
    assert.equal(get({ receiptId: stale.id }).senderTheme, null);
  });
});

/** 受信した Auxiliary のテーマを、保存済みの厳密な識別情報に結び付ける。 */
test("incoming Auxiliary theme uses its exact saved identity", async () => {
  await fixture(({ sessions, auxiliary, queue, read }) => {
    const parent = sessions.insertSession({ ...session(), id: "aux-parent" });
    const recipient = sessions.insertSession(session());
    const snapshot = {
      characterId: "aux-character",
      name: "Aux Sender",
      description: "",
      iconFilePath: "",
      theme: { main: "#ff8c3c", sub: "#f6ebef" },
      definitionMarkdown: "definition",
      definitionSha256: "",
      definitionByteSize: 0,
      snapshotAt: "now",
    };
    const aux = auxiliary.upsertAuxiliarySession({
      ...captureSessionExecutionOptions(parent),
      id: "sender-aux",
      parentSessionId: parent.id,
      runState: "idle",
      title: "Aux",
      provider: "codex",
      catalogRevision: 1,
      threadId: "",
      composerDraft: "",
      messages: [],
      displayAfterMessageIndex: null,
      createdAt: "2026-11-07T00:00:00.000Z",
      updatedAt: "2026-11-07T00:00:00.000Z",
      characterId: snapshot.characterId,
      characterRuntimeSnapshot: snapshot,
    });
    const owner = {
        sessionId: recipient.id,
        incarnationId: getSessionIncarnationId(recipient),
      },
      target = { kind: "main" as const, ...owner };
    const origin = {
      kind: "session" as const,
      operation: "send" as const,
      actorKind: "auxiliary" as const,
      actorSessionId: aux.id,
      actorMainSessionId: parent.id,
      actorIncarnationId: aux.createdAt,
      actorSnapshot: {
        sessionTitle: aux.title,
        character: {
          id: snapshot.characterId,
          name: snapshot.name,
          iconPath: "",
        },
      },
      targetSessionId: recipient.id,
      targetIncarnationId: owner.incarnationId,
    };
    /** 指定の Auxiliary からの入力を保存し、照会される送信時テーマを得る。 */
    const readTheme = (source: typeof origin) => {
      const receipt = queue.enqueue(owner, {
        request: {
          userMessage: "incoming",
          clientRequestId: randomUUID(),
          executionOptions: captureSessionExecutionOptions(recipient),
        },
        provider: recipient.provider,
        workspacePath: recipient.workspacePath,
        attachments: [],
        origin: source,
      });
      return executionOperationResultSchemas.get_execution.parse(
        read.execute({
          target,
          operation: "get_execution",
          request: { target, receiptId: receipt.id },
        }),
      ).senderTheme;
    };
    assert.deepEqual(readTheme(origin), snapshot.theme);
    assert.equal(
      readTheme({ ...origin, actorIncarnationId: "different" }),
      null,
    );
    assert.equal(
      readTheme({ ...origin, actorMainSessionId: "different" }),
      null,
    );
  });
});

/** 直接入力の発言者とテーマを、ターンの開始者ではなく追加入力の送信者から求める。 */
test("direct Steer uses the input sender theme and speaker", async () => {
  await fixture(({ sessions, turns, queue, read }) => {
    const sender = sessions.insertSession({
      ...session(),
      id: "steer-sender",
      characterId: "parent-character",
      character: "Parent",
      characterThemeColors: { main: "#ff8c3c", sub: "#f6ebef" },
    });
    const starter = sessions.insertSession({
      ...session(),
      id: "starter",
      characterId: "starter-character",
      character: "Starter",
    });
    const origin = {
      kind: "session" as const,
      operation: "steer" as const,
      actorKind: "main" as const,
      actorSessionId: sender.id,
      actorIncarnationId: getSessionIncarnationId(sender),
      actorTurnId: "7",
      actorSnapshot: captureSessionTurnQueueDisplay(sender),
      targetSessionId: "read-main",
      targetIncarnationId: "recipient-inc",
    };
    const recipient = sessions.insertSession({
      ...session(),
      incarnationId: "recipient-inc",
      messages: [
        { role: "user", text: "start" },
        {
          role: "user",
          text: "steer",
          turnInput: {
            turnId: "1",
            nativeTurnId: "native",
            attachments: [],
            state: "confirmed",
            origin,
          },
        },
      ],
    });
    const turn = turns.createSessionTurn({
      sessionId: recipient.id,
      phase: "running",
      provider: recipient.provider,
      model: recipient.model,
      reasoningEffort: recipient.reasoningEffort,
      approvalMode: recipient.approvalMode,
      threadId: "",
      errorMessage: "",
      userMessageSeq: 0,
      createdAt: "2026-11-17T00:00:00Z",
    });
    assert.equal(String(turn.id), "1");
    const target = {
      kind: "main" as const,
      sessionId: recipient.id,
      incarnationId: getSessionIncarnationId(recipient),
    };
    const startOrigin = {
      ...origin,
      operation: "send" as const,
      actorSessionId: starter.id,
      actorIncarnationId: getSessionIncarnationId(starter),
      actorSnapshot: captureSessionTurnQueueDisplay(starter),
    };
    const receipt = queue.enqueue(
      { sessionId: recipient.id, incarnationId: target.incarnationId },
      {
        request: {
          userMessage: "start",
          clientRequestId: randomUUID(),
          executionOptions: captureSessionExecutionOptions(recipient),
        },
        provider: recipient.provider,
        workspacePath: recipient.workspacePath,
        attachments: [],
        origin: startOrigin,
      },
    );
    queue.claimNext(target);
    queue.markStarted(target, receipt.id, {
      turnId: String(turn.id),
      userMessageSeq: 0,
    });
    const result = executionOperationResultSchemas.get_execution.parse(
      read.execute({
        target,
        operation: "get_execution",
        request: { target, messageSeq: 1 },
      }),
    );
    assert.deepEqual(result.senderTheme, sender.characterThemeColors);
    const rows = sessions.readConversationQueryBatch(recipient.id, -1);
    const nav = projectConversationBatch({
      cacheScope: "steer-test",
      provider: recipient.provider,
      rows,
      query: { kind: "navigator", filter: "all" },
      offset: 0,
      countBefore: 0,
    });
    assert.deepEqual(
      nav.items.map((item) => "speaker" in item && item.speaker),
      [
        { kind: "agent", name: "Starter", iconPath: "" },
        { kind: "agent", name: "Parent", iconPath: "" },
      ],
    );
  });
});

/** 保存済みの結果の順で子名と本文を短く示し、出所と一致しない結果は含めない。 */
test("managed return navigator preview shows matching child results", () => {
  const sources = ["one", "two", "three"].map((id) => ({
    childSessionId: id,
    childIncarnationId: `child-${id}`,
    turnId: `turn-${id}`,
    requestId: `request-${id}`,
    provider: "codex",
  }));
  const inputOriginJson = JSON.stringify({
    kind: "session",
    operation: "send",
    targetSessionId: "caller",
    targetIncarnationId: "caller-incarnation",
    subagentResults: sources,
  });
  const text =
    MANAGED_SUBAGENT_RESULT_PREFIX +
    JSON.stringify([
      {
        ...sources[0],
        title: "Child A",
        response: "First result",
        status: "completed",
      },
      { ...sources[1], title: "Child B", response: null, status: "canceled" },
      {
        ...sources[2],
        turnId: "unrelated-turn",
        title: "Child C",
        response: "Unrelated result",
        status: "completed",
      },
    ]);
  const result = projectConversationBatch({
    cacheScope: "managed-return-preview",
    provider: "codex",
    rows: [
      {
        seq: 0,
        role: "user",
        body: JSON.stringify({ text }),
        runFailure: null,
        inputOriginJson,
      },
    ],
    query: { kind: "navigator", filter: "all" },
    offset: 0,
    countBefore: 0,
  });
  assert.deepEqual(
    result.items.map((item) => "preview" in item && item.preview),
    ["Child A: First result Child B (Stopped)"],
  );
});

/** 送信元の表示位置は検証済みの確定後だけ公開し、同じ送信を再試行しても最初の位置を保持する。 */
test("sent position survives idempotent retry only after verification", async () => {
  await fixture(({ sessions, turns, queue, read }) => {
    const sender = sessions.insertSession({
      ...session(),
      messages: [
        { role: "user", text: "start" },
        { role: "assistant", text: "before after" },
      ],
    });
    const recipient = sessions.insertSession({
      ...session(),
      id: "recipient-position",
    });
    const otherRecipient = sessions.insertSession({
      ...session(),
      id: "recipient-other",
    });
    const source = {
      kind: "main" as const,
      sessionId: sender.id,
      incarnationId: getSessionIncarnationId(sender),
    };
    const owner = {
      sessionId: recipient.id,
      incarnationId: getSessionIncarnationId(recipient),
    };
    const turn = turns.createSessionTurn({
      sessionId: sender.id,
      provider: sender.provider,
      model: sender.model,
      reasoningEffort: sender.reasoningEffort,
      approvalMode: sender.approvalMode,
      threadId: "",
      errorMessage: "",
      createdAt: "2026-11-07T00:00:00Z",
      phase: "completed",
      userMessageSeq: 0,
      assistantMessageSeq: 1,
    });
    const origin = {
      kind: "session" as const,
      actorKind: "main" as const,
      actorSessionId: sender.id,
      actorIncarnationId: source.incarnationId,
      actorTurnId: String(turn.id),
      operation: "send" as const,
      targetSessionId: recipient.id,
      targetIncarnationId: owner.incarnationId,
    };
    const captured = {
      request: {
        userMessage: "message",
        clientRequestId: randomUUID(),
        submitSource: "composer" as const,
        executionOptions: captureSessionExecutionOptions(recipient),
      },
      attachments: [],
      provider: recipient.provider,
      workspacePath: recipient.workspacePath,
      origin,
      sourceDisplayPosition: 6,
    };
    const first = queue.enqueue(owner, captured);
    assert.equal(
      queue.enqueue(owner, { ...captured, sourceDisplayPosition: 11 }).id,
      first.id,
    );
    const otherOwner = {
      sessionId: otherRecipient.id,
      incarnationId: getSessionIncarnationId(otherRecipient),
    };
    const second = queue.enqueue(otherOwner, {
      ...captured,
      request: { ...captured.request, clientRequestId: randomUUID() },
      origin: {
        ...origin,
        targetSessionId: otherOwner.sessionId,
        targetIncarnationId: otherOwner.incarnationId,
      },
    });
    const third = queue.enqueue(owner, {
      ...captured,
      request: { ...captured.request, clientRequestId: randomUUID() },
      sourceDisplayPosition: 9,
    });
    /** 発言番号が一の送信元からの保存済み配信を一覧で取得する。 */
    const readItems = () =>
      executionOperationResultSchemas.list_sent_deliveries.parse(
        read.execute({
          target: source,
          operation: "list_sent_deliveries",
          request: { target: source, messageSeqs: [1] },
        }),
      ).items;
    assert.deepEqual(
      readItems().map((item) => [item.receiptId, item.target.sessionId]),
      [
        [first.id, owner.sessionId],
        [second.id, otherOwner.sessionId],
        [third.id, owner.sessionId],
      ],
    );
    /** 最初の送信受付に付いた表示位置だけを読み取る。 */
    const readPosition = () =>
      executionOperationResultSchemas.list_sent_deliveries.parse(
        read.execute({
          target: source,
          operation: "list_sent_deliveries",
          request: { target: source, messageSeqs: [1] },
        }),
      ).items[0].sourceDisplayPosition;
    assert.equal(readPosition(), null);
    queue.verifySourceDisplayPosition(
      first.id,
      sender.id,
      source.incarnationId,
      String(turn.id),
      true,
    );
    assert.equal(readPosition(), 6);
    queue.verifySourceDisplayPosition(
      first.id,
      sender.id,
      source.incarnationId,
      String(turn.id),
      false,
    );
    assert.equal(readPosition(), null);
  });
});

/** キューと保存済み入力のどちらを照会しても、要求を受け付けた時点の実行設定を保持する。 */
test("execution settings retain the captured selection through queued and saved input reads", async () => {
  await fixture(({ sessions, queue, turns, read }) => {
    const saved = sessions.insertSession({
      ...session(),
      provider: "copilot",
      model: "captured-model",
      providerSandboxMode: "read-only",
      reasoningEffort: "xhigh",
      codexReviewer: "auto-review",
      codexSpeed: "fast",
      messages: [{ role: "user", text: "instruction" }],
    });
    const owner = {
        sessionId: saved.id,
        incarnationId: getSessionIncarnationId(saved),
      },
      target = { kind: "main" as const, ...owner };
    const options = captureSessionExecutionOptions(saved);
    const capturedOptions = { ...options, withMateReviewerExplicit: true };
    const receipt = queue.enqueue(owner, {
      request: {
        userMessage: "instruction",
        clientRequestId: randomUUID(),
        executionOptions: capturedOptions,
      },
      attachments: [],
      provider: saved.provider,
      workspacePath: saved.workspacePath,
    });
    sessions.setSessionExecutionOptions(saved.id, owner.incarnationId, {
      ...options,
      model: "next-model",
      providerSandboxMode: "danger-full-access",
      codexSpeed: "standard",
      approvalMode: "never",
    });
    /** 受付・発言・ターンの識別子で同じ実行のスナップショットを照合する。 */
    const get = (
      reference:
        { receiptId: string } | { messageSeq: number } | { turnId: string },
    ) =>
      executionOperationResultSchemas.get_execution.parse(
        read.execute({
          target,
          operation: "get_execution",
          request: { target, ...reference },
        }),
      );
    const expected = {
      source: "input",
      provider: saved.provider,
      ...capturedOptions,
    };
    assert.deepEqual(
      get({ receiptId: receipt.id }).executionSettings,
      expected,
    );
    const turn = turns.createSessionTurn({
      sessionId: saved.id,
      phase: "completed",
      provider: saved.provider,
      model: "resolved-model",
      reasoningEffort: "high",
      approvalMode: "on-request",
      threadId: "",
      errorMessage: "",
      userMessageSeq: 0,
      createdAt: "2026-11-08T00:00:00Z",
    });
    queue.claimNext(owner);
    queue.markStarted(owner, receipt.id, {
      turnId: String(turn.id),
      userMessageSeq: 0,
    });
    queue.settle(owner, receipt.id, "completed");
    assert.equal(queue.listActive(owner).length, 0);
    assert.deepEqual(get({ messageSeq: 0 }).executionSettings, expected);
    const directTurn = {
      sessionId: saved.id,
      phase: "completed" as const,
      provider: "copilot",
      model: "direct-model",
      reasoningEffort: "low" as const,
      approvalMode: "on-request" as const,
      sandboxMode: "workspace-write" as const,
      threadId: "",
      errorMessage: "",
      createdAt: "2026-11-07T00:00:00Z",
    };
    const historical = turns.createSessionTurn(directTurn);
    const explicit = turns.createSessionTurn({
      ...directTurn,
      providerSandboxMode: "workspace-write",
    });
    const legacySettings = get({
      turnId: String(historical.id),
    }).executionSettings;
    assert.equal(legacySettings?.source, "turn");
    assert.equal(legacySettings?.codexReviewer, null);
    assert.equal(legacySettings?.providerSandboxMode, undefined);
    assert.deepEqual(get({ turnId: String(explicit.id) }).executionSettings, {
      ...legacySettings,
      providerSandboxMode: "workspace-write",
    });
  });
});

/** 送信後の表示名やテーマの変更と実行完了を経ても、受付時の送信者表示を維持する。 */
test("saved sender display survives edits and completion without adopting current metadata", async () => {
  await fixture(({ sessions, queue, turns, read }) => {
    const sender = sessions.insertSession({
      ...session(),
      id: "sender",
      taskTitle: "Original Sender",
      sessionRole: "overall-coordinator",
      character: "Sender",
      characterIconPath: "C:/sender.png",
    });
    const receiver = sessions.insertSession({
      ...session(),
      messages: [
        { role: "user", text: "edited instruction" },
        { role: "assistant", text: "answer" },
      ],
    });
    const owner = {
      sessionId: receiver.id,
      incarnationId: getSessionIncarnationId(receiver),
    };
    const origin = {
      kind: "session" as const,
      actorKind: "main" as const,
      actorSessionId: sender.id,
      actorIncarnationId: getSessionIncarnationId(sender),
      actorTurnId: "12",
      actorSnapshot: captureSessionTurnQueueDisplay(sender),
      operation: "send" as const,
      targetSessionId: owner.sessionId,
      targetIncarnationId: owner.incarnationId,
      targetSnapshot: captureSessionTurnQueueDisplay(receiver),
    };
    const receipt = queue.enqueue(owner, {
      request: {
        userMessage: "original instruction",
        clientRequestId: randomUUID(),
        submitSource: "composer",
        executionOptions: captureSessionExecutionOptions(receiver),
      },
      attachments: [],
      provider: receiver.provider,
      workspacePath: receiver.workspacePath,
      origin,
    });
    queue.updateQueued(owner, receipt.id, {
      userMessage: "edited instruction",
      attachments: [],
    });
    sessions.patchSessionMetadata(sender.id, getSessionIncarnationId(sender), {
      title: "Renamed Sender",
    });
    const turn = turns.createSessionTurn({
      sessionId: receiver.id,
      provider: receiver.provider,
      model: receiver.model,
      reasoningEffort: receiver.reasoningEffort,
      approvalMode: receiver.approvalMode,
      threadId: "",
      errorMessage: "",
      createdAt: "2026-11-07T00:00:00Z",
      phase: "completed",
      userMessageSeq: 0,
      assistantMessageSeq: 1,
    });
    queue.claimNext(owner);
    queue.markStarted(owner, receipt.id, {
      turnId: String(turn.id),
      userMessageSeq: 0,
    });
    queue.settle(owner, receipt.id, "completed");
    assert.equal(queue.listActive(owner).length, 0);
    const target = { kind: "main" as const, ...owner };
    const result = executionOperationResultSchemas.get_execution.parse(
      read.execute({
        target,
        operation: "get_execution",
        request: { target, messageSeq: 0 },
      }),
    );
    assert.deepEqual(result.origin, origin);
    assert.equal(result.origin?.actorSnapshot?.sessionTitle, "Original Sender");
    const display = executionWindowResultSchemas.read_turn_input_display.parse(
      read.execute({
        target,
        operation: "read_turn_input_display",
        request: { target, messageSeq: 0 },
      }),
    );
    assert.equal(
      display.origin?.actorSnapshot?.sessionRole,
      "overall-coordinator",
    );
    assert.equal(
      display.origin?.actorSnapshot?.sessionTitle,
      "Original Sender",
    );
  });
});

/** 送信元ターンに厳密に属する配信を完全な本文とともに取得し、次の取得位置を返す。 */
test("outgoing deliveries batch exact source Turns with full immutable content and cursor", async () => {
  await fixture(({ sessions, turns, queue, read }) => {
    const sender = sessions.insertSession({
      ...session(),
      messages: [
        { role: "user", text: "start" },
        { role: "assistant", text: "answer" },
        { role: "user", text: "later" },
        { role: "assistant", text: "later answer" },
      ],
    });
    const recipient = sessions.insertSession({ ...session(), id: "recipient" });
    const recipientOwner = {
      sessionId: recipient.id,
      incarnationId: getSessionIncarnationId(recipient),
    };
    const base = {
      sessionId: sender.id,
      provider: sender.provider,
      model: sender.model,
      reasoningEffort: sender.reasoningEffort,
      approvalMode: sender.approvalMode,
      threadId: "",
      errorMessage: "",
      createdAt: "2026-11-07T00:00:00Z",
      phase: "completed" as const,
    };
    const first = turns.createSessionTurn({
      ...base,
      userMessageSeq: 0,
      assistantMessageSeq: 1,
    });
    const later = turns.createSessionTurn({
      ...base,
      userMessageSeq: 2,
      assistantMessageSeq: 3,
    });
    const origin = {
      kind: "session" as const,
      actorKind: "main" as const,
      actorSessionId: sender.id,
      actorIncarnationId: getSessionIncarnationId(sender),
      actorTurnId: String(first.id),
      operation: "send" as const,
      targetSessionId: recipient.id,
      targetIncarnationId: recipientOwner.incarnationId,
    };
    /** 送信時の由来を書き換えられる受付を作り、照会の選択条件を検証する。 */
    const send = (text: string, patch: object = {}) =>
      queue.enqueue(recipientOwner, {
        request: {
          userMessage: text,
          clientRequestId: randomUUID(),
          submitSource: "composer",
          executionOptions: captureSessionExecutionOptions(recipient),
        },
        attachments: [],
        provider: recipient.provider,
        workspacePath: recipient.workspacePath,
        origin: { ...origin, ...patch },
      });
    const a = send("a".repeat(400));
    const b = send("second");
    queue.cancelQueued(recipientOwner, b.id);
    send("other incarnation", { actorIncarnationId: "different" });
    send("other kind", { actorKind: "auxiliary" });
    send("later", { actorTurnId: String(later.id) });
    queue.updateQueued(recipientOwner, a.id, {
      userMessage: "edited",
      attachments: [],
    });
    const target = {
      kind: "main" as const,
      sessionId: sender.id,
      incarnationId: getSessionIncarnationId(sender),
    };
    /** 特定の発言からの配信を一件ずつ取得し、条件を上書きして他の場合も照合する。 */
    const call = (extra: object = {}) =>
      executionOperationResultSchemas.list_sent_deliveries.parse(
        read.execute({
          target,
          operation: "list_sent_deliveries",
          request: { target, messageSeqs: [0, 1], limit: 1, ...extra },
        }),
      );
    const page = call();
    assert.deepEqual(
      page.items.map((item) => [
        item.receiptId,
        item.sourceMessageSeq,
        item.text,
        item.state,
      ]),
      [[a.id, 1, "a".repeat(400), "queued"]],
    );
    assert.equal(page.items[0].origin.actorSnapshot, undefined);
    assert.deepEqual(page.items[0].target, { kind: "main", ...recipientOwner });
    const next = call({ cursor: page.nextCursor });
    assert.deepEqual(
      next.items.map((item) => [item.receiptId, item.state]),
      [[b.id, "canceled"]],
    );
    assert.equal(next.nextCursor, null);
    const live = call({
      messageSeqs: [],
      liveTurnIds: [String(first.id)],
      limit: 20,
    });
    assert.deepEqual(
      live.items.map((item) => [item.receiptId, item.sourceMessageSeq]),
      [
        [a.id, null],
        [b.id, null],
      ],
    );
    assert.deepEqual(
      call({ messageSeqs: [2, 3] }).items.map((item) => item.text),
      ["later"],
    );
    const answer = "Saved answer ".repeat(80);
    const actor = {
      kind: "main" as const,
      sessionId: sender.id,
      incarnationId: getSessionIncarnationId(sender),
      turnId: String(first.id),
    };
    const snapshot = {
      coordinationId: "coordination",
      kind: "blocker" as const,
      consultation: "Saved question",
      actor,
      operation: "answer",
      answer: {
        id: "answer",
        revision: 1,
        actor,
        body: answer,
        selectedChoices: [],
        createdAt: "now",
      },
      state: "open" as const,
      withdrawalReason: null,
    };
    const notification = JSON.stringify(snapshot);
    const ordinary = send(notification);
    const legacy = {
      request: {
        userMessage: notification,
        clientRequestId: randomUUID(),
        submitSource: "composer" as const,
        executionOptions: captureSessionExecutionOptions(recipient),
      },
      attachments: [],
      provider: recipient.provider,
      workspacePath: recipient.workspacePath,
      origin,
      coordination: {
        id: "coordination",
        operation: "answer",
        actor,
        answerId: "answer",
        answerRevision: 1,
      },
    };
    const coordinated = queue.enqueue(recipientOwner, legacy);
    const natural = queue.enqueue(recipientOwner, {
      ...legacy,
      request: {
        ...legacy.request,
        clientRequestId: randomUUID(),
        userMessage: answer,
      },
      coordination: { ...legacy.coordination, notification: snapshot },
    });
    const projected = call({ limit: 20 });
    const item = projected.items.find(
      (entry) => entry.receiptId === coordinated.id,
    )!;
    assert.deepEqual(item.coordination, {
      id: "coordination",
      text: answer,
      consultation: "Saved question",
    });
    assert.equal(item.text, notification);
    assert.equal(
      projected.items.find((entry) => entry.receiptId === ordinary.id)
        ?.coordination,
      undefined,
    );
    assert.deepEqual(
      projected.items.find((entry) => entry.receiptId === natural.id)
        ?.coordination,
      { id: "coordination", text: answer, consultation: "Saved question" },
    );
    const recipientTarget = { kind: "main" as const, ...recipientOwner };
    for (const receipt of [coordinated, natural, ordinary]) {
      const display =
        executionWindowResultSchemas.read_turn_input_display.parse(
          read.execute({
            target: recipientTarget,
            operation: "read_turn_input_display",
            request: { target: recipientTarget, receiptId: receipt.id },
          }),
        );
      assert.deepEqual(
        display.coordination,
        receipt === ordinary
          ? undefined
          : {
              id: "coordination",
              text: answer,
              consultation: "Saved question",
              fileSessionId: sender.id,
            },
      );
      const execution = executionOperationResultSchemas.get_execution.parse(
        read.execute({
          target: recipientTarget,
          operation: "get_execution",
          request: { target: recipientTarget, receiptId: receipt.id },
        }),
      );
      assert.deepEqual(
        execution.coordination,
        receipt === ordinary
          ? undefined
          : {
              id: "coordination",
              text: answer,
              consultation: "Saved question",
            },
      );
      const original =
        executionOperationResultSchemas.get_execution_input.parse(
          read.execute({
            target: recipientTarget,
            operation: "get_execution_input",
            request: {
              target: recipientTarget,
              receiptId: receipt.id,
              stage: "original",
            },
          }),
        );
      assert.equal(original.text, receipt === natural ? answer : notification);
    }
    const user = { kind: "user" } as const;
    const guiAnswer = queue.enqueue(recipientOwner, {
      ...legacy,
      request: {
        ...legacy.request,
        clientRequestId: randomUUID(),
        userMessage: answer,
      },
      origin: {
        kind: "gui",
        operation: "send",
        targetSessionId: recipientOwner.sessionId,
        targetIncarnationId: recipientOwner.incarnationId,
      },
      coordination: {
        ...legacy.coordination,
        actor: user,
        notification: {
          ...snapshot,
          actor: user,
          answer: { ...snapshot.answer, actor: user },
        },
      },
    });
    const userDisplay =
      executionWindowResultSchemas.read_turn_input_display.parse(
        read.execute({
          target: recipientTarget,
          operation: "read_turn_input_display",
          request: { target: recipientTarget, receiptId: guiAnswer.id },
        }),
      );
    assert.equal(
      userDisplay.coordination?.fileSessionId,
      recipientOwner.sessionId,
    );
  });
});

/** 受付 ID とターン ID の厳密な照会で、途中の出力と確定済み入力の関係を保持する。 */
test("exact receipt and Turn reads preserve partial output and committed input identity", async () => {
  await fixture(({ sessions, turns, queue, read }) => {
    const projected = projectProviderOutput(
      [
        {
          id: "answer",
          text: "あ😀answer",
          phase: "final_answer",
          role: "answer",
          completion: "complete",
          final: true,
          evidence: "codex.final_answer:item/completed",
        },
      ],
      "identified",
    );
    const saved = sessions.insertSession({
      ...session(),
      messages: [
        { role: "user", text: "start" },
        {
          role: "user",
          text: "confirmed",
          turnInput: {
            turnId: "1",
            nativeTurnId: "native",
            state: "confirmed",
            attachments: [],
          },
        },
        {
          role: "user",
          text: "uncertain",
          turnInput: {
            turnId: "1",
            nativeTurnId: "native",
            state: "unknown",
            attachments: [],
          },
        },
        {
          role: "assistant",
          text: projected.assistantText,
          output: projected.output,
          artifact: {
            title: "tool",
            activitySummary: [],
            changedFiles: [],
            runChecks: [],
            operationTimeline: [
              {
                id: "tool",
                type: "command_execution",
                summary: "check",
                details: "saved detail",
                status: "failed",
              },
            ],
          },
        },
        { role: "user", text: "later" },
        { role: "assistant", text: "wrong latest" },
      ],
    });
    const base = {
      sessionId: saved.id,
      provider: "codex",
      model: saved.model,
      reasoningEffort: saved.reasoningEffort,
      approvalMode: saved.approvalMode,
      threadId: "",
      errorMessage: "",
      createdAt: "2026-11-07T00:00:00.000Z",
    };
    const turn = turns.createSessionTurn({
      ...base,
      phase: "canceled",
      userMessageSeq: 0,
      assistantMessageSeq: 3,
    });
    turns.createSessionTurn({
      ...base,
      phase: "completed",
      userMessageSeq: 4,
      assistantMessageSeq: 5,
    });
    const owner = {
      sessionId: saved.id,
      incarnationId: getSessionIncarnationId(saved),
    };
    const receipt = queue.enqueue(owner, {
      request: {
        userMessage: "start",
        clientRequestId: randomUUID(),
        submitSource: "composer",
        executionOptions: captureSessionExecutionOptions(saved),
      },
      attachments: [],
      provider: "codex",
      workspacePath: saved.workspacePath,
    });
    queue.claimNext(owner);
    queue.markStarted(owner, receipt.id, {
      turnId: String(turn.id),
      userMessageSeq: 0,
    });
    queue.settle(owner, receipt.id, "canceled");
    const target = { kind: "main" as const, ...owner };
    /** 同じ Session に対する複数の実行照会を、指定の参照パラメーターで実行する。 */
    const call = (operation: ExecutionReadOperation, fields: object) =>
      read.execute({
        target,
        operation,
        request: { target, ...fields } as never,
      }) as Record<string, any>;
    const result = call("get_execution", { receiptId: receipt.id });
    executionOperationResultSchemas.get_execution.parse(result);
    assert.deepEqual(
      [
        result.turnId,
        result.turnState,
        result.resultState,
        result.assistantMessageSeq,
      ],
      ["1", "canceled", "partial", 3],
    );
    assert.equal(result.inputs.additional.confirmedCount, 1);
    assert.deepEqual(
      [
        call("get_execution", { messageSeq: 0 }).receiptId,
        call("get_execution", { messageSeq: 1 }).turnId,
        call("get_execution", { messageSeq: 5 }).turnId,
      ],
      [receipt.id, "1", "2"],
    );
    assert.equal(
      call("get_execution_input", { messageSeq: 1 }).text,
      "confirmed",
    );
    assert.deepEqual(result.inputs.additional.unresolved, [
      { seq: 2, state: "unknown" },
    ]);
    const output = call("get_execution_output", {
      receiptId: receipt.id,
      index: 0,
      maxChars: 2,
    });
    executionOperationResultSchemas.get_execution_output.parse(output);
    assert.equal(output.text, "あ");
    assert.equal(output.nextOffset, 1);
    assert.equal(output.unit.final, true);
    assert.equal(
      call("get_execution_output", {
        turnId: "1",
        index: 0,
        offset: 1,
        maxChars: 1,
      }).text,
      "😀",
    );
    assert.equal(
      call("get_execution_output", { turnId: "1", index: 0, offset: 2 }).code,
      "EXECUTION_INVALID_REQUEST",
    );
    assert.equal(
      call("get_execution_operation_detail", {
        turnId: "1",
        kind: "operation",
        index: 0,
      }).text,
      "saved detail",
    );
    const inputs = call("list_execution_inputs", { receiptId: receipt.id });
    executionOperationResultSchemas.list_execution_inputs.parse(inputs);
    assert.deepEqual(
      inputs.items.map((entry: any) => [entry.seq, entry.kind]),
      [
        [0, "start"],
        [1, "additional"],
      ],
    );
    const unresolved = call("list_execution_inputs", {
      receiptId: receipt.id,
      state: "unresolved",
    });
    executionOperationResultSchemas.list_execution_inputs.parse(unresolved);
    assert.deepEqual(
      unresolved.items.map((entry: any) => [entry.seq, entry.state]),
      [[2, "unknown"]],
    );
    assert.equal(
      call("get_execution_input", { turnId: "1", seq: 4 }).code,
      "EXECUTION_INPUT_NOT_FOUND",
    );
    assert.equal(
      call("get_execution", { turnId: "999" }).code,
      "EXECUTION_NOT_FOUND",
    );
    assert.equal(
      read.execute({
        target: { ...target, incarnationId: "replaced" },
        operation: "get_execution",
        request: {
          target: { ...target, incarnationId: "replaced" },
          turnId: "1",
        },
      }).ok,
      false,
    );
  });
});

/** 未確定の追加入力を待機中と結果不明に区別し、確定済みと待機へ戻した入力を混ぜない。 */
test("execution reads keep pending and unknown input claims separate from restored and confirmed input", async () => {
  await fixture(({ sessions, queue, read }) => {
    const saved = sessions.insertSession(session());
    const owner = {
      sessionId: saved.id,
      incarnationId: getSessionIncarnationId(saved),
    };
    const target = { kind: "main" as const, ...owner };
    /** 同じ実行設定の入力を、本文を差し替えて待機キューへ入れる。 */
    const enqueue = (userMessage: string) =>
      queue.enqueue(owner, {
        provider: saved.provider,
        workspacePath: saved.workspacePath,
        attachments: [],
        request: {
          userMessage,
          clientRequestId: randomUUID(),
          executionOptions: captureSessionExecutionOptions(saved),
        },
      });
    const start = enqueue("Initial input");
    queue.claimNext(owner);
    const started = sessions.appendRunningTurnStart({
      ...owner,
      updatedAt: "running",
      expectedMessageCount: 0,
      userMessage: { role: "user", text: "Initial input" },
      queuedTurn: {
        queueId: start.id,
        turn: {
          sessionId: saved.id,
          provider: saved.provider,
          model: saved.model,
          reasoningEffort: saved.reasoningEffort,
          approvalMode: saved.approvalMode,
          sandboxMode: saved.codexSandboxMode,
          threadId: "",
          errorMessage: "",
          phase: "running",
          userMessageSeq: 0,
          createdAt: "start",
        },
      },
    });
    assert.ok(started.queuedTurn);
    const turnId = started.queuedTurn.id;
    /** 入力をキューに保存し、実行中のネイティブターンへの追加入力として確保する。 */
    const claim = (text: string) =>
      queue.claimForInput(owner, enqueue(text).id, "native");
    const confirmed = claim("Confirmed");
    sessions.appendSessionSteer({
      ...owner,
      expectedMessageCount: 1,
      turnId,
      updatedAt: "confirmed",
      queuedInput: { queueId: confirmed.id, inputTurnId: "native" },
      userMessage: { role: "user", text: "Confirmed" },
    });
    const restored = claim("Not dispatched");
    queue.restoreQueuedInput(owner, restored.id, "native");
    const uncertain = claim("Unconfirmed input");
    /** 同じ Session における受付・ターンの実行照会を共通の対象指定で呼ぶ。 */
    const call = (operation: ExecutionReadOperation, fields: object) =>
      read.execute({
        target,
        operation,
        request: { target, ...fields } as never,
      });
    /** 開始したターンの追加入力の要約だけを公開応答から取り出す。 */
    const summary = () =>
      executionOperationResultSchemas.get_execution.parse(
        call("get_execution", { turnId: String(turnId) }),
      ).inputs.additional;
    assert.deepEqual(summary().unresolved, [
      { seq: null, receiptId: uncertain.id, state: "pending" },
    ]);
    queue.settle(
      owner,
      uncertain.id,
      "interrupted",
      "Input delivery was not confirmed.",
    );
    const additional = summary();
    assert.equal(additional.confirmedCount, 1);
    assert.deepEqual(additional.references, [{ seq: 1 }]);
    assert.equal(additional.unresolvedCount, 1);
    assert.deepEqual(additional.unresolved, [
      { seq: null, receiptId: uncertain.id, state: "unknown" },
    ]);
    const unresolved =
      executionOperationResultSchemas.list_execution_inputs.parse(
        call("list_execution_inputs", {
          turnId: String(turnId),
          state: "unresolved",
        }),
      );
    assert.deepEqual(unresolved.items, [
      {
        seq: null,
        state: "unknown",
        kind: "additional",
        textChars: null,
        attachments: null,
        queueId: uncertain.id,
        inputOrigin: null,
      },
    ]);
    const input = executionOperationResultSchemas.get_execution_input.parse(
      call("get_execution_input", {
        receiptId: uncertain.id,
        stage: "original",
      }),
    );
    assert.deepEqual(
      [input.receiptId, input.turnId, input.receiptState, input.text],
      [uncertain.id, String(turnId), "interrupted", "Unconfirmed input"],
    );
  });
});

/** 編集中の入力をページで取得するときは同じ保存版を要求し、最初の入力を上書きしない。 */
test("mutable input paging requires the same saved version and preserves original", async () => {
  await fixture(({ sessions, queue, read }) => {
    const saved = sessions.insertSession(session());
    const owner = {
        sessionId: saved.id,
        incarnationId: getSessionIncarnationId(saved),
      },
      target = { kind: "main" as const, ...owner };
    const receipt = queue.enqueue(owner, {
      request: {
        userMessage: "original",
        clientRequestId: randomUUID(),
        submitSource: "composer",
        executionOptions: captureSessionExecutionOptions(saved),
      },
      attachments: [],
      provider: "codex",
      workspacePath: saved.workspacePath,
    });
    /** 同じ受付を対象に、読み取る版や取得範囲を変えて照会を実行する。 */
    const get = (operation: ExecutionReadOperation, more: object = {}) =>
      read.execute({
        target,
        operation,
        request: { target, receiptId: receipt.id, ...more } as never,
      }) as Record<string, any>;
    queue.updateQueued(owner, receipt.id, {
      userMessage: "changed".repeat(10000),
      attachments: [],
    });
    const first = get("get_execution_input", { maxChars: 3 });
    executionOperationResultSchemas.get_execution_input.parse(first);
    assert.equal(first.text, "cha");
    assert.ok(first.expectedInput.length < 1024);
    assert.equal(first.inputs.entry.comparison, "changed");
    queue.updateQueued(owner, receipt.id, {
      userMessage: "original",
      attachments: [],
    });
    assert.equal(
      get("get_execution_input", {
        offset: 3,
        expectedInput: first.expectedInput,
      }).code,
      "EXECUTION_INPUT_RESTART_REQUIRED",
    );
    assert.equal(
      get("get_execution_input", { stage: "original" }).text,
      "original",
    );
    assert.equal(get("get_execution").inputs.entry.comparison, "unchanged");
    queue.cancelQueued(owner, receipt.id);
    assert.deepEqual(
      [
        get("get_execution").receiptState,
        get("get_execution").turnId,
        get("get_execution").resultState,
      ],
      ["canceled", null, "not-started"],
    );
    const listing = read.execute({
      target,
      operation: "list_executions",
      request: { target, limit: 1 },
    });
    executionOperationResultSchemas.list_executions.parse(listing);
  });
});

/** 受付のない旧形式の Auxiliary ターンに対して、由来が判定できないという分類を保持する。 */
test("Auxiliary receipt-less saved Turns preserve unknown historical classification", async () => {
  await fixture(({ sessions, auxiliary, turns, read }) => {
    const main = sessions.insertSession(session());
    const aux = auxiliary.upsertAuxiliarySession({
      ...captureSessionExecutionOptions(main),
      id: "aux-read",
      parentSessionId: main.id,
      runState: "idle",
      title: "aux",
      provider: "codex",
      catalogRevision: 1,
      threadId: "",
      composerDraft: "",
      messages: [
        { role: "user", text: "old input" },
        { role: "assistant", text: "old answer" },
        { role: "user", text: "unlinked history" },
      ],
      displayAfterMessageIndex: null,
      createdAt: "2026-11-07T00:00:00.000Z",
      updatedAt: "2026-11-07T00:00:00.000Z",
    });
    const turn = turns.createSessionTurn({
      sessionId: aux.id,
      provider: "codex",
      model: main.model,
      reasoningEffort: main.reasoningEffort,
      approvalMode: main.approvalMode,
      threadId: "",
      phase: "completed",
      userMessageSeq: 0,
      assistantMessageSeq: 1,
      errorMessage: "",
      createdAt: aux.createdAt,
    });
    const target = {
      kind: "auxiliary" as const,
      sessionId: aux.id,
      incarnationId: aux.createdAt,
      mainSessionId: main.id,
      mainIncarnationId: getSessionIncarnationId(main),
    };
    /** 保存済み Auxiliary ターンを指定し、出力を読む場合だけ先頭の位置を選ぶ。 */
    const call = (operation: ExecutionReadOperation) =>
      read.execute({
        target,
        operation,
        request: {
          target,
          turnId: String(turn.id),
          ...(operation === "get_execution_output" ? { index: 0 } : {}),
        } as never,
      }) as Record<string, any>;
    assert.equal(call("get_execution").inputs.additional.coverage, "unknown");
    const output = call("get_execution_output");
    assert.deepEqual(
      [output.text, output.unit.completion, output.finality],
      ["old answer", "unknown", "unknown"],
    );
    const badTarget = { ...target, mainIncarnationId: "wrong" };
    assert.equal(
      read.execute({
        target: badTarget,
        operation: "get_execution",
        request: { target: badTarget, turnId: String(turn.id) },
      }).ok,
      false,
    );
    const input = read.execute({
      target,
      operation: "get_execution_input",
      request: { target, turnId: String(turn.id), stage: "original" },
    }) as Record<string, any>;
    assert.equal(input.code, "EXECUTION_INPUT_UNKNOWN");
    const history = read.execute({
      target,
      operation: "get_message",
      request: { target, seq: 2 },
    }) as Record<string, any>;
    executionOperationResultSchemas.get_message.parse(history);
    assert.deepEqual([history.text, history.turn], ["unlinked history", null]);
    const missingLink = read.execute({
      target,
      operation: "get_execution",
      request: { target, messageSeq: 2 },
    }) as Record<string, any>;
    assert.equal(missingLink.code, "EXECUTION_LINK_UNAVAILABLE");
    const list = read.execute({
      target,
      operation: "list_messages",
      request: { target, limit: 1, offset: 2 },
    }) as Record<string, any>;
    executionOperationResultSchemas.list_messages.parse(list);
    assert.deepEqual(
      [list.total, list.items[0].seq, list.nextOffset],
      [3, 2, null],
    );
  });
});
