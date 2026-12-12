import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { physicalFs } from "../../src-electron/files/physical-fs.js";
import { CrewMaintenanceCoordinator } from "../../src-electron/session/crew-maintenance-coordinator.js";
import {
  deleteOrphanedSessionFolders,
  maintainSessionStorage,
} from "../../src-electron/session/session-storage-maintenance.js";
import { SessionCommandService } from "../../src-electron/session/session-command-service.js";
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

const windows = process.platform === "win32";

/** 実シェルの出力・stderr・終了コードを同時に確認できるコマンド。 */
function shellResult(code: number): string {
  return windows
    ? `echo stdout-tail& echo stderr-tail 1>&2& exit /b ${code}`
    : `printf stdout-tail; printf stderr-tail >&2; exit ${code}`;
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

/** MCP と配布 CLI が同じ実 Worker と Main 実行サービスを使う隔離環境。 */
async function setup(t: TestContext) {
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
          if (method === "finish")
            return async (...args: Parameters<typeof store.finish>) => {
              const value = await store.finish(...args);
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
      recipient: async () => recipient,
      /** 保守と排他する本番の調停器で受付を囲う。 */
      protectAdmission: (_target, run) =>
        coordinator.use(async () => main.id, run),
      /** 保存済みの通常 Turn を外部 Provider へ送らず、テストから確認する。 */
      notify: (receipt) => notified.push(receipt),
      /** 結果不明を解消できなかった場合には、テスト側にエラーを残す。 */
      report: (error) => runtimeErrors.push(error),
    });
    await service.start();
  };
  /** 対象外の操作に流れていないことを確認する。 */
  const unused = () => {
    throw new Error("Unexpected operation");
  };
  const app = new SessionManagementApplication({
    readSessionScope: createSessionManagementScopeReader(() => scopeOwner),
    /** 接続中の Agent の操作を Main の実行サービスに渡す。 */
    command: (actor, operation, request) =>
      service!.execute(actor, operation, request),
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
    assert.equal(task.notified.length, expected.size);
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
      assert.equal(
        projectQueuedTurnContext(receipt).availability,
        "new-turn-required",
      );
      await assert.rejects(
        task
          .store()
          .queue.claimForInput(
            entry.target,
            receipt.id,
            entry.turnId,
            [],
            entry.turnId,
          ),
        /must start a new Turn/,
      );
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
