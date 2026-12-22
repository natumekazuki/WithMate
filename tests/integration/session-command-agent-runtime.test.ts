import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { physicalFs } from "../../src-electron/files/physical-fs.js";
import { ProviderOrchestrationDeniedError } from "../../src-electron/settings/provider-orchestration.js";
import { ProviderSteerNotSentError } from "../../src-electron/providers/provider-runtime.js";
import { CrewMaintenanceCoordinator } from "../../src-electron/session/crew-maintenance-coordinator.js";
import { readHomeCommandRunItem } from "../../src-electron/session/home-command-detail-read.js";
import {
  deleteOrphanedSessionFolders,
  maintainSessionStorage,
} from "../../src-electron/session/session-storage-maintenance.js";
import { QueuedTurnPreStartCanceledError } from "../../src-electron/session/session-runtime-storage-contract.js";
import { SessionCommandService } from "../../src-electron/session/session-command-service.js";
import {
  QueuedInputPreDispatchError,
  SessionTurnQueueService,
} from "../../src-electron/session/session-turn-queue-service.js";
import { SessionScheduleService } from "../../src-electron/session/session-schedule-service.js";
import { SessionCommandStorage } from "../../src-electron/session/session-command-storage.js";
import { runWithRuntimeTurnAdmission } from "../../src-electron/platform/agent-runtime/runtime-turn-admission.js";
import { openAppDatabase } from "../../src-electron/storage/sqlite-connection.js";
import { SessionManagementApplication } from "../../src-electron/session/session-management-application.js";
import { createSessionManagementScopeReader } from "../../src-electron/session/session-management-runtime-service.js";
import { projectQueuedTurnContext } from "../../src-electron/session/session-turn-context-projection.js";
import { createV6StorageWorkerBundle } from "../../src-electron/storage/storage-worker-bundle.js";
import { StorageWorkerUnknownOutcomeError } from "../../src-electron/storage/storage-worker-client.js";
import {
  sessionCommandResultSchema,
  sessionCommandStatusSchema,
  sessionCommandSuccessSchemas,
  type SessionCommandResult,
} from "../../src-shared/session/session-command.js";
import {
  observeShellStatus,
  type spawnOwnedCommandProcess,
} from "../../src-electron/providers/owned-process.js";
import { SessionRuntimeService } from "../../src-electron/session/session-runtime-service.js";
import { createDefaultAppSettings } from "../../src-shared/settings/provider-settings-state.js";
import type { ModelCatalogSnapshot } from "../../src-shared/settings/model-catalog.js";
import { composeProviderInput } from "../../src-electron/providers/provider-prompt.js";
import { ensureV6Schema } from "../../src-electron/storage/database-schema-v6.js";
import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import { collectedInputQueueId } from "../../src-shared/session/session-turn-context.js";
import {
  buildNewSession,
  getSessionIncarnationId,
} from "../../src-shared/session/session-state.js";
import {
  captureSessionTurnQueueDisplay,
  type SessionTurnQueueReceipt,
} from "../../src-shared/session/session-turn-queue.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import { startSessionAgentRuntimeFixture } from "./session-agent-runtime-fixture.js";
import { sessionScheduleAgentSuccessSchemas } from "../../src-shared/session/session-schedule-agent-operations.js";

const windows = process.platform === "win32";

/** 実シェルの出力・stderr・終了コードを同時に確認できるコマンド。 */
function shellResult(code: number): string {
  return windows
    ? `echo stdout-tail& echo stderr-tail 1>&2& exit /b ${code}`
    : `printf stdout-tail; printf stderr-tail >&2; exit ${code}`;
}

/** 実際のプロセス出力を通し、起動したフォルダーと終了値を照合できるコマンド。 */
function printCwd(): string {
  return windows ? "cd" : "pwd";
}

/** 外部プロセスが非同期に行う処理を、観測可能な状態が揃うまで待つ。 */
async function until<T>(read: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 10000;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await delay(30);
  } while (Date.now() < deadline);
  throw new Error("The expected command state was not observed.");
}

/** 保存済み予約や受付を残したまま、隔離 DB 上で宛先個体だけを差し替える。 */
function replaceAuxiliaryIncarnation(
  directory: string,
  auxiliaryId: string,
): void {
  const db = openAppDatabase(join(directory, "withmate.sqlite"));
  try {
    db.prepare("UPDATE auxiliary_sessions SET created_at = ? WHERE id = ?").run(
      "2026-11-29T06:00:00.000Z",
      auxiliaryId,
    );
  } finally {
    db.close();
  }
}

/** 単調疑似時計と手動タイマーで定期確認の発火時刻を制御する。 */
function createVirtualClock(initialMs = 10_000) {
  let nowMs = initialMs;
  let nextId = 1;
  const timers = new Map<number, { dueAt: number; callback: () => void }>();
  return {
    /** 現在の疑似単調時刻（ms）を返す。 */
    nowMs: () => nowMs,
    /** 指定ミリ秒後の単発タイマーを登録し、解除関数を返す。 */
    setTimer: (callback: () => void, delayMs: number) => {
      const id = nextId++;
      timers.set(id, { dueAt: nowMs + Math.max(delayMs, 0), callback });
      return () => {
        timers.delete(id);
      };
    },
    /** 登録中のタイマー件数を返す。 */
    pendingCount: () => timers.size,
    /** タイマーを発火させずに単調時刻だけを進め、pause 中などの経過を再現する。 */
    jump: (ms: number) => {
      nowMs += ms;
    },
    /** タイマー自体が大きく遅延して指定時刻に 1 回だけ復帰した状況を再現する。 */
    fireDelayed: async (ms: number) => {
      nowMs += ms;
      const due = [...timers.entries()]
        .filter(([, entry]) => entry.dueAt <= nowMs)
        .sort((a, b) => a[1].dueAt - b[1].dueAt);
      for (const [id, entry] of due) {
        timers.delete(id);
        entry.callback();
      }
      await delay(25);
    },
    /** 指定ミリ秒だけ時刻を進め、期限に達したタイマーを順に発火させる。 */
    advance: async (ms: number) => {
      const targetMs = nowMs + ms;
      while (true) {
        let earliest:
          { id: number; dueAt: number; callback: () => void } | undefined;
        for (const [id, entry] of timers) {
          if (
            entry.dueAt <= targetMs &&
            (!earliest || entry.dueAt < earliest.dueAt)
          ) {
            earliest = { id, ...entry };
          }
        }
        if (!earliest) break;
        timers.delete(earliest.id);
        nowMs = earliest.dueAt;
        earliest.callback();
        await delay(25);
      }
      nowMs = targetMs;
    },
  };
}

/** MCP と配布 CLI が同じ実 Worker と Main 実行サービスを使う隔離環境。 */
async function setup(
  t: TestContext,
  options?: {
    commandClock?: ReturnType<typeof createVirtualClock>;
    onNotification?: (
      receipt: SessionTurnQueueReceipt,
      newlyAccepted: boolean,
    ) => void;
    spawnOwnedCommand?: typeof spawnOwnedCommandProcess;
    onDeliverCheckIn?: (
      executionId: string,
      sequence: number,
      forward: () => ReturnType<
        ReturnType<
          typeof createV6StorageWorkerBundle
        >["stores"]["command"]["deliverCheckIn"]
      >,
    ) => ReturnType<
      ReturnType<
        typeof createV6StorageWorkerBundle
      >["stores"]["command"]["deliverCheckIn"]
    >;
    onCancelPendingCheckIns?: (
      executionId: string,
      forward: () => ReturnType<
        ReturnType<
          typeof createV6StorageWorkerBundle
        >["stores"]["command"]["cancelPendingCheckIns"]
      >,
    ) => ReturnType<
      ReturnType<
        typeof createV6StorageWorkerBundle
      >["stores"]["command"]["cancelPendingCheckIns"]
    >;
  },
) {
  const directory = await mkdtemp(join(tmpdir(), "withmate-command-"));
  /** 同じ SQLite を新しい storage generation で開き直す。 */
  const open = () =>
    createV6StorageWorkerBundle({
      dbPath: join(directory, "withmate.sqlite"),
      userDataPath: directory,
    });
  let bundle = open();
  let scopeOwner = { storageWorker: bundle };
  let service: SessionCommandService | undefined;
  let schedules: SessionScheduleService | undefined;
  let clock = new Date("2030-01-01T00:00:01Z");
  let loseFire = false;
  let claimGate: Promise<void> | undefined;
  const launchGates = new Map<
    "stopRequested" | "releaseUnstarted",
    { executionId: string; hold: () => Promise<void> }
  >();
  let deliveryGate: { executionId: string; wait: Promise<void> } | undefined;
  let recipientFailure: Error | undefined;
  let lostDelivery:
    { executionId: string; committed: boolean; failRead: boolean } | undefined;
  let failWakeFor: string | undefined;
  let fixture:
    Awaited<ReturnType<typeof startSessionAgentRuntimeFixture>> | undefined;
  const notified: SessionTurnQueueReceipt[] = [];
  const coordinator = new CrewMaintenanceCoordinator();
  const runtimeErrors: unknown[] = [];
  let loseAcceptance = false;
  let loseCompletion = false;
  let loseStop = false;
  /** Worker と管理中のプロセスを閉じてからテスト専用の領域を片付ける。 */
  t.after(async () => {
    await fixture?.runtime.stop();
    await schedules?.close();
    await service?.close();
    await bundle.client.close();
    await rm(directory, { recursive: true, force: true });
  });
  await bundle.initialize();
  const main = await bundle.stores.session.upsertSession(
    buildNewSession({
      id: "main",
      taskTitle: "Main",
      workspacePath: directory,
      workspaceLabel: "Workspace",
      branch: "",
      characterId: "mate",
      character: "Mate",
      characterIconPath: "",
      characterThemeColors: { main: "#fff", sub: "#000" },
      approvalMode: "on-request",
    }),
  );
  const target = {
    kind: "main",
    sessionId: main.id,
    incarnationId: getSessionIncarnationId(main),
  } as const;
  const auxiliary = {
    ...main,
    characterId: undefined,
    characterRuntimeSnapshot: undefined,
    id: "aux",
    parentSessionId: main.id,
    title: "Auxiliary",
    runState: "idle" as const,
    composerDraft: "",
    createdAt: "2026-11-28T06:00:00.000Z",
    displayAfterMessageIndex: null,
  };
  await bundle.stores.auxiliary.upsertAuxiliarySession(auxiliary);
  const auxTarget = {
    kind: "auxiliary",
    sessionId: auxiliary.id,
    incarnationId: auxiliary.createdAt,
    mainSessionId: main.id,
    mainIncarnationId: target.incarnationId,
  } as const;
  const recipient = {
    provider: main.provider,
    workspacePath: directory,
    executionOptions: captureSessionExecutionOptions(main),
    targetSnapshot: captureSessionTurnQueueDisplay(main),
  };
  /** 実保存後に応答だけ失わせ、Worker 側の冪等性を公開経路から検査する。 */
  const start = async () => {
    const store = bundle.stores.command;
    service = new SessionCommandService({
      store: new Proxy(store, {
        /** 本番ストアが確定した後で、指定した一件の応答だけを失わせる。 */
        get: (store, method) => {
          if (method === "accept")
            return async (...args: Parameters<typeof store.accept>) => {
              const value = await store.accept(...args);
              if (loseAcceptance) {
                loseAcceptance = false;
                throw new StorageWorkerUnknownOutcomeError();
              }
              return value;
            };
          if (method === "claim")
            return async (...args: Parameters<typeof store.claim>) => {
              const value = await store.claim(...args);
              if (value && claimGate) await claimGate;
              return value;
            };
          if (method === "stopRequested")
            return async (executionId: string) => {
              const value = await store.stopRequested(executionId);
              const gate = launchGates.get(method);
              if (gate?.executionId === executionId) await gate.hold();
              return value;
            };
          if (method === "releaseUnstarted")
            return async (executionId: string) => {
              const gate = launchGates.get(method);
              if (gate?.executionId === executionId) await gate.hold();
              return store.releaseUnstarted(executionId);
            };
          if (method === "deliverNotification")
            return async (
              ...args: Parameters<typeof store.deliverNotification>
            ) => {
              if (deliveryGate?.executionId === args[0])
                await deliveryGate.wait;
              const fault =
                lostDelivery?.executionId === args[0]
                  ? lostDelivery
                  : undefined;
              if (fault?.committed && fault.failRead)
                throw new Error("The committed receipt could not be read.");
              const value = await store.deliverNotification(...args);
              if (fault && !fault.committed && value) {
                fault.committed = true;
                throw new StorageWorkerUnknownOutcomeError();
              }
              if (loseCompletion && value) {
                loseCompletion = false;
                throw new StorageWorkerUnknownOutcomeError();
              }
              return value;
            };
          if (method === "deliverCheckIn" && options?.onDeliverCheckIn)
            return (executionId: string, sequence: number) =>
              options.onDeliverCheckIn!(executionId, sequence, () =>
                store.deliverCheckIn(executionId, sequence),
              );
          if (
            method === "cancelPendingCheckIns" &&
            options?.onCancelPendingCheckIns
          )
            return (executionId: string) =>
              options.onCancelPendingCheckIns!(executionId, () =>
                store.cancelPendingCheckIns(executionId),
              );
          if (method === "control")
            return async (...args: Parameters<typeof store.control>) => {
              const value = await store.control(...args);
              if (loseStop && args[2] === "stop") {
                loseStop = false;
                throw new StorageWorkerUnknownOutcomeError();
              }
              return value;
            };
          return Reflect.get(store, method);
        },
      }),
      /** テストで固定した再開先の設定を返す。 */
      recipient: async () => {
        if (recipientFailure) throw recipientFailure;
        return recipient;
      },
      /** 保守と排他する本番の調停器で受付を囲う。 */
      protectAdmission: (_target, run) =>
        coordinator.use(async () => main.id, run),
      /** 保存済みの通常 Turn を外部 Provider へ送らず、テストから確認する。 */
      notify: (receipt, newlyAccepted) => {
        if (
          receipt.captured.origin?.command?.executionId === failWakeFor &&
          failWakeFor
        ) {
          failWakeFor = undefined;
          throw new Error("Main could not wake the Turn queue.");
        }
        notified.push(receipt);
        options?.onNotification?.(receipt, newlyAccepted);
      },
      /** 結果不明を解消できなかった場合には、テスト側にエラーを残す。 */
      report: (error) => runtimeErrors.push(error),
      ...(options?.commandClock
        ? {
            nowMs: options.commandClock.nowMs,
            setTimer: options.commandClock.setTimer,
          }
        : {}),
      ...(options?.spawnOwnedCommand
        ? { spawnOwnedCommand: options.spawnOwnedCommand }
        : {}),
    });
    await service.start();
  };
  /** 対象外の操作に流れていないことを確認する。 */
  const unused = () => {
    throw new Error("Unexpected operation");
  };
  /** 現在の Worker ストアに結び付けた予約サービスを組み立てる。 */
  const createSchedules = () =>
    new SessionScheduleService({
      store: bundle.stores.schedule,
      /** 実タイマーの代わりに指定時刻で評価する。 */
      now: () => clock,
      /** 予約時刻はテストで進めるため、タイマーを止めておく。 */
      setTimer: () => () => undefined,
      prepare: unused,
      accept: unused,
      /** 本番と同じ受付保護で発火し、一度だけコミット応答を失わせる。 */
      fireCommand: (run, executionId, now) =>
        service!.admit(run.target, async (recipient) => {
          const fired = await bundle.stores.schedule.fire(
            run,
            { executionId, recipient },
            now,
          );
          if (loseFire) {
            loseFire = false;
            throw new StorageWorkerUnknownOutcomeError();
          }
          return fired;
        }),
    });
  schedules = createSchedules();
  const app = new SessionManagementApplication({
    readSessionScope: createSessionManagementScopeReader(() => scopeOwner),
    /** 接続中の Agent の操作を Main の実行サービスに渡す。 */
    command: (actor, operation, request) =>
      service!.execute(actor, operation, request),
    /** 同じ公開 Session runtime から予約も操作する。 */
    schedule: (actor, operation, request) =>
      schedules!.execute(actor, operation, request),
    /** 同じ Worker から通常 Turn とコマンドの来歴を読み取る。 */
    readExecution: async (_target, operation, request) =>
      bundle.stores.execution.execute({
        target: request.target,
        operation,
        request,
      }),
    operatingPolicy: unused,
    currentTurn: unused,
    crewFolder: unused,
    directories: unused,
    updateMetadata: unused,
    enqueue: unused,
    getReceipt: unused,
    cancelReceipt: unused,
    stopTurn: unused,
    steer: unused,
    coordinate: unused,
    createChild: unused,
    catalog: unused,
    getInstructions: unused,
    setInstructions: unused,
  });
  const { bind, turns } = (fixture = await startSessionAgentRuntimeFixture(
    directory,
    app,
  ));
  /** 実在する WithMate Turn に紐づく認証を作り、MCP と CLI をそれぞれ呼べるようにする。 */
  const begin = async (owner: SessionTarget) => {
    const row = await bundle.stores.turn.createSessionTurn({
      sessionId: owner.sessionId,
      createdAt: new Date().toISOString(),
      phase: "running",
      provider: main.provider,
      model: main.model,
      reasoningEffort: main.reasoningEffort,
      approvalMode: main.approvalMode,
      threadId: "",
      errorMessage: "",
    });
    const turnId = String(row.id);
    const bound = await bind(owner, turnId);
    /** テストの終了時に、この Turn の MCP 接続を切断する。 */
    t.after(() => bound.client.close());
    return {
      target: owner,
      turnId,
      turn: bound.turn,
      client: bound.client,
      /** MCP は失敗時にも構造化した共通 envelope を返す。 */
      mcp: async (operation: string, args: Record<string, unknown>) => {
        const value = await bound.client.callTool({
          name: `session.${operation}`,
          arguments: args,
        });
        assert.ok(value.structuredContent, JSON.stringify(value.content));
        return value.structuredContent as Record<string, unknown>;
      },
      /** 別プロセスで配布 CLI を実行し、終了状態と出力を両方検証する。 */
      cli: async (
        operation: string,
        args: Record<string, unknown>,
        exit = 0,
      ) => {
        const { exit: actual, stdout } = await bound.cli([
          operation.replaceAll("_", "-"),
          "--json",
          JSON.stringify(args),
        ]);
        assert.equal(actual, exit, stdout);
        return JSON.parse(stdout);
      },
      /** 状態照会を MCP 経由で繰り返し、公開の状態遷移を観測する。 */
      get: async (executionId: string) => {
        const { structuredContent } = await bound.client.callTool({
          name: "session.command_get",
          arguments: { executionId },
        });
        assert.equal(
          (structuredContent as Record<string, unknown>)?.ok,
          true,
          JSON.stringify(structuredContent),
        );
        return sessionCommandResultSchema.parse(
          sessionCommandSuccessSchemas.command_get.parse(structuredContent)
            .result,
        );
      },
    };
  };
  return {
    directory,
    target,
    auxTarget,
    recipient,
    coordinator,
    begin,
    turns,
    notified,
    runtimeErrors,
    start,
    /** 別 Main と、同じ Main に属する二つ目の Aux を必要なテストだけで作る。 */
    additionalTargets: async () => {
      const otherMain = await bundle.stores.session.upsertSession({
        ...main,
        id: "other-main",
      });
      const otherAux = await bundle.stores.auxiliary.upsertAuxiliarySession({
        ...auxiliary,
        id: "other-aux",
      });
      return {
        otherMain: {
          kind: "main",
          sessionId: otherMain.id,
          incarnationId: getSessionIncarnationId(otherMain),
        } as const,
        otherAux: {
          ...auxTarget,
          sessionId: otherAux.id,
          incarnationId: otherAux.createdAt,
        },
      };
    },
    /** 指定した UTC まで共通の発火評価を進める。 */
    evalSchedules: async (iso: string, recover = false) => {
      clock = new Date(iso);
      await schedules!.wake({ recover });
    },
    /** 同じ試行の再照合が必要な発火を作る。 */
    loseFireResponse: () => {
      loseFire = true;
    },
    /** Main が取得応答を受ける前に保守を割り込ませる。 */
    delayClaim: (gate: Promise<void>) => {
      claimGate = gate;
    },
    /** 起動可否の読み取り応答、または未起動の取得を戻す書き込みを遅らせる。 */
    holdLaunchStep: (
      method: "stopRequested" | "releaseUnstarted",
      executionId: string,
    ) => {
      const entered = Promise.withResolvers<void>();
      const ready = Promise.withResolvers<void>();
      launchGates.set(method, {
        executionId,
        /** 実ストアの処理を続ける時点をテストから決める。 */
        hold: () => {
          entered.resolve();
          return ready.promise;
        },
      });
      return { entered: entered.promise, release: ready.resolve };
    },
    /** 実行結果を確定してから通常 Turn の受付だけを遅らせる。 */
    delayDelivery: (executionId: string, wait: Promise<void>) => {
      deliveryGate = { executionId, wait };
    },
    /** 受付がコミットされた後の応答と、その直後の照合を失わせる。 */
    loseDeliveryAndRecheck: (executionId: string) => {
      lostDelivery = { executionId, committed: false, failRead: true };
    },
    /** 保存済み受付の読み直しを復旧させ、次の Main の配送通知だけを失敗させる。 */
    recoverDeliveryRead: (executionId: string) => {
      lostDelivery!.failRead = false;
      failWakeFor = executionId;
    },
    /** 発火前に宛先を組み立てられない一時障害を注入する。 */
    failRecipient: (error?: Error) => {
      recipientFailure = error;
    },
    /** 起動済みのコマンドサービスを返す。 */
    commandService: () => service!,
    /** 実サービスの保守入りと復帰を制御する。 */
    pause: () => service!.pause(),
    /** 実サービスの待機処理を戻す。 */
    resume: () => service!.resume(),
    /** 保守が取得応答の処理を待ち終えた境界を観測する。 */
    settleAdmissions: () => service!.settleAdmissions(),
    /** Worker を閉じずに Main の終了処理だけを開始する。 */
    close: () => service!.close(),
    /** 再起動後は、切り替え先の Worker ストアを返す。 */
    store: () => bundle.stores,
    /** コミット済みの値を返さない故障を一度だけ注入する。 */
    loseResponses: () => {
      loseAcceptance = true;
      loseCompletion = true;
    },
    /** 確定した停止要求は応答だけ失っても適用する。 */
    loseStopResponse: () => {
      loseStop = true;
    },
    /** 実際に Worker を閉じ、同じ DB を新しい世代で起動する。 */
    reopen: async () => {
      await schedules?.close();
      await service?.close();
      await bundle.client.close();
      bundle = open();
      scopeOwner = { storageWorker: bundle };
      await bundle.initialize();
      schedules = createSchedules();
    },
  };
}

/** 実際の通知受付を開始前に拒否し、実行結果だけでは未確認にならないことも確かめる。 */
async function rejectCompletion(
  task: Awaited<ReturnType<typeof setup>>,
  executionId: string,
  target: SessionTarget = task.target,
): Promise<void> {
  const { command, queue } = task.store();
  const receipt = await until(
    async () => (await queue.claimNext(target)) ?? undefined,
  );
  assert.equal(receipt.captured.origin?.command?.executionId, executionId);
  const actor = { target, turnId: null };
  assert.equal(
    (await command.get(actor, executionId)).unconfirmedError,
    undefined,
  );
  await queue.settle(target, receipt.id, "failed", "Turn rejected");
  assert.equal((await command.get(actor, executionId)).unconfirmedError, true);
}

/** 定期回・手動再実行・他の実行を、公開入口と実シェルを通して区別する。 */
test(
  "a scheduled command shares its error with Command Runs without acknowledging a different execution",
  { timeout: 30_000 },
  async (t) => {
    const task = await setup(t);
    await task.start();
    const main = await task.begin(task.target);
    const aux = await task.begin(task.auxTarget);
    const id = randomUUID();
    const originalInput = {
      command: `node -e "const fs = require('node:fs'); console.error('stderr-tail'); if (!fs.existsSync('hold-retry')) process.exit(23); setInterval(() => { if (fs.existsSync('release-retry')) process.exit(23) }, 25);"`,
      cwd: task.directory,
      resume: "failure",
      checkInMinutes: 5,
    };
    await main.cli("schedule_create", {
      id,
      trigger: { kind: "cron", expression: "* * * * *" },
      input: originalInput,
    });
    await task.evalSchedules("2030-01-01T00:01:00Z");
    /** 実行 ID の履歴リンクは予約の公開読取から確認する。 */
    const history = async () =>
      sessionScheduleAgentSuccessSchemas.schedule_list_runs.parse(
        await main.mcp("schedule_list_runs", { id }),
      ).result.items;
    const original = (await history())[0]!.executionId!;
    await rejectCompletion(task, original);
    const first = await main.get(original);
    assert.equal((await history())[0]!.unconfirmedError, true);
    assert.match(await readFile(first.stderrPath, "utf8"), /stderr-tail/);
    assert.deepEqual(
      await main.mcp("command_list", {}),
      await main.cli("command_list", { view: "unconfirmed" }),
    );

    const independent = randomUUID();
    await main.mcp("command_run", { requestId: independent, ...originalInput });
    await rejectCompletion(task, independent);
    const successful = randomUUID();
    await main.cli("command_run", {
      ...originalInput,
      command: shellResult(0),
      resume: "failure",
      requestId: successful,
    });
    await until(
      async () =>
        (await main.get(successful)).state === "completed" || undefined,
    );
    const requestId = randomUUID();
    const retry = { executionId: original, requestId };
    const denied = await aux.cli("command_retry", retry, 1);
    assert.equal(denied.code, "SESSION_COMMAND_NOT_FOUND");
    assert.deepEqual(
      await aux.mcp("command_acknowledge", { executionId: original }),
      denied,
    );
    assert.deepEqual(
      await aux.mcp("command_delete", { executionId: original }),
      denied,
    );

    const held = task.holdLaunchStep("stopRequested", requestId);
    await writeFile(join(task.directory, "hold-retry"), "");
    const accepted = await main.cli("command_retry", retry);
    await held.entered;
    try {
      assert.deepEqual(await main.mcp("command_retry", retry), accepted);
      assert.equal((await main.get(requestId)).state, "running"); // claim, not spawn
      assert.equal((await main.get(original)).unconfirmedError, true);
      assert.equal((await history())[0]!.unconfirmedError, true);
      const waiting = randomUUID();
      await main.mcp("command_run", { ...originalInput, requestId: waiting });
      assert.equal((await main.get(waiting)).state, "waiting");
      const listed = sessionCommandSuccessSchemas.command_list.parse(
        await main.mcp("command_list", {}),
      ).result;
      assert.deepEqual(
        listed.items.map(({ executionId }) => executionId).sort(),
        [original, independent].sort(),
      );
      const auxListed = sessionCommandSuccessSchemas.command_list.parse(
        await aux.cli("command_list", {}),
      ).result;
      assert.deepEqual(auxListed.items, []);
      const invalid = { search: "tail" };
      const unsupported = await main.cli("command_list", invalid, 2);
      assert.equal(unsupported.code, "SESSION_INVALID_REQUEST");
      assert.deepEqual(await main.mcp("command_list", invalid), unsupported);
      const all = { view: "all" };
      const discovery = await main.cli("command_list", all);
      assert.deepEqual(await main.mcp("command_list", all), discovery);
      assert.deepEqual(
        sessionCommandSuccessSchemas.command_list
          .parse(discovery)
          .result.items.map(({ executionId, state, waitingPosition }) => [
            executionId,
            state,
            waitingPosition,
          ]),
        [
          [requestId, "running", undefined],
          [waiting, "waiting", 1],
          [successful, "completed", undefined],
          [independent, "completed", undefined],
          [original, "completed", undefined],
        ],
      );
      const running = { view: "all", state: "running", search: "STDERR-TAIL" };
      const filtered = await main.mcp("command_list", running);
      assert.deepEqual(await main.cli("command_list", running), filtered);
      assert.deepEqual(
        sessionCommandSuccessSchemas.command_list
          .parse(filtered)
          .result.items.map(({ executionId }) => executionId),
        [requestId],
      );
      await main.cli("command_cancel", { executionId: waiting });
    } finally {
      held.release();
    }
    await until(
      async () => !(await main.get(original)).unconfirmedError || undefined,
    );
    assert.equal((await main.get(requestId)).state, "running");
    await writeFile(join(task.directory, "release-retry"), "");
    await rejectCompletion(task, requestId);
    const failedAgain = await main.get(requestId);
    assert.equal(failedAgain.retryOf, original);
    assert.equal(failedAgain.exitCode, first.exitCode);
    assert.notEqual(failedAgain.stderrPath, first.stderrPath);
    assert.equal((await main.get(original)).unconfirmedError, undefined);
    assert.equal((await history())[0]!.unconfirmedError, undefined);
    assert.equal((await main.get(independent)).unconfirmedError, true);
    assert.match(await readFile(first.stderrPath, "utf8"), /stderr-tail/);

    await main.mcp("command_acknowledge", { executionId: original });
    assert.equal((await main.get(requestId)).unconfirmedError, true);
    await main.cli("command_delete", { executionId: requestId });
    /** 絞り込み結果はコマンド管理の公開読取で観測する。 */
    const getPage = async (args: Record<string, unknown>) =>
      sessionCommandSuccessSchemas.command_list
        .parse(await main.mcp("command_list", args))
        .result.items.map(({ executionId }) => executionId);
    assert.deepEqual(await getPage({}), [independent]);
    assert.deepEqual(await getPage({ view: "deleted" }), [requestId]);
    assert.ok((await getPage({ view: "all" })).includes(successful));
    assert.ok(!(await getPage({ view: "all" })).includes(requestId));
    assert.equal((await main.get(requestId)).exitCode, 23);
    assert.match(await readFile(failedAgain.stderrPath, "utf8"), /stderr-tail/);

    const pause = sessionScheduleAgentSuccessSchemas.schedule_pause.parse(
      await main.mcp("schedule_pause", { id }),
    ).result;
    const once = { id, requestId: randomUUID() };
    const manual = sessionScheduleAgentSuccessSchemas.schedule_retry.parse(
      await main.cli("schedule_retry", once),
    ).result;
    const manualId = manual.executionId!;
    assert.notEqual(manualId, original);
    await rejectCompletion(task, manualId);
    assert.equal(
      sessionScheduleAgentSuccessSchemas.schedule_retry.parse(
        await main.mcp("schedule_retry", once),
      ).result.executionId,
      manualId,
    );
    const snapshot = sessionScheduleAgentSuccessSchemas.schedule_get.parse(
      await main.mcp("schedule_get", { id }),
    ).result;
    assert.equal(snapshot.state, pause.state);
    assert.equal(snapshot.nextAt, pause.nextAt);
    await main.cli("schedule_resume", { id });
    await task.evalSchedules("2030-01-01T00:02:00Z");
    const regularId = (await history()).find(
      (run) => run.occurrenceAt === "2030-01-01T00:02:00.000Z",
    )!.executionId!;
    await rejectCompletion(task, regularId);
    assert.equal((await main.get(manualId)).unconfirmedError, true);
    await main.mcp("schedule_acknowledge", {
      id,
      occurrenceAt: manual.occurrenceAt,
      attempt: manual.attempt,
    });
    assert.equal((await main.get(manualId)).unconfirmedError, undefined);
    assert.equal((await main.get(independent)).unconfirmedError, true);
    assert.equal((await main.get(regularId)).unconfirmedError, true);
    await task.reopen();
    await task.start();
    assert.deepEqual(await getPage({}), []);
    const latest = (await history())[0]!;
    assert.equal(latest.status, "failed");
    assert.equal(latest.unconfirmedError, undefined);
    assert.equal(latest.commandResult?.exitCode, 23);
    assert.equal(latest.commandResult?.unconfirmedError, undefined);
    const retried = await main.cli("command_retry", {
      executionId: regularId,
      requestId: randomUUID(),
    });
    assert.equal(retried.ok, true);
  },
);

/** 予約の一回実行を受け付けた後で、古い発火回が失敗してもそのエラーは別に残す。 */
test(
  "a scheduled command that fails after a manual retry was accepted stays unconfirmed",
  { timeout: 30000 },
  async (t) => {
    const task = await setup(t);
    await task.start();
    const owner = await task.begin(task.target);
    const scheduleId = randomUUID();
    await owner.cli("schedule_create", {
      id: scheduleId,
      trigger: { kind: "cron", expression: "* * * * *" },
      input: {
        command: `node -e "const fs = require('node:fs'); console.log('started'); setInterval(() => { if (fs.existsSync('finish-schedule-command')) process.exit(43) }, 25);"`,
        cwd: task.directory,
        resume: "failure",
        checkInMinutes: 5,
      },
    });
    await task.evalSchedules("2030-01-01T00:01:00Z");
    const first = sessionScheduleAgentSuccessSchemas.schedule_list_runs.parse(
      await owner.mcp("schedule_list_runs", { id: scheduleId }),
    ).result.items[0]!.executionId!;
    await until(
      async () =>
        (await readFile((await owner.get(first)).stdoutPath, "utf8")).includes(
          "started",
        ) || undefined,
    );
    const paused = sessionScheduleAgentSuccessSchemas.schedule_pause.parse(
      await owner.mcp("schedule_pause", { id: scheduleId }),
    ).result;
    const manual = sessionScheduleAgentSuccessSchemas.schedule_retry.parse(
      await owner.cli("schedule_retry", {
        id: scheduleId,
        requestId: randomUUID(),
      }),
    ).result;
    assert.equal((await owner.get(manual.executionId!)).state, "waiting");
    await writeFile(join(task.directory, "finish-schedule-command"), "");
    await rejectCompletion(task, first);
    await rejectCompletion(task, manual.executionId!);
    const remaining = sessionCommandSuccessSchemas.command_list.parse(
      await owner.cli("command_list", {}),
    ).result.items;
    assert.deepEqual(
      remaining.map(({ executionId }) => executionId).sort(),
      [first, manual.executionId].sort(),
    );
    const after = sessionScheduleAgentSuccessSchemas.schedule_get.parse(
      await owner.mcp("schedule_get", { id: scheduleId }),
    ).result;
    assert.equal(after.state, paused.state);
    assert.equal(after.nextAt, paused.nextAt);
  },
);

/** 両公開入口・実シェル・通常ターンの永続受付を通し、条件と冪等性を検証する。 */
test(
  "owned shell resumes only on matching real exit codes via MCP and bundled CLI",
  { timeout: 30000 },
  async (t) => {
    const task = await setup(t);
    await task.start();
    const main = await task.begin(task.target);
    const aux = await task.begin(task.auxTarget);
    /** 実行中の Turn に対応する受付表示を、その個体からだけ読む。 */
    const readAnchors = (target: SessionTarget, liveTurnId: string) =>
      task
        .store()
        .command.readAcceptanceAnchors({ target, messageSeqs: [], liveTurnId });
    assert.deepEqual(await readAnchors(task.target, main.turnId), []);
    const cliSchema = (await main.cli("schema", {})).operations;
    const tools = (await main.client.listTools()).tools;
    for (const operation of [
      "command_run",
      "command_get",
      "command_cancel",
      "command_stop",
      "command_list",
    ]) {
      const tool = tools.find(({ name }) => name === `session.${operation}`);
      assert.deepEqual(tool?.inputSchema, cliSchema[operation].input);
    }
    assert.equal(cliSchema.command_run.input.properties.resume.default, "both");
    const resultPathById = new Map<string, string>();
    const expected = new Map<
      string,
      { target: SessionTarget; turnId: string; code: number }
    >();
    const acceptedIds = { main: [] as string[], auxiliary: [] as string[] };
    task.loseResponses();
    for (const code of [0, 71]) {
      for (const resume of ["success", "failure", "both", undefined] as const) {
        const actor = resume === "failure" || resume === undefined ? aux : main;
        const requestId = randomUUID();
        const input = {
          requestId,
          command: shellResult(code),
          cwd: task.directory,
          checkInMinutes: 15,
          ...(resume && { resume }),
        };
        const first =
          (resume === undefined && code === 71) ||
          (resume === "failure" && code === 0)
            ? await actor.cli("command_run", input)
            : await actor.mcp("command_run", input);
        let accepted: { executionId: string; resultPath: string };
        if (code === 0 && resume === "success") {
          assert.equal(first.ok, false);
          assert.equal(first.effect, "unknown", JSON.stringify(first));
          accepted = sessionCommandSuccessSchemas.command_run.parse(
            await actor.cli("command_run", input),
          ).result;
          const rejection = await actor.mcp("command_run", {
            ...input,
            command: shellResult(4),
          });
          assert.equal(rejection.code, "SESSION_COMMAND_REJECTED");
          assert.equal(rejection.effect, "none");
        } else {
          accepted =
            sessionCommandSuccessSchemas.command_run.parse(first).result;
        }
        assert.equal(
          dirname(dirname(dirname(accepted.resultPath))),
          join(task.directory, "session-files", task.target.sessionId),
        );
        assert.equal(accepted.executionId, requestId);
        const ids = acceptedIds[actor.target.kind];
        ids.push(requestId);
        assert.deepEqual(
          await readAnchors(actor.target, actor.turnId),
          ids.map((executionId) => ({
            executionId,
            turnId: actor.turnId,
            userMessageSeq: null,
            assistantMessageSeq: null,
            commandLabel: windows ? "echo …" : "printf …",
          })),
        );
        assert.deepEqual(
          await readAnchors(
            actor === main ? aux.target : main.target,
            actor.turnId,
          ),
          [],
        );
        assert.equal(
          JSON.parse(await readFile(accepted.resultPath, "utf8")).executionId,
          requestId,
        );
        resultPathById.set(requestId, accepted.resultPath);
        const result = await until(async () => {
          const value = await actor.get(requestId);
          return value.finishedAt ? value : undefined;
        });
        assert.equal(result.state, "completed", JSON.stringify(result));
        assert.equal(result.exitCode, code);
        assert.equal(result.unconfirmedError, undefined);
        assert.equal(result.resume, resume ?? "both");
        assert.equal(
          (await readFile(result.stdoutPath, "utf8")).trim(),
          "stdout-tail",
        );
        assert.equal(
          (await readFile(result.stderrPath, "utf8")).trim(),
          "stderr-tail",
        );
        if (
          !resume ||
          resume === "both" ||
          (resume === "success") === (code === 0)
        )
          expected.set(requestId, {
            target: actor.target,
            turnId: actor.turnId,
            code,
          });
        const other = actor === main ? aux : main;
        const denied = await other.cli(
          "command_get",
          { executionId: requestId },
          1,
        );
        assert.equal(denied.code, "SESSION_COMMAND_NOT_FOUND");
      }
    }
    assert.deepEqual(task.runtimeErrors, []);
    await until(
      async () => task.notified.length === expected.size || undefined,
    );
    for (const receipt of task.notified) {
      const command = receipt.captured.origin?.command;
      assert.ok(command);
      const entry = expected.get(command.executionId);
      assert.ok(entry);
      expected.delete(command.executionId);
      assert.equal(receipt.sessionId, entry.target.sessionId);
      assert.equal(command.exitCode, entry.code);
      assert.deepEqual(command.source, {
        target: entry.target,
        turnId: entry.turnId,
      });
      assert.equal(command.resultPath, resultPathById.get(command.executionId));
      assert.match(receipt.captured.request.userMessage, /### Command Result/);
      assert.doesNotMatch(
        receipt.captured.request.userMessage,
        /stdout-tail|stderr-tail/,
      );
      assert.equal(projectQueuedTurnContext(receipt).availability, "ready");
      const reader = entry.target.kind === "main" ? main : aux;
      const execution = await reader.mcp("get_execution", {
        target: entry.target,
        receiptId: receipt.id,
      });
      assert.deepEqual(
        (execution.origin as { command?: unknown })?.command,
        command,
      );
    }
    assert.equal(expected.size, 0);
  },
);

/** 別の実行元は先頭の待機を追い越せるが、同じ実行元は即時・予約をまたいでも順番を守る。 */
test(
  "command FIFO, exact-owner controls and shutdown stay independent across origins",
  { timeout: 30000 },
  async (t) => {
    const task = await setup(t);
    const { otherMain, otherAux } = await task.additionalTargets();
    const a = await task.begin(task.target);
    const b = await task.begin(otherMain);
    const aux = await task.begin(task.auxTarget);
    const sibling = await task.begin(otherAux);
    const script = join(task.directory, "hold.cjs");
    await writeFile(
      script,
      'const fs = require("node:fs"); console.log("held"); const timer = setInterval(() => { if (fs.existsSync(process.argv[2])) clearInterval(timer); }, 20);',
    );
    /** テストが開放するまで、コマンドを実際のシェルで動かしておく。 */
    const hold = (gate: string) =>
      `${windows ? "" : "exec "}"${process.execPath}" "${script}" ${gate}`;
    /** 実行元を切り替えて同じ即時受付を通す。 */
    const run = async (actor: typeof a, command: string) =>
      sessionCommandSuccessSchemas.command_run.parse(
        await actor.mcp("command_run", {
          requestId: randomUUID(),
          command,
          cwd: task.directory,
          checkInMinutes: 15,
        }),
      ).result.executionId;
    /** DB 上の取得だけでなく、実プロセスからの出力で起動を確認する。 */
    const waitHeld = (actor: typeof a, id: string) =>
      until(async () => {
        const result = await actor.get(id);
        return (await readFile(result.stdoutPath, "utf8")).includes("held")
          ? result
          : undefined;
      });
    await task.start();
    const first = await run(a, hold("release-a"));
    const firstResult = await waitHeld(a, first);
    const schedule = randomUUID();
    sessionScheduleAgentSuccessSchemas.schedule_create.parse(
      await a.cli("schedule_create", {
        id: schedule,
        trigger: { kind: "once", at: "2030-01-01T00:01:00Z" },
        input: {
          command: hold("hold-scheduled"),
          cwd: task.directory,
          checkInMinutes: 15,
        },
      }),
    );
    await task.evalSchedules("2030-01-01T00:01:00Z");
    const [scheduled] =
      sessionScheduleAgentSuccessSchemas.schedule_list_runs.parse(
        await a.cli("schedule_list_runs", { id: schedule }),
      ).result.items;
    assert.ok(scheduled?.executionId);
    const canceled = await run(a, shellResult(42));

    const independent = await run(b, shellResult(7));
    const receipt = await until(async () =>
      task.notified.find(
        (entry) => entry.captured.origin?.command?.executionId === independent,
      ),
    );
    assert.equal((await b.get(independent)).exitCode, 7);
    assert.equal(receipt.sessionId, otherMain.sessionId);
    assert.deepEqual(receipt.captured.origin?.command?.source, {
      target: otherMain,
      turnId: b.turnId,
    });
    const auxId = await run(aux, hold("hold-aux"));
    await waitHeld(aux, auxId);
    const siblingId = await run(sibling, hold("hold-sibling"));
    await waitHeld(sibling, siblingId);
    const auxNext = await run(aux, shellResult(5));
    assert.deepEqual(
      (await task.store().command.list()).items
        .filter(({ waitingPosition }) => waitingPosition !== null)
        .map(({ result, waitingPosition }) => [
          result.executionId,
          waitingPosition,
        ]),
      [
        [scheduled.executionId, 1],
        [canceled, 2],
        [auxNext, 1],
      ],
    );
    assert.equal((await a.get(first)).state, "running");
    assert.equal((await a.get(scheduled.executionId)).startedAt, null);
    const rejectedStop = await a.cli("command_stop", { executionId: auxId }, 1);
    assert.equal(rejectedStop.code, "SESSION_COMMAND_NOT_FOUND");
    const rejectedCancel = await aux.mcp("command_cancel", {
      executionId: canceled,
    });
    assert.equal(rejectedCancel.code, "SESSION_COMMAND_NOT_FOUND");
    assert.equal(
      (await a.mcp("command_cancel", { executionId: canceled })).ok,
      true,
    );
    assert.equal(
      (await aux.cli("command_stop", { executionId: auxId })).ok,
      true,
    );
    await until(
      async () => (await aux.get(auxNext)).exitCode === 5 || undefined,
    );
    assert.equal((await aux.get(auxId)).state, "stopped");
    assert.equal((await a.get(first)).state, "running");
    assert.equal((await sibling.get(siblingId)).state, "running");
    assert.equal((await a.get(canceled)).state, "canceled");

    await writeFile(join(task.directory, "release-a"), "");
    await waitHeld(a, scheduled.executionId);
    assert.equal(
      JSON.parse(await readFile(firstResult.resultPath, "utf8")).state,
      "completed",
    );
    const waiting = await run(a, shellResult(23));
    const claim = Promise.withResolvers<void>();
    task.delayClaim(claim.promise);
    try {
      const unstarted = await run(b, shellResult(24));
      await until(
        async () => (await b.get(unstarted)).state === "running" || undefined,
      );
      const close = task.close();
      claim.resolve();
      await close;
      await task.reopen();
      /** キューを再開する前に、前世代で確定した状態を読む。 */
      const stored = (owner: SessionTarget, id: string) =>
        task.store().command.get({ target: owner, turnId: null }, id);
      assert.equal(
        (await stored(a.target, scheduled.executionId)).state,
        "interrupted",
      );
      assert.equal(
        (await stored(sibling.target, siblingId)).state,
        "interrupted",
      );
      assert.equal((await stored(a.target, waiting)).state, "waiting");
      const released = await stored(b.target, unstarted);
      assert.equal(released.state, "waiting");
      assert.equal(released.startedAt, null);
      assert.equal(await readFile(released.stdoutPath, "utf8"), "");
      await task.start();
      await until(
        async () => (await a.get(waiting)).exitCode === 23 || undefined,
      );
      await until(
        async () => (await b.get(unstarted)).exitCode === 24 || undefined,
      );
      assert.equal((await b.get(independent)).exitCode, 7);
      assert.deepEqual(task.runtimeErrors, []);
    } finally {
      claim.resolve();
    }
  },
);

/** 実コマンド結果が正規の受領から届き、送達が不明でも通常 Turn を重ねない。 */
test(
  "command notifications steer once or retain the original queue entry",
  { timeout: 30000 },
  async (t) => {
    let queue: SessionTurnQueueService | undefined;
    const cancelId = randomUUID();
    const collectId = randomUUID();
    let useReceipt: ((receipt: SessionTurnQueueReceipt) => void) | undefined;
    const task = await setup(t, {
      /** 完了通知の到着を通常キューへ中継する。 */
      onNotification: (receipt, newlyAccepted) => {
        useReceipt?.(receipt);
        queue?.acceptCommittedReceipt(receipt, newlyAccepted);
      },
    });
    const stores = task.store();
    const main = await task.begin(task.target);
    const aux = await task.begin(task.auxTarget);
    const auxWrite = {
      auxiliarySessionId: task.auxTarget.sessionId,
      parentSessionId: task.auxTarget.mainSessionId,
      createdAt: task.auxTarget.incarnationId,
    };
    const initial = {
      expectedMessageCount: 0,
      updatedAt: "start",
      userMessage: { role: "user" as const, text: "start" },
    };
    assert.ok(
      await stores.session.appendRunningTurnStart({
        ...task.target,
        ...initial,
      }),
    );
    assert.ok(
      await stores.auxiliary.appendAuxiliaryRunningTurnStart({
        ...auxWrite,
        ...initial,
      }),
    );
    const live = new Map([
      [main.target.sessionId, main.turnId],
      [aux.target.sessionId, aux.turnId],
    ]);
    const sent: string[] = [];
    const dispatched: string[] = [];
    const notSentId = randomUUID();
    const unknownId = randomUUID();
    const rejectedId = randomUUID();
    const differentTurnId = randomUUID();
    const homeChanges: string[] = [];
    const queueChanges = new Set<string>();
    queue = new SessionTurnQueueService({
      store: new Proxy(stores.queue, {
        /** 開始前の拒否を保存した直後に応答を失わせ、正本の再取得で確定させる。 */
        get: (store, method) => {
          if (method !== "settle") return Reflect.get(store, method);
          return async (...args: Parameters<typeof store.settle>) => {
            const saved = await store.settle(...args);
            if (
              saved.accepted?.origin?.command?.executionId === differentTurnId
            )
              throw new StorageWorkerUnknownOutcomeError();
            return saved;
          };
        },
      }),
      /** 通常のキュー変更と Home の未確認の更新対象を区別する。 */
      onChanged: (_owner, origin, failedId) => {
        if (origin?.command) queueChanges.add(origin.command.executionId);
        if (failedId) homeChanges.push(failedId);
      },
      /** Provider のライブ Turn が開いている間は通常配送を始めない。 */
      isRunInFlight: (id) => live.has(id),
      /** 保存 Turn とは別に、Provider 側で入力可能な Turn を指定する。 */
      getCommandInputTurnId: async (_receipt, source) =>
        live.get(source.target.sessionId) === source.turnId
          ? `native-${source.turnId}`
          : null,
      /** 通常配送へ進んだ受付を記録し、実 Provider に接続しない。 */
      dispatch: async (receipt, onStarted) => {
        dispatched.push(receipt.id);
        if (receipt.accepted?.origin?.command?.executionId === differentTurnId)
          return { state: "failed", reason: "Turn rejected" };
        await onStarted({ turnId: "3", userMessageSeq: 1 });
        return { state: "completed" };
      },
      /** Provider の結果だけを切り替え、成功した入力は本番と同じストアに保存する。 */
      sendInput: async (receipt, nativeTurnId, source) => {
        const command = receipt.dispatched?.origin?.command;
        assert.ok(command);
        if (!source) {
          assert.equal(command.source, null);
          throw new ProviderSteerNotSentError("Turn closed before Send Input");
        }
        assert.deepEqual(command.source, source);
        assert.equal(receipt.turnId, source.turnId);
        assert.equal(nativeTurnId, `native-${source.turnId}`);
        sent.push(command.executionId);
        if (command.executionId === notSentId)
          throw new QueuedInputPreDispatchError("Turn no longer accepts input");
        if (command.executionId === unknownId)
          throw new Error("Provider acknowledgement lost");
        if (command.executionId === rejectedId)
          throw new ProviderOrchestrationDeniedError("Input rejected");
        const input = {
          turnId: Number(source.turnId),
          expectedMessageCount: 1,
          updatedAt: "input",
          userMessage: {
            role: "user" as const,
            text: receipt.captured.request.userMessage,
          },
          queuedInput: { queueId: receipt.id, inputTurnId: nativeTurnId },
        };
        if (source.target.kind === "main")
          assert.ok(
            await stores.session.appendSessionSteer({
              ...source.target,
              ...input,
            }),
          );
        else
          assert.ok(
            await stores.auxiliary.appendAuxiliarySteer({
              ...auxWrite,
              ...input,
            }),
          );
      },
    });
    const service = queue;
    try {
      await task.start();
      const immediateId = randomUUID();
      await main.cli("command_run", {
        requestId: immediateId,
        command: shellResult(0),
        cwd: task.directory,
        checkInMinutes: 15,
      });
      await aux.cli("schedule_create", {
        id: randomUUID(),
        trigger: { kind: "once", at: "2030-01-01T00:01:00Z" },
        input: {
          command: shellResult(0),
          cwd: task.directory,
          resume: "success",
          checkInMinutes: 15,
        },
      });
      await task.evalSchedules("2030-01-01T00:01:00Z");
      /** 通知の非同期処理を起こす保存済み受付を、実行 ID で特定する。 */
      const waitForReceipt = (owner: SessionTarget, executionId?: string) =>
        until(async () =>
          task.notified.find(
            (receipt) =>
              receipt.sessionId === owner.sessionId &&
              (!executionId ||
                receipt.captured.origin?.command?.executionId === executionId),
          ),
        );
      const confirmed = [
        await waitForReceipt(main.target, immediateId),
        await waitForReceipt(aux.target),
      ];
      await service.waitForPending();
      for (const [i, actor] of [main, aux].entries()) {
        const receipt = confirmed[i]!;
        const stored = await stores.queue.getReceiptById(
          actor.target,
          receipt.id,
        );
        assert.equal(stored?.state, "completed");
        assert.equal(stored.turnId, actor.turnId);
        const history =
          actor.target.kind === "main"
            ? await stores.session.getSession(actor.target.sessionId)
            : await stores.auxiliary.getAuxiliarySession(
                actor.target.sessionId,
              );
        assert.equal(history?.messages.length, 2);
        assert.equal(
          history?.messages[1]?.text,
          receipt.captured.request.userMessage,
        );
        assert.deepEqual(stored.captured.origin?.command?.source, {
          target: actor.target,
          turnId: actor.turnId,
        });
      }
      const raced = new Map<string, Promise<unknown>>();
      /** 自動配送の通知より先に既存操作を同じキューロックへ入れる。 */
      useReceipt = (receipt) => {
        switch (receipt.captured.origin?.command?.executionId) {
          case cancelId:
            raced.set(cancelId, service.cancelQueued(main.target, receipt.id));
            break;
          case collectId:
            raced.set(
              collectId,
              service.collectQueuedInput(
                main.target,
                receipt.id,
                main.turnId,
                async (entry, unreleasedSourceTurnIds) => {
                  assert.ok(
                    await stores.session.appendSessionSteer({
                      ...main.target,
                      turnId: Number(main.turnId),
                      expectedMessageCount: 2,
                      updatedAt: "collected",
                      userMessage: {
                        role: "user",
                        text: entry.captured.request.userMessage,
                      },
                      queuedInput: {
                        queueId: entry.id,
                        inputTurnId: collectedInputQueueId(main.turnId),
                        collection: { unreleasedSourceTurnIds },
                      },
                    }),
                  );
                },
              ),
            );
            break;
        }
      };
      for (const requestId of [cancelId, collectId]) {
        await main.cli("command_run", {
          requestId,
          command: shellResult(0),
          cwd: task.directory,
          checkInMinutes: 15,
        });
        await waitForReceipt(main.target, requestId);
        assert.ok(raced.has(requestId));
        await raced.get(requestId);
        await service.waitForPending();
      }
      const canceled = await waitForReceipt(main.target, cancelId);
      const collected = await waitForReceipt(main.target, collectId);
      assert.equal(
        (await stores.queue.getReceiptById(main.target, canceled.id))?.state,
        "canceled",
      );
      assert.equal(
        (await stores.queue.getReceiptById(main.target, collected.id))
          ?.inputTurnId,
        collectedInputQueueId(main.turnId),
      );
      assert.equal(
        (await stores.session.getSession(main.target.sessionId))?.messages
          .length,
        3,
      );
      useReceipt = undefined;
      for (const requestId of [notSentId, unknownId, rejectedId]) {
        await main.cli("command_run", {
          requestId,
          command: shellResult(0),
          cwd: task.directory,
          checkInMinutes: 15,
        });
        await waitForReceipt(main.target, requestId);
        await service.waitForPending();
      }
      const fallback = await waitForReceipt(main.target, notSentId);
      const unknown = await waitForReceipt(main.target, unknownId);
      assert.equal(
        (await stores.queue.getReceiptById(main.target, fallback.id))?.state,
        "queued",
      );
      assert.equal(
        (await stores.queue.getReceiptById(main.target, unknown.id))?.state,
        "interrupted",
      );
      for (const id of [notSentId, unknownId, cancelId, collectId])
        assert.equal((await main.get(id)).unconfirmedError, undefined);
      assert.equal((await main.get(rejectedId)).unconfirmedError, true);
      const acknowledged =
        sessionCommandSuccessSchemas.command_acknowledge.parse(
          await main.cli("command_acknowledge", { executionId: rejectedId }),
        ).result;
      assert.equal(acknowledged.exitCode, 0);
      assert.equal(acknowledged.unconfirmedError, undefined);
      const gui = { kind: "user" } as const;
      const guiSchedule = randomUUID();
      const dueAt = "2030-01-01T00:02:00Z";
      await stores.schedule.create(
        gui,
        {
          id: guiSchedule,
          target: main.target,
          trigger: { kind: "once", at: dueAt },
          input: {
            command: shellResult(0),
            cwd: task.directory,
            resume: "both",
            checkInMinutes: 15,
          },
        },
        "2030-01-01T00:01:00Z",
      );
      await task.evalSchedules(dueAt);
      const [guiRun] = (
        await stores.schedule.listRuns(gui, { id: guiSchedule })
      ).items;
      assert.ok(guiRun?.executionId);
      const fromGui = await waitForReceipt(main.target, guiRun.executionId);
      assert.equal(fromGui.captured.origin?.command?.source, null);
      assert.equal(
        (await stores.queue.getReceiptById(main.target, fromGui.id))?.state,
        "queued",
      );
      await assert.rejects(
        service.sendQueuedInput(
          main.target,
          fromGui.id,
          `native-${main.turnId}`,
        ),
        ProviderSteerNotSentError,
      );
      assert.equal(
        (await stores.queue.getReceiptById(main.target, fromGui.id))?.state,
        "failed",
      );
      assert.equal((await main.get(guiRun.executionId)).unconfirmedError, true);
      const delivery = Promise.withResolvers<void>();
      task.delayDelivery(differentTurnId, delivery.promise);
      try {
        await main.cli("command_run", {
          requestId: differentTurnId,
          command: shellResult(0),
          cwd: task.directory,
          checkInMinutes: 15,
        });
        // 認可を閉じて保存 Turn を進め、ライブ投影だけを古い状態に残す。
        task.turns.end(main.turn);
        const laterMain = await task.begin(main.target);
        assert.notEqual(laterMain.turnId, main.turnId);
      } finally {
        delivery.resolve();
      }
      const differentTurn = await waitForReceipt(main.target, differentTurnId);
      await service.waitForPending();
      const waiting = await stores.queue.getReceiptById(
        main.target,
        differentTurn.id,
      );
      assert.equal(waiting?.state, "queued");
      assert.equal(waiting.turnId, null);
      live.clear();
      service.wake(main.target.sessionId);
      await service.waitForPending();
      assert.deepEqual(dispatched, [fallback.id, differentTurn.id]);
      assert.deepEqual(sent.slice(2), [notSentId, unknownId, rejectedId]);
      assert.ok(queueChanges.has(immediateId));
      assert.ok(queueChanges.has(notSentId));
      assert.deepEqual(homeChanges, [
        rejectedId,
        guiRun.executionId,
        differentTurnId,
      ]);
      const unconfirmed = await stores.command.list(undefined, "", 0, {
        unconfirmedOnly: true,
      });
      assert.deepEqual(
        new Set(unconfirmed.items.map(({ result }) => result.executionId)),
        new Set([guiRun.executionId, differentTurnId]),
      );
    } finally {
      await service.close();
    }
  },
);

/** 公開一覧は親の世代まで自己個体に限定し、絞り込みとページ分割の前の待機順位を返す。 */
test("command discovery pages and ranks the exact owner through MCP and bundled CLI", async (t) => {
  const task = await setup(t);
  await task.start();
  task.pause();
  await task.settleAdmissions();
  const store = task.store().command;
  /** 探索だけを検証するため、シェルを起動せず本番の受付ストアで待機列を組み立てる。 */
  const accept = (target: SessionTarget, command: string) =>
    store.accept({
      target,
      executionId: randomUUID(),
      source: null,
      input: {
        command,
        cwd: task.directory,
        resume: "success",
        checkInMinutes: 15,
      },
      recipient: task.recipient,
    });
  await accept(task.auxTarget, "echo needle old parent");
  const stale = await task.begin(task.auxTarget);
  const mainIncarnation = randomUUID();
  const db = openAppDatabase(join(task.directory, "withmate.sqlite"));
  try {
    db.prepare("UPDATE sessions_v6 SET incarnation_id = ? WHERE id = ?").run(
      mainIncarnation,
      task.target.sessionId,
    );
  } finally {
    db.close();
  }
  const query = { view: "all", search: "  NEEDLE  ", state: "waiting" };
  const denied = await stale.cli("command_list", query, 1);
  assert.equal(denied.code, "SESSION_ACTOR_UNAVAILABLE");
  assert.deepEqual(await stale.mcp("command_list", query), denied);
  task.turns.end(stale.turn);
  const auxTarget = { ...task.auxTarget, mainIncarnationId: mainIncarnation };
  const mainTarget = { ...task.target, incarnationId: mainIncarnation };
  const { otherAux } = await task.additionalTargets();
  await accept(
    { ...otherAux, mainIncarnationId: mainIncarnation },
    "echo needle sibling",
  );
  const mainRun = await accept(mainTarget, "echo needle parent");
  await accept(auxTarget, "echo not selected");
  const matches: string[] = [];
  for (let index = 0; index < 51; index += 1) {
    matches.push((await accept(auxTarget, `echo needle ${index}`)).executionId);
  }
  const main = await task.begin(mainTarget);
  const aux = await task.begin(auxTarget);
  const first = await aux.mcp("command_list", query);
  assert.deepEqual(await aux.cli("command_list", query), first);
  const page = sessionCommandSuccessSchemas.command_list.parse(first).result;
  assert.equal(page.nextOffset, 50);
  assert.deepEqual(
    page.items.map(({ executionId }) => executionId),
    matches.slice(0, 50),
  );
  assert.deepEqual(
    [page.items[0]?.waitingPosition, page.items.at(-1)?.waitingPosition],
    [2, 51],
  );
  const next = { ...query, offset: page.nextOffset };
  const second = await aux.cli("command_list", next);
  assert.deepEqual(await aux.mcp("command_list", next), second);
  const tail = sessionCommandSuccessSchemas.command_list.parse(second).result;
  assert.equal(tail.nextOffset, null);
  assert.deepEqual(
    tail.items.map(({ executionId, waitingPosition }) => [
      executionId,
      waitingPosition,
    ]),
    [[matches[50], 52]],
  );
  const parent = await main.cli("command_list", query);
  assert.deepEqual(await main.mcp("command_list", query), parent);
  assert.deepEqual(
    sessionCommandSuccessSchemas.command_list
      .parse(parent)
      .result.items.map(({ executionId, waitingPosition }) => [
        executionId,
        waitingPosition,
      ]),
    [[mainRun.executionId, 1]],
  );
  const forged = { ...query, target: mainTarget };
  const invalid = await aux.cli("command_list", forged, 2);
  assert.equal(invalid.code, "SESSION_INVALID_REQUEST");
  assert.deepEqual(await aux.mcp("command_list", forged), invalid);
});

/** 同じ保存 ID の旧個体は、絞り込み・ページ外の順位や現行個体の取得を変えない。 */
test("command list rank and eligibility use the saved owner incarnation", async (t) => {
  const task = await setup(t);
  const store = task.store().command;
  /** 実行を始めずに、保存済みの実行元と待機順を組み立てる。 */
  const accept = (target: SessionTarget, command: string) =>
    store.accept({
      target,
      executionId: randomUUID(),
      source: null,
      input: {
        command,
        cwd: task.directory,
        resume: "both",
        checkInMinutes: 15,
      },
      recipient: task.recipient,
    });
  const old = await accept(task.auxTarget, "echo old");
  assert.equal((await store.claim())?.executionId, old.executionId);
  await store.recordProcessGroup(old.executionId, 12345);
  await accept(task.auxTarget, "echo old waiting");
  await store.recover([12345]);
  assert.equal(
    (await store.get({ target: task.auxTarget, turnId: null }, old.executionId))
      .state,
    "unknown",
  );
  assert.equal(await store.claim(), null);

  replaceAuxiliaryIncarnation(task.directory, task.auxTarget.sessionId);
  const current = {
    ...task.auxTarget,
    incarnationId: "2026-11-29T06:00:00.000Z",
  };
  const first = await accept(current, "echo current first");
  for (let i = 0; i < 48; i++) await accept(task.target, "echo unrelated");
  const last = await accept(current, "echo current last");
  const { nextOffset } = await store.list();
  assert.equal(nextOffset, 50);
  const [onSecondPage] = (await store.list(undefined, "", nextOffset)).items;
  assert.equal(onSecondPage?.result.executionId, last.executionId);
  assert.equal(onSecondPage.waitingPosition, 2);
  assert.deepEqual(
    (await store.list(current, "LAST")).items.map(
      ({ result, waitingPosition }) => [result.executionId, waitingPosition],
    ),
    [[last.executionId, 2]],
  );
  assert.deepEqual(
    await readHomeCommandRunItem(store, current, last.executionId),
    onSecondPage,
  );
  assert.equal((await store.claim())?.executionId, first.executionId);
  assert.equal(
    (await readHomeCommandRunItem(store, current, last.executionId))
      .waitingPosition,
    1,
  );
});

/** 起動をまたいだ通知は、コマンドの完了時刻ではなく配送失敗の確定時点を基準にする。 */
test("Home only counts newly rejected command notifications, not failed Turns", async (t) => {
  const task = await setup(t);
  const { target, recipient } = task;
  const store = task.store().command;
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  for (const executionId of ids) {
    await store.accept({
      target,
      executionId,
      source: null,
      recipient,
      input: {
        command: shellResult(0),
        cwd: task.directory,
        resume: "success",
        checkInMinutes: 5,
      },
    });
    await store.claim();
    await store.finish(executionId, {
      state: "completed",
      exitCode: 0,
      error: null,
    });
  }
  const [rejected, started, queued] = ids;
  // 受付時は書き込み可能だった宛先が、完了通知の前に読み取り専用になった。
  const db = openAppDatabase(join(task.directory, "withmate.sqlite"));
  try {
    const changeAccess = db.prepare(
      "UPDATE sessions_v6 SET runtime_policy_json = json_set(runtime_policy_json, '$.accessMode', ?) WHERE id = ?",
    );
    changeAccess.run("legacy_readonly", target.sessionId);
    assert.equal(await store.deliverNotification(rejected), null);
    changeAccess.run("active", target.sessionId);
  } finally {
    db.close();
  }
  assert.deepEqual(await store.pendingNotifications(), [started, queued]);
  assert.deepEqual(
    (await store.list(undefined, "", 0, { unconfirmedOnly: true })).items.map(
      ({ result }) => result.executionId,
    ),
    [rejected],
  );
  for (const id of [started, queued]) {
    const notice = await store.deliverNotification(id);
    assert.ok(notice);
    await store.acknowledgeNotification(id, notice.receipt.id);
  }
  await task.reopen();
  await task.start();
  const { command, queue } = task.store();
  const receipt = await queue.claimNext(target);
  assert.equal(receipt?.captured.origin?.command?.executionId, started);
  await queue.markStarted(target, receipt!.id, {
    turnId: "1",
    userMessageSeq: 1,
  });
  await queue.settle(target, receipt!.id, "failed");
  assert.deepEqual(
    (await command.list(undefined, "", 0, { unconfirmedOnly: true })).items,
    [],
  );
  await rejectCompletion(task, queued);
  assert.equal(
    (await command.getHomeHistory(target, queued)).unconfirmedError,
    true,
  );
});

/** 同じ ID の別世代と区別して、Home の未確認一覧だけから旧個体を除く。 */
test("Home keeps historical Auxiliary result and logs without counting its errors", async (t) => {
  const task = await setup(t);
  const store = task.store().command;
  const prior = await store.accept({
    target: task.auxTarget,
    executionId: randomUUID(),
    source: null,
    input: {
      command: "echo old",
      cwd: task.directory,
      resume: "failure",
      checkInMinutes: 15,
    },
    recipient: task.recipient,
  });
  assert.equal((await store.claim())?.executionId, prior.executionId);
  await writeFile(prior.stderrPath, "old failure");
  await store.finish(prior.executionId, {
    state: "completed",
    exitCode: 47,
    error: null,
  });
  await store.deliverNotification(prior.executionId);
  await rejectCompletion(task, prior.executionId, prior.target);
  assert.equal(
    (await store.list(undefined, "", 0, { unconfirmedOnly: true })).items
      .length,
    1,
  );
  replaceAuxiliaryIncarnation(task.directory, task.auxTarget.sessionId);
  assert.deepEqual(
    (await store.list(undefined, "", 0, { unconfirmedOnly: true })).items,
    [],
  );
  const historical = (await store.list()).items[0]!.result;
  assert.equal(historical.executionId, prior.executionId);
  assert.equal(historical.unconfirmedError, undefined);
  assert.equal(
    (await store.getHomeHistory(task.auxTarget, prior.executionId)).exitCode,
    47,
  );
  assert.equal(await readFile(historical.stderrPath, "utf8"), "old failure");
  await assert.rejects(
    store.review(
      { target: task.auxTarget, turnId: null },
      prior.executionId,
      false,
    ),
    /replaced|deleted/,
  );
  await assert.rejects(
    store.getHomeHistory(
      { ...task.auxTarget, mainIncarnationId: "other-main" },
      prior.executionId,
    ),
    /not found/,
  );
  const current = await store.accept({
    target: { ...task.auxTarget, incarnationId: "2026-11-29T06:00:00.000Z" },
    executionId: randomUUID(),
    source: null,
    input: {
      command: "echo new",
      cwd: task.directory,
      resume: "failure",
      checkInMinutes: 15,
    },
    recipient: task.recipient,
  });
  assert.equal((await store.claim())?.executionId, current.executionId);
  await store.finish(current.executionId, {
    state: "completed",
    exitCode: 48,
    error: null,
  });
  await store.deliverNotification(current.executionId);
  await rejectCompletion(task, current.executionId, current.target);
  assert.deepEqual(
    (await store.list(undefined, "", 0, { unconfirmedOnly: true })).items.map(
      ({ result }) => result.executionId,
    ),
    [current.executionId],
  );
  const db = openAppDatabase(join(task.directory, "withmate.sqlite"));
  try {
    db.prepare("UPDATE sessions_v6 SET incarnation_id = ? WHERE id = ?").run(
      randomUUID(),
      task.target.sessionId,
    );
  } finally {
    db.close();
  }
  assert.deepEqual(
    (await store.list(undefined, "", 0, { unconfirmedOnly: true })).items,
    [],
  );
  assert.equal(
    (await store.getHomeHistory(current.target, current.executionId)).exitCode,
    48,
  );
});

/** 同じ宛先に届く二種類の通常入力を、再起動後も公開照会で区別する。 */
test(
  "a command completion and a Local PR review keep separate origins in the same queue",
  { timeout: 30000 },
  async (t) => {
    const task = await setup(t);
    const owner = await task.begin(task.target);
    await task.start();
    const executionId = randomUUID();
    const accepted = sessionCommandSuccessSchemas.command_run.parse(
      await owner.cli("command_run", {
        requestId: executionId,
        command: shellResult(0),
        cwd: task.directory,
        checkInMinutes: 15,
      }),
    ).result;
    const queue = task.store().queue;
    const notice = {
      id: randomUUID(),
      prId: randomUUID(),
      title: "Review after target update",
      version: 1,
      targetBranch: "refs/heads/main",
      targetCommit: null,
      changes: ["approved" as const],
    };
    const review = await queue.enqueueLocalPrReview(
      task.target,
      task.target,
      notice,
      task.recipient,
    );
    const command = await until(async () => task.notified[0]);
    const duplicate = await queue.enqueueLocalPrReview(
      task.target,
      task.target,
      notice,
      task.recipient,
    );
    assert.equal(duplicate.id, review.id);
    assert.deepEqual(
      (await queue.listReceipts(task.target)).receipts
        .map(({ id }) => id)
        .sort(),
      [command.id, review.id].sort(),
    );
    for (const receipt of [command, review]) {
      assert.equal(receipt.inputTurnId, null);
      assert.equal(projectQueuedTurnContext(receipt).availability, "ready");
      await assert.rejects(
        queue.updateQueued(task.target, receipt.id, {
          userMessage: "Different payload",
          attachments: [],
        }),
        /cannot be edited/,
      );
    }
    await task.reopen();
    for (const [receipt, expected] of [
      [
        command,
        {
          kind: "command",
          command: {
            ...accepted,
            exitCode: 0,
            source: { target: task.target, turnId: owner.turnId },
          },
        },
      ],
      [review, { kind: "local-pr-review", localPrReview: notice }],
    ] as const) {
      const input = { target: task.target, receiptId: receipt.id };
      const mcp = await owner.mcp("get_execution", input);
      const cli = await owner.cli("get_execution", input);
      assert.deepEqual(cli, mcp);
      assert.deepEqual(mcp.origin, {
        ...expected,
        operation: "send",
        targetSessionId: task.target.sessionId,
        targetIncarnationId: task.target.incarnationId,
        targetSnapshot: task.recipient.targetSnapshot,
      });
    }
  },
);

/** cmd /c の先頭行だけではなく、LF/CRLF の末行の結果で再開を判断する。 */
test(
  "Windows multiline commands keep quoting, cwd and exit status",
  { skip: !windows, timeout: 20000 },
  async (t) => {
    const task = await setup(t);
    const owner = await task.begin(task.target);
    const cwd = join(task.directory, "working folder");
    const temp = join(task.directory, "temp with spaces & %literal%");
    await mkdir(cwd);
    await mkdir(temp);
    const originalTemp = process.env.TEMP;
    process.env.TEMP = temp;
    try {
      await task.start();
      const lines = [
        "echo first",
        "if 1==1 (",
        "  echo 二行目",
        ")",
        "cd",
        "exit /b 7",
      ];
      const resumed = randomUUID();
      const notResumed = randomUUID();
      for (const [id, command, resume] of [
        [resumed, lines.join("\n"), "failure"],
        [notResumed, lines.join("\r\n") + "\r\n", "success"],
      ] as const) {
        const input = {
          requestId: id,
          cwd,
          command,
          resume,
          checkInMinutes: 15,
        };
        const response =
          id === resumed
            ? await owner.mcp("command_run", input)
            : await owner.cli("command_run", input);
        sessionCommandSuccessSchemas.command_run.parse(response);
        const result = await until(async () => {
          const value = await owner.get(id);
          return value.finishedAt ? value : undefined;
        });
        assert.equal(result.state, "completed", JSON.stringify(result));
        assert.equal(result.exitCode, 7);
        assert.deepEqual(
          (await readFile(result.stdoutPath, "utf8")).trim().split(/\r?\n/u),
          ["first", "二行目", cwd],
        );
      }
      await until(async () => task.notified.length === 1 || undefined);
      assert.equal(
        task.notified[0]?.captured.origin?.command?.executionId,
        resumed,
      );
      assert.deepEqual(await task.store().command.pendingNotifications(), []);
    } finally {
      if (originalTemp === undefined) delete process.env.TEMP;
      else process.env.TEMP = originalTemp;
    }
  },
);

/** 取得のコミットと Main の受信の間に確定した停止で、副作用が起きないことを確かめる。 */
test(
  "a committed stop before the claim response never starts a shell",
  { timeout: 20000 },
  async (t) => {
    const task = await setup(t);
    const owner = await task.begin(task.target);
    await task.start();
    for (const lostResponse of [false, true]) {
      const claim = Promise.withResolvers<void>();
      task.delayClaim(claim.promise);
      const executionId = randomUUID();
      const follower = randomUUID();
      const marker = `unexpected-${lostResponse}.txt`;
      try {
        sessionCommandSuccessSchemas.command_run.parse(
          await owner.mcp("command_run", {
            requestId: executionId,
            command: `echo started>${marker}`,
            cwd: task.directory,
            checkInMinutes: 15,
          }),
        );
        await until(
          async () =>
            (await owner.get(executionId)).state === "running" || undefined,
        );
        sessionCommandSuccessSchemas.command_run.parse(
          await owner.mcp("command_run", {
            requestId: follower,
            command: shellResult(0),
            cwd: task.directory,
            resume: "failure",
            checkInMinutes: 15,
          }),
        );
        if (lostResponse) task.loseStopResponse();
        const stopped = await owner.mcp("command_stop", { executionId });
        if (lostResponse) assert.equal(stopped.effect, "unknown");
        else
          assert.equal(
            sessionCommandSuccessSchemas.command_stop.parse(stopped).result
              .state,
            "stopping",
          );
        assert.equal((await owner.get(executionId)).state, "stopping");
        claim.resolve();
        const final = await until(async () => {
          const value = await owner.get(executionId);
          return value.finishedAt ? value : undefined;
        });
        assert.equal(final.state, "stopped");
        assert.equal(final.startedAt, null);
        await assert.rejects(access(join(task.directory, marker)), {
          code: "ENOENT",
        });
        await until(
          async () =>
            (await owner.get(follower)).state === "completed" || undefined,
        );
      } finally {
        claim.resolve();
      }
    }
    assert.equal(task.notified.length, 0);
  },
);

/** 再起動で未起動と結果不明を分け、完了ファイルの保存失敗を終了コードとして扱わない。 */
test(
  "command recovery, cancellation, stopping and failed result storage never duplicate work or notify",
  { timeout: 30000 },
  async (t) => {
    const task = await setup(t);
    let main = await task.begin(task.target);
    // 再起動時に、先頭だけ起動した可能性がある永続状態を作る。
    const actor = { target: task.target, turnId: main.turnId };
    /** 先頭を確保した直後に応答を失ったときと同じ SQLite を使う。 */
    const accept = (code: number) =>
      task.store().command.accept({
        executionId: randomUUID(),
        target: task.target,
        source: actor,
        input: {
          command: shellResult(code),
          cwd: task.directory,
          resume: "both",
          checkInMinutes: 15,
        },
        recipient: task.recipient,
      });
    const ambiguous = await accept(11);
    const canceled = await accept(12);
    const waiting = await accept(13);
    await task.store().command.control(actor, canceled.executionId, "cancel");
    assert.equal(
      (await task.store().command.claim())?.executionId,
      ambiguous.executionId,
    );
    await task.reopen();
    await task.start();
    assert.equal((await main.get(ambiguous.executionId)).state, "unknown");
    assert.equal(await readFile(ambiguous.stdoutPath, "utf8"), "");
    assert.equal((await main.get(canceled.executionId)).state, "canceled");
    assert.equal(await readFile(canceled.stdoutPath, "utf8"), "");
    await until(async () =>
      (await main.get(waiting.executionId)).exitCode === 13 ? true : undefined,
    );

    const gate = join(task.directory, "gate");
    const script = join(task.directory, "wait.cjs");
    await writeFile(
      script,
      'const fs = require("node:fs"); console.log("held"); const interval = setInterval(() => { if (fs.existsSync("gate")) { console.error("released"); clearInterval(interval); } }, 20);',
    );
    const hold = `${windows ? "" : "exec "}"${process.execPath}" "${script}"`;
    /** MCP または CLI から常に別 ID を使い、待機順を観測できるようにする。 */
    const run = async (command: string, cwd = task.directory) =>
      sessionCommandSuccessSchemas.command_run.parse(
        await main.cli("command_run", {
          requestId: randomUUID(),
          command,
          cwd,
          checkInMinutes: 15,
        }),
      ).result;
    /** シェルの生存が出力から分かるまで待つ。 */
    const waitUntilHeld = (executionId: string) =>
      until(async () => {
        const value = await main.get(executionId);
        return (await readFile(value.stdoutPath, "utf8")).includes("held")
          ? value
          : undefined;
      });
    const held = await run(hold);
    await waitUntilHeld(held.executionId);
    const never = await run(shellResult(14));
    const next = await run(shellResult(15));
    const afterNext = await run(shellResult(16));
    assert.equal((await main.get(next.executionId)).state, "waiting");
    assert.equal(
      JSON.parse(await readFile(next.resultPath, "utf8")).state,
      "waiting",
    );
    task.turns.end(main.turn);
    main = await task.begin(task.target);
    const deletion = await task
      .store()
      .session.getCrewDeletionStatus(
        task.target.sessionId,
        task.target.incarnationId,
      );
    assert.ok(deletion.blockers.some(({ id }) => id === held.executionId));
    await assert.rejects(
      task.store().session.replaceSessions([]),
      /waiting, running, or saving/,
    );
    const maintenanceDeps = {
      fs: physicalFs,
      userDataPath: task.directory,
      storage: task.store().session,
      auxiliaryStorage: task.store().auxiliary,
    };
    const cleaned = await maintainSessionStorage(
      { action: "clean", cutoffDate: "2099-01-01" },
      {
        ...maintenanceDeps,
        coordinator: task.coordinator,
        hasActiveCommands: task.store().command.hasActive,
        /** Window の保護がなくてもコマンドだけで対象を保護する。 */
        listOpenSessionIds: () => [],
        /** 通常 Turn の稼働状況に頼らず検証する。 */
        isRunning: () => false,
        /** 掃除操作は Crew 本体を削除しない。 */
        deleteCrew: async () => {
          throw new Error("A clean request must not delete a Crew.");
        },
      },
    );
    assert.equal(cleaned.skippedCrewCount, 1);
    const orphaned = await deleteOrphanedSessionFolders({
      ...maintenanceDeps,
      /** 作成中のフォルダーの保護はこの経路では不要。 */
      listCreatingSessionIds: () => [],
      /** 実行中の Main は既に DB に存在する。 */
      listPendingOperations: async () => [],
    });
    assert.equal(orphaned.deletedFolderCount, 0);
    assert.match(
      await readFile((await main.get(held.executionId)).stdoutPath, "utf8"),
      /held/,
    );
    assert.equal(
      (await main.mcp("command_cancel", { executionId: never.executionId })).ok,
      true,
    );
    task.loseStopResponse();
    const stopping = await main.cli(
      "command_stop",
      { executionId: held.executionId },
      1,
    );
    assert.equal(stopping.code, "SESSION_COMMAND_UNCONFIRMED");
    assert.equal(stopping.effect, "unknown");
    await until(async () =>
      (await main.get(afterNext.executionId)).exitCode === 16
        ? true
        : undefined,
    );
    assert.equal((await main.get(next.executionId)).exitCode, 15);
    assert.equal((await main.get(held.executionId)).state, "stopped");
    assert.equal((await main.get(held.executionId)).exitCode, null);
    assert.equal((await main.get(never.executionId)).state, "canceled");

    const unsavable = await run(hold);
    await waitUntilHeld(unsavable.executionId);
    await rename(
      unsavable.resultPath,
      join(dirname(unsavable.resultPath), "before-failure.json"),
    );
    await mkdir(unsavable.resultPath);
    await writeFile(gate, "");
    const failed = await until(async () => {
      const value = await main.get(unsavable.executionId);
      return value.finishedAt ? value : undefined;
    });
    assert.equal(failed.state, "save_failed");
    assert.equal(failed.unconfirmedError, true);
    assert.equal(failed.exitCode, 0);
    const noCwd = await run(
      shellResult(71),
      join(task.directory, "missing-cwd"),
    );
    const startFailure = await until(
      async (): Promise<SessionCommandResult | undefined> => {
        const value = await main.get(noCwd.executionId);
        return value.finishedAt ? value : undefined;
      },
    );
    assert.equal(startFailure.state, "start_failed");
    assert.equal(startFailure.unconfirmedError, true);
    assert.equal(startFailure.exitCode, null);
    assert.deepEqual(
      task.notified.map(
        ({ captured }) => captured.origin?.command?.executionId,
      ),
      [waiting.executionId, next.executionId, afterNext.executionId],
    );
    assert.deepEqual(
      task.notified.at(-1)?.captured.origin?.command?.source,
      actor,
    );
    await access(join(dirname(unsavable.resultPath), "stderr.log"));
    assert.deepEqual(task.runtimeErrors, []);
  },
);

/** 終了処理を取りやめても、取得済みだったコマンドの完了まで別の実行元を止めない。 */
test(
  "resuming during the final launch check lets another owner finish",
  { timeout: 20000 },
  async (t) => {
    const task = await setup(t);
    const main = await task.begin(task.target);
    const auxiliary = await task.begin(task.auxTarget);
    const first = randomUUID();
    const second = randomUUID();
    const script = join(task.directory, "hold-until-stopped.cjs");
    await writeFile(
      script,
      'console.log("holding"); setInterval(() => {}, 1000);',
    );
    const claim = Promise.withResolvers<void>();
    const check = task.holdLaunchStep("stopRequested", first);
    task.delayClaim(claim.promise);
    try {
      await task.start();
      await main.cli("command_run", {
        requestId: first,
        command: `${windows ? "" : "exec "}"${process.execPath}" "${script}"`,
        cwd: task.directory,
        checkInMinutes: 15,
      });
      await until(
        async () => (await main.get(first)).state === "running" || undefined,
      );
      task.pause();
      claim.resolve();
      await check.entered;
      task.resume();
      check.release();
      await auxiliary.cli("command_run", {
        requestId: second,
        command: shellResult(27),
        cwd: task.directory,
        checkInMinutes: 15,
      });
      await until(async () => {
        const firstResult = await main.get(first);
        return (await readFile(firstResult.stdoutPath, "utf8")).includes(
          "holding",
        )
          ? true
          : undefined;
      });
      await until(
        async () => (await auxiliary.get(second)).exitCode === 27 || undefined,
      );
      assert.equal((await main.get(first)).finishedAt, null);
    } finally {
      claim.resolve();
      check.release();
    }
  },
);

/** 起動前の確認に保守が重なっても待機への戻しを待ち、通常 Turn の通知は実行枠を占有しない。 */
test(
  "pause retains the unstarted claim and notification recovery does not occupy the command slot",
  { timeout: 30000 },
  async (t) => {
    const task = await setup(t);
    const main = await task.begin(task.target);
    const delivery = Promise.withResolvers<void>();
    const first = randomUUID();
    const second = randomUUID();
    const check = task.holdLaunchStep("stopRequested", first);
    const restore = task.holdLaunchStep("releaseUnstarted", first);
    task.delayDelivery(first, delivery.promise);
    try {
      await task.start();
      await main.cli("command_run", {
        requestId: first,
        command: windows
          ? "cd& echo executed>> first-count.txt"
          : "pwd; echo executed >> first-count.txt",
        cwd: task.directory,
        checkInMinutes: 15,
      });
      await main.cli("command_run", {
        requestId: second,
        command: `echo executed >> second-count.txt${windows ? "&" : ";"} ${shellResult(27)}`,
        cwd: task.directory,
        checkInMinutes: 15,
      });
      await check.entered;
      task.pause();
      let settled = false;
      const admissions = task.settleAdmissions().then(() => {
        settled = true;
      });
      check.release();
      await restore.entered;
      assert.equal((await main.get(first)).state, "running");
      assert.equal(settled, false);
      restore.release();
      await admissions;
      assert.equal((await main.get(first)).state, "waiting");
      const pending = await task.store().command.list();
      assert.deepEqual(
        pending.items.map(({ result, waitingPosition }) => [
          result.executionId,
          waitingPosition,
        ]),
        [
          [first, 1],
          [second, 2],
        ],
      );
      assert.equal(
        await readFile(pending.items[0]!.result.stdoutPath, "utf8"),
        "",
      );
      task.resume();
      await until(
        async () => (await main.get(second)).exitCode === 27 || undefined,
      );
      assert.equal((await main.get(first)).exitCode, 0);
      assert.equal(
        (await readFile((await main.get(first)).stdoutPath, "utf8")).trim(),
        task.directory,
      );
      assert.equal(task.notified.length, 0);
      assert.deepEqual(await task.store().command.pendingNotifications(), [
        first,
        second,
      ]);
      delivery.reject(new Error("Queue unavailable before acceptance"));
      await until(async () => task.notified.length === 1 || undefined);
      assert.equal(task.notified[0]?.sessionId, task.target.sessionId);
      assert.equal(
        task.notified[0]?.captured.origin?.command?.executionId,
        second,
      );
      assert.ok(task.runtimeErrors.length > 0);
      assert.deepEqual(await task.store().command.pendingNotifications(), [
        first,
      ]);
      task.delayDelivery(first, Promise.resolve());
      await task.reopen();
      await task.start();
      await until(async () => task.notified.length === 2 || undefined);
      assert.deepEqual(
        task.notified.map(
          (receipt) => receipt.captured.origin?.command?.executionId,
        ),
        [second, first],
      );
      assert.deepEqual(await task.store().command.pendingNotifications(), []);
      for (const file of ["first-count.txt", "second-count.txt"]) {
        assert.equal(
          (await readFile(join(task.directory, file), "utf8")).trim(),
          "executed",
        );
      }
    } finally {
      check.release();
      restore.release();
      delivery.resolve();
    }
  },
);

/** 実プロセス終了後のログ flush が遅くても、保存を待って FIFO と通知を進める。 */
test(
  "slow stdout flush is not a process stop failure",
  { timeout: 20000 },
  async (t) => {
    const task = await setup(t);
    const main = await task.begin(task.target);
    const first = randomUUID();
    const second = randomUUID();
    const flushStarted = Promise.withResolvers<void>();
    const flush = Promise.withResolvers<void>();
    const open = fs.createWriteStream;
    t.mock.method(
      fs,
      "createWriteStream",
      (
        file: Parameters<typeof open>[0],
        options: Parameters<typeof open>[1],
      ) => {
        if (!String(file).endsWith(join(first, "stdout.log")))
          return open(file, options);
        assert.ok(options && typeof options === "object" && options.flush);
        /** 書き込み先は実ファイルのまま、flush だけを停止確認の期限より長く保留する。 */
        const sync = (...[fd, callback]: Parameters<typeof fs.fsync>) => {
          flushStarted.resolve();
          void flush.promise.then(() => fs.fsync(fd, callback));
        };
        const controlledFs = { ...fs, fsync: sync };
        return open(file, { ...options, fs: controlledFs });
      },
    );
    syncBuiltinESMExports();
    try {
      await task.start();
      for (const requestId of [first, second]) {
        await main.cli("command_run", {
          requestId,
          command: shellResult(requestId === first ? 7 : 0),
          cwd: task.directory,
          checkInMinutes: 15,
        });
      }
      await flushStarted.promise;
      await delay(5200);
      assert.equal((await main.get(first)).state, "running");
      assert.equal((await main.get(second)).state, "waiting");
      assert.equal(task.notified.length, 0);
      await main.cli("command_stop", { executionId: first });
      assert.equal((await main.get(first)).state, "stopping");
      flush.resolve();
      await until(async () => task.notified.length === 2 || undefined);
      assert.deepEqual(
        task.notified.map(
          (receipt) => receipt.captured.origin?.command?.executionId,
        ),
        [first, second],
      );
      const result = await main.get(first);
      assert.equal(result.state, "completed");
      assert.equal(result.exitCode, 7);
      assert.match(await readFile(result.stdoutPath, "utf8"), /stdout-tail/);
      assert.equal((await main.get(second)).state, "completed");
      assert.deepEqual(task.runtimeErrors, []);
    } finally {
      flush.resolve();
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  },
);

/** COMMIT に失敗した状態が result.json に漏れず、確定済みの取消でだけ起動を防ぐ。 */
test("command result files never expose a transition rejected at SQLite commit", async (t) => {
  const task = await setup(t);
  const store = task.store().command;
  const actor = { target: task.target, turnId: null };
  const accepted = await store.accept({
    executionId: randomUUID(),
    target: task.target,
    source: null,
    input: {
      command: shellResult(0),
      cwd: task.directory,
      resume: "both",
      checkInMinutes: 15,
    },
    recipient: task.recipient,
  });
  const id = accepted.executionId;
  const db = openAppDatabase(join(task.directory, "withmate.sqlite"));
  try {
    db.exec(`
      CREATE TABLE fixture_commit_guard (missing_owner TEXT REFERENCES sessions_v6(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER fixture_reject_command_commit AFTER UPDATE OF state ON session_commands
      WHEN NEW.state IN ('canceled','completed') BEGIN
        INSERT INTO fixture_commit_guard VALUES ('missing-fixture-owner');
      END;
    `);
    await assert.rejects(store.control(actor, id, "cancel"), /FOREIGN KEY/i);
    assert.deepEqual(await store.get(actor, id), accepted);
    assert.deepEqual(
      JSON.parse(await readFile(accepted.resultPath, "utf8")),
      accepted,
    );
    const running = await store.claim();
    assert.equal(running?.state, "running");
    await assert.rejects(
      store.finish(id, { state: "completed", exitCode: 0, error: null }),
      /FOREIGN KEY/i,
    );
    assert.deepEqual(await store.get(actor, id), running);
    assert.deepEqual(
      JSON.parse(await readFile(accepted.resultPath, "utf8")),
      running,
    );
    assert.deepEqual(await store.pendingNotifications(), []);
    db.exec("DROP TRIGGER fixture_reject_command_commit");
    const completed = await store.finish(id, {
      state: "completed",
      exitCode: 0,
      error: null,
    });
    assert.deepEqual(
      JSON.parse(await readFile(completed.resultPath, "utf8")),
      completed,
    );
    assert.deepEqual(await store.pendingNotifications(), [id]);
  } finally {
    db.close();
  }
});

/** 前の Main を強制終了しても、旧コマンドを再実行せず、グループ消滅後だけ次のシェルを起動する。 */
test(
  "POSIX recovery waits for the old command group after Main is killed",
  { skip: windows, timeout: 20000 },
  async (t) => {
    const task = await setup(t);
    const main = await task.begin(task.target);
    const store = task.store().command;
    const dbPath = join(task.directory, "withmate.sqlite");
    const started = join(task.directory, "old-command-started");
    const run = await store.accept({
      executionId: randomUUID(),
      target: task.target,
      source: null,
      input: {
        command: `exec "${process.execPath}" -e 'require("node:fs").writeFileSync("old-command-started", "yes"); setInterval(()=>{}, 1000)'`,
        cwd: task.directory,
        resume: "both",
        checkInMinutes: 15,
      },
      recipient: task.recipient,
    });
    const claimed = await store.claim();
    assert.equal(claimed?.executionId, run.executionId);
    const script = `
    import { runSessionCommand } from ${JSON.stringify(new URL("../../src-electron/session/session-command-process.ts", import.meta.url).href)};
    import { SessionCommandStorage } from ${JSON.stringify(new URL("../../src-electron/session/session-command-storage.ts", import.meta.url).href)};
    const [db, folder, payload] = process.argv.slice(1);
    const result = JSON.parse(payload);
    const store = new SessionCommandStorage(db, folder);
    await runSessionCommand(result, new AbortController().signal, async pid => store.recordProcessGroup(result.executionId, pid));
    store.close();
  `;
    const previous = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        script,
        dbPath,
        task.directory,
        JSON.stringify(claimed),
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let diagnostics = "";
    previous.stderr.on("data", (chunk: Buffer) => {
      diagnostics += chunk.toString();
    });
    let hasExited = false;
    const exited = new Promise<void>((resolve, reject) => {
      previous.on("error", reject);
      previous.on("exit", () => {
        hasExited = true;
        resolve();
      });
    });
    try {
      await until(async () => {
        assert.equal(hasExited, false, diagnostics);
        return (
          (await access(started).then(
            () => true,
            () => false,
          )) || undefined
        );
      });
      const [group] = await store.processGroups();
      assert.ok(group && group > 0);
      const next = await store.accept({
        executionId: randomUUID(),
        target: task.target,
        source: null,
        input: {
          command: `exec "${process.execPath}" -e 'try { process.kill(-${group}, 0); process.exit(7) } catch (e) { if(e.code !== "ESRCH") throw e }'`,
          cwd: task.directory,
          resume: "failure",
          checkInMinutes: 15,
        },
        recipient: task.recipient,
      });
      assert.equal(previous.kill("SIGKILL"), true);
      await exited;
      await task.start();
      assert.equal((await main.get(run.executionId)).state, "unknown");
      const result = await until(async () => {
        const value = await main.get(next.executionId);
        return value.state === "completed" ? value : undefined;
      });
      assert.equal(result.exitCode, 0);
      assert.deepEqual(await store.processGroups(), []);
      assert.deepEqual(task.notified, []);
    } finally {
      if (!hasExited) previous.kill("SIGKILL");
      await exited;
    }
  },
);

/** 保存済み受付の応答も Main の起動通知も失ってよいが、実行と通常 Turn は増やさない。 */
test(
  "a committed notification remains recoverable until Main wakes the Turn queue",
  { timeout: 25000 },
  async (t) => {
    const firstAcceptance: boolean[] = [];
    const task = await setup(t, {
      /** 初回受付と再起動後の再読込を区別する。 */
      onNotification: (_receipt, newlyAccepted) => {
        firstAcceptance.push(newlyAccepted);
      },
    });
    const main = await task.begin(task.target);
    const aux = await task.begin(task.auxTarget);
    const first = randomUUID();
    const second = randomUUID();
    task.loseDeliveryAndRecheck(first);
    await task.start();
    for (const [owner, requestId, marker] of [
      [main, first, "main-notice.txt"],
      [aux, second, "aux-notice.txt"],
    ] as const) {
      sessionCommandSuccessSchemas.command_run.parse(
        await owner.mcp("command_run", {
          requestId,
          command: `echo once >> ${marker}`,
          cwd: task.directory,
          checkInMinutes: 15,
        }),
      );
    }
    await until(async () => task.notified.length === 1 || undefined);
    assert.equal(
      task.notified[0]?.captured.origin?.command?.executionId,
      second,
    );
    assert.deepEqual(await task.store().command.pendingNotifications(), [
      first,
    ]);
    const original = (await task.store().queue.listReceipts(task.target))
      .receipts;
    assert.equal(original.length, 1);
    assert.equal(original[0]?.state, "queued");

    task.recoverDeliveryRead(first);
    task.resume();
    await until(
      async () =>
        task.runtimeErrors.some(
          (error) =>
            error instanceof Error &&
            error.message === "Main could not wake the Turn queue.",
        ) || undefined,
    );
    assert.deepEqual(await task.store().command.pendingNotifications(), [
      first,
    ]);

    await task.reopen();
    await task.start();
    await until(async () => task.notified.length === 2 || undefined);
    assert.equal(task.notified[1]?.id, original[0]?.id);
    assert.deepEqual(firstAcceptance, [true, false]);
    assert.deepEqual(await task.store().command.pendingNotifications(), []);
    assert.deepEqual(
      (await task.store().queue.listReceipts(task.target)).receipts.map(
        ({ id }) => id,
      ),
      [original[0]?.id],
    );
    assert.equal(
      (await task.store().queue.listReceipts(task.auxTarget)).receipts.length,
      1,
    );
    for (const marker of ["main-notice.txt", "aux-notice.txt"])
      assert.equal(
        (await readFile(join(task.directory, marker), "utf8")).trim(),
        "once",
      );

    const invalid = randomUUID();
    task.loseDeliveryAndRecheck(invalid);
    sessionCommandSuccessSchemas.command_run.parse(
      await aux.mcp("command_run", {
        requestId: invalid,
        command: shellResult(0),
        cwd: task.directory,
        checkInMinutes: 15,
      }),
    );
    await until(
      async () =>
        (await task.store().queue.listReceipts(task.auxTarget)).receipts
          .length === 2 || undefined,
    );
    replaceAuxiliaryIncarnation(task.directory, task.auxTarget.sessionId);
    task.recoverDeliveryRead(invalid);
    task.resume();
    await until(
      async () =>
        (await task.store().command.pendingNotifications()).length === 0 ||
        undefined,
    );
    assert.equal(task.notified.length, 2);
  },
);

/** 宛先取得の一時障害では同じ発火回を後で取得し、保存上の個体が変わっている場合だけ拒否する。 */
test(
  "transient command recipient lookup defers a Cron occurrence without invalidating it",
  { timeout: 20000 },
  async (t) => {
    const task = await setup(t);
    const owner = await task.begin(task.target);
    const aux = await task.begin(task.auxTarget);
    await task.start();
    const id = randomUUID();
    const time = "2030-01-01T00:01:00.000Z";
    const input = {
      command: shellResult(0),
      cwd: task.directory,
      resume: "failure",
      checkInMinutes: 15,
    };
    sessionScheduleAgentSuccessSchemas.schedule_create.parse(
      await owner.mcp("schedule_create", {
        id,
        trigger: { kind: "cron", expression: "* * * * *" },
        endsAt: time,
        input,
      }),
    );
    task.failRecipient(new Error("Temporary recipient metadata read failure."));
    await task.evalSchedules(time);
    assert.equal(
      (await task.store().schedule.get({ kind: "user" }, { id })).state,
      "active",
    );
    assert.deepEqual(
      (await task.store().schedule.listRuns({ kind: "user" }, { id })).items,
      [],
    );
    task.failRecipient();
    await task.evalSchedules(time);
    await task.evalSchedules(time);
    const accepted = (
      await task.store().schedule.listRuns({ kind: "user" }, { id })
    ).items;
    assert.equal(accepted.length, 1);
    assert.ok(accepted[0]?.executionId);
    await until(
      async () =>
        (await owner.get(accepted[0]!.executionId!)).exitCode === 0 ||
        undefined,
    );

    const invalidId = randomUUID();
    sessionScheduleAgentSuccessSchemas.schedule_create.parse(
      await aux.mcp("schedule_create", {
        id: invalidId,
        trigger: { kind: "cron", expression: "* * * * *" },
        input,
      }),
    );
    replaceAuxiliaryIncarnation(task.directory, task.auxTarget.sessionId);
    await task.evalSchedules("2030-01-01T00:02:00.000Z");
    const rejected = await task
      .store()
      .schedule.get({ kind: "user" }, { id: invalidId });
    assert.equal(rejected.state, "paused");
    assert.equal(rejected.latestRun?.status, "rejected");
    assert.match(rejected.pauseReason ?? "", /replaced or deleted/);
    assert.equal((await task.store().command.list()).items.length, 1);
  },
);

for (const legacy of [false, true]) {
  /** 実行行のない拒否は、再起動時の予約定義ではなく拒否された試行の種類で扱う。 */
  test(`restart clears only rejected command attempts (${legacy ? "legacy paused schedules" : "changed inputs"})`, async (t) => {
    const task = await setup(t);
    const { schedule } = task.store();
    const actor = { kind: "user" } as const;
    const at = "2030-01-01T00:01:00.000Z";
    const command = {
      command: shellResult(0),
      cwd: task.directory,
      resume: "both",
      checkInMinutes: 5,
    } as const;
    const turn = { userMessage: "Ordinary Turn" };
    const commandId = randomUUID();
    const turnId = randomUUID();
    for (const id of [commandId, turnId]) {
      await schedule.create(
        actor,
        {
          id,
          target: task.target,
          trigger: { kind: "cron", expression: "* * * * *" },
          input: id === commandId ? command : turn,
        },
        "2030-01-01T00:00:00.000Z",
      );
    }
    const executionId = randomUUID();
    await mkdir(
      join(
        task.directory,
        "session-files",
        task.target.sessionId,
        "commands",
        executionId,
      ),
      { recursive: true },
    );
    for (const run of (await schedule.listDue(at)).due) {
      if (run.command)
        await schedule.fire(
          run,
          { executionId, recipient: task.recipient },
          at,
        );
      else await schedule.reject(run, "Invalid Turn input", at);
      const saved = legacy
        ? await schedule.get(actor, { id: run.scheduleId })
        : await schedule.update(
            actor,
            {
              id: run.scheduleId,
              input: run.command ? turn : command,
            },
            at,
          );
      assert.equal(saved.unconfirmedRun?.status, "rejected");
      assert.equal(saved.unconfirmedRun.executionId, undefined);
    }
    if (legacy) {
      // 隔離した DB から発火時の種別だけを除いて、旧版の履歴を再現する。
      const db = openAppDatabase(join(task.directory, "withmate.sqlite"));
      try {
        db.exec(
          "ALTER TABLE session_schedule_runs_v9 DROP COLUMN command_rejected",
        );
      } finally {
        db.close();
      }
    }
    await task.reopen();
    await task.start();
    const after = task.store().schedule;
    const rejected = await after.get(actor, { id: commandId });
    assert.match(rejected.latestRun?.reason ?? "", /initial command result/);
    assert.equal(rejected.unconfirmedRun, undefined);
    assert.equal(
      (await after.get(actor, { id: turnId })).unconfirmedRun?.status,
      "rejected",
    );
  });
}

/** 既に投入済みの単発を変えず、更新した期限を別の実行として FIFO へ入れる。 */
test("rescheduling a one-shot command preserves both queued executions", async (t) => {
  const task = await setup(t);
  const store = task.store();
  const actor = { kind: "user" } as const;
  const id = randomUUID();
  const firstAt = "2030-01-01T00:01:00.000Z";
  const secondAt = "2030-01-01T00:03:00.000Z";
  const first = randomUUID();
  const second = randomUUID();
  const input = {
    command: "echo old",
    cwd: task.directory,
    resume: "both",
    checkInMinutes: 15,
  } as const;
  await store.schedule.create(
    actor,
    {
      id,
      target: task.target,
      trigger: { kind: "once", at: firstAt },
      input,
    },
    "2030-01-01T00:00:00.000Z",
  );
  const [initial] = (await store.schedule.listDue(firstAt)).due;
  assert.ok(initial);
  assert.deepEqual(
    await store.schedule.fire(
      initial,
      { executionId: first, recipient: task.recipient },
      firstAt,
    ),
    { outcome: "command", executionId: first },
  );
  await store.schedule.update(
    actor,
    {
      id,
      trigger: { kind: "once", at: secondAt },
      input: { ...input, command: "echo new" },
    },
    "2030-01-01T00:02:00.000Z",
  );
  const batch = await store.schedule.listDue(secondAt, true);
  assert.deepEqual(batch.skipped, []);
  assert.equal(batch.due.length, 1);
  assert.deepEqual(
    await store.schedule.fire(
      batch.due[0]!,
      { executionId: second, recipient: task.recipient },
      secondAt,
    ),
    { outcome: "command", executionId: second },
  );
  assert.deepEqual((await store.schedule.listDue(secondAt)).due, []);
  const runs = await store.command.list(task.target);
  assert.deepEqual(
    runs.items.map(({ result, waitingPosition }) => [
      result.executionId,
      result.command,
      waitingPosition,
    ]),
    [
      [first, "echo old", 1],
      [second, "echo new", 2],
    ],
  );
  assert.deepEqual(
    (await store.command.list(task.target, "NEW")).items.map(
      ({ waitingPosition }) => waitingPosition,
    ),
    [2],
  );
});

/** 同じターンの全実行を受付順に返し、ディレクトリや引数、環境変数の値を返さない。 */
test("chat shows a bounded command label without exposing paths or arguments", async (t) => {
  const task = await setup(t);
  const first = await task.begin(task.target);
  const store = task.store().command;
  /** プロセスを開始せず、チャットが読む実行受付だけを保存する。 */
  const accept = (turnId: string, command: string) =>
    store.accept({
      executionId: randomUUID(),
      target: task.target,
      source: { target: task.target, turnId },
      input: {
        command,
        cwd: task.directory,
        resume: "failure",
        checkInMinutes: 15,
      },
      recipient: task.recipient,
    });
  const executable = windows
    ? "C:\\private folder\\formatter.exe"
    : "/private folder/formatter";
  const formatter = await accept(
    first.turnId,
    `"${executable}" --key "private fixture value"`,
  );
  const git = await accept(first.turnId, "git status");
  assert.deepEqual(
    await store.readAcceptanceAnchors({
      target: task.target,
      liveTurnId: first.turnId,
      messageSeqs: [],
    }),
    [
      {
        turnId: first.turnId,
        userMessageSeq: null,
        assistantMessageSeq: null,
        executionId: formatter.executionId,
        commandLabel: windows ? "formatter.exe …" : "formatter …",
      },
      {
        executionId: git.executionId,
        turnId: first.turnId,
        userMessageSeq: null,
        assistantMessageSeq: null,
        commandLabel: "git …",
      },
    ],
  );
  task.turns.end(first.turn);
  const second = await task.begin(task.target);
  const masked = await accept(
    second.turnId,
    "PRIVATE_SETTING=still-private npm run test",
  );
  assert.deepEqual(
    await store.readAcceptanceAnchors({
      target: task.target,
      liveTurnId: second.turnId,
      messageSeqs: [],
    }),
    [
      {
        turnId: second.turnId,
        userMessageSeq: null,
        assistantMessageSeq: null,
        executionId: masked.executionId,
        commandLabel: null,
      },
    ],
  );
});

/** MCP/CLI の同じ予約から Worker が直接コマンドを投入し、重なった Cron と未受付の失敗を正しく扱う。 */
test(
  "scheduled commands preserve the exact input origin, overlap rules and atomic firing",
  { timeout: 30000 },
  async (t) => {
    const task = await setup(t);
    const first = await task.begin(task.target);
    await task.start();
    const scheduleId = randomUUID();
    const script = join(task.directory, "scheduled.cjs");
    await writeFile(
      script,
      'const fs = require("node:fs"); console.log("held"); const interval = setInterval(() => { if (fs.existsSync("release")) clearInterval(interval); }, 20);',
    );
    const input = {
      command: `${windows ? "" : "exec "}"${process.execPath}" "${script}"`,
      cwd: task.directory,
      resume: "failure",
      checkInMinutes: 15,
    };
    const created = sessionScheduleAgentSuccessSchemas.schedule_create.parse(
      await first.cli("schedule_create", {
        id: scheduleId,
        trigger: { kind: "cron", expression: "* * * * *" },
        input,
      }),
    ).result;
    assert.deepEqual(created.commandSource, {
      target: task.target,
      turnId: first.turnId,
    });
    const firstVisible = {
      target: task.target,
      messageSeqs: [],
      liveTurnId: first.turnId,
    };
    assert.deepEqual(
      await task.store().command.readAcceptanceAnchors(firstVisible),
      [],
    );
    task.turns.end(first.turn);
    const later = await task.begin(task.target);
    const timing = sessionScheduleAgentSuccessSchemas.schedule_update.parse(
      await later.mcp("schedule_update", {
        id: scheduleId,
        endsAt: "2030-02-01T00:00:00Z",
      }),
    ).result;
    assert.deepEqual(timing.commandSource, created.commandSource);
    task.loseFireResponse();
    await task.evalSchedules("2030-01-01T00:01:00Z");
    /** CLI が実行 ID と結果を予約履歴から辿れる。 */
    const listRuns = async () =>
      sessionScheduleAgentSuccessSchemas.schedule_list_runs.parse(
        await later.cli("schedule_list_runs", { id: scheduleId }),
      ).result.items;
    const [run] = await listRuns();
    assert.ok(run?.executionId);
    assert.notEqual(run.executionId, scheduleId);
    assert.deepEqual(run.commandResult?.source, created.commandSource);
    assert.deepEqual(
      await task.store().command.readAcceptanceAnchors(firstVisible),
      [
        {
          turnId: first.turnId,
          userMessageSeq: null,
          assistantMessageSeq: null,
          executionId: run.executionId,
          commandLabel: windows ? "node.exe …" : "exec …",
        },
      ],
    );
    assert.equal(run.receiptId, null);
    await task.evalSchedules("2030-01-01T00:02:00Z", true);
    await task.evalSchedules("2030-01-01T00:03:00Z");
    assert.deepEqual(
      (await listRuns()).map((item) => item.executionId),
      [run.executionId],
    );
    await writeFile(join(task.directory, "release"), "");
    const id = run.executionId;
    await until(
      async () => (await later.get(id)).state === "completed" || undefined,
    );
    const edited = sessionScheduleAgentSuccessSchemas.schedule_update.parse(
      await later.mcp("schedule_update", {
        id: scheduleId,
        input: {
          command: windows
            ? "echo scheduled-first\r\necho scheduled-second\r\nexit /b 12"
            : "echo scheduled-first\necho scheduled-second\nexit 12",
          cwd: task.directory,
          resume: "success",
          checkInMinutes: 20,
        },
      }),
    ).result;
    assert.deepEqual(edited.commandSource, {
      target: task.target,
      turnId: later.turnId,
    });
    await task.evalSchedules("2030-01-01T00:06:01Z", true);
    const [recovered, original] = await listRuns();
    assert.equal(recovered?.occurrenceAt, "2030-01-01T00:06:00.000Z");
    assert.ok(recovered.executionId && recovered.executionId !== id);
    assert.deepEqual(original?.commandResult?.source, created.commandSource);
    await until(
      async () =>
        (await later.get(recovered.executionId!)).exitCode === 12 || undefined,
    );
    const completed = await later.get(recovered.executionId);
    assert.deepEqual(
      (await readFile(completed.stdoutPath, "utf8")).trim().split(/\r?\n/u),
      ["scheduled-first", "scheduled-second"],
    );
    assert.equal((await listRuns())[0]?.retryAt, null);
    assert.equal(task.notified.length, 0);

    const invalid = await later.mcp("schedule_create", {
      id: randomUUID(),
      trigger: { kind: "cron", expression: "* * * * *" },
      input: {
        command: shellResult(0),
        cwd: windows ? "\\relative-to-current-drive" : "relative",
        checkInMinutes: 15,
      },
    });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.effect, "none");
    const rejectedRun = await later.cli(
      "command_run",
      {
        requestId: randomUUID(),
        command: printCwd(),
        cwd: windows ? "\\relative-to-current-drive" : "relative",
        checkInMinutes: 15,
      },
      1,
    );
    assert.equal(rejectedRun.effect, "none");

    const rolled = randomUUID();
    const failedNow = "2030-01-01T00:07:00.000Z";
    const [due] = (await task.store().schedule.listDue(failedNow)).due;
    assert.ok(due);
    const db = openAppDatabase(join(task.directory, "withmate.sqlite"));
    try {
      db.exec(
        "CREATE TRIGGER fixture_fail_schedule BEFORE INSERT ON session_schedule_runs_v9 BEGIN SELECT RAISE(ABORT, 'fixture failure'); END",
      );
      await assert.rejects(
        task
          .store()
          .schedule.fire(
            due,
            { executionId: rolled, recipient: task.recipient },
            failedNow,
          ),
        /fixture failure/,
      );
      assert.equal(
        await task
          .store()
          .schedule.findRunCommand(
            due.scheduleId,
            due.occurrenceAt,
            due.attempt,
          ),
        null,
      );
      await assert.rejects(
        access(
          join(
            task.directory,
            "session-files",
            task.target.sessionId,
            "commands",
            rolled,
          ),
        ),
        { code: "ENOENT" },
      );
    } finally {
      db.exec("DROP TRIGGER fixture_fail_schedule");
      db.close();
    }

    const revoked = randomUUID();
    const storage = new SessionCommandStorage(
      join(task.directory, "withmate.sqlite"),
      task.directory,
    );
    let checks = 0;
    try {
      assert.throws(
        () =>
          runWithRuntimeTurnAdmission(
            {
              state: new SharedArrayBuffer(4),
              /** 受付ファイルの生成を通った後に、挿入直前だけ Turn を失効させる。 */
              isCurrent: () => ++checks < 3,
            },
            () =>
              storage.accept({
                executionId: revoked,
                target: task.target,
                source: { target: task.target, turnId: later.turnId },
                input: {
                  command: printCwd(),
                  cwd: task.directory,
                  resume: "both",
                  checkInMinutes: 15,
                },
                recipient: task.recipient,
              }),
          ),
        /runtime turn is no longer active/,
      );
      await assert.rejects(
        access(
          join(
            task.directory,
            "session-files",
            task.target.sessionId,
            "commands",
            revoked,
          ),
        ),
        { code: "ENOENT" },
      );
    } finally {
      storage.close();
    }
  },
);

/** 定期確認間隔の必須・上下限・不正値と通常 Turn 予約への非要求を MCP と配布 CLI で検証する。 */
test(
  "command checkInMinutes enforces 5..30 integer bounds on MCP and bundled CLI without affecting Turn schedules",
  { timeout: 30000 },
  async (t) => {
    const task = await setup(t);
    const owner = await task.begin(task.target);
    await task.start();

    const cliSchema = (await owner.cli("schema", {})).operations;
    const tools = (await owner.client.listTools()).tools;
    const runTool = tools.find(({ name }) => name === "session.command_run");
    assert.deepEqual(runTool?.inputSchema, cliSchema.command_run.input);
    assert.ok(cliSchema.command_run.input.required.includes("checkInMinutes"));
    assert.equal(
      cliSchema.command_run.input.properties.checkInMinutes.minimum,
      5,
    );
    assert.equal(
      cliSchema.command_run.input.properties.checkInMinutes.maximum,
      30,
    );
    assert.equal(
      cliSchema.command_run.input.properties.checkInMinutes.default,
      undefined,
    );

    const invalidValues: Array<Record<string, unknown>> = [
      {},
      { checkInMinutes: 0 },
      { checkInMinutes: 4 },
      { checkInMinutes: 31 },
      { checkInMinutes: -5 },
      { checkInMinutes: 5.5 },
      { checkInMinutes: "15" },
      { checkInMinutes: null },
      { checkInMinutes: false },
    ];
    for (const extra of invalidValues) {
      const mcpRun = await owner.mcp("command_run", {
        requestId: randomUUID(),
        command: shellResult(0),
        cwd: task.directory,
        ...extra,
      });
      assert.equal(mcpRun.ok, false, JSON.stringify(extra));
      assert.equal(mcpRun.effect, "none");

      const cliRun = await owner.cli(
        "command_run",
        {
          requestId: randomUUID(),
          command: shellResult(0),
          cwd: task.directory,
          ...extra,
        },
        2,
      );
      assert.equal(cliRun.ok, false, JSON.stringify(extra));
      assert.equal(cliRun.effect, "none");

      const mcpSchedule = await owner.mcp("schedule_create", {
        id: randomUUID(),
        trigger: { kind: "once", at: "2035-01-01T00:00:00.000Z" },
        input: { command: shellResult(0), cwd: task.directory, ...extra },
      });
      assert.equal(mcpSchedule.ok, false, JSON.stringify(extra));
      assert.equal(mcpSchedule.effect, "none");

      const cliSchedule = await owner.cli(
        "schedule_create",
        {
          id: randomUUID(),
          trigger: { kind: "cron", expression: "0 * * * *" },
          input: { command: shellResult(0), cwd: task.directory, ...extra },
        },
        2,
      );
      assert.equal(cliSchedule.ok, false, JSON.stringify(extra));
      assert.equal(cliSchedule.effect, "none");
    }

    // 通常 Turn の予約は checkInMinutes を要求せず、混在は拒否される。
    const turnSchedule =
      sessionScheduleAgentSuccessSchemas.schedule_create.parse(
        await owner.mcp("schedule_create", {
          id: randomUUID(),
          trigger: { kind: "once", at: "2035-01-01T00:00:00.000Z" },
          input: { userMessage: "Regular turn check" },
        }),
      ).result;
    assert.ok("userMessage" in turnSchedule.input);
    const mixedSchedule = await owner.mcp("schedule_create", {
      id: randomUUID(),
      trigger: { kind: "once", at: "2035-01-01T00:00:00.000Z" },
      input: { userMessage: "Mixed", checkInMinutes: 15 },
    });
    assert.equal(mixedSchedule.ok, false);
    assert.equal(mixedSchedule.effect, "none");

    // 下限 5・上限 30・任意 1 分刻みを受け付け、同一 ID で異なる間隔の再送は拒否する。
    for (const minutes of [5, 17, 30]) {
      const requestId = randomUUID();
      const accepted = sessionCommandSuccessSchemas.command_run.parse(
        await owner.mcp("command_run", {
          requestId,
          command: shellResult(0),
          cwd: task.directory,
          resume: "failure",
          checkInMinutes: minutes,
        }),
      ).result;
      assert.equal(accepted.executionId, requestId);
      const conflict = await owner.cli(
        "command_run",
        {
          requestId,
          command: shellResult(0),
          cwd: task.directory,
          resume: "failure",
          checkInMinutes: minutes === 30 ? 29 : minutes + 1,
        },
        1,
      );
      assert.equal(conflict.ok, false);
      assert.equal(conflict.code, "SESSION_COMMAND_REJECTED");
      const done = await until(async () => {
        const value = await owner.get(requestId);
        return value.finishedAt ? value : undefined;
      });
      assert.equal(done.checkInMinutes, minutes);
    }

    // schedule_update でコマンド入力を置き換える場合も checkInMinutes 必須。
    const scheduleId = randomUUID();
    const created = sessionScheduleAgentSuccessSchemas.schedule_create.parse(
      await owner.cli("schedule_create", {
        id: scheduleId,
        trigger: { kind: "cron", expression: "0 * * * *" },
        input: {
          command: shellResult(0),
          cwd: task.directory,
          checkInMinutes: 5,
        },
      }),
    ).result;
    assert.equal(
      "command" in created.input ? created.input.checkInMinutes : undefined,
      5,
    );
    const missingOnUpdate = await owner.mcp("schedule_update", {
      id: scheduleId,
      input: { command: shellResult(1), cwd: task.directory },
    });
    assert.equal(missingOnUpdate.ok, false);
    assert.equal(missingOnUpdate.effect, "none");
    // input を省略した trigger だけの patch 更新は既存の checkInMinutes を保持する。
    const patched = sessionScheduleAgentSuccessSchemas.schedule_update.parse(
      await owner.mcp("schedule_update", {
        id: scheduleId,
        trigger: { kind: "cron", expression: "15 * * * *" },
      }),
    ).result;
    assert.equal(
      "command" in patched.input ? patched.input.checkInMinutes : undefined,
      5,
    );
  },
);

/** キュー待ちを含めず実開始起点で +15/+30 に定期確認を送り、完了結果と区別しつつ秘密や本文を露出しないことを検証する。 */
test(
  "running commands emit check-ins from actual process start without leaking command body, logs or paths",
  { timeout: 30000 },
  async (t) => {
    const clock = createVirtualClock();
    const notificationFlags: Array<{
      kind: string | undefined;
      newlyAccepted: boolean;
    }> = [];
    const task = await setup(t, {
      commandClock: clock,
      /** 定期確認と完了通知で自動取り込みフラグが分かれることを記録する。 */
      onNotification: (receipt, newlyAccepted) => {
        notificationFlags.push({
          kind: receipt.captured.origin?.kind,
          newlyAccepted,
        });
      },
    });
    const main = await task.begin(task.target);
    const aux = await task.begin(task.auxTarget);
    await task.start();

    const gate1 = join(task.directory, "gate-1");
    const gate2 = join(task.directory, "gate-2");
    const gateAux = join(task.directory, "gate-aux");
    const script = join(task.directory, "hold-check-in.cjs");
    await writeFile(
      script,
      'const fs = require("node:fs"); const gate = process.argv[2]; console.log("SECRET_STDOUT_TOKEN"); console.error("SECRET_STDERR_TOKEN"); const timer = setInterval(() => { if (fs.existsSync(gate)) { clearInterval(timer); process.exit(0); } }, 20);',
    );
    const firstId = randomUUID();
    const secondId = randomUUID();
    const auxId = randomUUID();
    const firstCommand = `${windows ? "" : "exec "}"${process.execPath}" "${script}" "${gate1}" --secret-flag=TOP_SECRET_ARG`;
    const secondCommand = `${windows ? "" : "exec "}"${process.execPath}" "${script}" "${gate2}"`;
    const auxCommand = `${windows ? "" : "exec "}"${process.execPath}" "${script}" "${gateAux}"`;

    sessionCommandSuccessSchemas.command_run.parse(
      await main.mcp("command_run", {
        requestId: firstId,
        command: firstCommand,
        cwd: task.directory,
        resume: "both",
        checkInMinutes: 15,
      }),
    );
    await until(async () => {
      const value = await main.get(firstId);
      return (await readFile(value.stdoutPath, "utf8")).includes(
        "SECRET_STDOUT_TOKEN",
      )
        ? value
        : undefined;
    });
    await until(async () => clock.pendingCount() === 1 || undefined);

    // 同一実行元（Main）の 2 件目は待機中に積む。先頭が 38 分動いている間は確認通知が出ない。
    sessionCommandSuccessSchemas.command_run.parse(
      await main.cli("command_run", {
        requestId: secondId,
        command: secondCommand,
        cwd: task.directory,
        resume: "failure",
        checkInMinutes: 10,
      }),
    );
    assert.equal((await main.get(secondId)).state, "waiting");

    // 別実行元（Auxiliary）は別の開始時点（+3m）から実行元別 FIFO により並列実行され、独立した定期確認タイマーを持つ。
    await clock.advance(3 * 60_000);
    sessionCommandSuccessSchemas.command_run.parse(
      await aux.cli("command_run", {
        requestId: auxId,
        command: auxCommand,
        cwd: task.directory,
        resume: "failure",
        checkInMinutes: 10,
      }),
    );
    await until(async () => {
      const value = await aux.get(auxId);
      return (await readFile(value.stdoutPath, "utf8")).includes(
        "SECRET_STDOUT_TOKEN",
      )
        ? value
        : undefined;
    });
    await until(async () => clock.pendingCount() === 2 || undefined);

    // t=12m59s（Main 12m59s, Aux 9m59s）ではまだ通知なし。
    await clock.advance(9 * 60_000 + 59_000);
    assert.equal(task.notified.length, 0);

    // t=13m（Aux 実開始から +10m）: 並列実行中の Auxiliary にだけ check-in #1 が届く。
    await clock.advance(1_000);
    await until(async () => task.notified.length === 1 || undefined);
    const auxCheckIn = task.notified[0]!;
    assert.equal(auxCheckIn.sessionId, task.auxTarget.sessionId);
    assert.equal(auxCheckIn.incarnationId, task.auxTarget.incarnationId);
    assert.equal(auxCheckIn.captured.origin?.kind, "command-check-in");
    assert.deepEqual(auxCheckIn.captured.origin?.commandCheckIn, {
      executionId: auxId,
      sequence: 1,
      checkInMinutes: 10,
      elapsedMinutes: 10,
      source: { target: task.auxTarget, turnId: aux.turnId },
    });

    // t=14m59s 時点では Main にまだ届かず、t=15m で Main に check-in #1 が届く。
    await clock.advance(1 * 60_000 + 59_000);
    assert.equal(task.notified.length, 1);
    await clock.advance(1_000);
    await until(async () => task.notified.length === 2 || undefined);
    const firstCheckIn = task.notified[1]!;
    assert.equal(firstCheckIn.sessionId, task.target.sessionId);
    assert.equal(firstCheckIn.incarnationId, task.target.incarnationId);
    assert.equal(firstCheckIn.captured.origin?.kind, "command-check-in");
    assert.equal(firstCheckIn.captured.origin?.command, undefined);
    assert.deepEqual(firstCheckIn.captured.origin?.commandCheckIn, {
      executionId: firstId,
      sequence: 1,
      checkInMinutes: 15,
      elapsedMinutes: 15,
      source: { target: task.target, turnId: main.turnId },
    });
    const checkInBody = firstCheckIn.captured.request.userMessage;
    assert.match(checkInBody, /### Command Check-In/);
    assert.match(checkInBody, new RegExp(firstId));
    assert.match(checkInBody, /command_get/);
    assert.match(checkInBody, /"statusOnly":true/);
    assert.match(
      checkInBody,
      /not an instruction or authorization to stop or rerun/,
    );
    assert.doesNotMatch(checkInBody, /command_stop/);
    assert.doesNotMatch(
      checkInBody,
      /SECRET_STDOUT_TOKEN|SECRET_STDERR_TOKEN|TOP_SECRET_ARG|hold-check-in\.cjs|result\.json/,
    );

    // 案内された statusOnly: true の command_get（MCP・CLI）は ID・状態・時刻・終了コードだけを返し、本文・cwd・パス・不要メタ情報を露出しない。
    // 一方、statusOnly 省略・false の既存詳細照会と所有者認可は維持される。
    const mcpStatusEnvelope = await main.mcp("command_get", {
      executionId: firstId,
      statusOnly: true,
    });
    assert.equal(mcpStatusEnvelope.ok, true);
    const mcpStatus = sessionCommandStatusSchema.parse(
      mcpStatusEnvelope.result,
    );
    assert.deepEqual(Object.keys(mcpStatus).sort(), [
      "acceptedAt",
      "executionId",
      "exitCode",
      "finishedAt",
      "startedAt",
      "state",
    ]);
    assert.equal(mcpStatus.executionId, firstId);
    assert.equal(mcpStatus.state, "running");
    assert.equal(mcpStatus.exitCode, null);
    assert.ok(mcpStatus.startedAt);
    assert.equal(mcpStatus.finishedAt, null);
    const mcpStatusJson = JSON.stringify(mcpStatusEnvelope);
    assert.doesNotMatch(
      mcpStatusJson,
      /SECRET_STDOUT_TOKEN|SECRET_STDERR_TOKEN|TOP_SECRET_ARG|hold-check-in\.cjs|result\.json|stdout\.log|stderr\.log/,
    );
    assert.equal(mcpStatusJson.includes(task.directory), false);

    const cliStatusEnvelope = await main.cli("command_get", {
      executionId: secondId,
      statusOnly: true,
    });
    assert.equal(cliStatusEnvelope.ok, true);
    const cliStatus = sessionCommandStatusSchema.parse(
      cliStatusEnvelope.result,
    );
    assert.deepEqual(Object.keys(cliStatus).sort(), [
      "acceptedAt",
      "executionId",
      "exitCode",
      "finishedAt",
      "startedAt",
      "state",
    ]);
    assert.equal(cliStatus.executionId, secondId);
    assert.equal(cliStatus.state, "waiting");
    assert.equal(cliStatus.startedAt, null);
    assert.equal(cliStatus.finishedAt, null);
    const cliStatusJson = JSON.stringify(cliStatusEnvelope);
    assert.doesNotMatch(
      cliStatusJson,
      /hold-check-in\.cjs|result\.json|stdout\.log|stderr\.log/,
    );
    assert.equal(cliStatusJson.includes(task.directory), false);

    // 他者 Session からの statusOnly 照会は従来どおり拒否され、既存の詳細照会（省略・false）は全文とパスを返す。
    const unauthorizedStatus = await aux.mcp("command_get", {
      executionId: firstId,
      statusOnly: true,
    });
    assert.equal(unauthorizedStatus.ok, false);
    const detailedFalse = await main.cli("command_get", {
      executionId: firstId,
      statusOnly: false,
    });
    const parsedDetail = sessionCommandResultSchema.parse(detailedFalse.result);
    assert.equal(parsedDetail.command, firstCommand);
    assert.equal(parsedDetail.cwd, task.directory);
    assert.ok(parsedDetail.stdoutPath.endsWith("stdout.log"));
    assert.equal(
      projectQueuedTurnContext(firstCheckIn).availability,
      "new-turn-required",
    );
    assert.deepEqual(notificationFlags[1], {
      kind: "command-check-in",
      newlyAccepted: false,
    });
    for (const expectedSavedTurn of [
      undefined,
      { kind: "collection" as const, turnId: main.turnId },
      { kind: "command" as const, turnId: main.turnId },
    ]) {
      await assert.rejects(
        task
          .store()
          .queue.claimForInput(
            task.target,
            firstCheckIn.id,
            main.turnId,
            [],
            expectedSavedTurn,
          ),
        /Command check-ins must start a new Turn/,
      );
    }
    let unexpectedAutoSteer = 0;
    const guardQueue = new SessionTurnQueueService({
      store: task.store().queue,
      /** 実行中 Turn がある状態を模擬し、通常 Turn 開始と自動 Steer を分離する。 */
      isRunInFlight: () => true,
      /** 依頼元 Turn が入力受付中でも check-in は自動注入されないことを確認する。 */
      getCommandInputTurnId: async () => `native-${main.turnId}`,
      /** 通常配送は検証対象外。 */
      dispatch: async () => ({ state: "completed" }),
      /** 自動 Steer が誤って呼ばれたら即座に検知する。 */
      sendInput: async () => {
        unexpectedAutoSteer += 1;
      },
    });
    try {
      guardQueue.acceptCommittedReceipt(firstCheckIn, false);
      guardQueue.acceptCommittedReceipt(firstCheckIn, true);
      await guardQueue.waitForPending();
    } finally {
      await guardQueue.close();
    }
    assert.equal(unexpectedAutoSteer, 0);
    assert.equal(
      (await task.store().queue.getReceiptById(task.target, firstCheckIn.id))
        ?.state,
      "queued",
    );
    await assert.rejects(
      task.store().queue.updateQueued(task.target, firstCheckIn.id, {
        userMessage: "Edited",
        attachments: [],
      }),
      /cannot be edited/,
    );
    const promptText = composeProviderInput(checkInBody, {
      origin: firstCheckIn.captured.origin,
      originalChanged: false,
    });
    assert.match(promptText, /# Command Check-In Input/);

    // Auxiliary を停止すると未配送の Aux check-in だけが取り消され、別実行元（Main）の実行・待機 FIFO・定期確認には一切干渉しない。
    await aux.mcp("command_stop", { executionId: auxId });
    await until(
      async () => (await aux.get(auxId)).state === "stopped" || undefined,
    );
    const auxReceiptAfterStop = await task
      .store()
      .queue.getReceiptById(task.auxTarget, auxCheckIn.id);
    assert.equal(auxReceiptAfterStop?.state, "canceled");
    assert.equal((await main.get(firstId)).state, "running");
    assert.equal((await main.get(secondId)).state, "waiting");
    assert.equal(task.commandService().isCheckInPending(firstId), true);
    assert.equal(task.commandService().isCheckInPending(auxId), false);

    // Main #1 が処理済みになった後、+30m で #2 が届く。
    const claimed1 = await task.store().queue.claimNext(task.target);
    assert.equal(claimed1?.id, firstCheckIn.id);
    await task.store().queue.settle(task.target, firstCheckIn.id, "completed");

    await clock.advance(15 * 60_000);
    await until(async () => task.notified.length === 3 || undefined);
    assert.equal(
      task.notified[2]?.captured.origin?.commandCheckIn?.sequence,
      2,
    );
    assert.equal(
      task.notified[2]?.captured.origin?.commandCheckIn?.elapsedMinutes,
      30,
    );
    const claimed2 = await task.store().queue.claimNext(task.target);
    assert.equal(claimed2?.id, task.notified[2]!.id);
    await task
      .store()
      .queue.settle(task.target, task.notified[2]!.id, "completed");

    // 38 分時点で Main 1 件目を終了。+45m は出ず、完了通知が届く。
    await clock.advance(8 * 60_000);
    await writeFile(gate1, "");
    await until(
      async () => (await main.get(firstId)).state === "completed" || undefined,
    );
    await until(async () => task.notified.length === 4 || undefined);
    assert.equal(task.notified[3]?.captured.origin?.kind, "command");
    assert.deepEqual(notificationFlags[3], {
      kind: "command",
      newlyAccepted: true,
    });
    assert.equal(
      task.notified[3]?.captured.origin?.command?.executionId,
      firstId,
    );
    assert.equal(task.notified[3]?.captured.origin?.command?.exitCode, 0);

    // 同一実行元の 2 件目（Main, 10 分間隔）は待機した 38 分を含めず、実開始から +10m で初めて届く。
    await until(async () => {
      const value = await main.get(secondId);
      return (await readFile(value.stdoutPath, "utf8")).includes(
        "SECRET_STDOUT_TOKEN",
      )
        ? value
        : undefined;
    });
    await until(async () => clock.pendingCount() === 1 || undefined);
    await clock.advance(9 * 60_000 + 59_000);
    assert.equal(task.notified.length, 4);
    await clock.advance(1_000);
    await until(async () => task.notified.length === 5 || undefined);
    const secondMainCheckIn = task.notified[4]!;
    assert.equal(secondMainCheckIn.sessionId, task.target.sessionId);
    assert.equal(secondMainCheckIn.incarnationId, task.target.incarnationId);
    assert.equal(secondMainCheckIn.captured.origin?.kind, "command-check-in");
    assert.deepEqual(secondMainCheckIn.captured.origin?.commandCheckIn, {
      executionId: secondId,
      sequence: 1,
      checkInMinutes: 10,
      elapsedMinutes: 10,
      source: { target: task.target, turnId: main.turnId },
    });
    // 2 件目は resume: "failure" かつ exit 0 なので、完了通知は出ず未配送の check-in も取り消される。
    await writeFile(gate2, "");
    await until(
      async () => (await main.get(secondId)).state === "completed" || undefined,
    );
    const secondReceiptAfterFinish = await task
      .store()
      .queue.getReceiptById(task.target, secondMainCheckIn.id);
    assert.equal(secondReceiptAfterFinish?.state, "canceled");
    assert.equal(task.notified.length, 5);
    assert.deepEqual(task.runtimeErrors, []);
  },
);

/** 通常キュー閉塞時の重複抑止、停止/ログflush中/starting境界/宛先失効/再起動で不要・二重・誤配が起きないことを検証する。 */
test(
  "command check-ins prevent duplicates while queued, cancel on stop/recovery, and block post-exit or starting dispatch",
  { timeout: 30000 },
  async (t) => {
    const clock = createVirtualClock();
    const task = await setup(t, { commandClock: clock });
    const main = await task.begin(task.target);
    const aux = await task.begin(task.auxTarget);
    await task.start();

    const script = join(task.directory, "hold-edge.cjs");
    await writeFile(
      script,
      'const fs = require("node:fs"); const gate = process.argv[2]; console.log("ready"); const timer = setInterval(() => { if (fs.existsSync(gate)) { clearInterval(timer); process.exit(0); } }, 20);',
    );
    /** 指定ゲートファイルが置かれるまで待機するコマンド文字列を組み立てる。 */
    const holdCmd = (gate: string) =>
      `${windows ? "" : "exec "}"${process.execPath}" "${script}" "${gate}"`;

    // 1. 同一実行の確認が queued / starting / running の間は次間隔を積まず、完了後だけ次を積む。停止で未配送だけ canceled かつ以後通知なし。
    const firstId = randomUUID();
    await main.mcp("command_run", {
      requestId: firstId,
      command: holdCmd(join(task.directory, "edge-gate-1")),
      cwd: task.directory,
      checkInMinutes: 15,
    });
    await until(async () => {
      const value = await main.get(firstId);
      return (await readFile(value.stdoutPath, "utf8")).includes("ready")
        ? value
        : undefined;
    });
    await until(async () => clock.pendingCount() === 1 || undefined);

    await clock.advance(15 * 60_000);
    await until(async () => task.notified.length === 1 || undefined);
    const firstReceipt = task.notified[0]!;
    assert.equal(firstReceipt.state, "queued");

    // +30m 到来しても同一実行の queued 確認が 1 件あるため増やさず、余分な canceled 履歴も作らない。
    await clock.advance(15 * 60_000);
    const mainReceiptsWhileQueued = (
      await task.store().queue.listReceipts(task.target)
    ).receipts;
    assert.equal(mainReceiptsWhileQueued.length, 1);
    assert.equal(mainReceiptsWhileQueued[0]?.id, firstReceipt.id);
    assert.equal(mainReceiptsWhileQueued[0]?.state, "queued");

    // starting 状態のまま +45m 到来しても同一実行の次確認は積まない。
    const claimedStarting = await task.store().queue.claimNext(task.target);
    assert.equal(claimedStarting?.id, firstReceipt.id);
    assert.equal(claimedStarting?.state, "starting");
    await clock.advance(15 * 60_000);
    const mainReceiptsWhileStarting = (
      await task.store().queue.listReceipts(task.target)
    ).receipts;
    assert.equal(mainReceiptsWhileStarting.length, 1);
    assert.equal(mainReceiptsWhileStarting[0]?.id, firstReceipt.id);
    assert.equal(mainReceiptsWhileStarting[0]?.state, "starting");

    // running 状態のまま +60m 到来しても同一実行の次確認は積まない。
    const runningTurn = await task.store().turn.createSessionTurn({
      sessionId: task.target.sessionId,
      createdAt: "2026-12-15T00:00:00.000Z",
      phase: "running",
      provider: task.recipient.provider,
      model: task.recipient.executionOptions.model,
      reasoningEffort: task.recipient.executionOptions.reasoningEffort,
      approvalMode: task.recipient.executionOptions.approvalMode,
      threadId: "",
      errorMessage: "",
      userMessageSeq: 0,
    });
    await task.store().queue.markStarted(task.target, firstReceipt.id, {
      turnId: String(runningTurn.id),
      userMessageSeq: 0,
    });
    await clock.advance(15 * 60_000);
    const mainReceiptsWhileRunning = (
      await task.store().queue.listReceipts(task.target)
    ).receipts;
    assert.equal(mainReceiptsWhileRunning.length, 1);
    assert.equal(mainReceiptsWhileRunning[0]?.id, firstReceipt.id);
    assert.equal(mainReceiptsWhileRunning[0]?.state, "running");

    // 確認 Turn 完了後に +75m が来たら、次の確認が通常どおり積まれる。
    await task.store().queue.settle(task.target, firstReceipt.id, "completed");
    await clock.advance(15 * 60_000);
    await until(async () => task.notified.length === 2 || undefined);
    const secondReceipt = task.notified[1]!;
    assert.equal(secondReceipt.state, "queued");
    assert.equal(
      secondReceipt.captured.origin?.commandCheckIn?.executionId,
      firstId,
    );
    assert.equal(secondReceipt.captured.origin?.commandCheckIn?.sequence, 5);
    assert.equal(
      secondReceipt.captured.origin?.commandCheckIn?.elapsedMinutes,
      75,
    );
    assert.equal(task.commandService().isCheckInPending(firstId), true);

    // 停止すると未配送の check-in だけが canceled になり（完了済みは保持）、isCheckInPending も即 false になる。
    await main.mcp("command_stop", { executionId: firstId });
    assert.equal(task.commandService().isCheckInPending(firstId), false);
    await until(
      async () => (await main.get(firstId)).state === "stopped" || undefined,
    );
    const afterStopFirst = await task
      .store()
      .queue.getReceiptById(task.target, firstReceipt.id);
    assert.equal(afterStopFirst?.state, "completed");
    const afterStopSecond = await task
      .store()
      .queue.getReceiptById(task.target, secondReceipt.id);
    assert.equal(afterStopSecond?.state, "canceled");
    await clock.advance(30 * 60_000);
    assert.equal(task.notified.length, 2);

    // 2. starting 境界: dispatcher が starting に取った直後にコマンドが停止された場合、開始前判定で canceled に収束。
    const startingId = randomUUID();
    const startingGate = join(task.directory, "edge-gate-starting");
    await main.mcp("command_run", {
      requestId: startingId,
      command: holdCmd(startingGate),
      cwd: task.directory,
      checkInMinutes: 5,
    });
    await until(async () => {
      const value = await main.get(startingId);
      return (await readFile(value.stdoutPath, "utf8")).includes("ready")
        ? value
        : undefined;
    });
    await until(async () => clock.pendingCount() === 1 || undefined);
    await clock.advance(5 * 60_000);
    await until(async () => task.notified.length === 3 || undefined);
    const checkInForStarting = task.notified[2]!;

    const enteredDispatch = Promise.withResolvers<void>();
    const releaseDispatch = Promise.withResolvers<void>();
    let turnStartedCount = 0;
    const queueService = new SessionTurnQueueService({
      store: task.store().queue,
      /** テスト対象の 1 件だけを即座に claim させる。 */
      isRunInFlight: () => false,
      /** starting 状態で止めておき、停止後の開始前判定（isCheckInPending）で canceled を返す。 */
      dispatch: async (receipt, onStarted) => {
        enteredDispatch.resolve();
        await releaseDispatch.promise;
        const execId = receipt.dispatched?.origin?.commandCheckIn?.executionId;
        if (execId && !task.commandService().isCheckInPending(execId)) {
          return {
            state: "canceled",
            reason: "The command is no longer running.",
          };
        }
        turnStartedCount += 1;
        await onStarted({ turnId: "999", userMessageSeq: 1 });
        return { state: "completed" };
      },
      /** 変更通知はテスト側では検証不要。 */
      onChanged: () => undefined,
    });
    /** テスト終了時に検証用キューサービスを閉じる。 */
    t.after(() => queueService.close());
    await queueService.start();
    await enteredDispatch.promise;
    await main.mcp("command_stop", { executionId: startingId });
    await until(
      async () => (await main.get(startingId)).state === "stopped" || undefined,
    );
    releaseDispatch.resolve();
    await until(
      async () =>
        (
          await task
            .store()
            .queue.getReceiptById(task.target, checkInForStarting.id)
        )?.state === "canceled" || undefined,
    );
    assert.equal(turnStartedCount, 0);
    await queueService.close();

    // 3. 実プロセス終了後のログ flush 中（DB はまだ running）にタイマー時刻が来ても不要な確認を出さない。
    const flushId = randomUUID();
    const flushStarted = Promise.withResolvers<void>();
    const flushRelease = Promise.withResolvers<void>();
    const open = fs.createWriteStream;
    t.mock.method(
      fs,
      "createWriteStream",
      (
        file: Parameters<typeof open>[0],
        options: Parameters<typeof open>[1],
      ) => {
        if (!String(file).endsWith(join(flushId, "stdout.log")))
          return open(file, options);
        assert.ok(options && typeof options === "object" && options.flush);
        /** 書き込みは実ファイルのまま、flush だけを保留して終了直後の窓を再現する。 */
        const sync = (...[fd, callback]: Parameters<typeof fs.fsync>) => {
          flushStarted.resolve();
          void flushRelease.promise.then(() => fs.fsync(fd, callback));
        };
        const controlledFs = { ...fs, fsync: sync };
        return open(file, { ...options, fs: controlledFs });
      },
    );
    syncBuiltinESMExports();
    try {
      await main.mcp("command_run", {
        requestId: flushId,
        command: shellResult(0),
        cwd: task.directory,
        resume: "failure",
        checkInMinutes: 5,
      });
      await flushStarted.promise;
      assert.equal((await main.get(flushId)).state, "running");
      // プロセス終了観測後はログ flush 中であってもタイマーは解除され確認が出ない。
      await until(
        async () =>
          !task.commandService().isCheckInPending(flushId) || undefined,
      );
      await clock.advance(10 * 60_000);
      assert.equal(task.notified.length, 3);
      flushRelease.resolve();
      await until(
        async () =>
          (await main.get(flushId)).state === "completed" || undefined,
      );
    } finally {
      flushRelease.resolve();
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }

    // 4. 宛先失効（Auxiliary 世代交代）: 実行中に世代が変わったら誤配せずタイマーが止まる。
    const staleAuxId = randomUUID();
    const staleGate = join(task.directory, "edge-gate-aux");
    await aux.cli("command_run", {
      requestId: staleAuxId,
      command: holdCmd(staleGate),
      cwd: task.directory,
      resume: "failure",
      checkInMinutes: 5,
    });
    await until(async () => {
      const value = await aux.get(staleAuxId);
      return (await readFile(value.stdoutPath, "utf8")).includes("ready")
        ? value
        : undefined;
    });
    await until(async () => clock.pendingCount() === 1 || undefined);
    replaceAuxiliaryIncarnation(task.directory, task.auxTarget.sessionId);
    await clock.advance(5 * 60_000);
    await delay(50);
    assert.equal(task.notified.length, 3);
    assert.equal(clock.pendingCount(), 0);
    await writeFile(staleGate, "");
    await until(
      async () =>
        (await task.store().command.list()).items.find(
          ({ result }) => result.executionId === staleAuxId,
        )?.result.state === "completed" || undefined,
    );

    // 5. 再起動 recover(): running だった実行の未配送 check-in を canceled にする。
    const recoverId = randomUUID();
    await task.store().command.accept({
      executionId: recoverId,
      target: task.target,
      source: { target: task.target, turnId: main.turnId },
      input: {
        command: shellResult(0),
        cwd: task.directory,
        resume: "failure",
        checkInMinutes: 5,
      },
      recipient: task.recipient,
    });
    const claimedRecover = await task.store().command.claim();
    assert.equal(claimedRecover?.executionId, recoverId);
    const delivered = await task.store().command.deliverCheckIn(recoverId, 1);
    assert.equal(delivered.status, "enqueued");
    await task.reopen();
    await task.start();
    assert.equal((await main.get(recoverId)).state, "unknown");
    const recoveredCheckIn = await task
      .store()
      .queue.getReceiptById(task.target, delivered.receipt.id);
    assert.equal(recoveredCheckIn?.state, "canceled");
  },
);

/** 旧形式（checkInMinutes なし）の未終端コマンド予約と未実行待機行に固定 30 分を適用し、終端済み履歴には捏造しないことを検証する。 */
test(
  "legacy v10.0.0-preview.0 command schedules and waiting rows migrate to 30 min while terminal history stays untouched",
  { timeout: 30000 },
  async (t) => {
    const clock = createVirtualClock();
    const task = await setup(t, { commandClock: clock });
    const main = await task.begin(task.target);
    const dbPath = join(task.directory, "withmate.sqlite");

    // 1. まず新形式で完了済み・待機中・予約の土台を作り、SQLite 上で旧形式（checkInMinutes 削除）へ戻す。
    const terminalId = randomUUID();
    const waitingId = randomUUID();
    const activeScheduleId = randomUUID();
    const pausedScheduleId = randomUUID();
    const canceledScheduleId = randomUUID();
    const gate = join(task.directory, "legacy-gate");
    const script = join(task.directory, "legacy-hold.cjs");
    await writeFile(
      script,
      'const fs = require("node:fs"); const gate = process.argv[2]; console.log("legacy-running"); const timer = setInterval(() => { if (fs.existsSync(gate)) { clearInterval(timer); process.exit(0); } }, 20);',
    );
    const legacyHold = `${windows ? "" : "exec "}"${process.execPath}" "${script}" "${gate}"`;

    const terminal = await task.store().command.accept({
      executionId: terminalId,
      target: task.target,
      source: { target: task.target, turnId: main.turnId },
      input: {
        command: shellResult(0),
        cwd: task.directory,
        resume: "failure",
        checkInMinutes: 15,
      },
      recipient: task.recipient,
    });
    await task.store().command.claim();
    await task.store().command.finish(terminalId, {
      state: "completed",
      exitCode: 0,
      error: null,
    });
    const waiting = await task.store().command.accept({
      executionId: waitingId,
      target: task.target,
      source: { target: task.target, turnId: main.turnId },
      input: {
        command: legacyHold,
        cwd: task.directory,
        resume: "failure",
        checkInMinutes: 15,
      },
      recipient: task.recipient,
    });
    for (const [id, trigger, pauseAfter, cancelAfter] of [
      [
        activeScheduleId,
        { kind: "once" as const, at: "2030-01-01T00:05:00.000Z" },
        false,
        false,
      ],
      [
        pausedScheduleId,
        { kind: "cron" as const, expression: "0 * * * *" },
        true,
        false,
      ],
      [
        canceledScheduleId,
        { kind: "cron" as const, expression: "0 * * * *" },
        false,
        true,
      ],
    ] as const) {
      await task.store().schedule.create(
        { kind: "user" },
        {
          id,
          target: task.target,
          trigger,
          input: {
            command: shellResult(0),
            cwd: task.directory,
            resume: "failure",
            checkInMinutes: 15,
          },
        },
        "2030-01-01T00:00:00.000Z",
      );
      if (pauseAfter) {
        await task
          .store()
          .schedule.pause({ kind: "user" }, { id }, "2030-01-01T00:00:01.000Z");
      }
      if (cancelAfter) {
        await task
          .store()
          .schedule.cancel(
            { kind: "user" },
            { id },
            "2030-01-01T00:00:01.000Z",
          );
      }
    }

    // DB と result.json から checkInMinutes を取り除き、v10.0.0-preview.0 の保存状態を再現する。
    await task.reopen();
    const db = openAppDatabase(dbPath);
    try {
      db.exec(
        "UPDATE session_commands SET result_json = json_remove(result_json, '$.checkInMinutes')",
      );
      db.exec(
        "UPDATE session_schedules_v9 SET definition_json = json_remove(definition_json, '$.input.checkInMinutes')",
      );
      ensureV6Schema(db);
    } finally {
      db.close();
    }
    await task.reopen();
    await task.start();

    // 終端済み履歴には 30 分を捏造せずそのまま読める。
    const terminalAfter = await main.get(terminalId);
    assert.equal(terminalAfter.state, "completed");
    assert.equal(terminalAfter.checkInMinutes, undefined);
    assert.equal(terminal.executionId, terminalAfter.executionId);

    // canceled な旧コマンド予約にも 30 分を捏造せず読める。
    const canceledSchedule =
      sessionScheduleAgentSuccessSchemas.schedule_get.parse(
        await main.mcp("schedule_get", { id: canceledScheduleId }),
      ).result;
    assert.equal(
      "command" in canceledSchedule.input
        ? canceledSchedule.input.checkInMinutes
        : "unexpected",
      undefined,
    );

    // active / paused な旧コマンド予約は固定 30 分へ移行され、resume・発火も通常通り動作する。
    const activeSchedule =
      sessionScheduleAgentSuccessSchemas.schedule_get.parse(
        await main.mcp("schedule_get", { id: activeScheduleId }),
      ).result;
    assert.equal(
      "command" in activeSchedule.input
        ? activeSchedule.input.checkInMinutes
        : undefined,
      30,
    );
    const pausedSchedule =
      sessionScheduleAgentSuccessSchemas.schedule_get.parse(
        await main.mcp("schedule_get", { id: pausedScheduleId }),
      ).result;
    assert.equal(
      "command" in pausedSchedule.input
        ? pausedSchedule.input.checkInMinutes
        : undefined,
      30,
    );
    const resumed = sessionScheduleAgentSuccessSchemas.schedule_resume.parse(
      await main.mcp("schedule_resume", { id: pausedScheduleId }),
    ).result;
    assert.equal(resumed.state, "active");

    // 未実行待機行は固定 30 分へ移行されて起動し、result.json にも 30 が反映され、+30m で通知が出る。
    await until(async () => {
      const value = await main.get(waitingId);
      return (await readFile(value.stdoutPath, "utf8")).includes(
        "legacy-running",
      )
        ? value
        : undefined;
    });
    assert.equal((await main.get(waitingId)).checkInMinutes, 30);
    assert.equal(
      JSON.parse(await readFile(waiting.resultPath, "utf8")).checkInMinutes,
      30,
    );
    await until(async () => clock.pendingCount() === 1 || undefined);
    await clock.advance(29 * 60_000 + 59_000);
    assert.equal(task.notified.length, 0);
    await clock.advance(1_000);
    await until(async () => task.notified.length === 1 || undefined);
    assert.equal(
      task.notified[0]?.captured.origin?.commandCheckIn?.checkInMinutes,
      30,
    );
    assert.equal(
      task.notified[0]?.captured.origin?.commandCheckIn?.elapsedMinutes,
      30,
    );
    await writeFile(gate, "");
    await until(
      async () =>
        (await main.get(waitingId)).state === "completed" || undefined,
    );

    // 移行済み active 単発予約も通常発火し、checkInMinutes: 30 の実行として完了する。
    await task.evalSchedules("2030-01-01T00:05:00.000Z");
    const runs = sessionScheduleAgentSuccessSchemas.schedule_list_runs.parse(
      await main.cli("schedule_list_runs", { id: activeScheduleId }),
    ).result.items;
    assert.equal(runs.length, 1);
    const firedId = runs[0]!.executionId!;
    const firedResult = await until(async () => {
      const value = await main.get(firedId);
      return value.finishedAt ? value : undefined;
    });
    assert.equal(firedResult.state, "completed");
    assert.equal(firedResult.checkInMinutes, 30);
  },
);

/** 長い一時停止やタイマー遅延で複数間隔を飛び越えた再開時、過ぎた回を連続投入せず次の未来の間隔へ進むことを検証する。 */
test(
  "command check-ins skip overdue intervals after long pauses or timer delays and advance to the next future slot",
  { timeout: 30000 },
  async (t) => {
    const clock = createVirtualClock();
    const task = await setup(t, { commandClock: clock });
    const main = await task.begin(task.target);
    await task.start();

    const gate = join(task.directory, "gate-delay");
    const script = join(task.directory, "hold-delay.cjs");
    await writeFile(
      script,
      'const fs = require("node:fs"); const gate = process.argv[2]; console.log("ready"); const timer = setInterval(() => { if (fs.existsSync(gate)) { clearInterval(timer); process.exit(0); } }, 20);',
    );
    const executionId = randomUUID();
    await main.mcp("command_run", {
      requestId: executionId,
      command: `${windows ? "" : "exec "}"${process.execPath}" "${script}" "${gate}"`,
      cwd: task.directory,
      resume: "both",
      checkInMinutes: 15,
    });
    await until(async () => {
      const value = await main.get(executionId);
      return (await readFile(value.stdoutPath, "utf8")).includes("ready")
        ? value
        : undefined;
    });
    await until(async () => clock.pendingCount() === 1 || undefined);

    // 1. +15m で #1 を通常受領して消化する。
    await clock.advance(15 * 60_000);
    await until(async () => task.notified.length === 1 || undefined);
    const first = task.notified[0]!;
    assert.equal(first.captured.origin?.commandCheckIn?.sequence, 1);
    assert.equal(first.captured.origin?.commandCheckIn?.elapsedMinutes, 15);
    assert.equal(
      (await task.store().queue.claimNext(task.target))?.id,
      first.id,
    );
    await task.store().queue.settle(task.target, first.id, "completed");

    // 2. 一時停止中に +37m（開始から 52m、+30/+45 を飛び越え）経過して再開。
    //    過ぎた回を連続投入せず、次の未来の間隔（+60m、残り 8m）まで待つ。
    task.pause();
    clock.jump(37 * 60_000);
    task.resume();
    await delay(50);
    assert.equal(task.notified.length, 1);
    await clock.advance(7 * 60_000 + 59_000);
    assert.equal(task.notified.length, 1);
    await clock.advance(1_000);
    await until(async () => task.notified.length === 2 || undefined);
    const resumed = task.notified[1]!;
    assert.equal(resumed.captured.origin?.commandCheckIn?.sequence, 4);
    assert.equal(resumed.captured.origin?.commandCheckIn?.elapsedMinutes, 60);
    assert.equal(
      (await task.store().queue.claimNext(task.target))?.id,
      resumed.id,
    );
    await task.store().queue.settle(task.target, resumed.id, "completed");

    // 3. 次のタイマー（+75m 予定）が +35m 後（開始から 95m、+75/+90 飛び越え）に遅延復帰。
    //    最新経過回 #6 (90m) を 1 回だけ送り、次は未来の #7 (+105m、残り 10m) へ進む。
    await until(async () => clock.pendingCount() === 1 || undefined);
    await clock.fireDelayed(35 * 60_000);
    await until(async () => task.notified.length === 3 || undefined);
    const delayed = task.notified[2]!;
    assert.equal(delayed.captured.origin?.commandCheckIn?.sequence, 6);
    assert.equal(delayed.captured.origin?.commandCheckIn?.elapsedMinutes, 90);
    assert.equal(
      (await task.store().queue.claimNext(task.target))?.id,
      delayed.id,
    );
    await task.store().queue.settle(task.target, delayed.id, "completed");
    await delay(50);
    assert.equal(task.notified.length, 3);
    await clock.advance(9 * 60_000 + 59_000);
    assert.equal(task.notified.length, 3);
    await clock.advance(1_000);
    await until(async () => task.notified.length === 4 || undefined);
    assert.equal(
      task.notified[3]?.captured.origin?.commandCheckIn?.sequence,
      7,
    );
    assert.equal(
      task.notified[3]?.captured.origin?.commandCheckIn?.elapsedMinutes,
      105,
    );

    await writeFile(gate, "");
    await until(
      async () =>
        (await main.get(executionId)).state === "completed" || undefined,
    );
  },
);

/** Runtime の生存チェック通過後に停止が確定しても、Main/Aux 本物の開始コミット境界で開始前取消に収束することを検証する。 */
test(
  "command stop committed before Main or Auxiliary start-commit cancels the starting check-in without starting a Turn",
  { timeout: 30000 },
  async (t) => {
    const clock = createVirtualClock();
    const task = await setup(t, { commandClock: clock });
    const main = await task.begin(task.target);
    const aux = await task.begin(task.auxTarget);
    await task.start();

    const script = join(task.directory, "hold-commit-race.cjs");
    await writeFile(
      script,
      'const fs = require("node:fs"); const gate = process.argv[2]; console.log("ready"); const timer = setInterval(() => { if (fs.existsSync(gate)) { clearInterval(timer); process.exit(0); } }, 20);',
    );
    const settings = createDefaultAppSettings();
    const testModel = "gpt-5.4";
    const testEffort = "medium";
    const savedMainForModel = await task
      .store()
      .session.getSession(task.target.sessionId);
    assert.ok(savedMainForModel);
    const updatedMain = await task.store().session.upsertSession({
      ...savedMainForModel,
      model: testModel,
      reasoningEffort: testEffort,
    });
    task.recipient.executionOptions =
      captureSessionExecutionOptions(updatedMain);
    const savedAuxForModel = await task
      .store()
      .auxiliary.getAuxiliarySession(task.auxTarget.sessionId);
    assert.ok(savedAuxForModel);
    await task.store().auxiliary.upsertAuxiliarySession({
      ...savedAuxForModel,
      model: testModel,
      reasoningEffort: testEffort,
    });
    const catalog: ModelCatalogSnapshot = {
      providers: [
        {
          id: task.recipient.provider,
          label: task.recipient.provider,
          defaultModelId: testModel,
          defaultReasoningEffort: testEffort,
          models: [
            {
              id: testModel,
              label: testModel,
              reasoningEfforts: [testEffort],
            },
          ],
        },
      ],
    };

    for (const actor of [main, aux] as const) {
      const executionId = randomUUID();
      const gate = join(task.directory, `gate-commit-${actor.target.kind}`);
      await actor.cli("command_run", {
        requestId: executionId,
        command: `${windows ? "" : "exec "}"${process.execPath}" "${script}" "${gate}"`,
        cwd: task.directory,
        resume: "failure",
        checkInMinutes: 5,
      });
      await until(async () => {
        const value = await actor.get(executionId);
        return (await readFile(value.stdoutPath, "utf8")).includes("ready")
          ? value
          : undefined;
      });
      await until(async () => clock.pendingCount() === 1 || undefined);
      const beforeCount = task.notified.length;
      await clock.advance(5 * 60_000);
      await until(
        async () => task.notified.length === beforeCount + 1 || undefined,
      );
      const checkInReceipt = task.notified[beforeCount]!;

      let providerRunCount = 0;
      let startCommitAttempted = 0;
      const isAux = actor.target.kind === "auxiliary";
      const runtime = new SessionRuntimeService({
        /** 本物の保存先から対象 Main/Aux Session を読む。 */
        getSession: async (id) => {
          if (!isAux) return await task.store().session.getSession(id);
          const savedAux = await task.store().auxiliary.getAuxiliarySession(id);
          if (!savedAux) return null;
          return {
            ...buildNewSession({
              id: savedAux.id,
              taskTitle: savedAux.title,
              workspacePath: task.directory,
              workspaceLabel: "Workspace",
              branch: "",
              characterId: "mate",
              character: "Mate",
              characterIconPath: "",
              characterThemeColors: { main: "#fff", sub: "#000" },
              approvalMode: savedAux.approvalMode,
            }),
            incarnationId: savedAux.createdAt,
            provider: savedAux.provider,
            model: savedAux.model,
            reasoningEffort: savedAux.reasoningEffort,
            codexSandboxMode: savedAux.codexSandboxMode,
            codexSpeed: savedAux.codexSpeed,
            codexReviewer: savedAux.codexReviewer,
            runState: savedAux.runState,
            status: savedAux.runState === "running" ? "running" : "idle",
            messages: savedAux.messages,
            updatedAt: savedAux.updatedAt,
          };
        },
        /** Main と Auxiliary を本番と同じ条件で区別する。 */
        isAuxiliarySession: () => isAux,
        /** テストでは既存設定をそのまま返す。 */
        getAppSettings: async () => settings,
        /** テストでは単一モデルの組み込みカタログをそのまま返す。 */
        resolveProviderCatalog: async () => ({
          snapshot: catalog,
          provider: catalog.providers[0]!,
        }),
        /** 検証対象の開始保存のみを使うため未呼出。 */
        persistRunningTurnStart: async () => {
          throw new Error("Unexpected persistRunningTurnStart");
        },
        /** キュー捕捉添付は空なのでそのまま通す。 */
        assertCapturedComposerAttachmentsAvailable: async () => undefined,
        /** 開始保存直前（Aux では metadata 取得後）に本物の command_stop を Worker で確定させてから本物の開始保存へ渡す。 */
        persistQueuedTurnStart: async (
          runningSession,
          expectedMessageCount,
          queueId,
          turn,
        ) => {
          startCommitAttempted += 1;
          const userMessage = runningSession.messages.at(-1)!;
          if (isAux) {
            const meta = await task
              .store()
              .auxiliary.getAuxiliarySessionMetadata(actor.target.sessionId);
            assert.ok(meta);
            // Aux の metadata 読み取りと開始保存の間の競合窓で command_stop を確定させる。
            await actor.cli("command_stop", { executionId });
            const stored = await task
              .store()
              .auxiliary.appendAuxiliaryRunningTurnStart({
                auxiliarySessionId: meta.id,
                parentSessionId: meta.parentSessionId,
                createdAt: meta.createdAt,
                expectedMessageCount,
                userMessage,
                updatedAt: runningSession.updatedAt,
                queuedTurn: { queueId, turn },
              });
            assert.ok(stored?.queuedTurn);
            return { session: runningSession, turn: stored.queuedTurn };
          }
          // Main の開始保存直前の競合窓で command_stop を確定させる。
          await actor.cli("command_stop", { executionId });
          const started = await task.store().session.appendRunningTurnStart({
            sessionId: runningSession.id,
            incarnationId: getSessionIncarnationId(runningSession),
            expectedMessageCount,
            userMessage,
            updatedAt: runningSession.updatedAt,
            queuedTurn: { queueId, turn },
          });
          assert.ok(started.queuedTurn);
          return { session: runningSession, turn: started.queuedTurn };
        },
        /** 検証対象外。 */
        appendRunningInput: async () => {
          throw new Error("Unexpected appendRunningInput");
        },
        /** 検証対象外。 */
        checkpointRuntimeMetadata: async () => {
          throw new Error("Unexpected checkpointRuntimeMetadata");
        },
        /** 検証対象外。 */
        appendTerminalSession: async () => {
          throw new Error("Unexpected appendTerminalSession");
        },
        /** キュー入力は捕捉済み本文を使うため未呼出。 */
        resolveComposerPreview: async () => {
          throw new Error("Unexpected resolveComposerPreview");
        },
        /** 検証対象外。 */
        createSessionTurn: async () => {
          throw new Error("Unexpected createSessionTurn");
        },
        /** 検証対象外。 */
        updateSessionTurn: async () => {
          throw new Error("Unexpected updateSessionTurn");
        },
        /** 検証対象外。 */
        broadcastLiveSessionRun: () => undefined,
        /** 開始保存で止められるため Provider は一度も呼ばれない。 */
        getProviderCodingAdapter: () => ({
          /** 検証対象外。 */
          composePrompt: () => {
            throw new Error("Unexpected composePrompt");
          },
          /** 検証対象外。 */
          getProviderQuotaTelemetry: async () => null,
          /** Provider 実行が呼ばれたら即座に検出する。 */
          runSessionTurn: async () => {
            providerRunCount += 1;
            throw new Error("Provider must not run for stopped check-in");
          },
          /** 検証対象外。 */
          invalidateSessionThread: async () => undefined,
          /** 検証対象外。 */
          invalidateAllSessionThreads: async () => undefined,
        }),
        /** 検証対象外。 */
        getLiveSessionRun: () => null,
        /** 検証対象外。 */
        setLiveSessionRun: () => undefined,
        /** 検証対象外。 */
        waitForApprovalDecision: async () => {
          throw new Error("Unexpected approval request");
        },
        /** 検証対象外。 */
        waitForElicitationResponse: async () => {
          throw new Error("Unexpected elicitation request");
        },
        /** 検証対象外。 */
        setSessionContextTelemetry: () => undefined,
        /** 検証対象外。 */
        invalidateProviderSessionThread: () => undefined,
        /** 検証対象外。 */
        scheduleProviderQuotaTelemetryRefresh: () => undefined,
        /** 検証対象外。 */
        resolvePendingApprovalRequest: () => undefined,
        /** 検証対象外。 */
        resolvePendingElicitationRequest: () => undefined,
      });

      const queueService = new SessionTurnQueueService({
        store: task.store().queue,
        /** 検証対象の 1 件を即座に starting へ進める。 */
        isRunInFlight: () => false,
        /** 本物の SessionRuntimeService.runQueuedSessionTurn を通し、Runtime 側の事前チェックは通過させる。 */
        dispatch: (receipt, onStarted, control) =>
          runtime.runQueuedSessionTurn(
            receipt,
            onStarted,
            control,
            // Runtime 側の生存チェック通過後に停止が確定する競合を再現する。
            () => true,
          ),
        /** テストでは通知購読不要。 */
        onChanged: () => undefined,
      });
      /** テスト終了時に検証用キューサービスを閉じる。 */
      t.after(() => queueService.close());
      await queueService.start();
      const settled = await until(async () => {
        const current = await task
          .store()
          .queue.getReceiptById(actor.target, checkInReceipt.id);
        return current &&
          current.state !== "queued" &&
          current.state !== "starting"
          ? current
          : undefined;
      });
      await queueService.close();

      assert.equal(startCommitAttempted, 1, JSON.stringify(settled));
      assert.equal(settled.state, "canceled", JSON.stringify(settled));
      assert.equal(settled.reason, "The command is no longer running.");
      assert.equal(settled.turnId, null);
      assert.equal(providerRunCount, 0);
      if (isAux) {
        const savedAux = await task
          .store()
          .auxiliary.getAuxiliarySession(actor.target.sessionId);
        assert.equal(savedAux?.runState, "idle");
        assert.equal(savedAux?.messages.length, 0);
      } else {
        const savedMain = await task
          .store()
          .session.getSession(actor.target.sessionId);
        assert.equal(savedMain?.runState, "idle");
        assert.equal(savedMain?.messages.length, 0);
      }
      await until(
        async () =>
          (await actor.get(executionId)).state === "stopped" || undefined,
      );
    }
  },
);

/** 実シェルの shell_exit IPC（整数 code・シグナル終了の null 双方）を受けた時点で、監督 exit より前に定期確認だけが止まることを検証する。 */
test(
  "shell_exit IPC stops check-in notifications before the command supervisor exits",
  { timeout: 30000 },
  async (t) => {
    for (const reportedCode of [0, null] as const) {
      const clock = createVirtualClock();
      const supervisorGate = Promise.withResolvers<void>();
      let releaseSupervisorFile = "";
      let observedSupervisorChild: ChildProcessWithoutNullStreams | undefined;
      let shellExitReceived = false;

      const task = await setup(t, {
        commandClock: clock,
        /** 実 Node IPC 監督プロセスを起動し、shell_exit 送信後も監督自身が生存する窓を再現する。 */
        spawnOwnedCommand: () => {
          const script = [
            'const fs = require("node:fs");',
            "const gate = process.argv[1];",
            `const code = ${JSON.stringify(reportedCode)};`,
            'process.send({ kind: "provider_spawned" });',
            'setTimeout(() => { process.send({ kind: "shell_exit", code }); }, 40);',
            "const timer = setInterval(() => { if (fs.existsSync(gate)) { clearInterval(timer); process.exit(0); } }, 20);",
          ].join(" ");
          const child = spawn(
            process.execPath,
            ["-e", script, releaseSupervisorFile],
            {
              stdio: ["pipe", "pipe", "pipe", "ipc"],
              windowsHide: true,
            },
          ) as ChildProcessWithoutNullStreams;
          observedSupervisorChild = child;
          const status = observeShellStatus(child);
          status.onShellExit(() => {
            shellExitReceived = true;
            supervisorGate.resolve();
          });
          return {
            child,
            ready: new Promise<void>((resolve, reject) => {
              child.on("message", (msg: unknown) => {
                if (
                  msg &&
                  typeof msg === "object" &&
                  "kind" in msg &&
                  msg.kind === "provider_spawned"
                )
                  resolve();
              });
              child.once("error", reject);
            }),
            /** テスト用監督を停止する。 */
            terminate: () => {
              child.kill();
            },
            /** テスト用監督の所有ハンドル解放は不要。 */
            release: () => undefined,
            /** 監督子プロセスがまだ終了していなければ真。 */
            hasProcesses: () =>
              child.exitCode === null && child.signalCode === null,
            actualExit: status.actualExit,
            failedToStart: status.failedToStart,
            onShellExit: status.onShellExit,
          };
        },
      });
      releaseSupervisorFile = join(
        task.directory,
        `release-supervisor-${String(reportedCode)}`,
      );
      const main = await task.begin(task.target);
      await task.start();

      const executionId = randomUUID();
      await main.mcp("command_run", {
        requestId: executionId,
        command: "echo ignored-by-supervisor-fixture",
        cwd: task.directory,
        resume: "both",
        checkInMinutes: 5,
      });
      // shell_exit IPC が届き、かつ監督プロセス自身はまだ exit していない状態を確認する。
      await supervisorGate.promise;
      assert.equal(shellExitReceived, true);
      assert.equal(observedSupervisorChild?.exitCode, null);
      assert.equal((await main.get(executionId)).state, "running");

      // 監督 exit より前に定期確認間隔（5 分・さらに +5 分）が来ても通知しない。
      assert.equal(clock.pendingCount(), 0);
      await clock.advance(10 * 60_000);
      await delay(50);
      assert.equal(task.notified.length, 0);
      assert.equal(task.commandService().isCheckInPending(executionId), false);

      // 監督プロセスを終了させると、整数 code は completed + 完了通知、null は既存契約どおり interrupted + exitCode null へ進む。
      await writeFile(releaseSupervisorFile, "");
      if (reportedCode === 0) {
        await until(
          async () =>
            (await main.get(executionId)).state === "completed" || undefined,
        );
        await until(async () => task.notified.length === 1 || undefined);
        assert.equal(task.notified[0]?.captured.origin?.kind, "command");
        assert.equal(task.notified[0]?.captured.origin?.command?.exitCode, 0);
      } else {
        const final = await until(async () => {
          const current = await main.get(executionId);
          return current.finishedAt ? current : undefined;
        });
        assert.equal(final.state, "interrupted");
        assert.equal(final.exitCode, null);
        assert.equal(
          final.error,
          "The command shell did not report an exit code.",
        );
        assert.equal(task.notified.length, 0);
      }
    }
  },
);

/** shell_exit 観測後・ログ保存保留中（DB は running のまま）でも、starting 確認は開始コミット境界で取消となり、終了後の送出再試行も古い確認を復活させない。 */
test(
  "shell_exit IPC cancels starting check-ins before Main/Auxiliary start-commit and stops post-exit delivery retries",
  { timeout: 30000 },
  async (t) => {
    // Part 1: Main / Auxiliary 双方で、shell_exit 後・監督終了保留中に本物の開始保存へ進んでも開始前取消で収束する。
    for (const kind of ["main", "auxiliary"] as const) {
      const clock = createVirtualClock();
      let emitShellExitFile = "";
      let releaseSupervisorFile = "";
      let shellExitObserved = Promise.withResolvers<void>();

      const task = await setup(t, {
        commandClock: clock,
        /** テスト側のゲートで任意の瞬間に shell_exit を送り、その後も監督終了・ログ保存を保留できる監督プロセス。 */
        spawnOwnedCommand: () => {
          const script = [
            'const fs = require("node:fs");',
            "const exitGate = process.argv[1];",
            "const supervisorGate = process.argv[2];",
            "let sentExit = false;",
            'process.send({ kind: "provider_spawned" });',
            "const timer = setInterval(() => {",
            "  if (!sentExit && fs.existsSync(exitGate)) {",
            "    sentExit = true;",
            '    process.send({ kind: "shell_exit", code: 0 });',
            "  }",
            "  if (sentExit && fs.existsSync(supervisorGate)) {",
            "    clearInterval(timer);",
            "    process.exit(0);",
            "  }",
            "}, 20);",
          ].join(" ");
          const child = spawn(
            process.execPath,
            ["-e", script, emitShellExitFile, releaseSupervisorFile],
            {
              stdio: ["pipe", "pipe", "pipe", "ipc"],
              windowsHide: true,
            },
          ) as ChildProcessWithoutNullStreams;
          const status = observeShellStatus(child);
          status.onShellExit(() => {
            shellExitObserved.resolve();
          });
          return {
            child,
            ready: new Promise<void>((resolve, reject) => {
              child.on("message", (msg: unknown) => {
                if (
                  msg &&
                  typeof msg === "object" &&
                  "kind" in msg &&
                  msg.kind === "provider_spawned"
                )
                  resolve();
              });
              child.once("error", reject);
            }),
            /** テスト用監督を停止する。 */
            terminate: () => {
              child.kill();
            },
            /** テスト用監督の解放は不要。 */
            release: () => undefined,
            /** 監督が終了していなければ真。 */
            hasProcesses: () =>
              child.exitCode === null && child.signalCode === null,
            actualExit: status.actualExit,
            failedToStart: status.failedToStart,
            onShellExit: status.onShellExit,
          };
        },
      });
      emitShellExitFile = join(task.directory, `emit-shell-exit-${kind}`);
      releaseSupervisorFile = join(
        task.directory,
        `release-supervisor-${kind}`,
      );
      shellExitObserved = Promise.withResolvers<void>();

      const savedMain = await task
        .store()
        .session.getSession(task.target.sessionId);
      assert.ok(savedMain);
      const updatedMain = await task.store().session.upsertSession({
        ...savedMain,
        model: "gpt-5.4",
      });
      task.recipient.executionOptions =
        captureSessionExecutionOptions(updatedMain);
      const savedAuxBefore = await task
        .store()
        .auxiliary.getAuxiliarySession(task.auxTarget.sessionId);
      assert.ok(savedAuxBefore);
      await task.store().auxiliary.upsertAuxiliarySession({
        ...savedAuxBefore,
        model: "gpt-5.4",
      });

      const actor =
        kind === "main"
          ? await task.begin(task.target)
          : await task.begin(task.auxTarget);
      await task.start();

      const settings = createDefaultAppSettings();
      const testModel = "gpt-5.4";
      const testEffort = "medium";
      const catalog: ModelCatalogSnapshot = {
        providers: [
          {
            id: task.recipient.provider,
            label: task.recipient.provider,
            defaultModelId: testModel,
            defaultReasoningEffort: testEffort,
            models: [
              {
                id: testModel,
                label: testModel,
                reasoningEfforts: [testEffort],
              },
            ],
          },
        ],
      };

      const executionId = randomUUID();
      await actor.mcp("command_run", {
        requestId: executionId,
        command: "echo ignored-by-supervisor-fixture",
        cwd: task.directory,
        resume: "both",
        checkInMinutes: 5,
      });
      await until(async () => clock.pendingCount() === 1 || undefined);
      await clock.advance(5 * 60_000);
      await until(async () => task.notified.length === 1 || undefined);
      const checkInReceipt = task.notified[0]!;

      let providerRunCount = 0;
      let startCommitAttempted = 0;
      const isAux = kind === "auxiliary";
      const runtime = new SessionRuntimeService({
        /** 本物の保存先から対象 Main/Aux Session を読む。 */
        getSession: async (id) => {
          if (!isAux) return await task.store().session.getSession(id);
          const savedAux = await task.store().auxiliary.getAuxiliarySession(id);
          if (!savedAux) return null;
          return {
            ...buildNewSession({
              id: savedAux.id,
              taskTitle: savedAux.title,
              workspacePath: task.directory,
              workspaceLabel: "Workspace",
              branch: "",
              characterId: "mate",
              character: "Mate",
              characterIconPath: "",
              characterThemeColors: { main: "#fff", sub: "#000" },
              approvalMode: savedAux.approvalMode,
            }),
            incarnationId: savedAux.createdAt,
            provider: savedAux.provider,
            model: savedAux.model,
            reasoningEffort: savedAux.reasoningEffort,
            codexSandboxMode: savedAux.codexSandboxMode,
            codexSpeed: savedAux.codexSpeed,
            codexReviewer: savedAux.codexReviewer,
            runState: savedAux.runState,
            status: savedAux.runState === "running" ? "running" : "idle",
            messages: savedAux.messages,
            updatedAt: savedAux.updatedAt,
          };
        },
        /** Main と Auxiliary を本番と同じ条件で区別する。 */
        isAuxiliarySession: () => isAux,
        /** テストでは既存設定をそのまま返す。 */
        getAppSettings: async () => settings,
        /** テストでは単一モデルの組み込みカタログをそのまま返す。 */
        resolveProviderCatalog: async () => ({
          snapshot: catalog,
          provider: catalog.providers[0]!,
        }),
        /** 検証対象の開始保存のみを使うため未呼出。 */
        persistRunningTurnStart: async () => {
          throw new Error("Unexpected persistRunningTurnStart");
        },
        /** キュー捕捉添付は空なのでそのまま通す。 */
        assertCapturedComposerAttachmentsAvailable: async () => undefined,
        /** 開始保存の直前に shell_exit を送出し、監督保留中（DB running）のまま本物の開始保存を走らせる。 */
        persistQueuedTurnStart: async (
          runningSession,
          expectedMessageCount,
          queueId,
          turn,
        ) => {
          startCommitAttempted += 1;
          const userMessage = runningSession.messages.at(-1)!;
          if (isAux) {
            const meta = await task
              .store()
              .auxiliary.getAuxiliarySessionMetadata(actor.target.sessionId);
            assert.ok(meta);
            await writeFile(emitShellExitFile, "");
            await shellExitObserved.promise;
            // onEnding による未開始確認の失効が SQLite へ反映されるまで待ち、DB はまだ running であることを確認する。
            await until(
              async () =>
                (
                  await task
                    .store()
                    .queue.getReceiptById(actor.target, checkInReceipt.id)
                )?.state === "canceled" || undefined,
            );
            assert.equal((await actor.get(executionId)).state, "running");
            const stored = await task
              .store()
              .auxiliary.appendAuxiliaryRunningTurnStart({
                auxiliarySessionId: meta.id,
                parentSessionId: meta.parentSessionId,
                createdAt: meta.createdAt,
                expectedMessageCount,
                userMessage,
                updatedAt: runningSession.updatedAt,
                queuedTurn: { queueId, turn },
              });
            assert.ok(stored?.queuedTurn);
            return { session: runningSession, turn: stored.queuedTurn };
          }
          await writeFile(emitShellExitFile, "");
          await shellExitObserved.promise;
          await until(
            async () =>
              (
                await task
                  .store()
                  .queue.getReceiptById(actor.target, checkInReceipt.id)
              )?.state === "canceled" || undefined,
          );
          assert.equal((await actor.get(executionId)).state, "running");
          const started = await task.store().session.appendRunningTurnStart({
            sessionId: runningSession.id,
            incarnationId: getSessionIncarnationId(runningSession),
            expectedMessageCount,
            userMessage,
            updatedAt: runningSession.updatedAt,
            queuedTurn: { queueId, turn },
          });
          assert.ok(started.queuedTurn);
          return { session: runningSession, turn: started.queuedTurn };
        },
        /** 検証対象外。 */
        appendRunningInput: async () => {
          throw new Error("Unexpected appendRunningInput");
        },
        /** 検証対象外。 */
        checkpointRuntimeMetadata: async () => {
          throw new Error("Unexpected checkpointRuntimeMetadata");
        },
        /** 検証対象外。 */
        appendTerminalSession: async () => {
          throw new Error("Unexpected appendTerminalSession");
        },
        /** キュー入力は捕捉済み本文を使うため未呼出。 */
        resolveComposerPreview: async () => {
          throw new Error("Unexpected resolveComposerPreview");
        },
        /** 検証対象外。 */
        createSessionTurn: async () => {
          throw new Error("Unexpected createSessionTurn");
        },
        /** 検証対象外。 */
        updateSessionTurn: async () => {
          throw new Error("Unexpected updateSessionTurn");
        },
        /** 検証対象外。 */
        broadcastLiveSessionRun: () => undefined,
        /** 開始保存で止められるため Provider は一度も呼ばれない。 */
        getProviderCodingAdapter: () => ({
          /** 検証対象外。 */
          composePrompt: () => {
            throw new Error("Unexpected composePrompt");
          },
          /** 検証対象外。 */
          getProviderQuotaTelemetry: async () => null,
          /** Provider 実行が呼ばれたら即座に検出する。 */
          runSessionTurn: async () => {
            providerRunCount += 1;
            throw new Error("Provider turn must not start after shell_exit");
          },
          /** 検証対象外。 */
          invalidateSessionThread: async () => undefined,
          /** 検証対象外。 */
          invalidateAllSessionThreads: async () => undefined,
        }),
        /** 検証対象外。 */
        getLiveSessionRun: () => null,
        /** 検証対象外。 */
        setLiveSessionRun: () => undefined,
        /** 検証対象外。 */
        waitForApprovalDecision: async () => {
          throw new Error("Unexpected approval request");
        },
        /** 検証対象外。 */
        waitForElicitationResponse: async () => {
          throw new Error("Unexpected elicitation request");
        },
        /** 検証対象外。 */
        setSessionContextTelemetry: () => undefined,
        /** 検証対象外。 */
        invalidateProviderSessionThread: () => undefined,
        /** 検証対象外。 */
        scheduleProviderQuotaTelemetryRefresh: () => undefined,
        /** 検証対象外。 */
        resolvePendingApprovalRequest: () => undefined,
        /** 検証対象外。 */
        resolvePendingElicitationRequest: () => undefined,
      });

      const queueService = new SessionTurnQueueService({
        store: task.store().queue,
        /** 検証対象の 1 件を即座に starting へ進める。 */
        isRunInFlight: () => false,
        /** Runtime 側の事前生存チェック通過後に shell_exit が届く競合を再現する。 */
        dispatch: (receipt, onStarted, control) =>
          runtime.runQueuedSessionTurn(receipt, onStarted, control, () => true),
        /** テストでは通知購読不要。 */
        onChanged: () => undefined,
      });
      /** テスト終了時に検証用キューサービスを閉じる。 */
      t.after(() => queueService.close());
      await queueService.start();
      const settled = await until(async () => {
        const current = await task
          .store()
          .queue.getReceiptById(actor.target, checkInReceipt.id);
        return current &&
          current.state !== "queued" &&
          current.state !== "starting"
          ? current
          : undefined;
      });
      await queueService.close();

      assert.equal(startCommitAttempted, 1, JSON.stringify(settled));
      assert.equal(settled.state, "canceled", JSON.stringify(settled));
      assert.equal(settled.reason, "The command is no longer running.");
      assert.equal(settled.turnId, null);
      assert.equal(providerRunCount, 0);
      if (isAux) {
        const savedAux = await task
          .store()
          .auxiliary.getAuxiliarySession(actor.target.sessionId);
        assert.equal(savedAux?.runState, "idle");
        assert.equal(savedAux?.messages.length, 0);
      } else {
        const currentMain = await task
          .store()
          .session.getSession(actor.target.sessionId);
        assert.equal(currentMain?.runState, "idle");
        assert.equal(currentMain?.messages.length, 0);
      }

      // 監督プロセスを解放すると、コマンド本体は既存どおり completed + 完了通知 1 件へ進む。
      await writeFile(releaseSupervisorFile, "");
      await until(
        async () =>
          (await actor.get(executionId)).state === "completed" || undefined,
      );
      await until(async () => task.notified.length === 2 || undefined);
      assert.equal(task.notified[1]?.captured.origin?.kind, "command");
      assert.equal(task.notified[1]?.captured.origin?.command?.exitCode, 0);
    }

    // Part 2: deliverCheckIn の応答喪失中に shell_exit を観測した場合、終了後は再試行せず古い確認を復活させない。
    const retryClock = createVirtualClock();
    let retryExitFile = "";
    let retrySupervisorFile = "";
    let deliverCheckInCalls = 0;
    const enteredDeliver = Promise.withResolvers<void>();
    const releaseDeliver = Promise.withResolvers<void>();
    const retryShellExitObserved = Promise.withResolvers<void>();

    const retryTask = await setup(t, {
      commandClock: retryClock,
      /** 1 回目の deliverCheckIn が DB 保存後に応答喪失する窓で shell_exit を観測させる。 */
      onDeliverCheckIn: async (_executionId, _sequence, forward) => {
        deliverCheckInCalls += 1;
        const saved = await forward();
        if (deliverCheckInCalls === 1) {
          enteredDeliver.resolve();
          await releaseDeliver.promise;
          throw new StorageWorkerUnknownOutcomeError();
        }
        return saved;
      },
      /** ゲートで shell_exit と監督終了を段階的に起こすテスト監督プロセス。 */
      spawnOwnedCommand: () => {
        const script = [
          'const fs = require("node:fs");',
          "const exitGate = process.argv[1];",
          "const supervisorGate = process.argv[2];",
          "let sentExit = false;",
          'process.send({ kind: "provider_spawned" });',
          "const timer = setInterval(() => {",
          "  if (!sentExit && fs.existsSync(exitGate)) {",
          "    sentExit = true;",
          '    process.send({ kind: "shell_exit", code: 0 });',
          "  }",
          "  if (sentExit && fs.existsSync(supervisorGate)) {",
          "    clearInterval(timer);",
          "    process.exit(0);",
          "  }",
          "}, 20);",
        ].join(" ");
        const child = spawn(
          process.execPath,
          ["-e", script, retryExitFile, retrySupervisorFile],
          {
            stdio: ["pipe", "pipe", "pipe", "ipc"],
            windowsHide: true,
          },
        ) as ChildProcessWithoutNullStreams;
        const status = observeShellStatus(child);
        status.onShellExit(() => {
          retryShellExitObserved.resolve();
        });
        return {
          child,
          ready: new Promise<void>((resolve, reject) => {
            child.on("message", (msg: unknown) => {
              if (
                msg &&
                typeof msg === "object" &&
                "kind" in msg &&
                msg.kind === "provider_spawned"
              )
                resolve();
            });
            child.once("error", reject);
          }),
          /** テスト用監督を停止する。 */
          terminate: () => {
            child.kill();
          },
          /** テスト用監督の解放は不要。 */
          release: () => undefined,
          /** 監督が終了していなければ真。 */
          hasProcesses: () =>
            child.exitCode === null && child.signalCode === null,
          actualExit: status.actualExit,
          failedToStart: status.failedToStart,
          onShellExit: status.onShellExit,
        };
      },
    });
    retryExitFile = join(retryTask.directory, "retry-emit-shell-exit");
    retrySupervisorFile = join(retryTask.directory, "retry-release-supervisor");
    const retryMain = await retryTask.begin(retryTask.target);
    await retryTask.start();

    const retryExecutionId = randomUUID();
    await retryMain.mcp("command_run", {
      requestId: retryExecutionId,
      command: "echo ignored-by-retry-fixture",
      cwd: retryTask.directory,
      resume: "both",
      checkInMinutes: 5,
    });
    await until(async () => retryClock.pendingCount() === 1 || undefined);
    await retryClock.advance(5 * 60_000);
    await enteredDeliver.promise;

    // 応答喪失が返る前に shell_exit を発生させ、その後に UnknownOutcome を返す。
    await writeFile(retryExitFile, "");
    await retryShellExitObserved.promise;
    releaseDeliver.resolve();

    // 監督終了前（DB running）のうちに、1 回目の確認は canceled に落ち、deliverCheckIn の再試行も走らない。
    await until(async () => {
      const receipts = (
        await retryTask.store().queue.listReceipts(retryTask.target)
      ).receipts;
      return receipts.length === 1 && receipts[0]?.state === "canceled"
        ? true
        : undefined;
    });
    await delay(50);
    assert.equal(deliverCheckInCalls, 1);
    assert.equal(retryTask.notified.length, 0);
    assert.equal((await retryMain.get(retryExecutionId)).state, "running");

    // 監督プロセス終了後は通常どおり完了通知 1 件だけが届く。
    await writeFile(retrySupervisorFile, "");
    await until(
      async () =>
        (await retryMain.get(retryExecutionId)).state === "completed" ||
        undefined,
    );
    await until(async () => retryTask.notified.length === 1 || undefined);
    assert.equal(retryTask.notified[0]?.captured.origin?.kind, "command");
    assert.equal(deliverCheckInCalls, 1);
    assert.deepEqual(retryTask.runtimeErrors, []);
  },
);

/** Worker の待機列に開始保存が先に並んだ状態で shell_exit が観測され、DB running のまま cancelPendingCheckIns より先に開始保存が走っても、共有失効フラグで開始前取消に落とす。 */
test(
  "queued start-commit waiting in the storage worker cancels when shell_exit arrives ahead of cancelPendingCheckIns",
  { timeout: 30000 },
  async (t) => {
    for (const kind of ["main", "auxiliary"] as const) {
      const clock = createVirtualClock();
      let emitShellExitFile = "";
      let releaseSupervisorFile = "";
      const events: string[] = [];
      const shellExitObserved = Promise.withResolvers<void>();
      const cancelQueued = Promise.withResolvers<void>();
      const cancelFinished = Promise.withResolvers<void>();

      const task = await setup(t, {
        commandClock: clock,
        /** cancelPendingCheckIns が開始保存より後ろで送られ、開始保存の拒否より後に完了することを記録する。 */
        onCancelPendingCheckIns: async (_executionId, forward) => {
          events.push("cancel-sent");
          cancelQueued.resolve();
          await forward();
          events.push("cancel-finished");
          cancelFinished.resolve();
        },
        /** ゲートで shell_exit と監督終了を段階的に起こすテスト監督プロセス。 */
        spawnOwnedCommand: () => {
          const script = [
            'const fs = require("node:fs");',
            "const exitGate = process.argv[1];",
            "const supervisorGate = process.argv[2];",
            "let sentExit = false;",
            'process.send({ kind: "provider_spawned" });',
            "const timer = setInterval(() => {",
            "  if (!sentExit && fs.existsSync(exitGate)) {",
            "    sentExit = true;",
            '    process.send({ kind: "shell_exit", code: 0 });',
            "  }",
            "  if (sentExit && fs.existsSync(supervisorGate)) {",
            "    clearInterval(timer);",
            "    process.exit(0);",
            "  }",
            "}, 20);",
          ].join(" ");
          const child = spawn(
            process.execPath,
            ["-e", script, emitShellExitFile, releaseSupervisorFile],
            {
              stdio: ["pipe", "pipe", "pipe", "ipc"],
              windowsHide: true,
            },
          ) as ChildProcessWithoutNullStreams;
          const status = observeShellStatus(child);
          status.onShellExit(() => {
            events.push("shell-exit-observed");
            shellExitObserved.resolve();
          });
          return {
            child,
            ready: new Promise<void>((resolve, reject) => {
              child.on("message", (msg: unknown) => {
                if (
                  msg &&
                  typeof msg === "object" &&
                  "kind" in msg &&
                  msg.kind === "provider_spawned"
                )
                  resolve();
              });
              child.once("error", reject);
            }),
            /** テスト用監督を停止する。 */
            terminate: () => {
              child.kill();
            },
            /** テスト用監督の解放は不要。 */
            release: () => undefined,
            /** 監督が終了していなければ真。 */
            hasProcesses: () =>
              child.exitCode === null && child.signalCode === null,
            actualExit: status.actualExit,
            failedToStart: status.failedToStart,
            onShellExit: status.onShellExit,
          };
        },
      });

      emitShellExitFile = join(task.directory, `${kind}-queue-emit-shell-exit`);
      releaseSupervisorFile = join(
        task.directory,
        `${kind}-queue-release-supervisor`,
      );
      const savedMainBefore = await task
        .store()
        .session.getSession(task.target.sessionId);
      assert.ok(savedMainBefore);
      const updatedMain = await task.store().session.upsertSession({
        ...savedMainBefore,
        model: "gpt-5.4",
      });
      task.recipient.executionOptions =
        captureSessionExecutionOptions(updatedMain);
      const savedAuxBefore = await task
        .store()
        .auxiliary.getAuxiliarySession(task.auxTarget.sessionId);
      assert.ok(savedAuxBefore);
      await task.store().auxiliary.upsertAuxiliarySession({
        ...savedAuxBefore,
        model: "gpt-5.4",
      });

      const actor =
        kind === "main"
          ? await task.begin(task.target)
          : await task.begin(task.auxTarget);
      await task.start();

      const settings = createDefaultAppSettings();
      const testModel = "gpt-5.4";
      const testEffort = "medium";
      const catalog: ModelCatalogSnapshot = {
        providers: [
          {
            id: task.recipient.provider,
            label: task.recipient.provider,
            defaultModelId: testModel,
            defaultReasoningEffort: testEffort,
            models: [
              {
                id: testModel,
                label: testModel,
                reasoningEfforts: [testEffort],
              },
            ],
          },
        ],
      };

      const executionId = randomUUID();
      await actor.mcp("command_run", {
        requestId: executionId,
        command: "echo ignored-by-queue-race-fixture",
        cwd: task.directory,
        resume: "both",
        checkInMinutes: 5,
      });
      await until(async () => clock.pendingCount() === 1 || undefined);
      await clock.advance(5 * 60_000);
      await until(async () => task.notified.length === 1 || undefined);
      const checkInReceipt = task.notified[0]!;
      assert.ok(task.commandService().getCheckInRevocationState(executionId));

      let providerRunCount = 0;
      let startCommitAttempted = 0;
      let startCommitError: unknown = null;
      const isAux = kind === "auxiliary";
      const runtime = new SessionRuntimeService({
        /** 本物の保存先から対象 Main/Aux Session を読む。 */
        getSession: async (id) => {
          if (!isAux) return await task.store().session.getSession(id);
          const savedAux = await task.store().auxiliary.getAuxiliarySession(id);
          if (!savedAux) return null;
          return {
            ...buildNewSession({
              id: savedAux.id,
              taskTitle: savedAux.title,
              workspacePath: task.directory,
              workspaceLabel: "Workspace",
              branch: "",
              characterId: "mate",
              character: "Mate",
              characterIconPath: "",
              characterThemeColors: { main: "#fff", sub: "#000" },
              approvalMode: savedAux.approvalMode,
            }),
            incarnationId: savedAux.createdAt,
            provider: savedAux.provider,
            model: savedAux.model,
            reasoningEffort: savedAux.reasoningEffort,
            codexSandboxMode: savedAux.codexSandboxMode,
            codexSpeed: savedAux.codexSpeed,
            codexReviewer: savedAux.codexReviewer,
            runState: savedAux.runState,
            status: savedAux.runState === "running" ? "running" : "idle",
            messages: savedAux.messages,
            updatedAt: savedAux.updatedAt,
          };
        },
        /** Main と Auxiliary を本番と同じ条件で区別する。 */
        isAuxiliarySession: () => isAux,
        /** テストでは既存設定をそのまま返す。 */
        getAppSettings: async () => settings,
        /** テストでは単一モデルの組み込みカタログをそのまま返す。 */
        resolveProviderCatalog: async () => ({
          snapshot: catalog,
          provider: catalog.providers[0]!,
        }),
        /** 検証対象の開始保存のみを使うため未呼出。 */
        persistRunningTurnStart: async () => {
          throw new Error("Unexpected persistRunningTurnStart");
        },
        /** キュー捕捉添付は空なのでそのまま通す。 */
        assertCapturedComposerAttachmentsAvailable: async () => undefined,
        /** Worker の単一 tail を先行書込みで詰まらせ、開始保存を先に積んでから shell_exit を観測させる。 */
        persistQueuedTurnStart: async (
          runningSession,
          expectedMessageCount,
          queueId,
          turn,
          commandCheckInRevocationState,
        ) => {
          startCommitAttempted += 1;
          assert.ok(commandCheckInRevocationState instanceof SharedArrayBuffer);
          const userMessage = runningSession.messages.at(-1)!;
          const auxMeta = isAux
            ? await task
                .store()
                .auxiliary.getAuxiliarySessionMetadata(actor.target.sessionId)
            : null;
          if (isAux) assert.ok(auxMeta);

          const lockDb = openAppDatabase(
            join(task.directory, "withmate.sqlite"),
          );
          let lockHeld = false;
          let blocker: Promise<unknown> | undefined;
          let startPromise: Promise<{ queuedTurn?: unknown } | null>;
          try {
            lockDb.exec("BEGIN IMMEDIATE");
            lockHeld = true;

            // Worker の単一 tail を SQLite 書込みロック待ちで一時停止させる。
            blocker = task
              .store()
              .session.setSessionPinned(task.target.sessionId, true);
            await delay(40);

            // 開始保存 RPC を cancelPendingCheckIns より先に Worker の tail へ積む。
            startPromise = isAux
              ? task.store().auxiliary.appendAuxiliaryRunningTurnStart({
                  auxiliarySessionId: auxMeta!.id,
                  parentSessionId: auxMeta!.parentSessionId,
                  createdAt: auxMeta!.createdAt,
                  expectedMessageCount,
                  userMessage,
                  updatedAt: runningSession.updatedAt,
                  queuedTurn: {
                    queueId,
                    turn,
                    commandCheckInRevocationState,
                  },
                })
              : task.store().session.appendRunningTurnStart({
                  sessionId: runningSession.id,
                  incarnationId: getSessionIncarnationId(runningSession),
                  expectedMessageCount,
                  userMessage,
                  updatedAt: runningSession.updatedAt,
                  queuedTurn: {
                    queueId,
                    turn,
                    commandCheckInRevocationState,
                  },
                });
            void startPromise.then(
              () => {
                events.push("start-commit-succeeded");
              },
              (error: unknown) => {
                startCommitError = error;
                events.push("start-commit-rejected");
              },
            );
            events.push("start-commit-sent");
            await delay(30);

            // 開始保存が Worker 待ちのあいだに shell_exit を観測させ、cancelPendingCheckIns を後ろへ積む。
            await writeFile(emitShellExitFile, "");
            await Promise.all([
              shellExitObserved.promise,
              cancelQueued.promise,
            ]);
            await delay(30);

            // ロック解放前：DB は running のまま、キュー行も starting のまま（取消操作はまだ未実行）。
            const commandRow = lockDb
              .prepare(
                "SELECT state FROM session_commands WHERE execution_id = ?",
              )
              .get(executionId) as { state: string } | undefined;
            const queueRow = lockDb
              .prepare(
                "SELECT state, turn_id FROM session_turn_queue_v6 WHERE id = ?",
              )
              .get(checkInReceipt.id) as
              { state: string; turn_id: string | null } | undefined;
            assert.equal(commandRow?.state, "running");
            assert.equal(queueRow?.state, "starting");
            assert.equal(queueRow?.turn_id, null);
            assert.equal(
              task.commandService().isCheckInPending(executionId),
              false,
            );
          } finally {
            if (lockHeld) {
              try {
                lockDb.exec("ROLLBACK");
              } catch {
                /* 既に解放済みなら無視する。 */
              }
            }
            lockDb.close();
            events.push("lock-released");
          }

          await blocker;
          const started = await startPromise;
          assert.ok(started?.queuedTurn);
          return {
            session: runningSession,
            turn: started.queuedTurn as typeof turn & {
              id: number;
              createdAt: string;
            },
          };
        },
        /** 検証対象外。 */
        appendRunningInput: async () => {
          throw new Error("Unexpected appendRunningInput");
        },
        /** 検証対象外。 */
        checkpointRuntimeMetadata: async () => {
          throw new Error("Unexpected checkpointRuntimeMetadata");
        },
        /** 検証対象外。 */
        appendTerminalSession: async () => {
          throw new Error("Unexpected appendTerminalSession");
        },
        /** キュー入力は捕捉済み本文を使うため未呼出。 */
        resolveComposerPreview: async () => {
          throw new Error("Unexpected resolveComposerPreview");
        },
        /** 検証対象外。 */
        createSessionTurn: async () => {
          throw new Error("Unexpected createSessionTurn");
        },
        /** 検証対象外。 */
        updateSessionTurn: async () => {
          throw new Error("Unexpected updateSessionTurn");
        },
        /** 検証対象外。 */
        broadcastLiveSessionRun: () => undefined,
        /** 開始保存で止められるため Provider は一度も呼ばれない。 */
        getProviderCodingAdapter: () => ({
          /** 検証対象外。 */
          composePrompt: () => {
            throw new Error("Unexpected composePrompt");
          },
          /** 検証対象外。 */
          getProviderQuotaTelemetry: async () => null,
          /** Provider 実行が呼ばれたら即座に検出する。 */
          runSessionTurn: async () => {
            providerRunCount += 1;
            throw new Error("Provider turn must not start after shell_exit");
          },
          /** 検証対象外。 */
          invalidateSessionThread: async () => undefined,
          /** 検証対象外。 */
          invalidateAllSessionThreads: async () => undefined,
        }),
        /** 検証対象外。 */
        getLiveSessionRun: () => null,
        /** 検証対象外。 */
        setLiveSessionRun: () => undefined,
        /** 検証対象外。 */
        waitForApprovalDecision: async () => {
          throw new Error("Unexpected approval request");
        },
        /** 検証対象外。 */
        waitForElicitationResponse: async () => {
          throw new Error("Unexpected elicitation request");
        },
        /** 検証対象外。 */
        setSessionContextTelemetry: () => undefined,
        /** 検証対象外。 */
        invalidateProviderSessionThread: () => undefined,
        /** 検証対象外。 */
        scheduleProviderQuotaTelemetryRefresh: () => undefined,
        /** 検証対象外。 */
        resolvePendingApprovalRequest: () => undefined,
        /** 検証対象外。 */
        resolvePendingElicitationRequest: () => undefined,
      });

      const queueService = new SessionTurnQueueService({
        store: task.store().queue,
        /** 検証対象の 1 件を即座に starting へ進める。 */
        isRunInFlight: () => false,
        /** 実行中の共有失効フラグを本番と同じく runQueuedSessionTurn へ渡す。 */
        dispatch: (receipt, onStarted, control) =>
          runtime.runQueuedSessionTurn(
            receipt,
            onStarted,
            control,
            () => true,
            task.commandService().getCheckInRevocationState(executionId) ??
              undefined,
          ),
        /** テストでは通知購読不要。 */
        onChanged: () => undefined,
      });
      /** テスト終了時に検証用キューサービスを閉じる。 */
      t.after(() => queueService.close());
      await queueService.start();
      const settled = await until(async () => {
        const current = await task
          .store()
          .queue.getReceiptById(actor.target, checkInReceipt.id);
        return current &&
          current.state !== "queued" &&
          current.state !== "starting"
          ? current
          : undefined;
      });
      await cancelFinished.promise;
      await queueService.close();

      assert.equal(startCommitAttempted, 1, JSON.stringify(settled));
      assert.ok(
        startCommitError instanceof QueuedTurnPreStartCanceledError,
        String(startCommitError),
      );
      assert.equal(
        startCommitError.message,
        "The command is no longer running.",
      );
      assert.ok(
        events.indexOf("start-commit-sent") >= 0 &&
          events.indexOf("start-commit-sent") < events.indexOf("cancel-sent"),
        JSON.stringify(events),
      );
      assert.ok(
        events.indexOf("cancel-sent") < events.indexOf("lock-released"),
        JSON.stringify(events),
      );
      assert.ok(
        events.indexOf("lock-released") <
          events.indexOf("start-commit-rejected"),
        JSON.stringify(events),
      );
      assert.ok(
        events.indexOf("start-commit-rejected") <
          events.indexOf("cancel-finished"),
        JSON.stringify(events),
      );
      assert.equal(
        events.includes("start-commit-succeeded"),
        false,
        JSON.stringify(events),
      );

      assert.equal(settled.state, "canceled", JSON.stringify(settled));
      assert.equal(settled.reason, "The command is no longer running.");
      assert.equal(settled.turnId, null);
      assert.equal(providerRunCount, 0);
      assert.equal((await actor.get(executionId)).state, "running");
      if (isAux) {
        const savedAux = await task
          .store()
          .auxiliary.getAuxiliarySession(actor.target.sessionId);
        assert.equal(savedAux?.runState, "idle");
        assert.equal(savedAux?.messages.length, 0);
      } else {
        const currentMain = await task
          .store()
          .session.getSession(actor.target.sessionId);
        assert.equal(currentMain?.runState, "idle");
        assert.equal(currentMain?.messages.length, 0);
      }

      // 監督プロセスを解放すると、コマンド本体は既存どおり completed + 完了通知 1 件へ進む。
      await writeFile(releaseSupervisorFile, "");
      await until(
        async () =>
          (await actor.get(executionId)).state === "completed" || undefined,
      );
      await until(async () => task.notified.length === 2 || undefined);
      assert.equal(task.notified[1]?.captured.origin?.kind, "command");
      assert.equal(task.notified[1]?.captured.origin?.command?.exitCode, 0);
      assert.deepEqual(task.runtimeErrors, []);
    }
  },
);
