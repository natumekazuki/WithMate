import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManagementApplication } from "../../src-electron/session/session-management-application.js";
import { createSessionManagementScopeReader } from "../../src-electron/session/session-management-runtime-service.js";
import {
  SESSION_SCHEDULE_NOT_FOUND_CODE,
  SESSION_SCHEDULE_REJECTED_CODE,
  SessionScheduleRejectedError,
} from "../../src-electron/session/session-schedule-errors.js";
import { SessionScheduleService } from "../../src-electron/session/session-schedule-service.js";
import { APP_DATABASE_V6_FILENAME } from "../../src-electron/storage/database-schema-v6.js";
import { createV6StorageWorkerBundle } from "../../src-electron/storage/storage-worker-bundle.js";
import { StorageWorkerRemoteError } from "../../src-electron/storage/storage-worker-client.js";
import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import {
  sessionScheduleAgentSuccessSchemas,
  type SessionScheduleAgentOperation,
} from "../../src-shared/session/session-schedule-agent-operations.js";
import {
  buildNewSession,
  getSessionIncarnationId,
} from "../../src-shared/session/session-state.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import type { SessionTurnQueueReceipt } from "../../src-shared/session/session-turn-queue.js";
import { parseWithMateOpenLink } from "../../src-shared/window/withmate-open-link.js";
import { startSessionAgentRuntimeFixture } from "./session-agent-runtime-fixture.js";

/** 実 HTTP MCP と配布 CLI を、それぞれの認証から Worker の予約と受付まで通す。 */
test(
  "schedule management through managed HTTP MCP and the bundled CLI is scoped to the exact bound Session",
  { timeout: 30_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "withmate-schedule-agent-"));
    const bundle = createV6StorageWorkerBundle({
      dbPath: join(directory, APP_DATABASE_V6_FILENAME),
      userDataPath: directory,
    });
    const { stores } = bundle;
    const scopeOwner = { storageWorker: bundle };
    let fixture:
      Awaited<ReturnType<typeof startSessionAgentRuntimeFixture>> | undefined;
    let service: SessionScheduleService | undefined;
    /** 保存と待受を止めてから隔離 DB を片付ける。 */
    t.after(async () => {
      await fixture?.runtime.stop();
      await service?.close();
      await bundle.client.close();
      await rm(directory, { recursive: true, force: true });
    });
    await bundle.initialize();

    const main = await stores.session.upsertSession(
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
    const mainTarget = {
      kind: "main",
      sessionId: main.id,
      incarnationId: getSessionIncarnationId(main),
    } as const;
    const auxTarget = {
      kind: "auxiliary",
      sessionId: "aux",
      incarnationId: "2026-11-28T06:00:00.000Z",
      mainSessionId: main.id,
      mainIncarnationId: mainTarget.incarnationId,
    } as const;
    const auxiliary = {
      ...main,
      id: auxTarget.sessionId,
      parentSessionId: main.id,
      title: "Auxiliary",
      runState: "idle" as const,
      composerDraft: "",
      createdAt: auxTarget.incarnationId,
      displayAfterMessageIndex: null,
    };
    await stores.auxiliary.upsertAuxiliarySession(auxiliary);
    /** Provider を起動せず、予約から通常キューに保存される入力を作る。 */
    const request = (userMessage: string, clientRequestId: string) => ({
      clientRequestId,
      userMessage,
      submitSource: "composer" as const,
      executionOptions: captureSessionExecutionOptions(main),
    });
    const captured = {
      provider: main.provider,
      workspacePath: directory,
      attachments: [],
    };
    const managed = await stores.auxiliary.startManagedSubagent(
      mainTarget,
      { ...auxiliary, id: "managed", title: "Managed" },
      { ...captured, request: request("Initial task", randomUUID()) },
    );
    const managedTarget = { ...auxTarget, sessionId: managed.child.id };
    let now = new Date("2030-09-09T10:00:00Z");
    let rejectInput: string | null = null;
    const accepted = Promise.withResolvers<SessionTurnQueueReceipt>();
    void accepted.promise.catch(() => undefined);
    const schedules = new SessionScheduleService({
      store: stores.schedule,
      /** 発火時刻は実時間を待たず、テストの進行に合わせる。 */
      now: () => now,
      /** 通常受付の前処理だけを差し替え、実際に予約の発火と受付を保存する。 */
      prepare: async ({ target, userMessage }, requestId) => {
        if (userMessage === rejectInput)
          throw new SessionScheduleRejectedError(
            "Test workspace is unavailable.",
          );
        return {
          ...captured,
          request: request(userMessage, requestId),
          origin: {
            kind: "schedule",
            operation: "send",
            targetSessionId: target.sessionId,
            targetIncarnationId: target.incarnationId,
          },
        };
      },
      accept: accepted.resolve,
      onError: accepted.reject,
    });
    service = schedules;
    /** 予約処理が既存の直接 enqueue や現在 Turn の引き直しを使うと失敗する。 */
    const unused = () => {
      throw new Error("Unexpected operation");
    };
    let loseUpdateResponse = false;
    const app = new SessionManagementApplication({
      readSessionScope: createSessionManagementScopeReader(() => scopeOwner),
      /** 実 Worker の保存結果を使い、結果不明時だけ保存後の応答障害を再現する。 */
      schedule: async (actor, operation, input) => {
        const saved = await schedules.execute(actor, operation, input);
        if (operation === "update" && loseUpdateResponse)
          throw new StorageWorkerRemoteError(
            "Result unavailable",
            SESSION_SCHEDULE_REJECTED_CODE,
            "unknown",
          );
        return saved;
      },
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
      readExecution: unused,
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
    /** 実 Worker が個体の管理操作を受け付けられる保存済み Turn を始める。 */
    const begin = async (
      target: SessionTarget,
      binding?: Parameters<typeof bind>[2],
    ) => {
      const row = await stores.turn.createSessionTurn({
        sessionId: target.sessionId,
        createdAt: now.toISOString(),
        phase: "running",
        provider: main.provider,
        model: main.model,
        reasoningEffort: main.reasoningEffort,
        approvalMode: main.approvalMode,
        threadId: "",
        errorMessage: "",
      });
      const turnId = String(row.id);
      const bound = await bind(target, turnId, binding);
      /** 問題が起きた場合もクライアントを切断する。 */
      t.after(() => bound.client.close());
      return {
        ...bound,
        row,
        turnId,
        /** MCP が成功・拒否とも Session の構造化結果を返すことを確かめる。 */
        tool: async (
          operation: SessionScheduleAgentOperation,
          input: Record<string, unknown> = {},
        ) => {
          const result = await bound.client.callTool({
            name: `session.${operation}`,
            arguments: input,
          });
          assert.ok(result.structuredContent, JSON.stringify(result.content));
          return result.structuredContent as Record<string, unknown>;
        },
        /** CLI の終了コードと JSON 本文を検査し、MCP の結果と照合できる形にする。 */
        command: async (
          operation: SessionScheduleAgentOperation,
          input: Record<string, unknown> = {},
          exit = 0,
        ) => {
          const result = await bound.cli([
            operation.replaceAll("_", "-"),
            "--json",
            JSON.stringify(input),
          ]);
          assert.equal(result.exit, exit, result.stdout);
          return JSON.parse(result.stdout);
        },
      };
    };
    const mainTurn = await begin(mainTarget);
    const expiresAt = new Date(Date.now() + 120_000).toISOString();
    const auxTurn = await begin(auxTarget, { expiresAt });
    const cliSchema = JSON.parse(
      (await mainTurn.cli(["schema"])).stdout,
    ).operations;
    const mcpTools = (await mainTurn.client.listTools()).tools;
    const createTool = mcpTools.find(
      ({ name }) => name === "session.schedule_create",
    );
    assert.deepEqual(createTool?.inputSchema, cliSchema.schedule_create.input);
    assert.equal(
      cliSchema.schedule_create.input.properties.trigger.oneOf[0].properties.at
        .format,
      "date-time",
    );
    assert.equal(cliSchema.schedule_create.input.properties.target, undefined);
    assert.equal(cliSchema.schedule_create.input.additionalProperties, false);

    const cron = {
      id: randomUUID(),
      trigger: { kind: "cron", expression: "*/10 * * * *" },
      input: { userMessage: "Periodic [work]\ncheck" },
    };
    const once = {
      id: randomUUID(),
      trigger: { kind: "once", at: "2030-09-09T10:00:01Z" },
      input: { userMessage: "Later work" },
    };
    const madeCron = sessionScheduleAgentSuccessSchemas.schedule_create.parse(
      await mainTurn.tool("schedule_create", cron),
    );
    assert.deepEqual(madeCron.result.registrar, {
      ...mainTarget,
      turnId: mainTurn.turnId,
    });
    const cronLink = `[Periodic \\[work\\] check](withmate://open/schedule/${cron.id}/main/${main.id}?incarnation=${mainTarget.incarnationId})`;
    const readCron = await mainTurn.command("schedule_get", { id: cron.id });
    assert.deepEqual(
      readCron,
      await mainTurn.tool("schedule_get", { id: cron.id }),
    );
    assert.deepEqual(readCron.result, {
      ...madeCron.result,
      markdownLink: cronLink,
    });
    const madeOnce = sessionScheduleAgentSuccessSchemas.schedule_create.parse(
      await auxTurn.command("schedule_create", once),
    );
    assert.equal(madeOnce.result.trigger.kind, "once");
    assert.equal(madeOnce.result.trigger.at, "2030-09-09T10:00:01.000Z");
    assert.deepEqual(madeOnce.result.registrar, {
      ...auxTarget,
      turnId: auxTurn.turnId,
    });
    const onceLink = `[Later work](withmate://open/schedule/${once.id}/auxiliary/aux?incarnation=${encodeURIComponent(auxTarget.incarnationId)}&main=${main.id}&mainIncarnation=${mainTarget.incarnationId})`;
    const readOnce = await auxTurn.tool("schedule_get", { id: once.id });
    assert.deepEqual(
      readOnce,
      await auxTurn.command("schedule_get", { id: once.id }),
    );
    assert.deepEqual(readOnce, {
      ok: true,
      result: { ...madeOnce.result, markdownLink: onceLink },
    });
    const wrongTurn = await auxTurn.cli(
      ["schedule-cancel", "--json", JSON.stringify({ id: once.id })],
      { WITHMATE_AGENT_RUNTIME_TURN_CAPABILITY: mainTurn.turn.capability },
    );
    assert.equal(wrongTurn.exit, 1, wrongTurn.stdout);
    assert.equal(JSON.parse(wrongTurn.stdout).code, "SESSION_BINDING_INVALID");
    const ownList = await mainTurn.command("schedule_list");
    assert.deepEqual(ownList.result.items, [madeCron.result]);
    assert.deepEqual(ownList, await mainTurn.tool("schedule_list"));

    const commandId = "11111111-1111-1111-1111-111111111111";
    const madeCommand =
      sessionScheduleAgentSuccessSchemas.schedule_create.parse(
        await auxTurn.tool("schedule_create", {
          id: commandId,
          trigger: { kind: "once", at: "2099-01-01T04:00:00Z" },
          input: {
            command: "echo [demo]  scheduled",
            cwd: directory,
            checkInMinutes: 5,
          },
        }),
      );
    const readCommand = await auxTurn.command("schedule_get", {
      id: commandId,
    });
    const { markdownLink } =
      sessionScheduleAgentSuccessSchemas.schedule_get.parse(readCommand).result;
    assert.ok(markdownLink);
    assert.deepEqual(
      parseWithMateOpenLink(
        markdownLink.slice(markdownLink.lastIndexOf("](") + 2, -1),
      ),
      { kind: "schedule", id: commandId, target: auxTarget },
    );
    assert.deepEqual(
      readCommand,
      await auxTurn.tool("schedule_get", { id: commandId }),
    );
    assert.deepEqual(readCommand.result, {
      ...madeCommand.result,
      markdownLink: `[echo \\[demo\\] scheduled](withmate://open/schedule/${commandId}/auxiliary/aux?incarnation=${encodeURIComponent(auxTarget.incarnationId)}&main=${main.id}&mainIncarnation=${mainTarget.incarnationId})`,
    });
    assert.equal(readCommand.result.latestRun, null);

    for (const operation of [
      "schedule_get",
      "schedule_list_runs",
      "schedule_cancel",
    ] as const) {
      const other = { id: once.id };
      const missing = { ...other, id: randomUUID() };
      const denied = await mainTurn.command(operation, other, 1);
      assert.equal(denied.ok, false);
      assert.equal(denied.code, SESSION_SCHEDULE_NOT_FOUND_CODE);
      assert.equal(denied.effect, "none");
      assert.deepEqual(await mainTurn.tool(operation, other), denied);
      assert.deepEqual(await mainTurn.tool(operation, missing), denied);
    }
    const forged = {
      ...once,
      target: mainTarget,
      actor: { kind: "user" },
      input: { ...once.input, executionOptions: { approvalMode: "never" } },
    };
    const invalid = await auxTurn.command("schedule_create", forged, 2);
    assert.equal(invalid.code, "SESSION_INVALID_REQUEST");
    assert.deepEqual(await auxTurn.tool("schedule_create", forged), invalid);
    const managedTurn = await begin(managedTarget);
    const deniedManaged = await managedTurn.command("schedule_list", {}, 1);
    assert.equal(deniedManaged.code, "SESSION_FORBIDDEN");
    const managedDiscovery = await managedTurn.cli([
      "command-list",
      "--json",
      JSON.stringify({ view: "all" }),
    ]);
    assert.equal(managedDiscovery.exit, 1);
    const deniedDiscovery = JSON.parse(managedDiscovery.stdout);
    assert.equal(deniedDiscovery.code, "SESSION_FORBIDDEN");
    assert.deepEqual(
      (
        await managedTurn.client.callTool({
          name: "session.command_list",
          arguments: { view: "all" },
        })
      ).structuredContent,
      deniedDiscovery,
    );
    assert.deepEqual(
      await managedTurn.tool("schedule_create", cron),
      deniedManaged,
    );

    const paused = await mainTurn.command("schedule_pause", {
      id: cron.id,
    });
    assert.equal(paused.result.state, "paused");
    assert.equal(paused.result.nextAt, null);
    const knownRejection = await mainTurn.command(
      "schedule_pause",
      { id: cron.id, expectedRevision: paused.result.revision },
      1,
    );
    assert.equal(knownRejection.code, SESSION_SCHEDULE_REJECTED_CODE);
    assert.equal(knownRejection.effect, "none");
    const pausedPage = await mainTurn.command("schedule_list", {
      state: "paused",
      limit: 1,
    });
    assert.deepEqual(pausedPage.result, {
      items: [paused.result],
      total: 1,
      nextOffset: null,
    });
    assert.deepEqual(
      await mainTurn.tool("schedule_list", { state: "paused", limit: 1 }),
      pausedPage,
    );
    const updated = sessionScheduleAgentSuccessSchemas.schedule_update.parse(
      await mainTurn.tool("schedule_update", {
        id: cron.id,
        input: { userMessage: "Changed before resuming" },
      }),
    );
    assert.deepEqual(updated.result.input, {
      userMessage: "Changed before resuming",
    });
    loseUpdateResponse = true;
    const unconfirmed = await mainTurn.tool("schedule_update", {
      id: cron.id,
      expectedRevision: updated.result.revision,
      input: { userMessage: "Updated work" },
    });
    assert.equal(unconfirmed.ok, false);
    assert.equal(unconfirmed.effect, "unknown");
    loseUpdateResponse = false;
    const changed = await mainTurn.command("schedule_get", { id: cron.id });
    assert.equal(changed.result.input.userMessage, "Updated work");
    const resumed = await mainTurn.command("schedule_resume", {
      id: cron.id,
      expectedRevision: changed.result.revision,
    });
    assert.equal(resumed.result.nextAt, "2030-09-09T10:10:00.000Z");

    // 有効期間の開始・終了日時を MCP と配布 CLI の両入口から作成・更新・解除・逆転拒否できる。
    const boundedId = randomUUID();
    const boundedCreate = {
      id: boundedId,
      trigger: { kind: "cron", expression: "0 * * * *" },
      startsAt: "2030-09-09T12:00:00Z",
      endsAt: "2030-09-09T14:00:00Z",
      input: { userMessage: "Bounded agent cron" },
    };
    const createdBounded =
      sessionScheduleAgentSuccessSchemas.schedule_create.parse(
        await mainTurn.tool("schedule_create", boundedCreate),
      );
    assert.equal(createdBounded.result.startsAt, "2030-09-09T12:00:00.000Z");
    assert.equal(createdBounded.result.endsAt, "2030-09-09T14:00:00.000Z");
    assert.equal(createdBounded.result.nextAt, "2030-09-09T12:00:00.000Z");
    assert.deepEqual(
      await mainTurn.command("schedule_get", { id: boundedId }),
      {
        ok: true,
        result: {
          ...createdBounded.result,
          markdownLink: `[Bounded agent cron](withmate://open/schedule/${boundedId}/main/${main.id}?incarnation=${mainTarget.incarnationId})`,
        },
      },
    );

    const invalidWindowUpdate = await mainTurn.command(
      "schedule_update",
      {
        id: boundedId,
        expectedRevision: createdBounded.result.revision,
        endsAt: "2030-09-09T11:00:00Z",
      },
      1,
    );
    assert.equal(invalidWindowUpdate.code, SESSION_SCHEDULE_REJECTED_CODE);
    assert.deepEqual(
      await mainTurn.tool("schedule_update", {
        id: boundedId,
        expectedRevision: createdBounded.result.revision,
        endsAt: "2030-09-09T11:00:00Z",
      }),
      invalidWindowUpdate,
    );

    const clearedStart =
      sessionScheduleAgentSuccessSchemas.schedule_update.parse(
        await mainTurn.command("schedule_update", {
          id: boundedId,
          expectedRevision: createdBounded.result.revision,
          startsAt: null,
          endsAt: "2030-09-09T11:00:00Z",
        }),
      );
    assert.equal(clearedStart.result.startsAt, null);
    assert.equal(clearedStart.result.endsAt, "2030-09-09T11:00:00.000Z");
    assert.equal(clearedStart.result.nextAt, "2030-09-09T11:00:00.000Z");
    await mainTurn.tool("schedule_cancel", {
      id: boundedId,
      expectedRevision: clearedStart.result.revision,
    });

    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(expiresAt) + 1 });
    try {
      const expired = await auxTurn.command(
        "schedule_cancel",
        { id: once.id, expectedRevision: 1 },
        1,
      );
      assert.equal(expired.code, "SESSION_BINDING_INVALID");
      await assert.rejects(auxTurn.tool("schedule_get", { id: once.id }));
    } finally {
      t.mock.timers.reset();
    }
    turns.end(auxTurn.turn);
    await stores.turn.updateSessionTurn(auxTurn.row.id, {
      ...auxTurn.row,
      phase: "completed",
    });
    turns.end(mainTurn.turn);
    now = new Date(once.trigger.at);
    const receipt = await accepted.promise;
    assert.equal(receipt.sessionId, auxTarget.sessionId);
    assert.equal(receipt.captured.request.userMessage, once.input.userMessage);
    const later = await begin(auxTarget);
    const runs = sessionScheduleAgentSuccessSchemas.schedule_list_runs.parse(
      await later.command("schedule_list_runs", { id: once.id }),
    );
    assert.deepEqual(
      runs,
      await later.tool("schedule_list_runs", { id: once.id }),
    );
    assert.deepEqual(
      runs.result.items.map(({ receiptId, status, turnId }) => ({
        receiptId,
        status,
        turnId,
      })),
      [{ receiptId: receipt.id, status: "queued", turnId: null }],
    );
    const canceled = await later.tool("schedule_cancel", {
      id: once.id,
    });
    assert.deepEqual(
      {
        ok: true,
        result: { ...(canceled.result as object), markdownLink: onceLink },
      },
      await later.command("schedule_get", { id: once.id }),
    );
    const saved =
      sessionScheduleAgentSuccessSchemas.schedule_get.parse(canceled);
    assert.equal(saved.result.state, "canceled");
    assert.deepEqual(saved.result.registrar, madeOnce.result.registrar);
    assert.deepEqual(saved.result.latestRun, runs.result.items[0]);

    turns.end(later.turn);
    const staleParent = await begin({
      ...auxTarget,
      mainIncarnationId: randomUUID(),
    });
    const deniedStaleParent = await staleParent.command(
      "schedule_get",
      { id: once.id },
      1,
    );
    assert.equal(deniedStaleParent.code, "SESSION_ACTOR_UNAVAILABLE");
    assert.deepEqual(
      await staleParent.tool("schedule_get", { id: once.id }),
      deniedStaleParent,
    );

    const special = await begin(mainTarget, {
      sessionKind: "character-authoring",
    });
    const deniedSpecial = await special.command("schedule_list", {}, 1);
    assert.equal(deniedSpecial.code, "SESSION_FORBIDDEN");
    assert.deepEqual(await special.tool("schedule_list"), deniedSpecial);

    turns.end(special.turn);
    const active = await begin(mainTarget);
    const errorId = randomUUID();
    rejectInput = "Check the scheduled workspace";
    await active.command("schedule_create", {
      id: errorId,
      trigger: { kind: "cron", expression: "* * * * *" },
      input: { userMessage: rejectInput },
    });
    now = new Date("2030-09-09T10:01:00.000Z");
    await schedules.wake();
    /** 読むだけではエラーを解除しない公開の照会を使う。 */
    const state = async () =>
      sessionScheduleAgentSuccessSchemas.schedule_get.parse(
        await active.tool("schedule_get", { id: errorId }),
      ).result;
    const autoPaused = await state();
    assert.equal(autoPaused.state, "paused");
    assert.equal(autoPaused.pauseReason, "Test workspace is unavailable.");
    const error = autoPaused.unconfirmedRun!;
    assert.equal(error.status, "rejected");
    const unconfirmedPage = await active.command("schedule_list", {
      unconfirmedOnly: true,
    });
    assert.deepEqual(
      await active.tool("schedule_list", { unconfirmedOnly: true }),
      unconfirmedPage,
    );
    assert.equal(unconfirmedPage.result.total, 1);
    assert.equal(
      (await active.tool("schedule_list_runs", { id: errorId })).ok,
      true,
    );
    assert.deepEqual((await state()).unconfirmedRun, error);
    const ack = {
      id: errorId,
      occurrenceAt: error.occurrenceAt,
      attempt: error.attempt,
    };
    const acked = await active.command("schedule_acknowledge", ack);
    assert.equal(acked.result.unconfirmedRun, undefined);
    assert.equal(acked.result.pauseReason, autoPaused.pauseReason);
    assert.equal(acked.result.state, "paused");
    assert.equal(acked.result.latestRun.reason, error.reason);
    assert.equal(acked.result.latestRun.status, "rejected");

    const revised = await active.command("schedule_update", {
      id: errorId,
      expectedRevision: autoPaused.revision,
      input: { userMessage: "Edited scheduled workspace" },
    });
    const olderRequest = {
      id: errorId,
      requestId: randomUUID(),
      expectedRevision: autoPaused.revision,
    };
    now = new Date("2030-09-09T10:01:01.000Z");
    rejectInput = null;
    const conflict = await active.command("schedule_retry", olderRequest, 1);
    assert.equal(conflict.code, SESSION_SCHEDULE_REJECTED_CODE);
    assert.equal(conflict.effect, "none");
    assert.deepEqual(
      await active.tool("schedule_retry", olderRequest),
      conflict,
    );
    const expected = {
      ...olderRequest,
      expectedRevision: revised.result.revision,
    };
    const older = await active.command("schedule_retry", expected);
    await active.tool("schedule_update", {
      id: errorId,
      expectedRevision: expected.expectedRevision,
      input: { userMessage: "Check the scheduled workspace" },
    });
    assert.deepEqual(await active.tool("schedule_retry", expected), older);
    assert.deepEqual(await active.command("schedule_retry", expected), older);
    assert.equal(older.result.status, "queued");
    now = new Date("2030-09-09T10:01:02.000Z");
    rejectInput = "Check the scheduled workspace";
    const failedAgain = await active.tool("schedule_retry", {
      id: errorId,
      requestId: randomUUID(),
    });
    assert.equal(failedAgain.ok, true);
    const newer = (await state()).unconfirmedRun!;
    assert.equal(newer.status, "rejected");
    assert.notEqual(newer.occurrenceAt, error.occurrenceAt);
    await active.tool("schedule_acknowledge", ack);
    assert.deepEqual((await state()).unconfirmedRun, newer);
    const claimed = await stores.queue.claimNext(mainTarget);
    assert.equal(claimed?.id, older.result.receiptId);
    assert.equal(
      claimed?.captured.request.userMessage,
      "Edited scheduled workspace",
    );
    await stores.queue.markStarted(mainTarget, claimed!.id, {
      turnId: active.turnId,
      userMessageSeq: 0,
    });
    assert.deepEqual((await state()).unconfirmedRun, newer);

    rejectInput = null;
    now = new Date("2030-09-09T10:01:03.000Z");
    const acceptedAgain = await active.command("schedule_retry", {
      id: errorId,
      requestId: randomUUID(),
    });
    assert.equal(acceptedAgain.result.status, "queued");
    assert.deepEqual((await state()).unconfirmedRun, newer);
    await stores.queue.settle(
      mainTarget,
      claimed!.id,
      "failed",
      "Older Turn failed after retry acceptance.",
    );
    const next = await stores.queue.claimNext(mainTarget);
    assert.equal(next?.id, acceptedAgain.result.receiptId);
    assert.deepEqual((await state()).unconfirmedRun, newer);
    await stores.queue.markStarted(mainTarget, next!.id, {
      turnId: active.turnId,
      userMessageSeq: 1,
    });
    const lateFailure = (await state()).unconfirmedRun;
    assert.equal(lateFailure?.receiptId, claimed!.id);
    assert.equal(
      lateFailure?.reason,
      "Older Turn failed after retry acceptance.",
    );
    const history = sessionScheduleAgentSuccessSchemas.schedule_list_runs.parse(
      await active.tool("schedule_list_runs", { id: errorId }),
    ).result.items;
    assert.equal(
      history.find((run) => run.occurrenceAt === newer.occurrenceAt)
        ?.unconfirmedError,
      undefined,
    );
    assert.equal((await state()).state, "paused");
    assert.equal((await state()).nextAt, null);
    assert.equal((await state()).pauseReason, autoPaused.pauseReason);
    const deleted = await active.command("schedule_delete", { id: errorId });
    assert.equal(deleted.result.deleted, true);
    assert.equal(deleted.result.latestRun.status, "running");
    const deletedList = await active.command("schedule_list", {
      deletedOnly: true,
    });
    assert.deepEqual(
      await active.tool("schedule_list", { deletedOnly: true }),
      deletedList,
    );
    assert.deepEqual(
      deletedList.result.items.find(
        (item: { id: string }) => item.id === errorId,
      ),
      deleted.result,
    );
    assert.deepEqual(
      await active.command("schedule_get", { id: errorId }),
      await active.tool("schedule_get", { id: errorId }),
    );
    assert.equal(
      (await active.command("schedule_get", { id: errorId })).result
        .markdownLink,
      undefined,
    );
    assert.equal(
      (await active.command("schedule_list_runs", { id: errorId })).result
        .total,
      4,
    );

    await schedules.close();
    await bundle.client.close();
    const cancel = { id: cron.id };
    const unavailable = await active.command("schedule_cancel", cancel, 1);
    assert.equal(unavailable.code, "SESSION_OPERATION_FAILED");
    assert.equal(unavailable.effect, "none");
    assert.deepEqual(await active.tool("schedule_cancel", cancel), unavailable);
  },
);
