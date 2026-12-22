import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { excludeLocalPrReviewActor } from "../../src-electron/local-pr/local-pr-review.js";
import { createV6StorageWorkerBundle } from "../../src-electron/storage/storage-worker-bundle.js";
import { ensureV6Schema } from "../../src-electron/storage/database-schema-v6.js";
import {
  buildNewSession,
  getSessionIncarnationId,
  type Message,
} from "../../src-shared/session/session-state.js";
import {
  QueuedInputPreDispatchError,
  SessionTurnQueueService,
} from "../../src-electron/session/session-turn-queue-service.js";
import { assertManagedReturnOrchestrationAllowed } from "../../src-electron/settings/provider-orchestration.js";
import {
  RuntimeTurnInactiveError,
  runWithRuntimeTurnAdmission,
} from "../../src-electron/platform/agent-runtime/runtime-turn-admission.js";
import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import { executionOperationResultSchemas } from "../../src-shared/session/session-execution-read.js";
import { executionWindowResultSchemas } from "../../src-shared/session/session-execution-window-contract.js";
import type { SessionTurnInput } from "../../src-shared/session/session-turn-state.js";
import { projectProviderOutput } from "../../src-shared/session/provider-output.js";
import { collectedInputQueueId } from "../../src-shared/session/session-turn-context.js";
import { captureSessionTurnQueueDisplay } from "../../src-shared/session/session-turn-queue.js";
import type {
  SessionTurnQueueCapturedInput,
  SessionTurnQueueOwner,
  SessionTurnQueueReceipt,
} from "../../src-shared/session/session-turn-queue.js";
import { DEFAULT_APPROVAL_MODE } from "../../src-shared/settings/approval-mode.js";
import {
  createDefaultAppSettings,
  DEFAULT_PROVIDER_APP_SETTINGS,
} from "../../src-shared/settings/provider-settings-state.js";

/** 所属 Main を共用しても作成・追加依頼を実際の呼出元で区別する。 */
test("managed Subagent creation and first input share a receipt and preserve the exact caller", async () => {
  const f = await fixture();
  try {
    const auxiliary = {
      ...f.session,
      id: "aux-caller",
      parentSessionId: f.session.id,
      title: "Manual auxiliary",
      runState: "idle" as const,
      composerDraft: "",
      messages: [],
      displayAfterMessageIndex: null,
      createdAt: "aux-caller-created",
      updatedAt: "aux-caller-created",
    };
    const store = f.bundle.stores.auxiliary;
    await store.upsertAuxiliarySession(auxiliary);
    const main = {
      kind: "main" as const,
      sessionId: f.session.id,
      incarnationId: getSessionIncarnationId(f.session),
    };
    const caller = {
      kind: "auxiliary" as const,
      sessionId: auxiliary.id,
      incarnationId: auxiliary.createdAt,
      mainSessionId: main.sessionId,
      mainIncarnationId: main.incarnationId,
    };
    const prepared = {
      ...auxiliary,
      id: "managed",
      title: "Managed",
      description: "Original description",
      createdAt: "managed-created",
    };
    const initial: SessionTurnQueueCapturedInput = {
      ...f.captured("First request"),
      origin: {
        kind: "session",
        operation: "send",
        actorTurnId: "1",
        targetSessionId: prepared.id,
        targetIncarnationId: prepared.createdAt,
      },
    };
    const firstRequest = {
      requestId: initial.request.clientRequestId,
      provider: initial.provider,
      ...initial.request.executionOptions,
      title: prepared.title,
      description: prepared.description,
      message: initial.request.userMessage,
    };
    const result = await store.startManagedSubagent(caller, prepared, initial);
    assert.equal(result.receipt.captured.request.userMessage, "First request");
    assert.deepEqual(
      await store.getManagedSubagentCaller(result.child.id),
      caller,
    );
    const childTarget = {
      ...caller,
      sessionId: result.child.id,
      incarnationId: result.child.createdAt,
    };
    const displayedInput =
      executionWindowResultSchemas.read_turn_input_display.parse(
        await f.bundle.stores.execution.execute({
          operation: "read_turn_input_display",
          target: childTarget,
          request: { target: childTarget, receiptId: result.receipt.id },
        }),
      );
    assert.equal(displayedInput.origin?.actorSessionId, caller.sessionId);
    assert.equal(displayedInput.managedCall, true);
    const readChild = executionOperationResultSchemas.get_execution.parse(
      await f.bundle.stores.execution.execute({
        operation: "get_execution",
        target: childTarget,
        request: { target: childTarget, receiptId: result.receipt.id },
      }),
    );
    assert.equal(readChild.receiptId, result.receipt.id);
    assert.deepEqual(await store.listManagedSubagents(main), []);
    const mainChild = await store.startManagedSubagent(
      main,
      { ...prepared, id: "main-managed", runState: "running" },
      initial,
    );
    assert.equal(mainChild.receipt.captured.origin?.actorKind, "main");
    assert.deepEqual(
      (await store.listManagedSubagents(main)).map(({ id }) => id),
      [mainChild.child.id],
    );
    assert.deepEqual(
      (await store.listAuxiliarySessions(main.sessionId)).map(({ id }) => id),
      [auxiliary.id],
    );
    for (let index = 0; index < 24; index++) {
      const archived = { ...prepared, id: `completed-${index}` };
      await store.startManagedSubagent(main, archived, {
        ...f.captured("Archived request"),
        origin: { ...initial.origin!, targetSessionId: archived.id },
      });
    }
    assert.equal(result.child.runState, "idle");
    assert.deepEqual(
      (await store.listMonitorManagedSubagents([main.sessionId], [])).map(
        ({ summary }) => summary.id,
      ),
      [mainChild.child.id],
    );
    const monitorChildren = await store.listMonitorManagedSubagents(
      [main.sessionId],
      [result.child.id, mainChild.child.id, auxiliary.id],
    );
    assert.deepEqual(
      new Map(
        monitorChildren.map(({ summary, caller }) => [summary.id, caller]),
      ),
      new Map<string, typeof main | typeof caller>([
        [result.child.id, caller],
        [mainChild.child.id, main],
      ]),
    );
    assert.deepEqual(
      await store.getManagedSubagentStart(caller, firstRequest),
      result,
    );
    assert.deepEqual(
      await store.startManagedSubagent(
        caller,
        { ...prepared, id: "unused" },
        {
          ...initial,
          origin: {
            ...initial.origin!,
            actorTurnId: "2",
            targetSnapshot: {
              sessionTitle: prepared.title,
              character: { id: "new-character", name: "New", iconPath: "" },
            },
          },
        },
      ),
      result,
    );
    await store.patchAuxiliarySessionMetadata({
      auxiliarySessionId: prepared.id,
      parentSessionId: main.sessionId,
      createdAt: prepared.createdAt,
      patch: {
        title: "Renamed after creation",
        description: "Updated description",
      },
      updatedAt: "renamed",
    });
    const replay = await store.getManagedSubagentStart(caller, firstRequest);
    assert.equal(replay?.child.title, "Renamed after creation");
    assert.deepEqual(replay?.receipt, result.receipt);
    await assert.rejects(
      store.getManagedSubagentStart(caller, {
        ...firstRequest,
        approvalMode: "safety-focused",
      }),
      /different input/,
    );
    await assert.rejects(
      store.getManagedSubagentStart(caller, {
        ...firstRequest,
        description: "Updated description",
      }),
      (error) =>
        error instanceof QueuedInputPreDispatchError &&
        /different input/.test(error.message),
    );
    const owner = {
      sessionId: result.child.id,
      incarnationId: result.child.createdAt,
    };
    await assert.rejects(
      f.bundle.stores.queue.enqueue(owner, f.captured("GUI direct input")),
      /Only the saved caller/,
    );
    const next = await f.bundle.stores.queue.enqueue(owner, {
      ...f.captured("Follow-up"),
      origin: result.receipt.captured.origin,
    });
    assert.equal(next.sessionId, result.child.id);
    const displayedFollowUp =
      executionWindowResultSchemas.read_turn_input_display.parse(
        await f.bundle.stores.execution.execute({
          operation: "read_turn_input_display",
          target: childTarget,
          request: { target: childTarget, receiptId: next.id },
        }),
      );
    assert.equal(displayedFollowUp.managedCall, true);
    assert.deepEqual(
      (await f.bundle.stores.queue.listActive(owner)).map(({ id }) => id),
      [result.receipt.id, next.id],
    );
    await assert.rejects(
      store.startManagedSubagent(
        {
          ...caller,
          sessionId: prepared.id,
          incarnationId: prepared.createdAt,
        },
        { ...prepared, id: "grandchild" },
        f.captured("re-delegate"),
      ),
      /caller is unavailable/,
    );
    const invalid = f.captured("invalid first input");
    invalid.request.clientRequestId = " ";
    await assert.rejects(
      store.startManagedSubagent(
        caller,
        { ...prepared, id: "failed" },
        invalid,
      ),
      /request ID is invalid/,
    );
    assert.deepEqual(
      (await store.listManagedSubagents(caller)).map(({ id }) => id),
      [result.child.id],
    );
    const second = await store.startManagedSubagent(
      caller,
      { ...prepared, id: "same-name", title: replay!.child.title },
      { ...initial, request: f.captured("Different task").request },
    );
    assert.deepEqual(
      new Set((await store.listManagedSubagents(caller)).map(({ id }) => id)),
      new Set([result.child.id, second.child.id]),
    );
    assert.equal(await store.getAuxiliarySession("failed"), null);

    const queueStore = f.bundle.stores.queue;
    assert.deepEqual(
      await queueStore.listLocalPrReviewRecipients(childTarget),
      [],
    );
    const completion = {
      prId: randomUUID(),
      version: 1,
      runId: randomUUID(),
      state: "failed",
    } as const;
    const session = {
      provider: initial.provider,
      workspacePath: initial.workspacePath,
      executionOptions: initial.request.executionOptions,
      targetSnapshot: captureSessionTurnQueueDisplay({
        ...f.session,
        taskTitle: result.child.title,
      }),
    };
    await assert.rejects(
      queueStore.enqueueLocalPrCiCompletion(
        { ...childTarget, mainIncarnationId: "replaced" },
        completion,
        session,
      ),
      /recorded CI recipient/,
    );
    const notification = await queueStore.enqueueLocalPrCiCompletion(
      childTarget,
      completion,
      session,
    );
    await assert.rejects(
      queueStore.enqueue(owner, notification.captured),
      /internal completion path/,
    );
    await assert.rejects(
      queueStore.claimForInput(owner, notification.id, "active-turn"),
      /running turn no longer matches/,
    );
    const displayedNotification =
      executionWindowResultSchemas.read_turn_input_display.parse(
        await f.bundle.stores.execution.execute({
          operation: "read_turn_input_display",
          target: childTarget,
          request: { target: childTarget, receiptId: notification.id },
        }),
      );
    assert.equal(displayedNotification.origin?.kind, "local-pr-ci");
    assert.equal(displayedNotification.managedCall, undefined);
    assert.equal(
      displayedNotification.origin?.targetSessionId,
      childTarget.sessionId,
    );
    assert.equal(displayedNotification.origin?.actorSessionId, undefined);
    await queueStore.cancelQueued(owner, result.receipt.id);
    await queueStore.cancelQueued(owner, next.id);
    const claimed = await queueStore.claimNext(owner);
    assert.equal(claimed?.id, notification.id);
    assert.equal(claimed?.inputTurnId, null);
    assert.equal(
      claimed?.dispatched?.request.userMessage,
      `WithMate CI: ${JSON.stringify(completion)}`,
    );
    assert.ok(claimed?.dispatched?.origin);
    await queueStore.markStarted(owner, notification.id, {
      turnId: "91",
      userMessageSeq: 5,
    });
    await queueStore.settle(owner, notification.id, "failed");
    const retry = {
      ...claimed.dispatched,
      request: {
        ...claimed.dispatched.request,
        clientRequestId: randomUUID(),
        submitSource: "retry" as const,
      },
      origin: {
        kind: "gui" as const,
        operation: "send" as const,
        targetSessionId: owner.sessionId,
        targetIncarnationId: owner.incarnationId,
      },
      retrySource: {
        receiptId: notification.id,
        turnId: "91",
        origin: claimed.dispatched.origin,
        changedSinceAcceptance: false,
      },
    };
    const retried = await queueStore.enqueue(owner, retry);
    assert.equal(retried.captured.origin?.kind, "gui");
    assert.equal(retried.captured.retrySource?.origin.kind, "local-pr-ci");
    await assert.rejects(
      queueStore.enqueue(owner, {
        ...retry,
        request: {
          ...retry.request,
          clientRequestId: randomUUID(),
          userMessage: "unrelated",
        },
      }),
      /Only the saved caller/,
    );
  } finally {
    await f.bundle.client.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

/** 手動 Auxiliary から自分の子への追指示は、指定した Turn の解放だけで配送される。 */
test("managed child resumes delayed input after its exact Auxiliary caller Turn is released", async () => {
  const f = await fixture();
  const { auxiliary, queue } = f.bundle.stores;
  let service: SessionTurnQueueService | undefined;
  try {
    const manual = {
      ...f.session,
      id: "manual-caller",
      parentSessionId: f.session.id,
      title: "Manual Auxiliary",
      runState: "idle" as const,
      composerDraft: "",
      messages: [],
      displayAfterMessageIndex: null,
      characterId: undefined,
      characterRuntimeSnapshot: undefined,
      createdAt: "manual-created",
      updatedAt: "manual-created",
    };
    await auxiliary.upsertAuxiliarySession(manual);
    const caller = {
      kind: "auxiliary" as const,
      sessionId: manual.id,
      incarnationId: manual.createdAt,
      mainSessionId: manual.parentSessionId,
      mainIncarnationId: getSessionIncarnationId(f.session),
    };
    const target = {
      auxiliarySessionId: manual.id,
      parentSessionId: manual.parentSessionId,
      createdAt: manual.createdAt,
    };
    const started = await auxiliary.appendAuxiliaryRunningTurnStart({
      ...target,
      expectedMessageCount: 0,
      updatedAt: "manual-start",
      userMessage: { role: "user", text: "Run the task" },
    });
    assert.equal(started?.runState, "running");
    const turn = await f.bundle.stores.turn.createSessionTurn(
      f.turn(manual.id),
    );
    const { child, receipt: first } = await auxiliary.startManagedSubagent(
      caller,
      { ...manual, id: "delayed-child", createdAt: "child-created" },
      f.captured("Initial"),
    );
    const childOwner = {
      sessionId: child.id,
      incarnationId: child.createdAt,
    };
    await queue.cancelQueued(childOwner, first.id);
    const origin = {
      ...first.accepted!.origin!,
      deliveryTiming: "after_source_turn" as const,
      actorTurnId: String(turn.id),
      actorMainIncarnationId: caller.mainIncarnationId,
    };
    const stale = await queue.enqueue(childOwner, {
      ...f.captured("Wrong Main generation"),
      origin: { ...origin, actorMainIncarnationId: "replaced" },
    });
    const dispatched: SessionTurnQueueReceipt[] = [];
    let unreleased = [String(turn.id)];
    service = new SessionTurnQueueService({
      store: queue,
      /** 宛先を空け、送り手の保存と実行解放だけで配送可否が変わることを見る。 */
      isRunInFlight: () => false,
      /** 保存済みの終端と実行枠の解放を別々に切り替える。 */
      getUnreleasedSourceTurnIds: () => unreleased,
      /** 取得した受付の配送内容を記録する。 */
      dispatch: async (receipt) => {
        dispatched.push(receipt);
        return { state: "completed" };
      },
    });
    const delayed = await service.enqueue(childOwner, {
      ...f.captured("After the caller Turn"),
      origin,
    });
    assert.equal(delayed.state, "queued");
    assert.equal(delayed.sourceTurnPhase, "running");
    await service.waitForPending();
    await auxiliary.appendAuxiliaryTerminal({
      ...target,
      expectedMessageCount: 1,
      updatedAt: "manual-end",
      runState: "idle",
      threadId: "",
      preview: "",
      assistantMessage: { role: "assistant", text: "Caller completed" },
      terminalCommit: {
        sessionId: manual.id,
        turnId: turn.id,
        phase: "completed",
        assistantMessageSeq: 1,
        threadId: "",
        errorMessage: "",
        completedAt: new Date().toISOString(),
      },
    });
    assert.equal(await queue.claimNext(childOwner, unreleased), null);
    unreleased = [];
    await service.wakeSourceTurnDependents(manual.id, String(turn.id + 1));
    await service.waitForPending();
    assert.equal(dispatched.length, 0);
    await service.wakeSourceTurnDependents(manual.id, String(turn.id));
    await service.waitForPending();
    assert.deepEqual(
      dispatched.map(({ id, dispatched: input }) => [
        id,
        input?.origin?.sourceTurnPhase,
      ]),
      [[delayed.id, "completed"]],
    );
    assert.equal(
      (await queue.getReceiptById(childOwner, stale.id))?.sourceTurnPhase,
      "unknown",
    );
  } finally {
    await service?.close();
    await f.bundle.client.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

/** Worker へ渡した後で呼出元が失効すれば、子も初回受付も確定しない。 */
test("managed Subagent start cannot commit once the requesting Turn is revoked", async () => {
  const f = await fixture();
  const db = new DatabaseSync(f.options.dbPath);
  try {
    const caller = {
      kind: "main" as const,
      sessionId: f.session.id,
      incarnationId: getSessionIncarnationId(f.session),
    };
    const child = {
      ...f.session,
      id: "revoked-child",
      parentSessionId: f.session.id,
      title: "Managed",
      runState: "idle" as const,
      composerDraft: "",
      createdAt: "revoked-child-created",
      displayAfterMessageIndex: null,
    };
    const state = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    db.exec("BEGIN IMMEDIATE");
    const acceptance = runWithRuntimeTurnAdmission({ state }, () =>
      f.bundle.stores.auxiliary.startManagedSubagent(
        caller,
        child,
        f.captured("Do not start"),
      ),
    );
    Atomics.store(new Int32Array(state), 0, 1);
    db.exec("ROLLBACK");
    await assert.rejects(acceptance, RuntimeTurnInactiveError);
    assert.deepEqual(
      await f.bundle.stores.auxiliary.listManagedSubagents(caller),
      [],
    );
  } finally {
    db.close();
    await f.dispose();
  }
});

/** 受付できるまでは子の結果を固定せず、通常入力の前に一つの入力として取得する。 */
test("managed results precede ordinary input without resending to the same live Turn", async (t) => {
  for (const scenario of ["busy", "restart", "steer"] as const) {
    const restart = scenario === "restart";
    const steer = scenario === "steer";
    /** キューを再開する場合と実行枠の解放を待つ場合を、同じ永続化条件で比べる。 */
    await t.test(
      restart
        ? "restart after claim and before Turn start"
        : steer
          ? "the next child completion does not retry to the same live Turn"
          : "caller cannot steer",
      async () => {
        const f = await fixture();
        let bundle = f.bundle;
        const { auxiliary, queue } = f.bundle.stores;
        const caller = {
          kind: "main" as const,
          sessionId: f.session.id,
          incarnationId: getSessionIncarnationId(f.session),
        };
        const returnInput = {
          provider: f.session.provider,
          workspacePath: f.session.workspacePath,
          attachments: [],
          executionOptions: captureSessionExecutionOptions(f.session),
          targetSnapshot: captureSessionTurnQueueDisplay(f.session),
          deniedProviders: restart ? [] : ["opencode"],
        };
        const settings = createDefaultAppSettings();
        settings.codingProviderSettings.opencode = {
          ...DEFAULT_PROVIDER_APP_SETTINGS,
          orchestrationAllowed: false,
        };
        let callerRunning = !restart;
        let nativeTurnId: string | null = steer ? "native-caller" : null;
        const steerAttempts: SessionTurnQueueReceipt[] = [];
        const dispatched: SessionTurnQueueReceipt[] = [];
        /** 実Workerが取得した順にだけ送出を記録する。 */
        const service = () =>
          new SessionTurnQueueService({
            store: bundle.stores.queue,
            /** 呼出元の通常実行が解放されるまで、新しい Turn は始めない。 */
            isRunInFlight: () => callerRunning,
            /** 最初の送達は未送出と確定し、次の送達は ACK が不明になる。 */
            sendInput: async (receipt) => {
              steerAttempts.push(receipt);
              if (steerAttempts.length === 1)
                throw new QueuedInputPreDispatchError(
                  new Error("Input was not sent"),
                );
              throw new Error("Provider ACK lost");
            },
            managedReturns: {
              /** 新しいキューサービスも保存済みの未返却結果から宛先を復元する。 */
              owners: () => bundle.stores.queue.listManagedReturnCallers(),
              /** 子の完了で起こされたときにも同じ Turn を返す。 */
              inputTurn: async () => nativeTurnId,
              /** 現在の参加設定で、実Workerに返却の取得を任せる。 */
              prepare: (owner, live) =>
                bundle.stores.queue.enqueueManagedReturns(
                  owner,
                  returnInput,
                  live,
                ),
            },
            /** 実Workerが選んで固定した内容だけを送出順に記録する。 */
            dispatch: async (receipt) => {
              const results = receipt.dispatched?.origin?.subagentResults;
              if (results) {
                // 再起動側では、最初の取得直後に変わった設定を次の取得で読み直す。
                returnInput.deniedProviders = ["opencode"];
                assertManagedReturnOrchestrationAllowed(
                  settings,
                  returnInput.provider,
                  results,
                );
              }
              dispatched.push(receipt);
              return { state: "completed" };
            },
          });
        let runtime = restart ? null : service();
        try {
          let callerTurnId: number | undefined;
          if (steer) {
            await bundle.stores.session.appendRunningTurnStart({
              ...caller,
              expectedMessageCount: 0,
              updatedAt: "caller-start",
              userMessage: { role: "user", text: "Parent request" },
            });
            callerTurnId = (
              await bundle.stores.turn.createSessionTurn(
                f.turn(caller.sessionId),
              )
            ).id;
          }
          const ordinary = await (runtime ?? queue).enqueue(
            caller,
            f.captured("ordinary"),
          );
          /** 返却の先頭と末尾に同じ Character を使い、途中の別人を表示で取り違えないようにする。 */
          const characterFor = (index: number) => {
            const name = index === 1 ? "Juniper" : "Clover";
            const characterId = name.toLowerCase();
            return {
              characterId,
              name,
              description: "",
              iconFilePath: "",
              theme: {
                main: index === 1 ? "#445588" : "#775544",
                sub: "#f6ebef",
              },
              definitionMarkdown: "definition",
              definitionSha256: "",
              definitionByteSize: 0,
              snapshotAt: "now",
            };
          };
          const expected = [];
          for (const [i, phase] of (
            ["completed", "failed", "completed", "failed"] as const
          ).entries()) {
            const id = `subagent-${i}`;
            const input = f.captured(`Task ${i}`);
            if (i === 2) input.provider = "opencode";
            const character = characterFor(i);
            const { child, receipt } = await auxiliary.startManagedSubagent(
              caller,
              {
                ...f.session,
                id,
                provider: input.provider,
                title: `Child ${i}`,
                parentSessionId: caller.sessionId,
                runState: "idle",
                composerDraft: "",
                messages: [],
                displayAfterMessageIndex: null,
                characterId: character.characterId,
                characterRuntimeSnapshot: character,
                characterIconPath: `C:/fixtures/${character.characterId}.png`,
                createdAt: id,
              },
              input,
            );
            const childOwner = {
              sessionId: id,
              incarnationId: child.createdAt,
            };
            const target = {
              auxiliarySessionId: id,
              parentSessionId: caller.sessionId,
              createdAt: child.createdAt,
            };
            assert.equal((await queue.claimNext(childOwner))?.id, receipt.id);
            if (i === 3) {
              await queue.settle(
                childOwner,
                receipt.id,
                "failed",
                "Attachment disappeared before start",
              );
              expected.push([id, null, receipt.requestId, "failed"]);
              runtime?.wakeManagedReturns(caller);
              await runtime?.waitForPending();
              continue;
            }
            const started = await auxiliary.appendAuxiliaryRunningTurnStart({
              ...target,
              expectedMessageCount: 0,
              updatedAt: "start",
              characterRuntimeSnapshot: character,
              userMessage: { role: "user", text: input.request.userMessage },
              queuedTurn: {
                queueId: receipt.id,
                turn: { ...f.turn(id), provider: input.provider },
              },
            });
            const turnId = started!.queuedTurn!.id;
            const savedOutput = projectProviderOutput(
              [
                {
                  id: "progress",
                  text: "🔎 I am still working.",
                  role: "progress",
                  phase: "commentary",
                  completion: "complete",
                  final: false,
                  evidence: null,
                },
                {
                  id: "final",
                  text: "First answer",
                  role: "answer",
                  phase: "final_answer",
                  completion: "complete",
                  final: true,
                  evidence: "codex.final_answer:item/completed",
                },
              ],
              "identified",
            );
            await auxiliary.appendAuxiliaryTerminal({
              ...target,
              expectedMessageCount: 1,
              updatedAt: `end-${i}`,
              runState: phase === "completed" ? "idle" : "error",
              threadId: id,
              preview: "",
              assistantMessage: {
                role: "assistant",
                text:
                  i === 2
                    ? "Blocked answer"
                    : phase === "completed"
                      ? savedOutput.assistantText
                      : "Partial work before failure",
                ...(i === 0 && { output: savedOutput.output }),
              },
              terminalCommit: {
                sessionId: id,
                turnId,
                phase,
                assistantMessageSeq: 1,
                threadId: id,
                errorMessage: phase === "failed" ? "Second child failed" : "",
                completedAt: new Date(i).toISOString(),
              },
            });
            if (i === 0)
              assert.equal(
                (await auxiliary.getAuxiliarySession(id))?.messages.at(-1)
                  ?.text,
                savedOutput.assistantText,
              );
            if (i !== 2 && (!steer || i !== 1))
              expected.push([id, String(turnId), receipt.requestId, phase]);
            if (restart && i === 0) {
              const pending = await queue.enqueueManagedReturns(
                caller,
                returnInput,
              );
              assert.ok(pending);
              const claimed = await queue.claimNext(caller);
              assert.equal(claimed?.id, pending.id);
              assert.equal(claimed?.state, "starting");
              assert.equal(claimed?.turnId, null);
              assert.equal(claimed?.userMessageSeq, null);
            }
            runtime?.wakeManagedReturns(caller);
            await runtime?.waitForPending();
            if (i === 0 && callerTurnId !== undefined) {
              const turnId = String(callerTurnId);
              const context = await queue.readTurnContext(caller, turnId);
              const waiting = context.queuedMessages[0];
              assert.equal(waiting.receiptId, steerAttempts[0].id);
              assert.equal(waiting.availability, "new-turn-required");
              await assert.rejects(
                runtime!.beginQueuedEdit(
                  caller,
                  waiting.receiptId,
                  async () => {},
                ),
                /requires automatic delivery/,
              );
              await assert.rejects(
                queue.updateQueued(caller, waiting.receiptId, {
                  userMessage: "replacement text",
                  attachments: [],
                }),
                /requires automatic delivery/,
              );
              await assert.rejects(
                bundle.stores.session.appendSessionSteer({
                  ...caller,
                  expectedMessageCount: 1,
                  turnId: callerTurnId,
                  userMessage: { role: "user", text: "Collected result" },
                  updatedAt: "collection",
                  queuedInput: {
                    queueId: waiting.receiptId,
                    inputTurnId: collectedInputQueueId(turnId),
                    collection: { unreleasedSourceTurnIds: [] },
                  },
                }),
                /must start a new Turn/,
              );
            }
            if (steer && i === 1) nativeTurnId = null;
            if (scenario === "busy")
              assert.deepEqual(
                (await queue.listActive(caller)).map(({ id }) => id),
                [ordinary.id],
              );
          }
          assert.deepEqual(await queue.listManagedReturnCallers(), [caller]);
          if (restart) {
            await bundle.client.close();
            bundle = createV6StorageWorkerBundle(f.options);
            runtime = service();
            await runtime.start();
          } else {
            if (callerTurnId !== undefined)
              await bundle.stores.session.appendSessionTerminal({
                ...caller,
                expectedMessageCount: 1,
                metadata: {
                  status: "idle",
                  runState: "idle",
                  threadId: "",
                  updatedAt: "caller-end",
                },
                assistantMessage: {
                  role: "assistant",
                  text: "Parent response",
                },
                terminalCommit: {
                  sessionId: caller.sessionId,
                  turnId: callerTurnId,
                  phase: "completed",
                  assistantMessageSeq: 1,
                  threadId: "",
                  errorMessage: "",
                  completedAt: new Date().toISOString(),
                },
              });
            callerRunning = false;
            runtime!.wake(caller.sessionId);
          }
          await runtime!.waitForPending();
          assert.deepEqual(
            steerAttempts.map(({ captured }) =>
              captured.origin?.subagentResults?.map(
                ({ childSessionId }) => childSessionId,
              ),
            ),
            steer ? [["subagent-0"], ["subagent-1"]] : [],
          );
          if (steer) {
            const unknown = await queue.getReceipt(
              caller,
              steerAttempts[1].requestId,
            );
            assert.equal(unknown?.state, "interrupted");
            assert.equal(unknown?.inputTurnId, "native-caller");
          }
          assert.equal(dispatched.length, 2);
          assert.equal(dispatched[1].id, ordinary.id);
          const delivery = dispatched[0];
          assert.ok(delivery);
          assert.equal(
            delivery.captured.origin?.actorSnapshot?.sessionTitle,
            "Child 0",
          );
          assert.equal(
            delivery.captured.origin?.targetSnapshot?.sessionTitle,
            f.session.taskTitle,
          );
          const results = JSON.parse(
            delivery.captured.request.userMessage
              .split("\n")
              .slice(1)
              .join("\n"),
          );
          assert.deepEqual(
            results.map(
              (result: {
                childSessionId: string;
                turnId: string | null;
                requestId: string;
                status: string;
              }) => [
                result.childSessionId,
                result.turnId,
                result.requestId,
                result.status,
              ],
            ),
            expected,
          );
          const display =
            executionWindowResultSchemas.read_turn_input_display.parse(
              await bundle.stores.execution.execute({
                operation: "read_turn_input_display",
                target: caller,
                request: { target: caller, receiptId: delivery.id },
              }),
            );
          assert.deepEqual(
            display.managedResultSenders,
            expected.map(([id]) => {
              const childSessionId = String(id);
              const { characterId, name, theme } = characterFor(
                Number(childSessionId.at(-1)),
              );
              return {
                childSessionId,
                childIncarnationId: childSessionId,
                name,
                iconPath: `C:/fixtures/${characterId}.png`,
                theme,
              };
            }),
          );
          assert.equal(results[0].response, "First answer");
          if (!steer) {
            assert.equal(results[1].response, "Partial work before failure");
            assert.equal(results[1].error, "Second child failed");
          }
          assert.equal(
            results.at(-1).error,
            "Attachment disappeared before start",
          );
          const active = await bundle.stores.queue.listActive(caller);
          assert.equal(active.length, steer ? 2 : 1);
          const denied = active.find(({ state }) => state === "failed");
          assert.ok(denied);
          assert.equal(
            denied.captured.origin?.subagentResults?.[0].provider,
            "opencode",
          );
          assert.doesNotMatch(
            denied.captured.request.userMessage,
            /Blocked answer/,
          );
          assert.deepEqual(
            await bundle.stores.queue.listManagedReturnCallers(),
            [],
          );
        } finally {
          await runtime?.close();
          await bundle.client.close();
          await rm(f.directory, { recursive: true, force: true });
        }
      },
    );
  }
});

/** 開始前の取消と保存済み終端の読み戻しは、別の操作を待たず実呼出元に返す。 */
test("canceling or recovering a managed child wakes its idle caller", async () => {
  const f = await fixture();
  const { auxiliary, queue } = f.bundle.stores;
  const caller = {
    kind: "main" as const,
    sessionId: f.session.id,
    incarnationId: getSessionIncarnationId(f.session),
  };
  const canceledId = "canceled-child";
  const dispatched: SessionTurnQueueReceipt[] = [];
  let recoveredTurn: number | undefined;
  const service = new SessionTurnQueueService({
    store: queue,
    /** 子の初回依頼は開始前に保留し、親の返却はすぐに受け取れる状態にする。 */
    isRunInFlight: (sessionId) => sessionId === canceledId,
    managedReturns: {
      /** 親へ返し終わっていない結果を保存から取得する。 */
      owners: () => queue.listManagedReturnCallers(),
      /** 親は実行中ではないため、新しい Turn で受け取る。 */
      inputTurn: async () => null,
      /** 正本から返却を作る。 */
      prepare: (owner, live) =>
        queue.enqueueManagedReturns(
          owner,
          {
            provider: f.session.provider,
            workspacePath: f.session.workspacePath,
            attachments: [],
            executionOptions: captureSessionExecutionOptions(f.session),
            targetSnapshot: captureSessionTurnQueueDisplay(f.session),
            deniedProviders: [],
          },
          live,
        ),
      /** 保存済みの呼出元を起こす。 */
      childSettled: () => service.wakeManagedReturns(caller),
    },
    /** 子の終端は保存するが応答を失い、親が受け取った返却はそのまま記録する。 */
    dispatch: async (receipt) => {
      if (receipt.sessionId === caller.sessionId) {
        dispatched.push(receipt);
        return { state: "completed" };
      }
      const target = {
        auxiliarySessionId: receipt.sessionId,
        parentSessionId: caller.sessionId,
        createdAt: receipt.incarnationId,
      };
      const started = await auxiliary.appendAuxiliaryRunningTurnStart({
        ...target,
        expectedMessageCount: 0,
        updatedAt: "start",
        userMessage: {
          role: "user",
          text: receipt.captured.request.userMessage,
        },
        queuedTurn: { queueId: receipt.id, turn: f.turn(receipt.sessionId) },
      });
      assert.ok(started?.queuedTurn);
      const turnId = started.queuedTurn.id;
      await auxiliary.appendAuxiliaryTerminal({
        ...target,
        expectedMessageCount: 1,
        updatedAt: "end",
        runState: "idle",
        threadId: "",
        preview: "",
        assistantMessage: { role: "assistant", text: "Saved result" },
        terminalCommit: {
          sessionId: receipt.sessionId,
          turnId,
          phase: "completed",
          assistantMessageSeq: 1,
          threadId: "",
          errorMessage: "",
          completedAt: "end",
        },
      });
      recoveredTurn = turnId;
      throw new Error("Terminal reply lost");
    },
  });
  try {
    for (const id of [canceledId, "recovered-child"]) {
      const { receipt } = await auxiliary.startManagedSubagent(
        caller,
        {
          ...f.session,
          id,
          title: "Child",
          parentSessionId: caller.sessionId,
          runState: "idle",
          composerDraft: "",
          messages: [],
          displayAfterMessageIndex: null,
          characterId: undefined,
          characterRuntimeSnapshot: undefined,
          createdAt: "child-created",
        },
        f.captured("Child task"),
      );
      service.acceptCommittedReceipt(receipt);
      await service.waitForPending();
      if (id === canceledId) {
        await service.cancelQueued(receipt, receipt.id);
        await service.waitForPending();
      } else {
        assert.ok(recoveredTurn);
      }
      const delivery = dispatched.shift();
      assert.deepEqual(
        delivery?.dispatched?.origin?.subagentResults?.map(
          ({ childSessionId, requestId, turnId }) => ({
            childSessionId,
            requestId,
            turnId,
          }),
        ),
        [
          {
            childSessionId: id,
            requestId: receipt.requestId,
            turnId: recoveredTurn === undefined ? null : String(recoveredTurn),
          },
        ],
      );
      assert.deepEqual(dispatched, []);
    }
  } finally {
    await service.close();
    await f.bundle.client.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "contract"
// claim = "Main/Auxの待機順変更は捕捉内容と受付履歴を保持して永続化し、列競合と書込失敗では部分変更せず、移行後も保存順でclaimする"
// oracle = { type = "contract", ref = "GitHub Issue #912: Main/Aux未開始だけの順変更と列競合時非適用" }
// fault = "sequenceやcaptureを書き換える、stale列を上書きする、position更新を部分commitする、または再open/旧schema更新で順序を失う"
// observable = "Worker再open後のreceipt全field、履歴cursor、競合outcome、rollback後の順、claim ID列"
// observation_boundary = "public-boundary"
// scope = "実V6 Worker queue保存・Main/Aux owner・schema追加・順変更transaction"
// lifecycle = "permanent"
// impact = "指示内容の破壊、取消や開始済み指示の復活、意図しない順の実行を防ぐ"
// distinction = "既存FIFO testは並べ替えやposition更新途中のrollbackを通らない。2 ownerを同じ小規模DBで確認する"
// @end-test-value
/** MainとAuxiliaryの順変更は失敗時に一件も更新せず、成功時は履歴を保ったまま再起動後にも保存順で処理されることを確かめる。 */
test("Main/Auxの順変更は原子的に保存し競合と履歴を保持する", async () => {
  const f = await fixture();
  const db = new DatabaseSync(f.options.dbPath);
  let reopened: ReturnType<typeof createV6StorageWorkerBundle> | undefined;
  try {
    const aux = await f.bundle.stores.auxiliary.upsertAuxiliarySession({
      ...f.session,
      id: "reorder-aux",
      parentSessionId: f.session.id,
      title: "Aux",
      runState: "idle",
      composerDraft: "draft",
      messages: [],
      displayAfterMessageIndex: null,
      characterId: undefined,
      characterRuntimeSnapshot: undefined,
      createdAt: "created",
      updatedAt: "created",
    });
    const owners = [
      {
        sessionId: f.session.id,
        incarnationId: getSessionIncarnationId(f.session),
      },
      { sessionId: aux.id, incarnationId: aux.createdAt },
    ];
    const snapshots: Array<{
      owner: SessionTurnQueueOwner;
      ids: string[];
      receipts: SessionTurnQueueReceipt[];
    }> = [];
    const requests = ["one", "two", "three"].map(f.captured);
    for (const owner of owners) {
      const rows = [];
      // 同じ要求キーを親と子で使っても、お互いの受付が一覧・個別照会に混ざらない。
      for (const captured of requests)
        rows.push(
          await f.bundle.stores.queue.enqueue(owner, {
            ...captured,
            request: { ...captured.request, submitSource: "retry" },
            attachments: [
              {
                id: captured.request.userMessage,
                kind: "file",
                source: "text",
                absolutePath: "C:/workspace/input.txt",
                displayPath: "input.txt",
                workspaceRelativePath: "input.txt",
                isOutsideWorkspace: false,
              },
            ],
          }),
        );
      const ids = rows.map((row) => row.id);
      await assert.rejects(
        f.bundle.stores.queue.reorderQueued(owner, ids, [
          ids[0]!,
          ids[0]!,
          ids[2]!,
        ]),
        /unique identities/,
      );
      await assert.rejects(
        f.bundle.stores.queue.reorderQueued(
          { ...owner, incarnationId: "stale" },
          ids,
          [...ids].reverse(),
        ),
        /incarnation mismatch/,
      );
      db.exec(`CREATE TRIGGER fail_reorder BEFORE UPDATE OF queue_position ON session_turn_queue_v6
        WHEN OLD.id = '${ids[1]}' BEGIN SELECT RAISE(ABORT, 'reorder failed'); END`);
      await assert.rejects(
        f.bundle.stores.queue.reorderQueued(owner, ids, [...ids].reverse()),
        /reorder failed/,
      );
      db.exec("DROP TRIGGER fail_reorder");
      assert.deepEqual(await f.bundle.stores.queue.listActive(owner), rows);
      const result = await f.bundle.stores.queue.reorderQueued(
        owner,
        ids,
        [...ids].reverse(),
      );
      assert.equal(result.outcome, "reordered");
      assert.deepEqual(
        result.receipts.map((row) => row.id),
        [...ids].reverse(),
      );
      for (const original of rows) {
        const actual = result.receipts.find((row) => row.id === original.id)!;
        assert.deepEqual(
          {
            ...actual,
            queuePosition: original.queuePosition,
            updatedAt: original.updatedAt,
          },
          original,
        );
      }
      assert.equal(
        (
          await f.bundle.stores.queue.reorderQueued(
            owner,
            ids,
            [...ids].reverse(),
          )
        ).outcome,
        "conflict",
      );
      const page = await f.bundle.stores.queue.listReceipts(owner, {
        limit: 2,
      });
      assert.deepEqual(
        page.receipts.map((row) => row.id),
        ids.slice(0, 2),
      );
      assert.equal(
        (
          await f.bundle.stores.queue.listReceipts(owner, {
            cursor: page.nextCursor!,
          })
        ).receipts[0]?.id,
        ids[2],
      );
      snapshots.push({ owner, ids, receipts: result.receipts });
    }
    assert.equal(
      (await f.bundle.stores.auxiliary.getAuxiliaryDraft(aux.id))?.text,
      "draft",
    );
    await f.bundle.client.close();
    reopened = createV6StorageWorkerBundle(f.options);
    await reopened.initialize();
    for (const snapshot of snapshots) {
      assert.deepEqual(
        await reopened.stores.queue.listActive(snapshot.owner),
        snapshot.receipts,
      );
      for (const receipt of snapshot.receipts) {
        assert.equal(
          (
            await reopened.stores.queue.getReceipt(
              snapshot.owner,
              receipt.requestId,
            )
          )?.id,
          receipt.id,
        );
      }
      const extra = await reopened.stores.queue.enqueue(snapshot.owner, {
        ...f.captured("extra"),
        request: { ...f.captured("extra").request, submitSource: "retry" },
      });
      const reverse = [...snapshot.ids].reverse();
      assert.equal(
        (
          await reopened.stores.queue.reorderQueued(
            snapshot.owner,
            reverse,
            snapshot.ids,
          )
        ).outcome,
        "conflict",
      );
      await reopened.stores.queue.cancelQueued(snapshot.owner, extra.id);
      await reopened.stores.queue.cancelQueued(
        snapshot.owner,
        snapshot.ids[1]!,
      );
      assert.equal(
        (
          await reopened.stores.queue.reorderQueued(
            snapshot.owner,
            reverse,
            snapshot.ids,
          )
        ).outcome,
        "conflict",
      );
      assert.equal(
        (await reopened.stores.queue.claimNext(snapshot.owner))?.id,
        snapshot.ids[2],
      );
      assert.equal(
        (
          await reopened.stores.queue.reorderQueued(
            snapshot.owner,
            [snapshot.ids[2]!, snapshot.ids[0]!],
            [snapshot.ids[0]!, snapshot.ids[2]!],
          )
        ).outcome,
        "conflict",
      );
      await reopened.stores.queue.settle(
        snapshot.owner,
        snapshot.ids[2]!,
        "completed",
      );
      assert.equal(
        (await reopened.stores.queue.claimNext(snapshot.owner))?.id,
        snapshot.ids[0],
      );
    }
    await reopened.client.close();
    reopened = undefined;
    db.exec("ALTER TABLE session_turn_queue_v6 DROP COLUMN queue_position");
    reopened = createV6StorageWorkerBundle(f.options);
    await reopened.initialize();
    for (const snapshot of snapshots) {
      const receipts: SessionTurnQueueReceipt[] = (
        await reopened.stores.queue.listReceipts(snapshot.owner)
      ).receipts;
      assert.ok(
        receipts.every((receipt) => receipt.queuePosition === receipt.sequence),
      );
      assert.deepEqual(
        receipts.slice(0, 3).map((receipt) => receipt.captured),
        [...snapshot.receipts].reverse().map((receipt) => receipt.captured),
      );
    }
  } finally {
    await reopened?.client.close();
    db.close();
    await f.dispose();
  }
});

// @test-value v2
// kind = "contract"
// claim = "共通Session lockは追加と順変更を直列化し、保存返信不明を再送せず正本順で一度ずつdispatchする"
// oracle = { type = "contract", ref = "GitHub Issue #912: 保存順で直列実行、追加競合非適用、応答不明の自動再送禁止" }
// fault = "追加済み項目をstale順で消す、返信不明mutationを再送する、または旧順でdispatchする"
// observable = "reorder呼出回数/結果、保存正本のID列、dispatchで受け取る本文/設定/添付と順、shutdown拒否"
// observation_boundary = "public-boundary"
// scope = "SessionTurnQueueService + 実Worker QueueStoreのlock・返信喪失・dispatch境界"
// lifecycle = "permanent"
// impact = "並び変更時の受付喪失や異なる順序での指示実行を防ぐ"
// distinction = "storage単独testではservice lock、drainと保存返信喪失時の再送回数を検証できない"
// @end-test-value
/** 順変更が保存済みなのに返信だけ失われたとき、サービスは再送せず保存順で各入力を一度ずつ配送する。 */
test("serviceは順変更の返信不明を再送せず保存順をdispatchする", async () => {
  const f = await fixture();
  const owner = {
    sessionId: f.session.id,
    incarnationId: getSessionIncarnationId(f.session),
  };
  let held = true;
  let loseReply = false;
  let mutations = 0;
  const dispatched: SessionTurnQueueCapturedInput[] = [];
  const store = new Proxy(f.bundle.stores.queue, {
    /** 並べ替えの保存を実行した後に返信だけ失わせ、変更回数を数える。 */ get: (
      target,
      property,
    ) =>
      property === "reorderQueued"
        ? async (...args: Parameters<typeof target.reorderQueued>) => {
            mutations += 1;
            const result = await target.reorderQueued(...args);
            if (loseReply) throw new Error("reorder reply lost");
            return result;
          }
        : Reflect.get(target, property),
  });
  const service = new SessionTurnQueueService({
    store,
    /** 並べ替えが確定するまで実行中として配送を待たせる。 */ isRunInFlight:
      () => held,
    /** 配送された受付時入力の順を記録し、各処理を成功として終える。 */
    dispatch: async (receipt) => {
      dispatched.push(receipt.captured);
      return { state: "completed" };
    },
  });
  try {
    const first = await service.enqueue(owner, f.captured("first"));
    const second = await service.enqueue(owner, f.captured("second"));
    const original = [first.id, second.id];
    const adding = service.enqueue(owner, f.captured("third"));
    const stale = service.reorderQueued(
      owner,
      original,
      [...original].reverse(),
    );
    const third = await adding;
    assert.equal((await stale).outcome, "conflict");
    const ids = [...original, third.id];
    loseReply = true;
    await assert.rejects(
      service.reorderQueued(owner, ids, [third.id, first.id, second.id]),
      /reply lost/,
    );
    assert.equal(mutations, 2);
    assert.deepEqual(
      (await store.listActive(owner)).map((receipt) => receipt.id),
      [third.id, first.id, second.id],
    );
    assert.deepEqual(dispatched, []);
    held = false;
    service.wake(owner.sessionId);
    await service.waitForPending();
    assert.deepEqual(dispatched, [
      third.captured,
      first.captured,
      second.captured,
    ]);
    assert.equal(mutations, 2);
    service.beginShutdown();
    assert.throws(() => service.reorderQueued(owner, [], []), /shutting down/);
  } finally {
    await service.close();
    await f.dispose();
  }
});

/** 実ワーカーと隔離DBを起動し、キュー入力を保存できるMainセッションを用意する。 */
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "withmate-queue-target-"));
  const options = {
    dbPath: join(directory, "withmate-v6.db"),
    userDataPath: directory,
    bundledModelCatalogPath: join(process.cwd(), "public/model-catalog.json"),
  };
  const bundle = createV6StorageWorkerBundle(options);
  await bundle.initialize();
  const session = await bundle.stores.session.insertSession(
    buildNewSession({
      id: "main",
      taskTitle: "Queue",
      workspaceLabel: "workspace",
      workspacePath: "C:/workspace",
      branch: "main",
      characterId: "unknown",
      character: "Unknown",
      characterIconPath: "",
      characterThemeColors: { main: "#123456", sub: "#abcdef" },
      approvalMode: DEFAULT_APPROVAL_MODE,
    }),
  );
  /** 同じ実行設定を使いながら、入力ごとに固有の要求IDを付ける。 */
  const captured = (text: string): SessionTurnQueueCapturedInput => ({
    request: {
      userMessage: text,
      clientRequestId: randomUUID(),
      executionOptions: captureSessionExecutionOptions(session),
    },
    provider: session.provider,
    workspacePath: session.workspacePath,
    attachments: [],
  });
  /** 指定会話の実行中ターンを、共通設定と起点のメッセージ番号で組み立てる。 */
  const turn = (sessionId: string, count = 0): SessionTurnInput => ({
    sessionId,
    phase: "running",
    provider: session.provider,
    model: session.model,
    reasoningEffort: session.reasoningEffort,
    approvalMode: session.approvalMode,
    sandboxMode: session.codexSandboxMode,
    userMessageSeq: count,
    threadId: "",
    errorMessage: "",
    createdAt: "start",
  });
  return {
    directory,
    options,
    bundle,
    session,
    captured,
    turn,
    /** ワーカーを閉じてから、使用していた一時DBを取り除く。 */ async dispose() {
      await bundle.client.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

/** 担当と直属のタスク統括だけが通知対象となり、全体統括の自動追加や再作成統括・改変は拒否される。 */
test("Local PR review notices require exact saved recipients and preserve accepted content", async () => {
  const f = await fixture();
  try {
    const { auxiliary, session, queue } = f.bundle.stores;
    const overall = await session.insertSession({
      ...f.session,
      id: "review-overall",
      incarnationId: "original-overall",
      sessionRole: "overall-coordinator",
      rootSessionId: "review-overall",
    });
    const task = await session.insertSession({
      ...f.session,
      id: "review-task",
      incarnationId: "original-task",
      sessionRole: "task-coordinator",
      rootSessionId: overall.id,
      parentSessionId: overall.id,
      createdBySessionId: overall.id,
    });
    const directExecutor = await session.insertSession({
      ...f.session,
      id: "review-direct-executor",
      incarnationId: "original-direct-executor",
      sessionRole: "executor",
      rootSessionId: overall.id,
      parentSessionId: overall.id,
      createdBySessionId: overall.id,
    });
    const taskExecutor = await session.insertSession({
      ...f.session,
      id: "review-task-executor",
      incarnationId: "original-task-executor",
      sessionRole: "executor",
      rootSessionId: overall.id,
      parentSessionId: task.id,
      createdBySessionId: task.id,
    });
    const overallTarget = {
      kind: "main",
      sessionId: overall.id,
      incarnationId: getSessionIncarnationId(overall),
    } as const;
    const taskTarget = {
      kind: "main",
      sessionId: task.id,
      incarnationId: getSessionIncarnationId(task),
    } as const;
    const directExecutorTarget = {
      kind: "main",
      sessionId: directExecutor.id,
      incarnationId: getSessionIncarnationId(directExecutor),
    } as const;
    const taskExecutorTarget = {
      kind: "main",
      sessionId: taskExecutor.id,
      incarnationId: getSessionIncarnationId(taskExecutor),
    } as const;
    /** 所属 Main に紐づく通常 Auxiliary を保存し、宛先表現を返す。 */
    const createAuxiliary = async (
      id: string,
      parent: typeof overall,
      createdAt: string,
    ) => {
      const saved = await auxiliary.upsertAuxiliarySession({
        ...parent,
        id,
        parentSessionId: parent.id,
        title: id,
        runState: "idle",
        composerDraft: "",
        messages: [],
        displayAfterMessageIndex: null,
        characterId: undefined,
        characterRuntimeSnapshot: undefined,
        createdAt,
        updatedAt: createdAt,
      });
      return {
        kind: "auxiliary" as const,
        sessionId: saved.id,
        incarnationId: saved.createdAt,
        mainSessionId: parent.id,
        mainIncarnationId: getSessionIncarnationId(parent),
      };
    };
    const overallAuxTarget = await createAuxiliary(
      "review-overall-aux",
      overall,
      "2026-12-12T00:01:00.000Z",
    );
    const taskAuxTarget = await createAuxiliary(
      "review-task-aux",
      task,
      "2026-12-12T00:02:00.000Z",
    );
    const taskExecutorAuxTarget = await createAuxiliary(
      "review-task-executor-aux",
      taskExecutor,
      "2026-12-12T00:03:00.000Z",
    );
    const directExecutorAuxTarget = await createAuxiliary(
      "review-direct-executor-aux",
      directExecutor,
      "2026-12-12T00:04:00.000Z",
    );
    const lifecycle = new DatabaseSync(f.options.dbPath);
    try {
      const insertCreate = lifecycle.prepare(
        `
        INSERT INTO session_lifecycle_operations_v6(operation_id,kind,input_json,targets_json,phase,created_at,updated_at)
        VALUES(?,'create','{}',?,'complete',?,?)
      `,
      );
      for (const target of [
        {
          id: task.id,
          incarnationId: taskTarget.incarnationId,
          parentSessionId: overall.id,
          parentIncarnationId: overallTarget.incarnationId,
        },
        {
          id: directExecutor.id,
          incarnationId: directExecutorTarget.incarnationId,
          parentSessionId: overall.id,
          parentIncarnationId: overallTarget.incarnationId,
        },
        {
          id: taskExecutor.id,
          incarnationId: taskExecutorTarget.incarnationId,
          parentSessionId: task.id,
          parentIncarnationId: taskTarget.incarnationId,
        },
      ]) {
        insertCreate.run(
          randomUUID(),
          JSON.stringify([target]),
          "2026-12-12T00:00:00.000Z",
          "2026-12-12T00:00:00.000Z",
        );
      }
    } finally {
      lifecycle.close();
    }

    const taskExecutorRecipients =
      await queue.listLocalPrReviewRecipients(taskExecutorTarget);
    assert.deepEqual(taskExecutorRecipients, [taskExecutorTarget, taskTarget]);
    assert.deepEqual(
      await queue.listLocalPrReviewRecipients(taskExecutorTarget, true),
      [taskExecutorTarget],
    );
    assert.deepEqual(await queue.listLocalPrReviewRecipients(taskTarget), [
      taskTarget,
    ]);
    assert.deepEqual(
      await queue.listLocalPrReviewRecipients(directExecutorTarget),
      [directExecutorTarget],
    );
    const overallRecipients =
      await queue.listLocalPrReviewRecipients(overallTarget);
    assert.deepEqual(overallRecipients, [overallTarget]);
    assert.deepEqual(
      await queue.listLocalPrReviewRecipients(overallAuxTarget),
      [overallAuxTarget],
    );
    const taskAuxRecipients =
      await queue.listLocalPrReviewRecipients(taskAuxTarget);
    assert.deepEqual(taskAuxRecipients, [taskAuxTarget, taskTarget]);
    assert.deepEqual(
      await queue.listLocalPrReviewRecipients(taskAuxTarget, true),
      [taskAuxTarget],
    );
    assert.deepEqual(
      await queue.listLocalPrReviewRecipients(taskExecutorAuxTarget),
      [taskExecutorAuxTarget, taskTarget],
    );
    assert.deepEqual(
      await queue.listLocalPrReviewRecipients(directExecutorAuxTarget),
      [directExecutorAuxTarget],
    );
    assert.deepEqual(
      await queue.listLocalPrReviewRecipients({
        ...taskExecutorTarget,
        incarnationId: "replaced",
      }),
      [],
    );

    assert.deepEqual(
      excludeLocalPrReviewActor(taskExecutorRecipients, taskTarget),
      [taskExecutorTarget],
    );
    assert.deepEqual(
      excludeLocalPrReviewActor(taskExecutorRecipients, taskExecutorTarget),
      [taskTarget],
    );
    assert.deepEqual(
      excludeLocalPrReviewActor(taskExecutorRecipients, { kind: "user" }),
      [taskExecutorTarget, taskTarget],
    );
    assert.deepEqual(
      excludeLocalPrReviewActor(overallRecipients, overallTarget),
      [],
    );
    assert.deepEqual(
      excludeLocalPrReviewActor(overallRecipients, { kind: "user" }),
      [overallTarget],
    );
    assert.deepEqual(
      excludeLocalPrReviewActor(taskAuxRecipients, taskAuxTarget),
      [taskTarget],
    );
    assert.deepEqual(excludeLocalPrReviewActor(taskAuxRecipients, taskTarget), [
      taskAuxTarget,
    ]);

    /** 指定 Session の保存済み実行設定をレビュー通知の入力形式にまとめる。 */
    const capturedFor = (recipient: typeof overall) => ({
      provider: recipient.provider,
      workspacePath: recipient.workspacePath,
      executionOptions: captureSessionExecutionOptions(recipient),
      targetSnapshot: captureSessionTurnQueueDisplay(recipient),
    });
    const taskCaptured = capturedFor(task);
    const overallCaptured = capturedFor(overall);
    const notice = {
      id: randomUUID(),
      prId: randomUUID(),
      title: "Review",
      version: 1,
      targetBranch: "refs/heads/main",
      targetCommit: null,
      changes: ["approved" as const],
    };
    for (const [responsible, disallowed, recipientCaptured] of [
      [
        taskExecutorTarget,
        { ...taskTarget, incarnationId: "recreated-task" },
        taskCaptured,
      ],
      [taskExecutorTarget, overallTarget, overallCaptured],
      [taskTarget, overallTarget, overallCaptured],
      [directExecutorTarget, overallTarget, overallCaptured],
      [overallAuxTarget, overallTarget, overallCaptured],
      [taskAuxTarget, overallTarget, overallCaptured],
      [taskExecutorAuxTarget, overallTarget, overallCaptured],
    ] as const) {
      await assert.rejects(
        queue.enqueueLocalPrReview(
          responsible,
          disallowed,
          notice,
          recipientCaptured,
        ),
        /saved Local PR recipient/,
      );
    }

    const overallAccepted = await queue.enqueueLocalPrReview(
      overallTarget,
      overallTarget,
      notice,
      overallCaptured,
    );
    assert.equal(overallAccepted.sessionId, overall.id);

    const auxTaskAccepted = await queue.enqueueLocalPrReview(
      taskAuxTarget,
      taskTarget,
      { ...notice, id: randomUUID() },
      taskCaptured,
    );
    assert.equal(auxTaskAccepted.sessionId, task.id);

    const executorAuxTaskAccepted = await queue.enqueueLocalPrReview(
      taskExecutorAuxTarget,
      taskTarget,
      { ...notice, id: randomUUID() },
      taskCaptured,
    );
    assert.equal(executorAuxTaskAccepted.sessionId, task.id);

    const accepted = await queue.enqueueLocalPrReview(
      taskExecutorTarget,
      taskTarget,
      notice,
      taskCaptured,
    );
    const duplicate = await queue.enqueueLocalPrReview(
      taskExecutorTarget,
      taskTarget,
      notice,
      taskCaptured,
    );
    assert.equal(duplicate.id, accepted.id);
    assert.equal(accepted.inputTurnId, null);
    assert.equal(accepted.captured.origin?.kind, "local-pr-review");
    assert.equal(
      accepted.captured.request.userMessage,
      "WithMate Local PR · Review · v1\nApproved",
    );
    assert.deepEqual(accepted.captured.origin?.localPrReview, notice);
    await assert.rejects(
      queue.enqueue(taskTarget, accepted.captured),
      /internal delivery path/,
    );
    await assert.rejects(
      queue.updateQueued(taskTarget, accepted.id, {
        userMessage: "new wording",
        attachments: [],
      }),
      /cannot be edited/,
    );
    const output = executionWindowResultSchemas.read_turn_input_display.parse(
      await f.bundle.stores.execution.execute({
        operation: "read_turn_input_display",
        target: taskTarget,
        request: { target: taskTarget, receiptId: accepted.id },
      }),
    );
    assert.equal(output.origin?.kind, "local-pr-review");
    assert.deepEqual(output.origin?.localPrReview, notice);

    const recreatedTask = {
      ...taskTarget,
      incarnationId: "recreated-task",
    } as const;
    const recreate = new DatabaseSync(f.options.dbPath);
    try {
      recreate
        .prepare("UPDATE sessions_v6 SET incarnation_id = ? WHERE id = ?")
        .run(recreatedTask.incarnationId, task.id);
    } finally {
      recreate.close();
    }
    assert.deepEqual(
      await queue.listLocalPrReviewRecipients(taskExecutorTarget),
      [taskExecutorTarget],
    );
    assert.deepEqual(
      await queue.listLocalPrReviewRecipients(taskExecutorAuxTarget),
      [taskExecutorAuxTarget],
    );
    await assert.rejects(
      queue.enqueueLocalPrReview(
        taskExecutorTarget,
        recreatedTask,
        { ...notice, id: randomUUID() },
        taskCaptured,
      ),
      /saved Local PR recipient/,
    );
  } finally {
    await f.dispose();
  }
});

/** 再送自体の出所と別に、記録当時の通知を新しい受付から取り出す。 */
test("Local PR review retry receipt preserves the observed commits instead of resolving the current PR", async () => {
  const f = await fixture();
  const { queue, execution } = f.bundle.stores;
  try {
    const owner = {
      kind: "main",
      sessionId: f.session.id,
      incarnationId: getSessionIncarnationId(f.session),
    } as const;
    const notice = {
      id: randomUUID(),
      prId: randomUUID(),
      title: "Review notice",
      version: 2,
      headCommit: "a".repeat(40),
      targetBranch: "refs/heads/main",
      targetCommit: "b".repeat(40),
      changes: ["approved" as const],
    };
    const accepted = await queue.enqueueLocalPrReview(owner, owner, notice, {
      provider: f.session.provider,
      workspacePath: f.session.workspacePath,
      executionOptions: captureSessionExecutionOptions(f.session),
      targetSnapshot: captureSessionTurnQueueDisplay(f.session),
    });
    const entry = await queue.claimNext(owner);
    assert.equal(entry?.id, accepted.id);
    assert.ok(entry?.dispatched?.origin);
    await queue.settle(owner, accepted.id, "failed");
    const retry = await queue.enqueue(owner, {
      ...entry.dispatched,
      request: {
        ...entry.dispatched.request,
        clientRequestId: randomUUID(),
        submitSource: "retry",
      },
      origin: {
        kind: "gui",
        operation: "send",
        targetSessionId: owner.sessionId,
        targetIncarnationId: owner.incarnationId,
      },
      retrySource: {
        receiptId: accepted.id,
        turnId: null,
        origin: entry.dispatched.origin,
        changedSinceAcceptance: false,
      },
    });
    const result = executionOperationResultSchemas.get_execution.parse(
      await execution.execute({
        operation: "get_execution",
        target: owner,
        request: { target: owner, receiptId: retry.id },
      }),
    );
    assert.equal(result.origin?.kind, "gui");
    assert.deepEqual(result.retrySource?.origin.localPrReview, notice);
  } finally {
    await f.dispose();
  }
});

/** 通知を同じ Turn の Main/Aux 履歴に取り込み、受付時の本文と来歴を保持する。 */
test("system notices support Steer and collection without becoming editable", async () => {
  const f = await fixture();
  const { session, auxiliary, queue, turn, execution } = f.bundle.stores;
  try {
    const main = {
      kind: "main",
      sessionId: f.session.id,
      incarnationId: getSessionIncarnationId(f.session),
    } as const;
    const aux = await auxiliary.upsertAuxiliarySession({
      ...f.session,
      id: "notice-aux",
      parentSessionId: main.sessionId,
      title: "Aux",
      runState: "idle",
      composerDraft: "",
      messages: [],
      displayAfterMessageIndex: null,
      characterId: undefined,
      characterRuntimeSnapshot: undefined,
      createdAt: "notice-aux-created",
    });
    const auxTarget = {
      kind: "auxiliary",
      sessionId: aux.id,
      incarnationId: aux.createdAt,
      mainSessionId: main.sessionId,
      mainIncarnationId: main.incarnationId,
    } as const;
    const auxWrite = {
      auxiliarySessionId: aux.id,
      parentSessionId: aux.parentSessionId,
      createdAt: aux.createdAt,
    };
    for (const owner of [main, auxTarget]) {
      const start = {
        expectedMessageCount: 0,
        updatedAt: "start",
        userMessage: { role: "user" as const, text: "start" },
      };
      if (owner.kind === "main")
        await session.appendRunningTurnStart({ ...owner, ...start });
      else
        assert.ok(
          await auxiliary.appendAuxiliaryRunningTurnStart({
            ...auxWrite,
            ...start,
          }),
        );
      const { id: turnId } = await turn.createSessionTurn(
        f.turn(owner.sessionId),
      );
      const storedTurnId = String(turnId);
      const recipient = {
        provider: f.session.provider,
        workspacePath: f.session.workspacePath,
        executionOptions: captureSessionExecutionOptions(f.session),
        targetSnapshot: captureSessionTurnQueueDisplay(f.session),
      };
      const notice =
        owner.kind === "main"
          ? await queue.enqueueLocalPrReview(
              owner,
              owner,
              {
                id: randomUUID(),
                prId: randomUUID(),
                title: "Review notice",
                targetBranch: "refs/heads/main",
                headCommit: "a".repeat(40),
                targetCommit: "b".repeat(40),
                version: 1,
                changes: ["approved"],
              },
              recipient,
            )
          : await queue.enqueueLocalPrCiCompletion(
              owner,
              {
                prId: randomUUID(),
                runId: randomUUID(),
                version: 1,
                state: "failed",
              },
              recipient,
            );
      const commands = f.bundle.stores.command;
      const executionId = randomUUID();
      await commands.accept({
        executionId,
        target: owner,
        source: { target: owner, turnId: storedTurnId },
        input: {
          command: "exit 0",
          cwd: f.directory,
          resume: "success",
          checkInMinutes: 15,
        },
        recipient,
      });
      assert.equal((await commands.claim())?.executionId, executionId);
      await commands.finish(executionId, {
        state: "completed",
        exitCode: 0,
        error: null,
      });
      const notification = await commands.deliverNotification(executionId);
      assert.ok(notification);
      const { receipt: command } = notification;
      await commands.acknowledgeNotification(executionId, command.id);
      const receipts = [notice, command];
      assert.deepEqual(
        (await queue.readTurnContext(owner, storedTurnId)).queuedMessages.map(
          ({ receiptId, availability }) => [receiptId, availability],
        ),
        receipts.map(({ id }) => [id, "ready"]),
      );
      let messageCount = 1;
      /** Provider への送出確認後と回収時の両方で、同じ履歴追加処理を通す。 */
      const append = async (
        receipt: SessionTurnQueueReceipt,
        inputTurnId: string,
        unreleased?: readonly string[],
      ) => {
        const input = {
          expectedMessageCount: messageCount,
          turnId,
          updatedAt: "input",
          userMessage: {
            role: "user" as const,
            text: receipt.captured.request.userMessage,
          },
          queuedInput: {
            queueId: receipt.id,
            inputTurnId,
            ...(unreleased && {
              collection: { unreleasedSourceTurnIds: unreleased },
            }),
          },
        };
        if (owner.kind === "main")
          assert.ok(await session.appendSessionSteer({ ...owner, ...input }));
        else
          assert.ok(
            await auxiliary.appendAuxiliarySteer({ ...auxWrite, ...input }),
          );
        messageCount++;
      };
      const service = new SessionTurnQueueService({
        store: queue,
        /** この Turn の完了までは通常配送させない。 */
        isRunInFlight: () => true,
        /** 手動 Steer の履歴では回収用の未解放 Turn 一覧を渡さない。 */
        sendInput: (receipt, inputTurnId) => append(receipt, inputTurnId),
        /** 待機通知が別 Turn で開始したらテストを失敗させる。 */
        dispatch: async () => {
          throw new Error("Unexpected new Turn");
        },
      });
      try {
        const collectedReceiptId =
          owner.kind === "main" ? command.id : notice.id;
        for (const receipt of receipts) {
          await assert.rejects(
            service.beginQueuedEdit(owner, receipt.id, async () => {}),
            /cannot be edited/,
          );
          const collect = receipt.id === collectedReceiptId;
          if (collect) {
            const outcome = await service.collectQueuedInput(
              owner,
              receipt.id,
              storedTurnId,
              (entry, unreleased) =>
                append(entry, collectedInputQueueId(storedTurnId), unreleased),
            );
            assert.equal(outcome, "collected");
            assert.equal(
              (
                await queue.readCollectedTurnInput(
                  owner,
                  storedTurnId,
                  receipt.id,
                )
              )?.text,
              receipt.captured.request.userMessage,
            );
          } else {
            assert.equal(
              (await service.sendQueuedInput(owner, receipt.id, "native-input"))
                .state,
              "completed",
            );
          }
          const saved =
            owner.kind === "main"
              ? await session.getSession(owner.sessionId)
              : await auxiliary.getAuxiliarySession(owner.sessionId);
          const seq = messageCount - 1;
          assert.equal(
            saved?.messages[seq]?.text,
            receipt.captured.request.userMessage,
          );
          assert.deepEqual(saved?.messages[seq]?.turnInput, {
            queueId: receipt.id,
            turnId: storedTurnId,
            nativeTurnId: collect ? null : "native-input",
            state: "confirmed",
            attachments: [],
          });
          const display =
            executionWindowResultSchemas.read_turn_input_display.parse(
              await execution.execute({
                operation: "read_turn_input_display",
                target: owner,
                request: { target: owner, messageSeq: seq },
              }),
            );
          assert.deepEqual(display.origin, receipt.captured.origin);
          if (receipt.id === notice.id && owner.kind === "main") {
            const exact = executionOperationResultSchemas.get_execution.parse(
              await execution.execute({
                operation: "get_execution",
                target: owner,
                request: { target: owner, receiptId: receipt.id },
              }),
            );
            assert.equal(exact.receiptId, receipt.id);
            assert.deepEqual(exact.origin?.localPrReview, {
              ...notice.captured.origin?.localPrReview,
              headCommit: "a".repeat(40),
              targetCommit: "b".repeat(40),
            });
            const start = executionOperationResultSchemas.get_execution.parse(
              await execution.execute({
                operation: "get_execution",
                target: owner,
                request: { target: owner, turnId: storedTurnId },
              }),
            );
            assert.equal(start.origin?.localPrReview, undefined);
          }
        }
        assert.deepEqual(
          (await queue.readTurnContext(owner, storedTurnId)).queuedMessages,
          [],
        );
      } finally {
        await service.close();
      }
    }
  } finally {
    await f.dispose();
  }
});

// @test-value v2
// kind = "contract"
// claim = "直接SteerはMain/Auxへ送信前pendingを保存し、本文・Turn・質問との対応を保って各配送状態と再openを経ても判別できる"
// oracle = { type = "contract", ref = "GitHub Issue #832: 同じTurnへの追加入力、送信前markerと確定入力列; docs/design/desktop-ui.md#question-forms" }
// fault = "ack後にだけ入力を保存する、状態更新で本文を差し替える、確定済みを不明へ戻す、送信先Turnを取り違える"
// observable = "実Worker再open後のmessage text/turnInput/seq、状態更新失敗後のpending、確定後のdowngrade拒否"
// observation_boundary = "public-boundary"
// scope = "Main/Aux direct SteerのSQLite message保存とtyped Worker操作"
// lifecycle = "permanent"
// impact = "送信結果不明を追加なしとして見せることと、確認済み入力の喪失を防ぐ"
// distinction = "既存queue Steer testはreceiptを持たない入力のProvider呼出前保存を確認しない"
// @end-test-value
/** 直接Steerを配送前にpendingで残し、確定時の失敗から再読しても本文・ターン・配送状態を識別できる。 */
test("直接Steerの送信前記録と配送状態はMain/Auxで既存messageに残る", async () => {
  const f = await fixture();
  const db = new DatabaseSync(f.options.dbPath);
  let reopened: ReturnType<typeof createV6StorageWorkerBundle> | undefined;
  const expected: Array<{ id: string; auxiliary: boolean; turnId: string }> =
    [];
  try {
    const aux = await f.bundle.stores.auxiliary.upsertAuxiliarySession({
      ...f.session,
      id: "direct-aux",
      parentSessionId: f.session.id,
      title: "Aux",
      runState: "idle",
      composerDraft: "",
      messages: [],
      displayAfterMessageIndex: null,
      characterId: undefined,
      characterRuntimeSnapshot: undefined,
      createdAt: "created",
      updatedAt: "created",
    });
    for (const auxiliary of [false, true]) {
      const id = auxiliary ? aux.id : f.session.id;
      const owner = {
        sessionId: id,
        incarnationId: auxiliary ? aux.createdAt : f.session.incarnationId!,
      };
      const target = {
        auxiliarySessionId: id,
        parentSessionId: f.session.id,
        createdAt: owner.incarnationId,
      };
      if (auxiliary)
        await f.bundle.stores.auxiliary.appendAuxiliaryRunningTurnStart({
          ...target,
          expectedMessageCount: 0,
          updatedAt: "start",
          userMessage: { role: "user", text: "start" },
        });
      else
        await f.bundle.stores.session.appendRunningTurnStart({
          ...owner,
          expectedMessageCount: 0,
          updatedAt: "start",
          userMessage: { role: "user", text: "start" },
        });
      const turnId = (await f.bundle.stores.turn.createSessionTurn(f.turn(id)))
        .id;
      for (const [index, state] of (
        ["confirmed", "unknown", "not-sent"] as const
      ).entries()) {
        const seq = index + 1;
        const input = {
          expectedMessageCount: seq,
          turnId,
          nativeTurnId: "native-target",
          attachments: [],
          userMessage: {
            role: "user" as const,
            text: `input-${state}`,
            turnInput: {
              turnId: String(turnId),
              nativeTurnId: "native-target",
              state: "pending" as const,
              attachments: [],
              questionRequestId: `question-${state}`,
            },
          },
          updatedAt: "pending",
        };
        if (auxiliary)
          await f.bundle.stores.auxiliary.beginAuxiliarySteer({
            ...target,
            ...input,
          });
        else
          await f.bundle.stores.session.beginSessionSteer({
            ...owner,
            ...input,
          });
        const read = auxiliary
          ? await f.bundle.stores.auxiliary.getAuxiliarySession(id)
          : await f.bundle.stores.session.getSession(id);
        assert.equal(read?.messages[seq]?.turnInput?.state, "pending");
        assert.equal(read?.messages[seq]?.turnInput?.turnId, String(turnId));
        const settle = {
          expectedMessageCount: seq + 1,
          turnId,
          messageSeq: seq,
          state,
          updatedAt: "settled",
        };
        if (state === "confirmed") {
          db.exec(`CREATE TRIGGER fail_direct_settle BEFORE UPDATE OF body ON ${auxiliary ? "auxiliary_session_messages" : "session_messages_v6"}
            BEGIN SELECT RAISE(ABORT, 'direct settle failed'); END`);
          if (auxiliary)
            await assert.rejects(
              f.bundle.stores.auxiliary.settleAuxiliarySteer({
                ...target,
                ...settle,
              }),
              /direct settle failed/,
            );
          else
            await assert.rejects(
              f.bundle.stores.session.settleSessionSteer({
                ...owner,
                ...settle,
              }),
              /direct settle failed/,
            );
          db.exec("DROP TRIGGER fail_direct_settle");
          const pending = auxiliary
            ? await f.bundle.stores.auxiliary.getAuxiliarySession(id)
            : await f.bundle.stores.session.getSession(id);
          assert.equal(pending?.messages[seq]?.turnInput?.state, "pending");
        }
        if (auxiliary)
          await f.bundle.stores.auxiliary.settleAuxiliarySteer({
            ...target,
            ...settle,
          });
        else
          await f.bundle.stores.session.settleSessionSteer({
            ...owner,
            ...settle,
          });
        if (state === "confirmed") {
          if (auxiliary)
            await assert.rejects(
              f.bundle.stores.auxiliary.settleAuxiliarySteer({
                ...target,
                ...settle,
                state: "unknown",
              }),
              /no longer matches/,
            );
          else
            await assert.rejects(
              f.bundle.stores.session.settleSessionSteer({
                ...owner,
                ...settle,
                state: "unknown",
              }),
              /no longer matches/,
            );
        }
      }
      expected.push({ id, auxiliary, turnId: String(turnId) });
    }
    await f.bundle.client.close();
    reopened = createV6StorageWorkerBundle(f.options);
    await reopened.initialize();
    for (const target of expected) {
      const saved: { messages: Message[] } | null = target.auxiliary
        ? await reopened.stores.auxiliary.getAuxiliarySession(target.id)
        : await reopened.stores.session.getSession(target.id);
      assert.deepEqual(
        saved?.messages.slice(1).map((message) => ({
          text: message.text,
          turnId: message.turnInput?.turnId,
          nativeTurnId: message.turnInput?.nativeTurnId,
          state: message.turnInput?.state,
          questionRequestId: message.turnInput?.questionRequestId,
        })),
        ["confirmed", "unknown", "not-sent"].map((state) => ({
          text: `input-${state}`,
          turnId: target.turnId,
          nativeTurnId: "native-target",
          state,
          questionRequestId: `question-${state}`,
        })),
      );
    }
  } finally {
    db.close();
    await reopened?.client.close();
    await f.dispose();
  }
});

// @test-value v2
// kind = "contract"
// claim = "Main/Auxの通常終端と起動回収は、終了したTurnの直接Steerの未確定証跡をunknownに確定し、本文・確定済み入力と別会話の実行中入力を保持する"
// oracle = { type = "contract", ref = "docs/design/session-run-lifecycle.md#persistence-expectations" }
// fault = "終了後もpendingを残す、未送信または受理と推定する、確定済み入力や別会話の入力を変更する、または終端や後続claimの対応を壊す"
// observable = "通常終端直後とWorker再open後の保存本文・入力状態、公開実行読取の未確定入力参照、元receiptの終端および後続claim、同じSQLiteテーブル内の別Aux会話の実行中入力"
// observation_boundary = "public-boundary"
// scope = "分離SQLite Workerの直接Steer開始、通常終端とWorker起動回収"
// lifecycle = "permanent"
// @end-test-value
/** 終了したターンのpendingだけが終端または再起動時にunknownとなり、別会話の実行中入力は変わらない。 */
test("Main/AuxでTurn終端後の未確定Steerはunknownとして再読できる", async () => {
  for (const restart of [true, false]) {
    const f = await fixture();
    let reader = f.bundle;
    try {
      /** 同じ親の下に、他のターンと識別できる空のAuxiliaryを保存する。 */
      const createAux = (id: string) =>
        f.bundle.stores.auxiliary.upsertAuxiliarySession({
          ...f.session,
          id,
          parentSessionId: f.session.id,
          title: "Aux",
          runState: "idle",
          composerDraft: "",
          messages: [],
          displayAfterMessageIndex: null,
          characterId: undefined,
          characterRuntimeSnapshot: undefined,
          createdAt: "created",
          updatedAt: "created",
        });
      const aux = await createAux("pending-aux");
      const other = restart ? null : await createAux("other-aux");
      if (other) {
        const target = {
          auxiliarySessionId: other.id,
          parentSessionId: f.session.id,
          createdAt: other.createdAt,
        };
        await f.bundle.stores.auxiliary.appendAuxiliaryRunningTurnStart({
          ...target,
          expectedMessageCount: 0,
          updatedAt: "start",
          userMessage: { role: "user", text: "other start" },
        });
        const { id } = await f.bundle.stores.turn.createSessionTurn(
          f.turn(other.id),
        );
        await f.bundle.stores.auxiliary.beginAuxiliarySteer({
          ...target,
          expectedMessageCount: 1,
          turnId: id,
          nativeTurnId: "native",
          attachments: [],
          updatedAt: "pending",
          userMessage: {
            role: "user",
            text: "other unconfirmed input",
            turnInput: {
              turnId: String(id),
              nativeTurnId: "native",
              state: "pending",
              attachments: [],
            },
          },
        });
      }
      const owners = [f.session, aux].map((entry) => ({
        sessionId: entry.id,
        incarnationId:
          entry.id === aux.id
            ? aux.createdAt
            : getSessionIncarnationId(f.session),
      }));
      const expected: Array<{
        auxiliary: boolean;
        owner: SessionTurnQueueOwner;
        turnId: number;
        receipt: SessionTurnQueueReceipt;
        follower: SessionTurnQueueReceipt;
      }> = [];
      for (const owner of owners) {
        const auxiliary = owner.sessionId === aux.id;
        const target = {
          auxiliarySessionId: aux.id,
          parentSessionId: f.session.id,
          createdAt: aux.createdAt,
        };
        /** Auxiliaryでは現在の下書き版を捕捉し、対象会話の入力として受け付ける。 */
        const enqueue = async (text: string) => {
          const input = f.captured(text);
          if (auxiliary) {
            const draft = (await f.bundle.stores.auxiliary.getAuxiliaryDraft(
              aux.id,
            ))!;
            assert.equal(
              (
                await f.bundle.stores.auxiliary.saveAuxiliaryDraft({
                  auxiliarySessionId: aux.id,
                  parentSessionId: aux.parentSessionId,
                  incarnation: draft.incarnation,
                  expectedDurableRevision: draft.durableRevision,
                  text,
                  updatedAt: "draft",
                })
              ).outcome,
              "saved",
            );
            const saved = (await f.bundle.stores.auxiliary.getAuxiliaryDraft(
              aux.id,
            ))!;
            input.request.auxiliaryDraftIncarnation = saved.incarnation;
            input.request.auxiliaryDraftDurableRevision = saved.durableRevision;
          }
          return f.bundle.stores.queue.enqueue(owner, input);
        };
        const receipt = await enqueue("start");
        assert.equal(
          (await f.bundle.stores.queue.claimNext(owner))?.id,
          receipt.id,
        );
        const start = {
          expectedMessageCount: 0,
          updatedAt: "start",
          userMessage: { role: "user" as const, text: "start" },
          queuedTurn: { queueId: receipt.id, turn: f.turn(owner.sessionId) },
        };
        const started = auxiliary
          ? await f.bundle.stores.auxiliary.appendAuxiliaryRunningTurnStart({
              ...target,
              ...start,
            })
          : await f.bundle.stores.session.appendRunningTurnStart({
              ...owner,
              ...start,
            });
        const turnId = started!.queuedTurn!.id;
        const follower = await enqueue("follower");
        for (const [i, text] of [
          "confirmed input",
          "unconfirmed input",
        ].entries()) {
          const seq = i + 1;
          const input = {
            expectedMessageCount: seq,
            turnId,
            nativeTurnId: "native",
            attachments: [],
            updatedAt: "pending",
            userMessage: {
              role: "user" as const,
              text,
              turnInput: {
                turnId: String(turnId),
                nativeTurnId: "native",
                state: "pending" as const,
                attachments: [],
              },
            },
          };
          if (auxiliary)
            await f.bundle.stores.auxiliary.beginAuxiliarySteer({
              ...target,
              ...input,
            });
          else
            await f.bundle.stores.session.beginSessionSteer({
              ...owner,
              ...input,
            });
          if (i === 0) {
            const settle = {
              expectedMessageCount: seq + 1,
              turnId,
              messageSeq: seq,
              state: "confirmed" as const,
              updatedAt: "settled",
            };
            if (auxiliary)
              await f.bundle.stores.auxiliary.settleAuxiliarySteer({
                ...target,
                ...settle,
              });
            else
              await f.bundle.stores.session.settleSessionSteer({
                ...owner,
                ...settle,
              });
          }
        }
        const before = auxiliary
          ? await reader.stores.auxiliary.getAuxiliarySession(owner.sessionId)
          : await reader.stores.session.getSession(owner.sessionId);
        assert.equal(before?.messages[2]?.turnInput?.state, "pending");
        if (!restart) {
          const terminal = {
            expectedMessageCount: 3,
            assistantMessage: { role: "assistant" as const, text: "answer" },
            terminalCommit: {
              turnId,
              sessionId: owner.sessionId,
              phase: "completed" as const,
              assistantMessageSeq: 3,
              threadId: "thread",
              errorMessage: "",
              completedAt: "end",
            },
          };
          if (auxiliary)
            await f.bundle.stores.auxiliary.appendAuxiliaryTerminal({
              ...target,
              ...terminal,
              runState: "idle",
              threadId: "thread",
              preview: "answer",
              updatedAt: "end",
            });
          else
            await f.bundle.stores.session.appendSessionTerminal({
              ...owner,
              ...terminal,
              metadata: {
                status: "idle",
                runState: "idle",
                threadId: "thread",
                updatedAt: "end",
              },
            });
        }
        expected.push({ auxiliary, owner, turnId, receipt, follower });
      }
      if (restart) {
        await f.bundle.client.close();
        reader = createV6StorageWorkerBundle(f.options);
        await reader.initialize();
        assert.equal(await reader.stores.queue.recoverInterrupted(), 2);
        assert.equal(await reader.stores.queue.recoverInterrupted(), 0);
      }
      for (const { auxiliary, owner, turnId, receipt, follower } of expected) {
        const saved = auxiliary
          ? await reader.stores.auxiliary.getAuxiliarySession(owner.sessionId)
          : await reader.stores.session.getSession(owner.sessionId);
        assert.equal(saved?.messages.length, 4);
        assert.deepEqual(
          saved?.messages
            .slice(1, 3)
            .map(({ text, turnInput }) => [
              text,
              turnInput?.turnId,
              turnInput?.nativeTurnId,
              turnInput?.state,
            ]),
          [
            ["confirmed input", String(turnId), "native", "confirmed"],
            ["unconfirmed input", String(turnId), "native", "unknown"],
          ],
        );
        assert.equal(saved?.messages[3]?.text, restart ? "" : "answer");
        assert.equal(
          (await reader.stores.queue.getReceipt(owner, receipt.requestId))
            ?.state,
          restart ? "failed" : "completed",
        );
        const target = auxiliary
          ? {
              kind: "auxiliary" as const,
              ...owner,
              mainSessionId: f.session.id,
              mainIncarnationId: getSessionIncarnationId(f.session),
            }
          : { kind: "main" as const, ...owner };
        const result = executionOperationResultSchemas.get_execution.parse(
          await reader.stores.execution.execute({
            target,
            operation: "get_execution",
            request: { target, turnId: String(turnId) },
          }),
        );
        assert.deepEqual(result.inputs.additional.unresolved, [
          { seq: 2, state: "unknown" },
        ]);
        assert.equal(
          (await reader.stores.queue.claimNext(owner))?.id,
          follower.id,
        );
      }
      if (other) {
        const saved = await reader.stores.auxiliary.getAuxiliarySession(
          other.id,
        );
        assert.equal(saved?.runState, "running");
        assert.equal(saved?.messages[1]?.text, "other unconfirmed input");
        assert.equal(saved?.messages[1]?.turnInput?.state, "pending");
      }
    } finally {
      if (reader !== f.bundle) await reader.client.close();
      await f.dispose();
    }
  }
});

// @test-value v2
// kind = "contract"
// claim = "Auxiliaryのretry受付は前回本文をreceiptへ保存し現在draftの本文とrevisionを一致・不一致・空の各場合に保持し、同requestをdedupし、古いownerを拒否し、通常composer受付ではdraft消費を維持する"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md: terminal state 後の再送導線" }
// fault = "retryが現在draftを消費または本文一致を要求する、別incarnationを受け入れる、同requestを二重受付する、または通常送信のdraft消費をやめる"
// observable = "実Storage Workerのreceipt本文/id、Auxiliary draft text/durableRevision、owner mismatch例外"
// observation_boundary = "public-boundary"
// scope = "auxiliary-retry-queue-draft-preservation"
// lifecycle = "permanent"
// impact = "再送で未送信draftを喪失するか現在draftが前回本文と異なるために回復できなくなる"
// distinction = "renderer stubはSQLite受付transaction内のdraft消費を実行せず、通常queue testはretryを扱わない"
// @end-test-value
/** 再試行は過去の入力を受け付けても現行のAuxiliary下書きを変えず、通常送信だけが下書きを消費する。 */
test("Aux retry受付は現在draftを保持し通常composer受付だけがdraftを消費する", async () => {
  const f = await fixture();
  try {
    for (const [index, text] of [
      "Different unsent draft",
      "Previous request",
      "",
    ].entries()) {
      const aux = await f.bundle.stores.auxiliary.upsertAuxiliarySession({
        ...f.session,
        id: `retry-aux-${index}`,
        parentSessionId: f.session.id,
        title: "Recovery",
        runState: "error",
        composerDraft: text,
        messages: [],
        displayAfterMessageIndex: null,
        characterId: undefined,
        characterRuntimeSnapshot: undefined,
        createdAt: `created-${index}`,
        updatedAt: "created",
      });
      const owner = { sessionId: aux.id, incarnationId: aux.createdAt };
      const before = (await f.bundle.stores.auxiliary.getAuxiliaryDraft(
        aux.id,
      ))!;
      const retry = f.captured("Previous request");
      retry.request.submitSource = "retry";
      await assert.rejects(
        f.bundle.stores.queue.enqueue(
          { ...owner, incarnationId: "stale" },
          retry,
        ),
        /incarnation mismatch/,
      );
      const receipt = await f.bundle.stores.queue.enqueue(owner, retry);
      assert.equal(receipt.captured.request.userMessage, "Previous request");
      assert.equal(receipt.captured.request.submitSource, "retry");
      assert.equal(
        (await f.bundle.stores.queue.enqueue(owner, retry)).id,
        receipt.id,
      );
      const after = (await f.bundle.stores.auxiliary.getAuxiliaryDraft(
        aux.id,
      ))!;
      assert.equal(after.text, text);
      assert.equal(after.durableRevision, before.durableRevision);

      const saved = await f.bundle.stores.auxiliary.saveAuxiliaryDraft({
        auxiliarySessionId: aux.id,
        parentSessionId: aux.parentSessionId,
        incarnation: after.incarnation,
        expectedDurableRevision: after.durableRevision,
        text: "Normal composer request",
        updatedAt: "normal-draft",
      });
      assert.equal(saved.outcome, "saved");
      const normalDraft = (await f.bundle.stores.auxiliary.getAuxiliaryDraft(
        aux.id,
      ))!;
      const normal = f.captured("Normal composer request");
      normal.request.submitSource = "composer";
      normal.request.auxiliaryDraftIncarnation = normalDraft.incarnation;
      normal.request.auxiliaryDraftDurableRevision =
        normalDraft.durableRevision;
      await f.bundle.stores.queue.enqueue(owner, normal);
      const consumed = (await f.bundle.stores.auxiliary.getAuxiliaryDraft(
        aux.id,
      ))!;
      assert.equal(consumed.text, "");
      assert.equal(consumed.durableRevision, normalDraft.durableRevision + 1);
    }
  } finally {
    await f.dispose();
  }
});

// @test-value v2
// kind = "contract"
// claim = "Main予約入力はWithMate Turnと採用入力へ対応し、未送信だけ復元できる。起動後も確定入力と不明入力の区別を保持し、後続だけをclaimする"
// oracle = { type = "contract", ref = "docs/design/session-run-lifecycle.md#gui-turn-queue; docs/design/session-run-lifecycle.md#persistence-expectations" }
// fault = "native IDをWithMate Turn IDと同一視する、inputを二重保存する、不明結果で生存中Turnを中断する、または再起動で追加入力を再送・混同して後続を止める"
// observable = "Worker receipt state/inputTurnId、実Turnと本文、再openしたDBの入力来歴と後続claim ID"
// observation_boundary = "public-boundary"
// scope = "実Storage WorkerのMain queue claim/restoreとatomic steer append"
// lifecycle = "permanent"
// impact = "指示喪失・二重送信と現在turnの誤中断を防ぐ"
// distinction = "通常steerはqueue receiptを扱わず、実WorkerとSQLite triggerの失敗注入で原子境界を確認する"
// @end-test-value
/** 予約したMain入力の本文と受付状態を原子的に保存し、配送不明の受付が実行中ターンを書き換えないことを確かめる。 */
test("Main queued inputはWorkerで原子的にappendし不明結果でcurrent turnを変えない", async () => {
  const f = await fixture();
  const db = new DatabaseSync(f.options.dbPath);
  let reopened: ReturnType<typeof createV6StorageWorkerBundle> | undefined;
  try {
    const owner = {
      sessionId: f.session.id,
      incarnationId: f.session.incarnationId!,
    };
    const original = f.captured("original");
    const receipt = await f.bundle.stores.queue.enqueue(owner, original);
    await f.bundle.stores.queue.claimNext(owner);
    const started = await f.bundle.stores.session.appendRunningTurnStart({
      ...owner,
      expectedMessageCount: 0,
      userMessage: { role: "user", text: "original" },
      updatedAt: "start",
      queuedTurn: { queueId: receipt.id, turn: f.turn(owner.sessionId) },
    });
    const turnId = String(started.queuedTurn!.id);
    const providerTurnId = "provider-turn";
    assert.notEqual(providerTurnId, turnId);
    const captured = f.captured("input");
    const queued = await f.bundle.stores.queue.enqueue(owner, captured);
    await assert.rejects(
      f.bundle.stores.queue.claimForInput(
        { ...owner, incarnationId: "stale" },
        queued.id,
        providerTurnId,
      ),
      /incarnation mismatch/,
    );
    const claimed = await f.bundle.stores.queue.claimForInput(
      owner,
      queued.id,
      providerTurnId,
    );
    assert.equal(claimed.turnId, turnId);
    assert.deepEqual(claimed.dispatched, captured);
    await f.bundle.stores.queue.restoreQueuedInput(
      owner,
      queued.id,
      providerTurnId,
    );
    const restored = await f.bundle.stores.queue.getReceipt(
      owner,
      queued.requestId,
    );
    assert.equal(restored?.inputTurnId, null);
    assert.equal(restored?.turnId, null);
    assert.equal(restored?.dispatched, null);
    await f.bundle.stores.queue.claimForInput(owner, queued.id, providerTurnId);
    await assert.rejects(
      f.bundle.stores.queue.markStarted(owner, queued.id, {
        turnId,
        userMessageSeq: 1,
      }),
      /not starting/,
    );
    const append = {
      ...owner,
      expectedMessageCount: 1,
      turnId: Number(turnId),
      userMessage: { role: "user" as const, text: "input" },
      updatedAt: "input",
      queuedInput: { queueId: queued.id, inputTurnId: providerTurnId },
    };
    db.exec(
      "CREATE TRIGGER fail_input BEFORE UPDATE ON session_turn_queue_v6 WHEN NEW.state = 'completed' BEGIN SELECT RAISE(ABORT, 'input failed'); END",
    );
    await assert.rejects(
      f.bundle.stores.session.appendSessionSteer(append),
      /input failed/,
    );
    db.exec("DROP TRIGGER fail_input");
    assert.equal(
      (await f.bundle.stores.session.getSessionMetadata(owner.sessionId))
        ?.messageCount,
      1,
    );
    assert.equal(
      (await f.bundle.stores.queue.getReceipt(owner, queued.requestId))?.state,
      "starting",
    );
    await f.bundle.stores.session.appendSessionSteer(append);
    const completed = await f.bundle.stores.queue.claimForInput(
      owner,
      queued.id,
      providerTurnId,
    );
    assert.equal(completed.state, "completed");
    assert.equal(completed.inputTurnId, providerTurnId);
    assert.equal(completed.turnId, turnId);
    await assert.rejects(
      f.bundle.stores.queue.restoreQueuedInput(
        owner,
        queued.id,
        providerTurnId,
      ),
      /cannot be restored/,
    );
    assert.deepEqual(
      (await f.bundle.stores.session.getSession(owner.sessionId))?.messages.map(
        (m) => m.text,
      ),
      ["original", "input"],
    );
    const unknown = await f.bundle.stores.queue.enqueue(
      owner,
      f.captured("unknown"),
    );
    await f.bundle.stores.queue.claimForInput(
      owner,
      unknown.id,
      providerTurnId,
    );
    await f.bundle.stores.queue.settle(owner, unknown.id, "interrupted");
    const uncertain = await f.bundle.stores.queue.getReceipt(
      owner,
      unknown.requestId,
    );
    assert.equal(uncertain?.turnId, turnId);
    assert.deepEqual(uncertain?.dispatched, uncertain?.captured);
    assert.equal(uncertain?.state, "interrupted");
    assert.equal(uncertain?.userMessageSeq, null);
    assert.equal(uncertain?.inputTurnId, providerTurnId);
    assert.equal(
      (await f.bundle.stores.session.getSessionMetadata(owner.sessionId))
        ?.summary.runState,
      "running",
    );
    assert.equal(
      (await f.bundle.stores.turn.getLatestSessionTurn(owner.sessionId))?.phase,
      "running",
    );
    const follower = await f.bundle.stores.queue.enqueue(
      owner,
      f.captured("next"),
    );
    await f.bundle.client.close();
    reopened = createV6StorageWorkerBundle(f.options);
    await reopened.initialize();
    assert.equal(await reopened.stores.queue.recoverInterrupted(), 1);
    assert.equal(
      (
        await reopened.stores.queue.getReceipt(
          owner,
          original.request.clientRequestId,
        )
      )?.state,
      "failed",
    );
    assert.deepEqual(
      await reopened.stores.queue.getReceipt(owner, queued.requestId),
      completed,
    );
    assert.deepEqual(
      await reopened.stores.queue.getReceipt(owner, unknown.requestId),
      uncertain,
    );
    const recovered = await reopened.stores.session.getSession(owner.sessionId);
    assert.deepEqual(
      recovered?.messages.map((m) => m.text),
      ["original", "input", ""],
    );
    assert.equal(recovered?.messages[1]?.turnInput?.state, "confirmed");
    assert.ok(recovered?.messages[2]?.runFailure);
    assert.equal(
      (await reopened.stores.queue.claimNext(owner))?.id,
      follower.id,
    );
  } finally {
    db.close();
    await reopened?.client.close();
    await f.dispose();
  }
});

// @test-value v2
// kind = "contract"
// claim = "Auxiliary受付はdraft消費・受付・即時claimを一つの保存境界に含めtarget別にdedup、開始/入力/終端を既存履歴に保存し起動回収は該当Auxの未終端だけをFailedにする"
// oracle = { type = "contract", ref = "src-electron/session/session-turn-queue-storage-v6.ts; docs/design/session-run-lifecycle.md#persistence-expectations" }
// fault = "別Auxにrequestが衝突、stale draftやclaim失敗でdraftを消費、receiptと履歴が別commit、providerとSQLite turn IDを同一視、または起動回収で終端済み別Auxを変更する"
// observable = "Worker draft text/revision、receipt id/state、Aux message count/text、turn id/phase、再open後owner一覧"
// observation_boundary = "public-boundary"
// scope = "実Storage WorkerとSQLiteのAux queue受付・開始・入力・終端・起動回収"
// lifecycle = "permanent"
// impact = "Auxiliaryの下書きと受付済み指示の喪失、二重実行を防ぐ"
// distinction = "Main queue testではAux createdAt identity、独立draftと親CASCADEを通らない"
// @end-test-value
/** Auxiliaryでは下書きの版照合と受付を一緒に保存し、再起動時の回収が別の正常履歴を変えないことを検証する。 */
test("Aux queueはdraft CASとtarget別dedupとatomic履歴をWorker再open後も保つ", async () => {
  const f = await fixture();
  const db = new DatabaseSync(f.options.dbPath);
  let reopened: ReturnType<typeof createV6StorageWorkerBundle> | undefined;
  try {
    const aux = await f.bundle.stores.auxiliary.upsertAuxiliarySession({
      ...f.session,
      id: "aux",
      parentSessionId: f.session.id,
      title: "Aux",
      runState: "idle",
      composerDraft: " queued\n",
      messages: [],
      displayAfterMessageIndex: null,
      characterId: undefined,
      characterRuntimeSnapshot: undefined,
      createdAt: "created",
      updatedAt: "created",
    });
    const aux2 = await f.bundle.stores.auxiliary.upsertAuxiliarySession({
      ...aux,
      id: "aux2",
      composerDraft: "queued",
    });
    const owner = { sessionId: aux.id, incarnationId: aux.createdAt };
    const writeOwner = {
      auxiliarySessionId: aux.id,
      parentSessionId: aux.parentSessionId,
      createdAt: aux.createdAt,
    };
    const draft = (await f.bundle.stores.auxiliary.getAuxiliaryDraft(aux.id))!;
    const captured = f.captured("queued");
    captured.request.auxiliaryDraftIncarnation = draft.incarnation;
    captured.request.auxiliaryDraftDurableRevision = draft.durableRevision;
    captured.request.displayAnchorParentMessageCount = 2;
    const claim = { unreleasedSourceTurnIds: [] };
    await assert.rejects(
      f.bundle.stores.queue.admit(
        owner,
        {
          ...captured,
          request: { ...captured.request, userMessage: "different" },
        },
        claim,
      ),
      /stale/,
    );
    assert.equal(
      (await f.bundle.stores.auxiliary.getAuxiliaryDraft(aux.id))?.text,
      " queued\n",
    );
    db.exec(
      "CREATE TRIGGER fail_claim BEFORE UPDATE ON session_turn_queue_v6 WHEN NEW.state = 'starting' BEGIN SELECT RAISE(ABORT, 'claim failed'); END",
    );
    await assert.rejects(
      f.bundle.stores.queue.admit(owner, captured, claim),
      /claim failed/,
    );
    db.exec("DROP TRIGGER fail_claim");
    assert.equal(
      (await f.bundle.stores.auxiliary.getAuxiliaryDraft(aux.id))
        ?.durableRevision,
      draft.durableRevision,
    );
    assert.equal(
      await f.bundle.stores.queue.getReceipt(
        owner,
        captured.request.clientRequestId,
      ),
      null,
    );
    assert.equal(
      (await f.bundle.stores.auxiliary.getAuxiliarySessionMetadata(aux.id))
        ?.displayAfterMessageIndex,
      null,
    );
    const { receipt, claimed } = await f.bundle.stores.queue.admit(
      owner,
      captured,
      claim,
    );
    assert.equal(receipt.state, "starting");
    assert.equal(claimed?.id, receipt.id);
    assert.equal(
      (await f.bundle.stores.auxiliary.getAuxiliarySessionMetadata(aux.id))
        ?.displayAfterMessageIndex,
      1,
    );
    assert.equal(
      (await f.bundle.stores.auxiliary.getAuxiliaryDraft(aux.id))?.text,
      "",
    );
    assert.deepEqual(
      await f.bundle.stores.queue.admit(owner, captured, claim),
      { receipt, claimed: null },
    );
    const draft2 = (await f.bundle.stores.auxiliary.getAuxiliaryDraft(
      aux2.id,
    ))!;
    const second = await f.bundle.stores.queue.enqueue(
      { sessionId: aux2.id, incarnationId: aux2.createdAt },
      {
        ...captured,
        request: {
          ...captured.request,
          auxiliaryDraftIncarnation: draft2.incarnation,
        },
      },
    );
    assert.notEqual(receipt.id, second.id);
    const start = {
      ...writeOwner,
      expectedMessageCount: 0,
      userMessage: { role: "user" as const, text: "queued" },
      updatedAt: "start",
      queuedTurn: { queueId: receipt.id, turn: f.turn(aux.id) },
    };
    db.exec(
      "CREATE TRIGGER fail_start BEFORE UPDATE ON session_turn_queue_v6 WHEN NEW.state = 'running' BEGIN SELECT RAISE(ABORT, 'start failed'); END",
    );
    await assert.rejects(
      f.bundle.stores.auxiliary.appendAuxiliaryRunningTurnStart(start),
      /start failed/,
    );
    db.exec("DROP TRIGGER fail_start");
    assert.equal(
      (await f.bundle.stores.auxiliary.getAuxiliarySessionMetadata(aux.id))
        ?.messageCount,
      0,
    );
    assert.equal(await f.bundle.stores.turn.getLatestSessionTurn(aux.id), null);
    const started =
      (await f.bundle.stores.auxiliary.appendAuxiliaryRunningTurnStart(start))!;
    const turnId = String(started.queuedTurn!.id);
    const providerTurnId = "provider-turn";
    assert.notEqual(providerTurnId, turnId);
    assert.equal(
      (await f.bundle.stores.queue.getReceipt(owner, receipt.requestId))
        ?.turnId,
      turnId,
    );
    const currentDraft = (await f.bundle.stores.auxiliary.getAuxiliaryDraft(
      aux.id,
    ))!;
    await f.bundle.stores.auxiliary.saveAuxiliaryDraft({
      auxiliarySessionId: aux.id,
      parentSessionId: aux.parentSessionId,
      incarnation: currentDraft.incarnation,
      expectedDurableRevision: currentDraft.durableRevision,
      text: "steer",
      updatedAt: "draft-steer",
    });
    const nextDraft = (await f.bundle.stores.auxiliary.getAuxiliaryDraft(
      aux.id,
    ))!;
    const nextCaptured = f.captured("steer");
    nextCaptured.request.auxiliaryDraftIncarnation = nextDraft.incarnation;
    nextCaptured.request.auxiliaryDraftDurableRevision =
      nextDraft.durableRevision;
    const input = await f.bundle.stores.queue.enqueue(owner, nextCaptured);
    await f.bundle.stores.queue.claimForInput(owner, input.id, providerTurnId);
    const append = {
      ...writeOwner,
      expectedMessageCount: 1,
      turnId: Number(turnId),
      userMessage: { role: "user" as const, text: "steer" },
      updatedAt: "steer",
      queuedInput: { queueId: input.id, inputTurnId: providerTurnId },
    };
    assert.equal(
      await f.bundle.stores.auxiliary.appendAuxiliarySteer({
        ...append,
        createdAt: "stale",
      }),
      null,
    );
    await f.bundle.stores.auxiliary.appendAuxiliarySteer(append);
    const completedInput = await f.bundle.stores.queue.getReceipt(
      owner,
      input.requestId,
    );
    assert.equal(completedInput?.state, "completed");
    assert.equal(completedInput?.inputTurnId, providerTurnId);
    assert.equal(completedInput?.turnId, turnId);
    const terminal = {
      ...writeOwner,
      expectedMessageCount: 2,
      assistantMessage: { role: "assistant" as const, text: "done" },
      updatedAt: "done",
      runState: "idle" as const,
      threadId: "thread",
      preview: "done",
      terminalCommit: {
        sessionId: aux.id,
        turnId: Number(turnId),
        phase: "completed" as const,
        assistantMessageSeq: 2,
        threadId: "thread",
        errorMessage: "",
        completedAt: "done",
      },
    };
    db.exec(
      "CREATE TRIGGER fail_terminal BEFORE UPDATE ON session_turn_queue_v6 WHEN NEW.state = 'completed' BEGIN SELECT RAISE(ABORT, 'terminal failed'); END",
    );
    await assert.rejects(
      f.bundle.stores.auxiliary.appendAuxiliaryTerminal(terminal),
      /terminal failed/,
    );
    db.exec("DROP TRIGGER fail_terminal");
    assert.equal(
      (await f.bundle.stores.auxiliary.getAuxiliarySessionMetadata(aux.id))
        ?.messageCount,
      2,
    );
    await f.bundle.stores.auxiliary.appendAuxiliaryTerminal(terminal);
    assert.equal(
      (await f.bundle.stores.queue.getReceipt(owner, receipt.requestId))?.state,
      "completed",
    );
    assert.deepEqual(
      (
        await f.bundle.stores.auxiliary.getAuxiliarySession(aux.id)
      )?.messages.map((m) => m.text),
      ["queued", "steer", "done"],
    );
    await f.bundle.stores.queue.claimNext({
      sessionId: aux2.id,
      incarnationId: aux2.createdAt,
    });
    const aux2Start =
      await f.bundle.stores.auxiliary.appendAuxiliaryRunningTurnStart({
        ...start,
        auxiliarySessionId: aux2.id,
        queuedTurn: { queueId: second.id, turn: f.turn(aux2.id) },
      });
    assert.ok(aux2Start?.queuedTurn);
    await f.bundle.client.close();
    reopened = createV6StorageWorkerBundle(f.options);
    await reopened.initialize();
    assert.equal(await reopened.stores.queue.recoverInterrupted(), 1);
    const owner2 = { sessionId: aux2.id, incarnationId: aux2.createdAt };
    assert.deepEqual(await reopened.stores.queue.listPendingOwners(), []);
    assert.equal(
      (await reopened.stores.queue.getReceipt(owner2, second.requestId))?.state,
      "failed",
    );
    const failed = await reopened.stores.auxiliary.getAuxiliarySession(aux2.id);
    assert.deepEqual(
      failed?.messages.map((m) => m.text),
      ["queued", ""],
    );
    assert.ok(failed?.messages[1]?.runFailure);
    assert.equal(
      (await reopened.stores.turn.getLatestSessionTurn(aux2.id))?.phase,
      "failed",
    );
    assert.equal(
      (await reopened.stores.auxiliary.getAuxiliarySessionMetadata(aux2.id))
        ?.runState,
      "error",
    );
    assert.equal(
      (await reopened.stores.auxiliary.getAuxiliarySessionMetadata(aux.id))
        ?.runState,
      "idle",
    );
    await reopened.stores.session.deleteSession(f.session.id);
    assert.equal(
      (
        db.prepare("SELECT COUNT(*) AS n FROM session_turn_queue_v6").get() as {
          n: number;
        }
      ).n,
      0,
    );
  } finally {
    db.close();
    await reopened?.client.close();
    await f.dispose();
  }
});

// @test-value v2
// kind = "contract"
// claim = "既存Main queue schema更新はreceipt全列と受付順を維持し、過去原文・採用入力をNULLで保持し、次の受付sequenceを進める"
// oracle = { type = "contract", ref = "Issue #801: existing durable Main queue receipts survive additive target schema migration" }
// fault = "table再構成で既存receiptやsequenceを失いcaptured requestまたはterminal状態を変更する"
// observable = "migration前後のSQLite全receipt列と次のsequence"
// observation_boundary = "public-boundary"
// scope = "ensureV6Schemaの旧Main queue table移行"
// lifecycle = "permanent"
// impact = "既存受付の喪失と二重実行を防ぐ"
// distinction = "fresh schema testは既存tableのinline UNIQUE変更と全行保存を検証しない"
// @end-test-value
/** 旧Mainキューの行と受付順を保ち、過去の未知項目には値を補わず次の受付番号を進める。 */
test("旧Main queue schema移行はreceiptと受付順を保持する", async () => {
  const f = await fixture();
  const db = new DatabaseSync(f.options.dbPath);
  try {
    await f.bundle.client.close();
    db.exec(`DROP TABLE session_turn_queue_v6;
      CREATE TABLE session_turn_queue_v6 (sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL, incarnation_id TEXT NOT NULL, request_id TEXT NOT NULL, state TEXT NOT NULL,
        captured_json TEXT NOT NULL, turn_id TEXT, user_message_seq INTEGER, reason TEXT, released_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(session_id, incarnation_id, request_id),
        FOREIGN KEY(session_id) REFERENCES sessions_v6(id) ON DELETE CASCADE);`);
    db.prepare(
      `INSERT INTO session_turn_queue_v6 VALUES (42, 'receipt', ?, ?, 'request', 'interrupted', ?, '5', 3, 'unknown', 'released', 'created', 'updated')`,
    ).run(
      f.session.id,
      f.session.incarnationId!,
      JSON.stringify(f.captured("keep")),
    );
    db.prepare(
      `INSERT INTO session_turn_queue_v6 VALUES (80, 'deleted', ?, ?, 'deleted', 'completed', '{}', NULL, NULL, NULL, NULL, 'created', 'updated')`,
    ).run(f.session.id, f.session.incarnationId!);
    db.exec("DELETE FROM session_turn_queue_v6 WHERE id = 'deleted'");
    const before = db.prepare("SELECT * FROM session_turn_queue_v6").get();
    ensureV6Schema(db);
    const after = db
      .prepare("SELECT * FROM session_turn_queue_v6")
      .get() as Record<string, unknown>;
    const {
      auxiliary_session_id,
      input_turn_id,
      queue_position,
      accepted_json,
      dispatched_json,
      copilot_auxiliary_fast_explicit,
      source_display_position,
      source_display_verified,
      ...retained
    } = after;
    assert.deepEqual(retained, { ...before });
    assert.equal(queue_position, 42);
    assert.equal(auxiliary_session_id, null);
    assert.equal(input_turn_id, null);
    assert.equal(accepted_json, null);
    assert.equal(dispatched_json, null);
    assert.equal(copilot_auxiliary_fast_explicit, 0);
    assert.equal(source_display_position, null);
    assert.equal(source_display_verified, 0);
    ensureV6Schema(db);
    db.prepare(
      `INSERT INTO session_turn_queue_v6 (id,session_id,incarnation_id,request_id,state,captured_json,created_at,updated_at)
      VALUES ('next',?,?, 'next', 'queued', '{}', 'now','now')`,
    ).run(f.session.id, f.session.incarnationId!);
    assert.equal(
      (
        db
          .prepare(
            "SELECT sequence FROM session_turn_queue_v6 WHERE id = 'next'",
          )
          .get() as { sequence: number }
      ).sequence,
      81,
    );
  } finally {
    db.close();
    await f.dispose();
  }
});
