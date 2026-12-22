import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { test } from "node:test";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

import { AuxiliarySessionService } from "../../src-electron/auxiliary/auxiliary-session-service.js";
import {
  StorageWorkerClient,
  StorageWorkerGenerationError,
  StorageWorkerRemoteError,
  StorageWorkerUnknownOutcomeError,
} from "../../src-electron/storage/storage-worker-client.js";
import { createV6StorageWorkerBundle } from "../../src-electron/storage/storage-worker-bundle.js";
import { createOrVerifyV6FreshDatabase } from "../../src-electron/storage/app-database-v6-bootstrap.js";
import { PersistentStoreLifecycleService } from "../../src-electron/storage/persistent-store-lifecycle-service.js";
import type { AuxiliarySessionStorageAccess } from "../../src-electron/storage/persistent-store-lifecycle-service.js";
import {
  buildNewSession,
  getSessionIncarnationId,
} from "../../src-shared/session/session-state.js";
import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import { captureSessionTurnQueueDisplay } from "../../src-shared/session/session-turn-queue.js";
import { DEFAULT_APPROVAL_MODE } from "../../src-shared/settings/approval-mode.js";
import type { AuxiliarySession } from "../../src-shared/auxiliary/auxiliary-session-state.js";

/** 起動通知の遅延・異なる世代・異常終了・不正な応答を再現できる Worker の URL を作る。 */
function createFixtureWorkerUrl(): URL {
  const source = `
    import { parentPort, workerData } from "node:worker_threads";
    let ready = false;
    setTimeout(() => {
      ready = true;
      parentPort.postMessage({ type: "ready", generationId: workerData.generationId });
    }, 10);
    parentPort.on("message", (message) => {
      if (message.type === "shutdown") {
        parentPort.postMessage({ type: "shutdown-complete", requestId: message.requestId, generationId: workerData.generationId });
        parentPort.close();
        return;
      }
      if (message.command === "echo") {
        if (!ready && workerData.rejectBeforeReady) {
          parentPort.postMessage({
            type: "error",
            requestId: message.context.requestId,
            generationId: workerData.generationId,
            name: "EarlyCallError",
            message: "echo received before ready",
          });
          return;
        }
        parentPort.postMessage({ type: "started", requestId: message.context.requestId, generationId: workerData.generationId, queueWaitMs: 0.1 });
        parentPort.postMessage({
          type: "result",
          requestId: message.context.requestId,
          generationId: workerData.wrongGeneration ? "stale-generation" : workerData.generationId,
          value: workerData.reportReadyState ? { payload: message.payload, receivedAfterReady: ready } : message.payload,
        });
      } else if (message.command === "hang") {
        return;
      } else if (message.command === "exit") {
        process.exit(1);
      } else if (message.command === "store.call" && (
        (message.payload.store === "auxiliary" && message.payload.method === "updateAuxiliarySessionIfMatches") ||
        (message.payload.store === "localPr" && message.payload.method === "saveLocalPrObservation") ||
        (message.payload.store === "queue" && message.payload.method === "enqueueLocalPrReview")
      )) {
        parentPort.postMessage({ type: "started", requestId: message.context.requestId, generationId: workerData.generationId, queueWaitMs: 0 });
        process.exit(1);
      } else if (message.command === "bad-frame") {
        parentPort.postMessage({ type: "result", generationId: workerData.generationId, value: "missing-request-id" });
      } else {
        parentPort.postMessage({ type: "error", requestId: message.context.requestId, generationId: workerData.generationId, name: "CommandError", message: "not allowed" });
      }
    });
  `;
  return new URL(`data:text/javascript,${encodeURIComponent(source)}`);
}

/** 実 Worker でターンを保存・取得し、閉じた世代の変更が再オープン後のデータに届かないことを確認する。 */
test("V6 storage workerは最小turnとgeneration境界を維持する", async () => {
  const userDataPath = await mkdtemp(
    join(
      process.env.TEMP ?? process.cwd(),
      "withmate-storage-worker-progress-",
    ),
  );
  let bundle: ReturnType<typeof createV6StorageWorkerBundle> | null = null;
  try {
    await mkdir(join(userDataPath, "characters"), { recursive: true });
    const bootstrap = await createOrVerifyV6FreshDatabase(userDataPath);
    const options = {
      dbPath: bootstrap.dbPath,
      userDataPath,
      workerUrl: new URL(
        "../../src-electron/storage/storage-worker-entry.ts",
        import.meta.url,
      ),
      handlerModule: new URL(
        "../../src-electron/storage/storage-worker-bundle.ts",
        import.meta.url,
      ),
      workerOptions: { execArgv: ["--import", "tsx"] },
    };
    bundle = createV6StorageWorkerBundle(options);
    await bundle.initialize();
    const session = buildNewSession({
      id: "worker-progress",
      taskTitle: "worker progress",
      workspaceLabel: "workspace",
      workspacePath: "C:/workspace",
      branch: "main",
      characterId: "mate",
      character: "Mate",
      characterIconPath: "",
      characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
      approvalMode: DEFAULT_APPROVAL_MODE,
    });
    await bundle.stores.session.upsertSession(session);
    const created = await bundle.stores.turn.createSessionTurn({
      sessionId: session.id,
      createdAt: "2026-10-05T00:00:00.000Z",
      phase: "running",
      provider: session.provider,
      model: session.model,
      reasoningEffort: session.reasoningEffort,
      approvalMode: session.approvalMode,
      threadId: "",
      errorMessage: "",
    });
    assert.equal(
      (await bundle.stores.turn.getLatestSessionTurn(session.id))?.id,
      created.id,
    );
    const oldTurn = bundle.stores.turn;
    await bundle.client.close();
    bundle = createV6StorageWorkerBundle(options);
    await bundle.initialize();
    await assert.rejects(
      oldTurn.updateSessionTurn(created.id, { ...created, phase: "failed" }),
      StorageWorkerGenerationError,
    );
    assert.equal(
      (await bundle.stores.turn.getLatestSessionTurn(session.id))?.phase,
      "running",
    );
  } finally {
    if (bundle) await bundle.client.close();
    await rm(userDataPath, { recursive: true, force: true });
  }
});

/** 使用可能通知前に呼び出した要求を待機させ、通知後に Worker へ送る。 */
test("storage worker client queues calls until ready and returns queued work", async () => {
  const client = new StorageWorkerClient(createFixtureWorkerUrl(), {
    workerData: { reportReadyState: true, rejectBeforeReady: true },
  });
  try {
    const result = await client.call<{
      payload: { value: number };
      receivedAfterReady: boolean;
    }>("echo", { value: 3 });
    assert.deepEqual(result.payload, { value: 3 });
    assert.equal(result.receivedAfterReady, true);
  } finally {
    await client.close();
  }
});

/** 現在とは異なる世代の結果を有効な応答として返さない。 */
test("storage worker client rejects a stale generation response", async () => {
  const client = new StorageWorkerClient(createFixtureWorkerUrl(), {
    workerData: { wrongGeneration: true },
  });
  try {
    await assert.rejects(
      () => client.call("echo", { value: 3 }),
      (error: unknown) => error instanceof StorageWorkerGenerationError,
    );
  } finally {
    await client.close();
  }
});

/** 更新を送った後に Worker が終了し、結果を確定できない場合に呼び出しを拒否する。 */
test("storage worker client rejects sent mutations after worker exit", async () => {
  const client = new StorageWorkerClient(createFixtureWorkerUrl(), {
    workerData: {},
  });
  await client.call("echo", { ready: true });
  try {
    const pending = client.call("exit", null, { mutation: true });
    await assert.rejects(
      pending,
      (error: unknown) =>
        error instanceof Error &&
        error.name === "StorageWorkerUnknownOutcomeError",
    );
    await assert.rejects(
      () => client.call("echo", null),
      StorageWorkerGenerationError,
    );
  } finally {
    await client.close();
  }
});

/** 条件付きの Auxiliary 保存が開始後の Worker 終了で結果不明として扱われることを確認する。 */
test("auxiliary conditional save reports an unknown write outcome after worker exit", async () => {
  const bundle = createV6StorageWorkerBundle({
    dbPath: "unused.db",
    userDataPath: ".",
    workerUrl: createFixtureWorkerUrl(),
    workerOptions: {},
  });
  try {
    // この通信 fixture はストレージ用の引数を解釈する前に終了し、データベースは開かない。
    await assert.rejects(
      bundle.stores.auxiliary.updateAuxiliarySessionIfMatches({} as never),
      (error: unknown) =>
        error instanceof Error &&
        error.name === "StorageWorkerUnknownOutcomeError",
    );
  } finally {
    await bundle.client.close();
  }
});

/** 照合保存と通常通知の受付を実際の bundle proxy から送り、応答が失われた書き込みとして区別する。 */
test("Local PR review writes report an unknown outcome after worker exit", async () => {
  const session = buildNewSession({
    id: "review-owner",
    taskTitle: "Local PR review",
    workspaceLabel: "fixture",
    workspacePath: "C:/fixture",
    branch: "main",
    characterId: "mate",
    character: "Mate",
    characterIconPath: "",
    characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
    approvalMode: DEFAULT_APPROVAL_MODE,
  });
  const owner = {
    kind: "main",
    sessionId: session.id,
    incarnationId: getSessionIncarnationId(session),
  } as const;
  const prId = randomUUID();
  for (const method of [
    "saveLocalPrObservation",
    "enqueueLocalPrReview",
  ] as const) {
    const bundle = createV6StorageWorkerBundle({
      dbPath: "unused.db",
      userDataPath: ".",
      workerUrl: createFixtureWorkerUrl(),
      workerOptions: {},
    });
    try {
      // 通信 fixture は要求を受信してから応答前に終了し、DB 自体は開かない。
      const write =
        method === "saveLocalPrObservation"
          ? bundle.stores.localPr.saveLocalPrObservation(
              "C:/fixture/.git",
              prId,
              1,
              {
                version: 1,
                currentTargetCommit: null,
                sourceCommit: null,
                review: {
                  state: "target-missing",
                  approvalTarget: null,
                  approved: false,
                },
              },
            )
          : bundle.stores.queue.enqueueLocalPrReview(
              owner,
              owner,
              {
                id: randomUUID(),
                prId,
                title: "Local PR review",
                version: 1,
                targetBranch: "refs/heads/main",
                targetCommit: null,
                changes: ["target-changed"],
              },
              {
                provider: session.provider,
                workspacePath: session.workspacePath,
                executionOptions: captureSessionExecutionOptions(session),
                targetSnapshot: captureSessionTurnQueueDisplay(session),
              },
            );
      await assert.rejects(write, StorageWorkerUnknownOutcomeError, method);
    } finally {
      await bundle.client.close();
    }
  }
});

/** Worker が中断した読み取りと結果を確定できない書き込みを別の失敗として返す。 */
test("storage worker client keeps interrupted reads distinct from unknown writes", async () => {
  const client = new StorageWorkerClient(createFixtureWorkerUrl(), {
    workerData: {},
  });
  await client.call("echo", { ready: true });
  try {
    const pending = client.call("exit", null);
    await assert.rejects(
      pending,
      (error: unknown) =>
        error instanceof Error &&
        error.name === "Error" &&
        error.message === "Storage worker exited with code 1.",
    );
  } finally {
    await client.close();
  }
});

/** 診断で同じ要求の受け付け・開始・待ち時間を追跡できることを確認する。 */
test("storage worker diagnostics report request correlation and worker timings", async () => {
  const events: Array<{
    stage: string;
    requestId?: string;
    waitMs?: number;
    holdMs?: number;
  }> = [];
  const client = new StorageWorkerClient(createFixtureWorkerUrl(), {
    workerData: {},
    /** 診断イベントを保存し、要求 ID と計測値をあとから比較できるようにする。 */
    diagnosticSink: (event) => events.push(event),
  });
  try {
    await client.call(
      "echo",
      { diagnostics: true },
      { operation: "session.getSession" },
    );
    const ownEvents = events.filter((event) => event.requestId);
    assert.deepEqual(
      ownEvents.map((event) => event.stage),
      ["queued", "started", "completed"],
    );
    assert.equal(new Set(ownEvents.map((event) => event.requestId)).size, 1);
  } finally {
    await client.close();
  }
});

/** 世代を閉じたクライアントは、後続の要求を新たに送信しない。 */
test("storage worker client rejects calls after generation close", async () => {
  const client = new StorageWorkerClient(createFixtureWorkerUrl(), {
    workerData: {},
  });
  await client.close();
  await assert.rejects(
    () => client.call("echo", null),
    StorageWorkerGenerationError,
  );
});

/** 引数の複製に失敗した要求を解決して待機一覧に残さず、次の要求まで巻き込まない。 */
test("storage worker client settles structured clone failures without leaking pending work", async () => {
  const client = new StorageWorkerClient(createFixtureWorkerUrl(), {
    workerData: {},
  });
  try {
    await client.call("echo", null);
    await assert.rejects(
      client.call("echo", () => undefined, { mutation: true }),
      (error: unknown) =>
        error instanceof Error && error.name === "DataCloneError",
    );
    assert.deepEqual(await client.call("echo", { afterCloneError: true }), {
      afterCloneError: true,
    });
  } finally {
    await client.close();
  }
});

/** 対象外の非更新コマンドのエラーを未実行として分類する。 */
test("storage worker client classifies fixture non-mutation errors as not-executed", async () => {
  const client = new StorageWorkerClient(createFixtureWorkerUrl(), {
    workerData: {},
  });
  try {
    await assert.rejects(client.call("not-allowed", null), (error: unknown) => {
      assert.ok(error instanceof StorageWorkerRemoteError);
      assert.equal(error.outcome, "not-executed");
      assert.equal(error.code, "STORAGE_WORKER_COMMAND_FAILED");
      return true;
    });
  } finally {
    await client.close();
  }
});

/** 要求識別子のない結果を受けると世代を異常終了扱いにし、後続要求を拒否する。 */
test("storage worker faults on malformed response frames", async () => {
  const client = new StorageWorkerClient(createFixtureWorkerUrl(), {
    workerData: {},
  });
  try {
    await assert.rejects(client.call("bad-frame", null), Error);
    await assert.rejects(
      () => client.call("echo", null),
      StorageWorkerGenerationError,
    );
  } finally {
    await client.close();
  }
});

/** 別リソースの操作は待機に巻き込まず、同じリソースの操作だけを順番に実行する。 */
test("storage worker resource lanes isolate unrelated work and serialize each resource", async () => {
  const laneReleaseBuffer = new SharedArrayBuffer(4);
  const client = new StorageWorkerClient(
    new URL(
      "../../src-electron/storage/storage-worker-entry.ts",
      import.meta.url,
    ),
    {
      execArgv: ["--import", "tsx"],
      workerData: {
        handlerModule: new URL(
          "./fixtures/storage-worker-lane-handler.ts",
          import.meta.url,
        ).href,
        laneReleaseBuffer,
      },
    },
  );
  try {
    const characterWait = client.call(
      "store.call",
      { store: "character", method: "wait", args: [] },
      { mutation: true },
    );
    const unrelated = await client.call<{ started: number; completed: number }>(
      "store.call",
      { store: "settings", method: "short", args: [] },
    );
    assert.deepEqual(unrelated, { started: 1, completed: 0 });

    const firstMate = client.call(
      "store.call",
      { store: "mate", method: "wait", args: [] },
      { mutation: true },
    );
    const secondMate = client.call(
      "store.call",
      { store: "mate", method: "wait", args: [] },
      { mutation: true },
    );
    await client.call("release", { store: "character" }, { mutation: false });
    const characterResult = await characterWait;
    assert.deepEqual(characterResult, { started: 2, completed: 1 });
    await client.call("release", { store: "mate" }, { mutation: false });
    const firstMateResult = await firstMate;
    assert.deepEqual(firstMateResult, { started: 2, completed: 2 });
    const state = await client.call<{ started: number; completed: number }>(
      "state",
      null,
    );
    assert.deepEqual(state, { started: 3, completed: 2 });

    Atomics.store(new Int32Array(laneReleaseBuffer), 0, 1);
    Atomics.notify(new Int32Array(laneReleaseBuffer), 0);
    assert.deepEqual(await secondMate, { started: 3, completed: 3 });
  } finally {
    Atomics.store(new Int32Array(laneReleaseBuffer), 0, 1);
    Atomics.notify(new Int32Array(laneReleaseBuffer), 0);
    await client.call("release", { store: "character" }).catch(() => undefined);
    await client.close();
  }
});

// クライアントは終了開始後の要求を送らないため、Worker に直接送る。
/** 終了要求が処理中のリソースを待ち、その間に届く新規要求を明示的に拒否することを確認する。 */
test(
  "storage worker entry drains a pending resource lane before shutdown",
  { timeout: 10_000 },
  async () => {
    const laneReleaseBuffer = new SharedArrayBuffer(4);
    const generationId = randomUUID();
    const waitRequestId = randomUUID();
    const shutdownRequestId = randomUUID();
    const lateRequestId = randomUUID();
    const worker = new Worker(
      new URL(
        "../../src-electron/storage/storage-worker-entry.ts",
        import.meta.url,
      ),
      {
        execArgv: ["--import", "tsx"],
        workerData: {
          generationId,
          handlerModule: new URL(
            "./fixtures/storage-worker-lane-handler.ts",
            import.meta.url,
          ).href,
          laneReleaseBuffer,
        },
      },
    );
    const messages: unknown[] = [];
    const messageQueue: unknown[] = [];
    const waiters: Array<(message: unknown) => void> = [];
    /** 到着した通知を記録し、待ち手がいれば渡し、いなければ順番にためる。 */
    const onMessage = (message: unknown): void => {
      messages.push(message);
      const waiter = waiters.shift();
      if (waiter) waiter(message);
      else messageQueue.push(message);
    };
    worker.on("message", onMessage);
    /** 先着済みの通知を返し、なければ次の通知を受け取るまで待つ。 */
    const nextMessage = (): Promise<unknown> => {
      const queued = messageQueue.shift();
      if (queued !== undefined) return Promise.resolve(queued);
      return new Promise((resolve) => waiters.push(resolve));
    };
    const exitPromise = new Promise<number>((resolve) =>
      worker.once("exit", resolve),
    );
    try {
      assert.equal(((await nextMessage()) as { type: string }).type, "ready");
      worker.postMessage({
        type: "call",
        context: { requestId: waitRequestId, generationId },
        command: "store.call",
        payload: { store: "mate", method: "wait", args: [] },
        mutation: true,
      });
      assert.equal(
        ((await nextMessage()) as { type: string; requestId: string }).type,
        "started",
      );

      worker.postMessage({ type: "shutdown", requestId: shutdownRequestId });
      worker.postMessage({
        type: "call",
        context: { requestId: lateRequestId, generationId },
        command: "echo",
        payload: null,
        mutation: false,
      });
      const lateError = (await nextMessage()) as {
        type: string;
        requestId: string;
        message: string;
      };
      assert.equal(lateError.type, "error");
      assert.equal(lateError.requestId, lateRequestId);
      assert.match(lateError.message, /shutting down/);
      assert.equal(
        messages.some(
          (message) =>
            (message as { type?: string }).type === "shutdown-complete",
        ),
        false,
      );

      Atomics.store(new Int32Array(laneReleaseBuffer), 0, 1);
      Atomics.notify(new Int32Array(laneReleaseBuffer), 0);
      const laneResult = (await nextMessage()) as {
        type: string;
        requestId: string;
      };
      assert.equal(laneResult.type, "result");
      assert.equal(laneResult.requestId, waitRequestId);
      const shutdownComplete = (await nextMessage()) as {
        type: string;
        requestId: string;
      };
      assert.equal(shutdownComplete.type, "shutdown-complete");
      assert.equal(shutdownComplete.requestId, shutdownRequestId);
      assert.equal(await exitPromise, 0);
    } finally {
      worker.off("message", onMessage);
      if (worker.threadId !== -1) await worker.terminate();
    }
  },
);

/** 一時データベースで V6 Worker を初期化し、ストアを利用できることを確認する。 */
test("V6 storage worker bundle initializes against a temporary database", async () => {
  const userDataPath = await mkdtemp(
    join(process.env.TEMP ?? process.cwd(), "withmate-storage-worker-"),
  );
  let bundle: ReturnType<typeof createV6StorageWorkerBundle> | null = null;
  try {
    await mkdir(join(userDataPath, "characters"), { recursive: true });
    const bootstrap = await createOrVerifyV6FreshDatabase(userDataPath);
    bundle = createV6StorageWorkerBundle({
      dbPath: bootstrap.dbPath,
      userDataPath,
      workerUrl: new URL(
        "../../src-electron/storage/storage-worker-entry.ts",
        import.meta.url,
      ),
      handlerModule: new URL(
        "../../src-electron/storage/storage-worker-bundle.ts",
        import.meta.url,
      ),
      workerOptions: { execArgv: ["--import", "tsx"] },
    });
    const initial = (await bundle.initialize()) as {
      activeModelCatalog: { providers: unknown[] };
      sessions: unknown[];
    };
    assert.deepEqual(initial.activeModelCatalog.providers, []);
    assert.deepEqual(initial.sessions, []);
    assert.deepEqual(await bundle.stores.session.listSessions(), []);
    await bundle.stores.prompt.createPromptTemplate({
      name: "worker-test",
      prompt: "persisted",
    });
    await bundle.client.close();
    bundle = null;

    const reopened = createV6StorageWorkerBundle({
      dbPath: bootstrap.dbPath,
      userDataPath,
      workerUrl: new URL(
        "../../src-electron/storage/storage-worker-entry.ts",
        import.meta.url,
      ),
      handlerModule: new URL(
        "../../src-electron/storage/storage-worker-bundle.ts",
        import.meta.url,
      ),
      workerOptions: { execArgv: ["--import", "tsx"] },
    });
    try {
      assert.equal(
        (await reopened.stores.prompt.listPromptTemplates()).length,
        1,
      );
    } finally {
      await reopened.client.close();
    }
  } finally {
    if (bundle) await bundle.client.close();
    await rm(userDataPath, { recursive: true, force: true });
  }
});

/** 実際の V6 親に属する Auxiliary で、下書きを保存してから消費できることを確認する。 */
test("V6 storage worker bundle は実V6 parentでAuxiliary draftを保存・consumeする", async () => {
  const userDataPath = await mkdtemp(
    join(process.env.TEMP ?? process.cwd(), "withmate-storage-worker-draft-"),
  );
  let bundle: ReturnType<typeof createV6StorageWorkerBundle> | null = null;
  try {
    await mkdir(join(userDataPath, "characters"), { recursive: true });
    const bootstrap = await createOrVerifyV6FreshDatabase(userDataPath);
    bundle = createV6StorageWorkerBundle({
      dbPath: bootstrap.dbPath,
      userDataPath,
      workerUrl: new URL(
        "../../src-electron/storage/storage-worker-entry.ts",
        import.meta.url,
      ),
      handlerModule: new URL(
        "../../src-electron/storage/storage-worker-bundle.ts",
        import.meta.url,
      ),
      workerOptions: { execArgv: ["--import", "tsx"] },
    });
    await bundle.initialize();
    const parent = buildNewSession({
      id: "worker-parent",
      taskTitle: "worker parent",
      workspaceLabel: "workspace",
      workspacePath: "C:/workspace",
      branch: "main",
      characterId: "mate",
      character: "Mate",
      characterIconPath: "",
      characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
      approvalMode: DEFAULT_APPROVAL_MODE,
    });
    await bundle.stores.session.upsertSession(parent);
    const auxiliary: AuxiliarySession = {
      id: "worker-auxiliary",
      parentSessionId: parent.id,
      runState: "idle",
      title: "Auxiliary",
      provider: "codex",
      catalogRevision: parent.catalogRevision,
      model: parent.model,
      reasoningEffort: parent.reasoningEffort,
      approvalMode: parent.approvalMode,
      codexSandboxMode: parent.codexSandboxMode,
      codexSpeed: parent.codexSpeed,
      codexReviewer: parent.codexReviewer,
      customAgentName: "",
      threadId: "",
      composerDraft: "initial draft",
      messages: [],
      displayAfterMessageIndex: null,
      createdAt: "2026-09-20T00:00:00.000Z",
      updatedAt: "2026-09-20T00:00:00.000Z",
      characterId: parent.characterId,
      characterRuntimeSnapshot: parent.characterRuntimeSnapshot,
      characterIconPath: parent.characterIconPath,
    };
    await bundle.stores.auxiliary.upsertAuxiliarySession(auxiliary);
    const initial = await bundle.stores.auxiliary.getAuxiliaryDraft(
      auxiliary.id,
    );
    assert.equal(initial?.text, "initial draft");
    const fullInitial = await bundle.stores.auxiliary.getAuxiliarySession(
      auxiliary.id,
    );
    assert.equal(fullInitial?.composerDraft, "initial draft");
    const saved = await bundle.stores.auxiliary.saveAuxiliaryDraft({
      auxiliarySessionId: auxiliary.id,
      parentSessionId: parent.id,
      incarnation: initial!.incarnation,
      expectedDurableRevision: initial!.durableRevision,
      text: "worker draft",
      updatedAt: "2026-09-20T00:01:00.000Z",
    });
    assert.equal(saved.outcome, "saved");
    assert.equal(saved.ack?.incarnation, initial!.incarnation);
    assert.equal(saved.ack?.durableRevision, initial!.durableRevision + 1);
    const stale = await bundle.stores.auxiliary.saveAuxiliaryDraft({
      auxiliarySessionId: auxiliary.id,
      parentSessionId: parent.id,
      incarnation: initial!.incarnation,
      expectedDurableRevision: initial!.durableRevision,
      text: "stale draft",
      updatedAt: "2026-09-20T00:02:00.000Z",
    });
    assert.equal(stale.outcome, "stale");
    assert.equal(
      (await bundle.stores.auxiliary.getAuxiliaryDraft(auxiliary.id))?.text,
      "worker draft",
    );
    const savedRecord = await bundle.stores.auxiliary.getAuxiliaryDraft(
      auxiliary.id,
    );
    const consumed = await bundle.stores.auxiliary.consumeAuxiliaryDraft({
      auxiliarySessionId: auxiliary.id,
      parentSessionId: parent.id,
      incarnation: savedRecord!.incarnation,
      expectedDurableRevision: savedRecord!.durableRevision,
    });
    assert.equal(consumed.outcome, "consumed");
    assert.equal(consumed.ack?.incarnation, savedRecord!.incarnation);
    assert.equal(
      consumed.ack?.durableRevision,
      savedRecord!.durableRevision + 1,
    );
    assert.equal(
      (await bundle.stores.auxiliary.getAuxiliarySession(auxiliary.id))
        ?.composerDraft,
      "",
    );
  } finally {
    if (bundle) await bundle.client.close();
    await rm(userDataPath, { recursive: true, force: true });
  }
});

/** Composer 送信時に実 Worker 越しで下書きを消費し、実行失敗時には以前の下書きを復元する。 */
test("Auxiliary Composer送信は実Storage Worker越しにdraftをconsume・復元する", async () => {
  const userDataPath = await mkdtemp(
    join(
      process.env.TEMP ?? process.cwd(),
      "withmate-storage-worker-aux-send-",
    ),
  );
  let bundle: ReturnType<typeof createV6StorageWorkerBundle> | null = null;
  try {
    await mkdir(join(userDataPath, "characters"), { recursive: true });
    const bootstrap = await createOrVerifyV6FreshDatabase(userDataPath);
    bundle = createV6StorageWorkerBundle({
      dbPath: bootstrap.dbPath,
      userDataPath,
      workerUrl: new URL(
        "../../src-electron/storage/storage-worker-entry.ts",
        import.meta.url,
      ),
      handlerModule: new URL(
        "../../src-electron/storage/storage-worker-bundle.ts",
        import.meta.url,
      ),
      workerOptions: { execArgv: ["--import", "tsx"] },
    });
    await bundle.initialize();
    const parent = buildNewSession({
      id: "worker-send-parent",
      taskTitle: "worker parent",
      workspaceLabel: "workspace",
      workspacePath: "C:/workspace",
      branch: "main",
      characterId: "mate",
      character: "Mate",
      characterIconPath: "",
      characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
      approvalMode: DEFAULT_APPROVAL_MODE,
    });
    await bundle.stores.session.upsertSession(parent);
    const auxiliary: AuxiliarySession = {
      id: "worker-send-auxiliary",
      parentSessionId: parent.id,
      runState: "idle",
      title: "Auxiliary",
      provider: "codex",
      catalogRevision: parent.catalogRevision,
      model: parent.model,
      reasoningEffort: parent.reasoningEffort,
      approvalMode: parent.approvalMode,
      codexSandboxMode: parent.codexSandboxMode,
      codexSpeed: parent.codexSpeed,
      codexReviewer: parent.codexReviewer,
      customAgentName: "",
      threadId: "",
      composerDraft: "first draft",
      messages: [],
      displayAfterMessageIndex: null,
      createdAt: "2026-09-20T00:00:00.000Z",
      updatedAt: "2026-09-20T00:00:00.000Z",
      characterId: parent.characterId,
      characterRuntimeSnapshot: parent.characterRuntimeSnapshot,
      characterIconPath: parent.characterIconPath,
    };
    await bundle.stores.auxiliary.upsertAuxiliarySession(auxiliary);
    const initial = (await bundle.stores.auxiliary.getAuxiliaryDraft(
      auxiliary.id,
    ))!;
    const consumeInput = {
      auxiliarySessionId: auxiliary.id,
      parentSessionId: parent.id,
      incarnation: initial.incarnation,
      expectedDurableRevision: initial.durableRevision,
    };
    const uncloneableInput = {
      ...consumeInput,
      /** Worker に転送できない関数を混ぜ、複製失敗を再現する。 */ run: async () =>
        undefined,
    };
    await assert.rejects(
      bundle.stores.auxiliary.consumeAuxiliaryDraft(uncloneableInput),
      (error: unknown) =>
        error instanceof Error && error.name === "DataCloneError",
    );
    assert.equal(
      (await bundle.stores.auxiliary.getAuxiliaryDraft(auxiliary.id))?.text,
      "first draft",
    );

    const service = new AuxiliarySessionService({
      /** Auxiliary の実ストレージ Worker プロキシーをサービスに渡す。 */
      getStorage: () =>
        bundle!.stores.auxiliary as unknown as AuxiliarySessionStorageAccess,
      /** 送信対象の Auxiliary に対応する実データベースの親を返す。 */
      getParentSession: async () => parent,
      /** 他のプロバイダー操作と競合させず、渡された送信操作をその場で実行する。 */
      runProviderRuntimeOperationExclusive: async (operation) =>
        await operation(),
      /** 既存 Auxiliary の送信のため、起動時のモデル選択が必要になれば失敗させる。 */
      resolveSessionLaunchSelection: async () => {
        throw new Error("not used");
      },
      /** 既存の会話で新規キャラクターの一覧が必要になれば失敗させる。 */
      listActiveCharacters: () => {
        throw new Error("not used");
      },
      /** 既存の会話でキャラクター情報を作り直そうとしたら失敗させる。 */
      createCharacterRuntimeSnapshot: () => {
        throw new Error("not used");
      },
    });
    let runs = 0;
    await service.runAuxiliaryTurnWithDraft({
      ...consumeInput,
      userMessage: "first draft",
      /** 一致する下書きからターンを一回起動したことを記録する。 */
      run: async () => {
        runs += 1;
      },
    });
    assert.equal(runs, 1);
    const consumed = (await bundle.stores.auxiliary.getAuxiliaryDraft(
      auxiliary.id,
    ))!;
    assert.equal(consumed.text, "");
    await assert.rejects(
      service.runAuxiliaryTurnWithDraft({
        ...consumeInput,
        userMessage: "stale draft",
        /** 消費済みの下書きで再実行されていないかを計数する。 */
        run: async () => {
          runs += 1;
        },
      }),
      /draft changed/,
    );
    assert.equal(runs, 1);

    const saved = await bundle.stores.auxiliary.saveAuxiliaryDraft({
      ...consumeInput,
      expectedDurableRevision: consumed.durableRevision,
      text: "changed draft",
      updatedAt: "2026-09-20T00:01:00.000Z",
    });
    assert.equal(saved.outcome, "saved");
    await assert.rejects(
      service.runAuxiliaryTurnWithDraft({
        ...consumeInput,
        expectedDurableRevision: consumed.durableRevision,
        userMessage: "changed draft",
        /** 更新前の下書きの版では実行されないことを呼び出し回数で検証する。 */
        run: async () => {
          runs += 1;
        },
      }),
      /draft changed/,
    );
    assert.equal(runs, 1);

    const changed = (await bundle.stores.auxiliary.getAuxiliaryDraft(
      auxiliary.id,
    ))!;
    await assert.rejects(
      service.runAuxiliaryTurnWithDraft({
        ...consumeInput,
        expectedDurableRevision: changed.durableRevision,
        userMessage: "changed draft",
        /** 新しい下書きでの実行後にエラーを発生させて復元経路を通す。 */
        run: async () => {
          runs += 1;
          throw new Error("turn failed");
        },
      }),
      /turn failed/,
    );
    const restored = (await bundle.stores.auxiliary.getAuxiliaryDraft(
      auxiliary.id,
    ))!;
    assert.equal(restored.text, "changed draft");
    assert.equal(restored.durableRevision, changed.durableRevision + 2);
    await service.runAuxiliaryTurnWithDraft({
      ...consumeInput,
      expectedDurableRevision: restored.durableRevision,
      userMessage: "changed draft",
      /** 復元後の下書きでの再実行を記録し、成功させる。 */
      run: async () => {
        runs += 1;
      },
    });
    assert.equal(runs, 3);
    assert.equal(
      (await bundle.stores.auxiliary.getAuxiliaryDraft(auxiliary.id))?.text,
      "",
    );
  } finally {
    if (bundle) await bundle.client.close();
    await rm(userDataPath, { recursive: true, force: true });
  }
});

/** 永続ストアを閉じた後は旧 Worker を使用できず、同じ DB の再オープンでは新しい Worker を使う。 */
test("V6 persistent store lifecycle uses the storage worker across close and reopen", async () => {
  const userDataPath = await mkdtemp(
    join(process.env.TEMP ?? process.cwd(), "withmate-storage-lifecycle-"),
  );
  const service = new PersistentStoreLifecycleService();
  let first: Awaited<ReturnType<typeof service.initialize>> | null = null;
  let dbPath: string | null = null;
  try {
    const bootstrap = await createOrVerifyV6FreshDatabase(userDataPath);
    dbPath = bootstrap.dbPath;
    first = await service.initialize(bootstrap.dbPath, userDataPath);
    assert.ok(first.storageWorker);
    assert.deepEqual(await first.sessionStorage.listSessions(), []);
    await service.close(first.storageWorker);
    await assert.rejects(
      async () => first!.sessionStorage.listSessions(),
      StorageWorkerGenerationError,
    );
    first = null;
    const second = await service.initialize(bootstrap.dbPath, userDataPath);
    try {
      assert.ok(second.storageWorker);
      assert.deepEqual(await second.sessionStorage.listSessions(), []);
    } finally {
      await service.close(second.storageWorker);
    }
  } finally {
    if (first && dbPath)
      await service.close(first.storageWorker).catch(() => undefined);
    await rm(userDataPath, { recursive: true, force: true });
  }
});
