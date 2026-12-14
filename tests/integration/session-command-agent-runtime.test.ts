import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
import { CrewMaintenanceCoordinator } from "../../src-electron/session/crew-maintenance-coordinator.js";
import { readHomeCommandRunItem } from "../../src-electron/session/home-command-detail-read.js";
import {
  deleteOrphanedSessionFolders,
  maintainSessionStorage,
} from "../../src-electron/session/session-storage-maintenance.js";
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
  sessionCommandSuccessSchemas,
  type SessionCommandResult,
} from "../../src-shared/session/session-command.js";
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
  const db = openAppDatabase(join(directory, "withmate-v6.db"));
  try {
    db.prepare("UPDATE auxiliary_sessions SET created_at = ? WHERE id = ?").run(
      "2026-11-29T06:00:00.000Z",
      auxiliaryId,
    );
  } finally {
    db.close();
  }
}

/** MCP と配布 CLI が同じ実 Worker と Main 実行サービスを使う隔離環境。 */
async function setup(
  t: TestContext,
  onNotification?: (
    receipt: SessionTurnQueueReceipt,
    newlyAccepted: boolean,
  ) => void,
) {
  const directory = await mkdtemp(join(tmpdir(), "withmate-command-"));
  /** 同じ SQLite を新しい storage generation で開き直す。 */
  const open = () =>
    createV6StorageWorkerBundle({
      dbPath: join(directory, "withmate-v6.db"),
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
        onNotification?.(receipt, newlyAccepted);
      },
      /** 結果不明を解消できなかった場合には、テスト側にエラーを残す。 */
      report: (error) => runtimeErrors.push(error),
    });
    await service.start();
  };
  /** 対象外の操作に流れていないことを確認する。 */
  const unused = () => {
    throw new Error("Unexpected operation");
  };
  schedules = new SessionScheduleService({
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
        return sessionCommandSuccessSchemas.command_get.parse(structuredContent)
          .result;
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
      await service?.close();
      await bundle.client.close();
      bundle = open();
      scopeOwner = { storageWorker: bundle };
      await bundle.initialize();
    },
  };
}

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
    task.loseResponses();
    for (const code of [0, 71]) {
      for (const resume of ["success", "failure", "both", undefined] as const) {
        const actor = resume === "failure" || resume === undefined ? aux : main;
        const requestId = randomUUID();
        const input = {
          requestId,
          command: shellResult(code),
          cwd: task.directory,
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
        assert.deepEqual(await readAnchors(actor.target, actor.turnId), [
          {
            turnId: actor.turnId,
            userMessageSeq: null,
            assistantMessageSeq: null,
            commandLabel: windows ? "echo …" : "printf …",
          },
        ]);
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
        input: { command: hold("hold-scheduled"), cwd: task.directory },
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
    const task = await setup(t, (receipt, newlyAccepted) => {
      useReceipt?.(receipt);
      queue?.acceptCommittedReceipt(receipt, newlyAccepted);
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
    queue = new SessionTurnQueueService({
      store: stores.queue,
      /** Provider のライブ Turn が開いている間は通常配送を始めない。 */
      isRunInFlight: (id) => live.has(id),
      /** 保存 Turn とは別に、Provider 側で入力可能な Turn を指定する。 */
      getCommandInputTurnId: async (_receipt, source) =>
        live.get(source.target.sessionId) === source.turnId
          ? `native-${source.turnId}`
          : null,
      /** 通常配送へ進んだ受付を記録し、実 Provider に接続しない。 */
      dispatch: async (receipt) => {
        dispatched.push(receipt.id);
        return { state: "completed" };
      },
      /** Provider の結果だけを切り替え、成功した入力は本番と同じストアに保存する。 */
      sendInput: async (receipt, nativeTurnId, source) => {
        assert.ok(source);
        const command = receipt.dispatched?.origin?.command;
        assert.ok(command);
        assert.deepEqual(command.source, source);
        assert.equal(receipt.turnId, source.turnId);
        assert.equal(nativeTurnId, `native-${source.turnId}`);
        sent.push(command.executionId);
        if (command.executionId === notSentId)
          throw new QueuedInputPreDispatchError("Turn no longer accepts input");
        if (command.executionId === unknownId)
          throw new Error("Provider acknowledgement lost");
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
      });
      await aux.cli("schedule_create", {
        id: randomUUID(),
        trigger: { kind: "once", at: "2030-01-01T00:01:00Z" },
        input: {
          command: shellResult(0),
          cwd: task.directory,
          resume: "success",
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
      for (const requestId of [notSentId, unknownId]) {
        await main.cli("command_run", {
          requestId,
          command: shellResult(0),
          cwd: task.directory,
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
      const differentTurnId = randomUUID();
      const delivery = Promise.withResolvers<void>();
      task.delayDelivery(differentTurnId, delivery.promise);
      try {
        await main.cli("command_run", {
          requestId: differentTurnId,
          command: shellResult(0),
          cwd: task.directory,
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
      assert.deepEqual(dispatched, [fallback.id, fromGui.id, differentTurn.id]);
      assert.deepEqual(sent.slice(2), [notSentId, unknownId]);
      assert.equal(sent.length, 4);
    } finally {
      await service.close();
    }
  },
);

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
      input: { command, cwd: task.directory, resume: "both" },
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
        const input = { requestId: id, cwd, command, resume };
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
      });
      await main.cli("command_run", {
        requestId: second,
        command: `echo executed >> second-count.txt${windows ? "&" : ";"} ${shellResult(27)}`,
        cwd: task.directory,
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
    input: { command: shellResult(0), cwd: task.directory, resume: "both" },
    recipient: task.recipient,
  });
  const id = accepted.executionId;
  const db = openAppDatabase(join(task.directory, "withmate-v6.db"));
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
    const dbPath = join(task.directory, "withmate-v6.db");
    const started = join(task.directory, "old-command-started");
    const run = await store.accept({
      executionId: randomUUID(),
      target: task.target,
      source: null,
      input: {
        command: `exec "${process.execPath}" -e 'require("node:fs").writeFileSync("old-command-started", "yes"); setInterval(()=>{}, 1000)'`,
        cwd: task.directory,
        resume: "both",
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
    const task = await setup(t, (_receipt, newlyAccepted) => {
      firstAcceptance.push(newlyAccepted);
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

/** 同じターンの受付表示は最初のコマンド名に留め、ディレクトリや引数、環境変数の値を返さない。 */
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
      input: { command, cwd: task.directory, resume: "failure" },
      recipient: task.recipient,
    });
  const executable = windows
    ? "C:\\private folder\\formatter.exe"
    : "/private folder/formatter";
  await accept(first.turnId, `"${executable}" --key "private fixture value"`);
  await accept(first.turnId, "git status");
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
        commandLabel: windows ? "formatter.exe …" : "formatter …",
      },
    ],
  );
  task.turns.end(first.turn);
  const second = await task.begin(task.target);
  await accept(second.turnId, "PRIVATE_SETTING=still-private npm run test");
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
      },
      1,
    );
    assert.equal(rejectedRun.effect, "none");

    const rolled = randomUUID();
    const failedNow = "2030-01-01T00:07:00.000Z";
    const [due] = (await task.store().schedule.listDue(failedNow)).due;
    assert.ok(due);
    const db = openAppDatabase(join(task.directory, "withmate-v6.db"));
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
      join(task.directory, "withmate-v6.db"),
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
