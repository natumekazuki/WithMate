import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { MainSessionTurnQueueFacade } from "../../src-electron/app/main-session-turn-queue-facade.js";
import {
  assertCapturedComposerAttachmentsAvailable,
  resolveComposerAttachmentsForDelivery,
  type ComposerAttachmentFsOps,
} from "../../src-electron/files/composer-attachments.js";
import { physicalFs } from "../../src-electron/files/physical-fs.js";
import {
  WorkspaceDirectoryValidationError,
  WorkspaceDirectoryValidationService,
} from "../../src-electron/files/workspace-directory-validation-service.js";
import { resolveWorkspaceDirectoryValidationMessage } from "../../src-shared/window/workspace-directory-validation.js";
import {
  RuntimeTurnInactiveError,
  runWithRuntimeTurnAdmission,
  type RuntimeTurnAdmission,
} from "../../src-electron/platform/agent-runtime/runtime-turn-admission.js";
import { composeProviderInput } from "../../src-electron/providers/provider-prompt.js";
import {
  isSessionScheduleRejection,
  SESSION_SCHEDULE_NOT_FOUND_CODE,
  SESSION_SCHEDULE_REJECTED_CODE,
} from "../../src-electron/session/session-schedule-errors.js";
import { SessionScheduleService } from "../../src-electron/session/session-schedule-service.js";
import {
  SessionTurnQueueService,
  type SessionTurnQueueServiceDeps,
} from "../../src-electron/session/session-turn-queue-service.js";
import { APP_DATABASE_V6_FILENAME } from "../../src-electron/storage/database-schema-v6.js";
import { createV6StorageWorkerBundle } from "../../src-electron/storage/storage-worker-bundle.js";
import {
  StorageWorkerRemoteError,
  StorageWorkerUnknownOutcomeError,
} from "../../src-electron/storage/storage-worker-client.js";
import {
  sessionSchedulePageSchema,
  sessionScheduleRunSchema,
  sessionScheduleRunPageSchema,
  sessionScheduleSchema,
  type SessionSchedule,
  type SessionScheduleActor,
  type SessionScheduleChangeEvent,
} from "../../src-shared/session/session-schedule.js";
import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import {
  buildNewSession,
  getSessionIncarnationId,
} from "../../src-shared/session/session-state.js";
import type { SessionTurnQueueReceipt } from "../../src-shared/session/session-turn-queue.js";
import {
  createDefaultAppSettings,
  DEFAULT_PROVIDER_APP_SETTINGS,
} from "../../src-shared/settings/provider-settings-state.js";

const user = { kind: "user" } as const;

/** 実 SQLite Worker、通常キュー、受付前検証、予約サービスを、時刻と障害を操作できる形で組み立てる。 */
async function fixture(t: TestContext, start: string) {
  const directory = await mkdtemp(join(tmpdir(), "withmate-schedule-"));
  const dbPath = join(directory, APP_DATABASE_V6_FILENAME);
  const bundle = createV6StorageWorkerBundle({
    dbPath,
    userDataPath: directory,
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
  const main = await bundle.stores.session.insertSession(
    buildNewSession({
      id: "scheduled-main",
      taskTitle: "Scheduled",
      workspaceLabel: "Workspace",
      workspacePath: directory,
      branch: "main",
      characterId: "unknown",
      character: "Unknown",
      characterIconPath: "",
      characterThemeColors: { main: "#123456", sub: "#abcdef" },
      provider: "codex",
      model: "deep",
      reasoningEffort: "high",
      approvalMode: "never",
    }),
  );
  const mainTarget = {
    kind: "main" as const,
    sessionId: main.id,
    incarnationId: getSessionIncarnationId(main),
  };
  const settings = createDefaultAppSettings();
  settings.codingProviderSettings.codex = {
    ...DEFAULT_PROVIDER_APP_SETTINGS,
    enabled: true,
  };
  settings.codingProviderSettings.claude = {
    ...DEFAULT_PROVIDER_APP_SETTINGS,
    enabled: true,
  };
  let now = Date.parse(start);
  let providerUnavailableError: Error | null = null;
  let onValidateProvider: ((provider: string) => void | Promise<void>) | null =
    null;
  let workspaceValidator = new WorkspaceDirectoryValidationService();
  let attachmentFsOps: ComposerAttachmentFsOps = physicalFs;
  let initialAttachmentResolutions = 0;
  let retryAttachmentValidations = 0;
  let activeTimer: { delayMs: number; callback: () => void } | null = null;
  const dispatched: SessionTurnQueueReceipt[] = [];
  const errors: unknown[] = [];
  const notificationErrors: unknown[] = [];
  const events: SessionScheduleChangeEvent[] = [];
  /** 既定の送出先として、即座に開始と完了を返す。 */
  let dispatch: SessionTurnQueueServiceDeps["dispatch"] = async (
    _receipt,
    onStarted,
  ) => {
    await onStarted({ turnId: String(dispatched.length), userMessageSeq: 0 });
    return { state: "completed" };
  };
  let schedules!: SessionScheduleService;
  const queue = new SessionTurnQueueService({
    store: bundle.stores.queue,
    /** テスト中は対象 Session に別の実行中処理がない前提で開始する。 */
    isRunInFlight: () => false,
    /** Provider の代わりに、通常 Turn として送出された受付を記録する。 */
    dispatch: (receipt, onStarted, control) => {
      dispatched.push(receipt);
      return dispatch(receipt, onStarted, control);
    },
    /** 予約入力が実行中 Turn への追加入力へ流れた場合は検出する。 */
    getCoordinationInputTurnId: async () =>
      assert.fail("Scheduled input must start a new Turn."),
    /** 通常キューの状態変化を予約サービスの通知・再評価へつなぐ。 */
    onChanged: (_owner, origin) => {
      if (origin?.kind === "schedule") {
        schedules.notifyQueueChanged(origin.schedule?.id);
      }
    },
  });
  const facade = new MainSessionTurnQueueFacade({
    /** テスト中の永続ストア世代は常に有効として扱う。 */
    assertActive() {},
    /** テスト中は新規キュー受付を止めない。 */
    assertAccepting() {},
    /** 対象 Main Session を実 Worker から読み直す。 */
    getSession: (id) => bundle.stores.session.getSession(id),
    /** Main は保存済みの現在値、Auxiliary は保存行の ID と世代を持つ実行先として返す。 */
    getSessionForCoordination: async (target) => {
      if (target.kind === "main")
        return bundle.stores.session.getSession(target.sessionId);
      const auxiliary = await bundle.stores.auxiliary.getAuxiliarySession(
        target.sessionId,
      );
      const parent = await bundle.stores.session.getSession(
        auxiliary?.parentSessionId ?? main.id,
      );
      return auxiliary && parent
        ? { ...parent, id: auxiliary.id, incarnationId: auxiliary.createdAt }
        : null;
    },
    /** テスト内で切り替えるアプリ設定の現在値を返す。 */
    getAppSettings: async () => settings,
    /** 本番と同じ WorkspaceDirectoryValidationService で作業ディレクトリを検証する。 */
    validateWorkspace: async (session) => {
      const validation = await workspaceValidator.validate(
        session.workspacePath,
      );
      if (!validation.valid) {
        throw new WorkspaceDirectoryValidationError(
          validation.reason,
          `Workspace is unavailable. ${resolveWorkspaceDirectoryValidationMessage(validation)}`,
        );
      }
    },
    /** 一時的なカタログ障害を注入できる Provider カタログ検証。 */
    validateProvider: async (session) => {
      await onValidateProvider?.(session.provider);
      if (providerUnavailableError) throw providerUnavailableError;
      return {
        provider: {
          id: session.provider,
          label: session.provider,
          defaultModelId: "deep",
          defaultReasoningEffort: "high",
          models: [{ id: "deep", label: "Deep", reasoningEfforts: ["high"] }],
        },
      };
    },
    /** 添付エラーのない送信プレビューを返す。 */
    preview: async () => ({ errors: [], attachments: [] }),
    /** 予約初回発火の添付参照を本番と同じ境界で解決する。 */
    resolveScheduledAttachments: async (session, userMessage) => {
      initialAttachmentResolutions += 1;
      return resolveComposerAttachmentsForDelivery(
        session,
        userMessage,
        attachmentFsOps,
      );
    },
    /** 予約自動再試行の添付参照を本番の手動再送と同じ境界で再検証する。 */
    validateRetryAttachments: async (session, attachments) => {
      retryAttachmentValidations += 1;
      await assertCapturedComposerAttachmentsAvailable(
        session,
        attachments,
        attachmentFsOps,
      );
    },
    store: bundle.stores.queue,
    service: queue,
  });
  schedules = new SessionScheduleService({
    store: bundle.stores.schedule,
    /** テストで進めた仮想時刻を現在時刻として返す。 */
    now: () => new Date(now),
    /** 実タイマーを動かさず、設定された待ち時間とコールバックを記録して任意に発火させる。 */
    setTimer: (callback, delayMs) => {
      const entry = { delayMs, callback };
      activeTimer = entry;
      return () => {
        if (activeTimer === entry) activeTimer = null;
      };
    },
    /** 予約一回分の入力を本番と同じ受付前検証へ渡す。 */
    prepare: (run, requestId) =>
      facade.prepareScheduledDelivery(run.target, requestId, {
        userMessage: run.userMessage,
        ...(run.attachments !== undefined
          ? { attachments: run.attachments }
          : {}),
        ...(run.executionOptions
          ? { executionOptions: run.executionOptions }
          : {}),
      }),
    /** 予約試行と同時に保存された受付を実キューへ反映する。 */
    accept: (receipt) => queue.acceptCommittedReceipt(receipt),
    /** 評価エラーを検証用に記録する。 */
    onError: (error) => errors.push(error),
    /** 購読先で起きた例外を検証用に記録する。 */
    onNotificationError: (error) => notificationErrors.push(error),
  });
  schedules.subscribe((event) => events.push(event));
  /** Worker を閉じてから一時データを消す。 */
  t.after(async () => {
    await schedules.close();
    await queue.close();
    await bundle.client.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  return {
    bundle,
    dbPath,
    directory,
    main,
    mainTarget,
    settings,
    queue,
    schedules,
    dispatched,
    errors,
    notificationErrors,
    events,
    /** 現在設定されている再評価タイマーの待ち時間と発火口を返す。 */
    getActiveTimer: () => activeTimer,
    /** 予約サービスが参照する現在時刻を移す。 */
    setNow: (iso: string) => {
      now = Date.parse(iso);
    },
    /** 次に送出される通常 Turn の結果を差し替える。 */
    setDispatch: (next: SessionTurnQueueServiceDeps["dispatch"]) => {
      dispatch = next;
    },
    /** カタログ取得の一時障害を設定または解除する。 */
    setProviderUnavailable: (error: Error | null) => {
      providerUnavailableError = error;
    },
    /** Provider ごとのカタログ検証時フックを設定する。 */
    setValidateProviderHook: (
      hook: ((provider: string) => void | Promise<void>) | null,
    ) => {
      onValidateProvider = hook;
    },
    /** Workspace 検証サービスを差し替える。 */
    setWorkspaceValidator: (next: WorkspaceDirectoryValidationService) => {
      workspaceValidator = next;
    },
    /** 添付検証が使うファイルシステム操作を差し替える。 */
    setAttachmentFsOps: (next: ComposerAttachmentFsOps) => {
      attachmentFsOps = next;
    },
    /** 初回添付解決と再試行添付再検証の呼出回数を返す。 */
    getAttachmentCheckCounts: () => ({
      initial: initialAttachmentResolutions,
      retry: retryAttachmentValidations,
    }),
    /** 期限の評価と、受け付けた通常 Turn の確定まで待つ。 */
    evaluate: async () => {
      await schedules.wake();
      await queue.waitForPending();
    },
    /** 本番と同じ appendRunningTurnStart → append*Terminal → 通常 queue.settle の順で 1 Turn を確定させる。 */
    runRealTerminal: async (
      receipt: SessionTurnQueueReceipt,
      onStarted: (input: {
        turnId: string;
        userMessageSeq: number;
      }) => Promise<void>,
      options: {
        phase: "completed" | "failed" | "canceled";
        completedAt: string;
        reason?: string;
        beforeTerminal?: () => Promise<void>;
      },
    ) => {
      const aux = await bundle.stores.auxiliary.getAuxiliarySession(
        receipt.sessionId,
      );
      const userText =
        receipt.dispatched?.request.userMessage ??
        receipt.captured.request.userMessage;
      const execOptions =
        receipt.dispatched?.request.executionOptions ??
        receipt.captured.request.executionOptions;
      const turnSeed = {
        createdAt: options.completedAt,
        phase: "running" as const,
        provider: receipt.captured.provider,
        model: execOptions.model,
        reasoningEffort: execOptions.reasoningEffort,
        approvalMode: execOptions.approvalMode,
        sandboxMode: execOptions.codexSandboxMode,
        providerSandboxMode: execOptions.providerSandboxMode,
        threadId: "",
        errorMessage: "",
      };
      if (aux) {
        const expectedMessageCount = aux.messages.length;
        const started =
          await bundle.stores.auxiliary.appendAuxiliaryRunningTurnStart({
            auxiliarySessionId: aux.id,
            parentSessionId: aux.parentSessionId,
            createdAt: aux.createdAt,
            expectedMessageCount,
            updatedAt: options.completedAt,
            userMessage: { role: "user", text: userText },
            queuedTurn: {
              queueId: receipt.id,
              turn: {
                ...turnSeed,
                sessionId: aux.id,
                userMessageSeq: expectedMessageCount,
              },
            },
          });
        assert.ok(started?.queuedTurn, "Expected Auxiliary queued turn start.");
        await onStarted({
          turnId: String(started.queuedTurn.id),
          userMessageSeq: expectedMessageCount,
        });
        await options.beforeTerminal?.();
        const committed = await bundle.stores.auxiliary.appendAuxiliaryTerminal(
          {
            auxiliarySessionId: aux.id,
            parentSessionId: aux.parentSessionId,
            createdAt: aux.createdAt,
            expectedMessageCount: expectedMessageCount + 1,
            updatedAt: options.completedAt,
            assistantMessage:
              options.phase === "failed"
                ? {
                    role: "assistant",
                    text: "",
                    runFailure: options.reason ?? "Provider error",
                  }
                : {
                    role: "assistant",
                    text: options.phase === "completed" ? "done" : "canceled",
                  },
            runState: options.phase === "failed" ? "error" : "idle",
            threadId: "thread-aux",
            preview: options.phase === "completed" ? "done" : "",
            terminalCommit: {
              turnId: started.queuedTurn.id,
              sessionId: aux.id,
              phase: options.phase,
              assistantMessageSeq: expectedMessageCount + 1,
              threadId: "thread-aux",
              errorMessage: options.reason ?? "",
              completedAt: options.completedAt,
            },
          },
        );
        assert.ok(committed, "Expected Auxiliary terminal commit.");
      } else {
        const current = await bundle.stores.session.getSession(
          receipt.sessionId,
        );
        assert.ok(current, "Expected Main session for real terminal commit.");
        const expectedMessageCount = current.messages.length;
        const started = await bundle.stores.session.appendRunningTurnStart({
          sessionId: current.id,
          incarnationId: getSessionIncarnationId(current),
          expectedMessageCount,
          updatedAt: options.completedAt,
          userMessage: { role: "user", text: userText },
          queuedTurn: {
            queueId: receipt.id,
            turn: {
              ...turnSeed,
              sessionId: current.id,
              userMessageSeq: expectedMessageCount,
            },
          },
        });
        assert.ok(started.queuedTurn, "Expected Main queued turn start.");
        await onStarted({
          turnId: String(started.queuedTurn.id),
          userMessageSeq: expectedMessageCount,
        });
        await options.beforeTerminal?.();
        await bundle.stores.session.appendSessionTerminal({
          sessionId: current.id,
          incarnationId: getSessionIncarnationId(current),
          expectedMessageCount: expectedMessageCount + 1,
          assistantMessage:
            options.phase === "failed"
              ? {
                  role: "assistant",
                  text: "",
                  runFailure: options.reason ?? "Provider error",
                }
              : {
                  role: "assistant",
                  text: options.phase === "completed" ? "done" : "canceled",
                },
          metadata: {
            status: "idle",
            runState: options.phase === "failed" ? "error" : "idle",
            threadId: "thread-main",
            updatedAt: options.completedAt,
          },
          terminalCommit: {
            turnId: started.queuedTurn.id,
            sessionId: current.id,
            phase: options.phase,
            assistantMessageSeq: expectedMessageCount + 1,
            threadId: "thread-main",
            errorMessage: options.reason ?? "",
            completedAt: options.completedAt,
          },
        });
      }
      return {
        state: options.phase,
        ...(options.reason ? { reason: options.reason } : {}),
      };
    },
    /** 現在張られているタイマーを一回発火させ、次のタイマー再設定とキュー確定まで待つ。 */
    fireActiveTimer: async () => {
      const timer = activeTimer;
      assert.ok(timer, "Expected an armed schedule timer.");
      activeTimer = null;
      timer.callback();
      await waitFor(() => activeTimer !== null);
      await queue.waitForPending();
    },
  };
}

/** 予約管理の応答を共有 schema で検証して返す。 */
const schedule = (value: unknown): SessionSchedule =>
  sessionScheduleSchema.parse(value);

// @test-value v2
// kind = "contract"
// claim = "登録元Turnの終了とbinding失効後も予約が通常キューの新規Turnとして実行され、稼働中の重複Cron回は飛ばし、休止明けは最新一回だけを回収しpause中は回収しない"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/932" }
// fault = "登録元のTurnやbinding失効で発火が止まる、重なったCron回を完了直後に後追いする、休止中の全回を再生する、pause中の分を回収する、同じ回を二重受付する"
// observable = "実Workerの予約試行・通常キュー受付・追加入力判定・Provider入力来歴"
// observation_boundary = "public-boundary"
// scope = "SessionScheduleService → Storage Worker → SessionTurnQueueService"
// lifecycle = "permanent"
// @end-test-value
/** Agent が登録した10分毎の予約を、登録 Turn の終了と admission 失効後に UTC 周期どおり起動し、重複スキップ・休止復帰・pause非回収を通す。 */
test("予約は登録元Turn終了・失効後も発火し、稼働中の重複Cronを飛ばして休止明けは最新一回だけ回収する", async (t) => {
  const f = await fixture(t, "2030-01-01T10:01:00.000Z");
  const turn = await f.bundle.stores.turn.createSessionTurn({
    sessionId: f.main.id,
    createdAt: "2030-01-01T10:00:00.000Z",
    phase: "running",
    provider: "codex",
    model: "deep",
    reasoningEffort: "high",
    approvalMode: "never",
    threadId: "",
    errorMessage: "",
  });
  const agent: SessionScheduleActor = {
    ...f.mainTarget,
    turnId: String(turn.id),
  };
  const admission: RuntimeTurnAdmission = {
    state: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
  };
  const created = schedule(
    await runWithRuntimeTurnAdmission(admission, () =>
      f.schedules.execute(agent, "create", {
        id: randomUUID(),
        target: f.mainTarget,
        trigger: { kind: "cron", expression: "*/10 * * * *" },
        input: { userMessage: "Check the delegated work." },
      }),
    ),
  );
  assert.equal(created.nextAt, "2030-01-01T10:10:00.000Z");

  // 登録元 Turn を終了し admission を失効させると Agent からの操作は拒否されるが、登録済み予約の発火は独立して動く。
  Atomics.store(new Int32Array(admission.state), 0, 1);
  const { id: _id, ...turnInput } = turn;
  await f.bundle.stores.turn.updateSessionTurn(turn.id, {
    ...turnInput,
    phase: "completed",
    completedAt: "2030-01-01T10:02:00.000Z",
  });
  await assert.rejects(
    async () =>
      runWithRuntimeTurnAdmission(admission, () =>
        f.schedules.execute(agent, "pause", { id: created.id }),
      ),
    RuntimeTurnInactiveError,
  );

  let finish!: () => void;
  f.setDispatch(async (_receipt, onStarted) => {
    await onStarted({ turnId: "101", userMessageSeq: 0 });
    await new Promise<void>((resolve) => (finish = resolve));
    return { state: "completed" };
  });
  f.setNow("2030-01-01T10:10:30.000Z");
  await f.schedules.wake();
  await waitFor(() => f.dispatched.length === 1);
  const input = f.dispatched[0]!.dispatched!;
  assert.equal(input.origin?.kind, "schedule");
  assert.deepEqual(input.origin?.schedule, {
    id: created.id,
    occurrenceAt: "2030-01-01T10:10:00.000Z",
    attempt: 1,
    registrar: agent,
  });
  const prompt = composeProviderInput(input.request.userMessage, {
    origin: input.origin ?? null,
    originalChanged: false,
  });
  assert.match(prompt, /Sender: WithMate Schedule/);
  assert.match(prompt, /# Scheduled Input\n\nCheck the delegated work\./);

  // 10:10 分が実行中のまま 10:20 を通過し 10:25 に完了しても、10:20 は飛ばして次は 10:30。
  f.setNow("2030-01-01T10:20:30.000Z");
  await f.schedules.wake();
  finish();
  await f.queue.waitForPending();
  f.setNow("2030-01-01T10:25:00.000Z");
  await f.evaluate();
  const skipped = schedule(
    await f.schedules.execute(user, "get", { id: created.id }),
  );
  assert.equal(f.dispatched.length, 1);
  assert.equal(skipped.nextAt, "2030-01-01T10:30:00.000Z");
  assert.equal(skipped.latestRun?.status, "completed");

  // 10:30 分の完了後、アプリ停止・休止で 10:40/10:50/11:00 をまたいで 11:05 に復帰すると最新一回 (11:00) だけ発火する。
  f.setDispatch(async (_receipt, onStarted) => {
    await onStarted({
      turnId: String(100 + f.dispatched.length),
      userMessageSeq: f.dispatched.length,
    });
    return { state: "completed" };
  });
  f.setNow("2030-01-01T10:30:00.000Z");
  await f.evaluate();
  await f.evaluate();
  f.setNow("2030-01-01T11:05:00.000Z");
  await f.evaluate();
  assert.equal(f.dispatched.length, 3);

  // 意図的な pause 中の 11:10/11:20 は回収せず、11:25 の resume 後の次回は 11:30。
  f.setNow("2030-01-01T11:06:00.000Z");
  await f.schedules.execute(user, "pause", { id: created.id });
  f.setNow("2030-01-01T11:25:00.000Z");
  const resumed = schedule(
    await f.schedules.execute(user, "resume", { id: created.id }),
  );
  assert.equal(resumed.nextAt, "2030-01-01T11:30:00.000Z");
  await f.evaluate();
  assert.equal(f.dispatched.length, 3);

  const receipts = await f.bundle.stores.queue.listReceipts(f.mainTarget);
  assert.deepEqual(
    receipts.receipts.map(
      (receipt) => receipt.accepted?.origin?.schedule?.occurrenceAt,
    ),
    [
      "2030-01-01T10:10:00.000Z",
      "2030-01-01T10:30:00.000Z",
      "2030-01-01T11:00:00.000Z",
    ],
  );
  assert.deepEqual(f.errors, []);
});

// @test-value v2
// kind = "contract"
// claim = "実行境界で確定した失敗だけを5分→15分の最大2回まで再試行し、合成failed・結果不明・取消後・無効設定は再試行せず、一時的未受付失敗は同じ回の受理を回復する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/932" }
// fault = "上限を超えて再試行する、再起動回復の合成failedや結果不明を再試行する、取消後もretryAtが残る、一時的未受付失敗でCronを停止する"
// observable = "実Workerの試行履歴・再試行予定・通常キュー受付・自動停止理由"
// observation_boundary = "public-boundary"
// scope = "通常キューの終端保存・再起動回復と予約の再試行／受付回復"
// lifecycle = "permanent"
// @end-test-value
/** 確定失敗の2回上限・結果不明・再起動合成failed・再試行取消・一時障害からの受理回復・無効設定による自動停止を実Workerで検証する。 */
test("確定失敗だけを有限再試行し、合成failed・結果不明・無効設定・一時的未受付失敗を区別する", async (t) => {
  const base = Date.now();
  /** 基準時刻から指定ミリ秒後の ISO 日時を組み立てる。 */
  const plusMs = (ms: number) => new Date(base + ms).toISOString();
  const f = await fixture(t, plusMs(0));
  const onceAt = plusMs(60_000);
  const retryTarget = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "once", at: onceAt },
      input: { userMessage: "Run the nightly check." },
    }),
  );

  // Main 本番の appendSessionTerminal(failed) → 通常 settle() を通し、
  // 実際の completedAt 基準で 5分→15分 の最大2回まで再試行され、2度目の settle で時刻が上書きされないことを確かめる。
  const mainFailCompletedAt = [
    plusMs(65_000),
    plusMs(65_000 + 5 * 60_000 + 2_000),
    plusMs(65_000 + 20 * 60_000 + 4_000),
  ];
  let mainFailIndex = 0;
  f.setDispatch(async (receipt, onStarted) => {
    const completedAt = mainFailCompletedAt[mainFailIndex++] ?? plusMs(65_000);
    return f.runRealTerminal(receipt, onStarted, {
      phase: "failed",
      completedAt,
      reason: "Provider error",
    });
  });
  f.setNow(onceAt);
  await f.evaluate();
  const afterAttempt1 = schedule(
    await f.schedules.execute(user, "get", { id: retryTarget.id }),
  );
  assert.equal(afterAttempt1.latestRun?.status, "failed");
  assert.equal(
    afterAttempt1.latestRun?.retryAt,
    new Date(Date.parse(mainFailCompletedAt[0]!) + 5 * 60_000).toISOString(),
  );

  f.setNow(
    new Date(
      Date.parse(afterAttempt1.latestRun!.retryAt!) + 1000,
    ).toISOString(),
  );
  await f.evaluate();
  const afterAttempt2 = schedule(
    await f.schedules.execute(user, "get", { id: retryTarget.id }),
  );
  assert.equal(afterAttempt2.latestRun?.attempt, 2);
  assert.equal(
    afterAttempt2.latestRun?.retryAt,
    new Date(Date.parse(mainFailCompletedAt[1]!) + 15 * 60_000).toISOString(),
  );
  assert.equal(
    f.dispatched[1]!.dispatched?.origin?.schedule?.previousReceiptId,
    afterAttempt1.latestRun!.receiptId,
  );

  f.setNow(
    new Date(
      Date.parse(afterAttempt2.latestRun!.retryAt!) + 1000,
    ).toISOString(),
  );
  await f.evaluate();
  const afterAttempt3 = schedule(
    await f.schedules.execute(user, "get", { id: retryTarget.id }),
  );
  assert.equal(afterAttempt3.latestRun?.attempt, 3);
  assert.equal(afterAttempt3.latestRun?.status, "failed");
  assert.equal(afterAttempt3.latestRun?.retryAt, null);

  // Auxiliary 本番の appendAuxiliaryTerminal(failed → completed) でも再試行が実 completedAt 基準で動き、
  // 実終端 canceled は再試行されないことを確かめる。
  const aux = await f.bundle.stores.auxiliary.upsertAuxiliarySession({
    ...f.main,
    id: "aux-real-terminal",
    parentSessionId: f.main.id,
    title: "Aux Terminal",
    runState: "idle",
    preview: "",
    createdAt: plusMs(0),
    updatedAt: plusMs(0),
    characterId: undefined,
    characterRuntimeSnapshot: undefined,
    composerDraft: "",
    displayAfterMessageIndex: null,
    creationContext: {
      generationId: "aux-terminal-test",
      parentIncarnationId: f.mainTarget.incarnationId,
    },
    messages: [],
  });
  const auxTarget = {
    kind: "auxiliary" as const,
    sessionId: aux.id,
    incarnationId: aux.createdAt,
    mainSessionId: f.main.id,
    mainIncarnationId: f.mainTarget.incarnationId,
  };
  const auxOnceAt = plusMs(90_000);
  const auxFailedAt = plusMs(95_000);
  const auxSucceededAt = plusMs(95_000 + 5 * 60_000 + 5_000);
  let auxAttempts = 0;
  f.setNow(plusMs(0));
  const auxRetry = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: auxTarget,
      trigger: { kind: "once", at: auxOnceAt },
      input: { userMessage: "Aux real terminal retry." },
    }),
  );
  f.setDispatch(async (receipt, onStarted) => {
    auxAttempts += 1;
    return f.runRealTerminal(receipt, onStarted, {
      phase: auxAttempts === 1 ? "failed" : "completed",
      completedAt: auxAttempts === 1 ? auxFailedAt : auxSucceededAt,
      ...(auxAttempts === 1 ? { reason: "Aux provider error" } : {}),
    });
  });
  f.setNow(auxOnceAt);
  await f.evaluate();
  const auxAfter1 = schedule(
    await f.schedules.execute(user, "get", { id: auxRetry.id }),
  );
  assert.equal(auxAfter1.latestRun?.status, "failed");
  assert.equal(
    auxAfter1.latestRun?.retryAt,
    new Date(Date.parse(auxFailedAt) + 5 * 60_000).toISOString(),
  );
  f.setNow(auxAfter1.latestRun!.retryAt!);
  await f.evaluate();
  const auxAfter2 = schedule(
    await f.schedules.execute(user, "get", { id: auxRetry.id }),
  );
  assert.equal(auxAfter2.latestRun?.attempt, 2);
  assert.equal(auxAfter2.latestRun?.status, "completed");
  assert.equal(auxAfter2.latestRun?.retryAt, null);

  // 実終端の canceled は再試行せず、稼働中に重なった Cron 回も appendSessionTerminal 内で消化されて後追いしない。
  const canceledOnceAt = plusMs(100_000);
  f.setNow(plusMs(0));
  const canceledRunSchedule = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "once", at: canceledOnceAt },
      input: { userMessage: "Cancel during turn." },
    }),
  );
  f.setDispatch(async (receipt, onStarted) =>
    f.runRealTerminal(receipt, onStarted, {
      phase: "canceled",
      completedAt: plusMs(102_000),
      reason: "User stopped",
    }),
  );
  f.setNow(canceledOnceAt);
  await f.evaluate();
  const afterCanceledRun = schedule(
    await f.schedules.execute(user, "get", { id: canceledRunSchedule.id }),
  );
  assert.equal(afterCanceledRun.latestRun?.status, "canceled");
  assert.equal(afterCanceledRun.latestRun?.retryAt, null);

  const overlapAnchor = new Date(base + 7_200_000);
  overlapAnchor.setUTCMinutes(0, 0, 0);
  const overlapStart = new Date(overlapAnchor.getTime() - 60_000).toISOString();
  const overlapFirst = overlapAnchor.toISOString();
  const overlapCompletedAt = new Date(
    overlapAnchor.getTime() + 15 * 60_000,
  ).toISOString();
  const overlapNextExpected = new Date(
    overlapAnchor.getTime() + 20 * 60_000,
  ).toISOString();
  f.setNow(overlapStart);
  const overlapCron = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "cron", expression: "*/10 * * * *" },
      input: { userMessage: "Real terminal overlap digest." },
    }),
  );
  // 10:10 の wake を挟まず 10:15 に appendSessionTerminal で直接完了しても、10:10 を後追いせず次は 10:20 になる。
  const dispatchedBeforeOverlap = f.dispatched.length;
  f.setDispatch(async (receipt, onStarted) =>
    f.runRealTerminal(receipt, onStarted, {
      phase: "completed",
      completedAt: overlapCompletedAt,
      /** 終端保存時の仮想時計を完了時刻へ進める。 */
      beforeTerminal: async () => {
        f.setNow(overlapCompletedAt);
      },
    }),
  );
  f.setNow(overlapFirst);
  await f.evaluate();
  const afterOverlap = schedule(
    await f.schedules.execute(user, "get", { id: overlapCron.id }),
  );
  assert.equal(f.dispatched.length, dispatchedBeforeOverlap + 1);
  assert.equal(afterOverlap.nextAt, overlapNextExpected);
  assert.equal(afterOverlap.latestRun?.status, "completed");
  await f.schedules.execute(user, "cancel", { id: overlapCron.id });

  // 再試行待ちの予約を取り消すと retryAt が消え、期限が来ても再投入しない。
  f.setDispatch(async (receipt, onStarted) =>
    f.runRealTerminal(receipt, onStarted, {
      phase: "failed",
      completedAt: plusMs(125_000),
      reason: "Provider error",
    }),
  );
  f.setNow(plusMs(0));
  const cancelAt = plusMs(120_000);
  const cancelable = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "once", at: cancelAt },
      input: { userMessage: "Cancel while retry pending." },
    }),
  );
  f.setNow(cancelAt);
  await f.evaluate();
  const waitingRetry = schedule(
    await f.schedules.execute(user, "get", { id: cancelable.id }),
  );
  assert.ok(waitingRetry.latestRun?.retryAt);
  const canceled = schedule(
    await f.schedules.execute(user, "cancel", { id: cancelable.id }),
  );
  assert.equal(canceled.state, "canceled");
  assert.equal(canceled.latestRun?.retryAt, null);
  const dispatchedBeforeCancel = f.dispatched.length;
  f.setNow(plusMs(2 * 3_600_000));
  await f.evaluate();
  assert.equal(f.dispatched.length, dispatchedBeforeCancel);

  // 結果不明 (dispatch 例外) と再起動回復の合成 failed はどちらも自動再試行しない。
  f.setNow(plusMs(0));
  const unknownAt = plusMs(180_000);
  const unknownSchedule = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "once", at: unknownAt },
      input: { userMessage: "Outcome lost." },
    }),
  );
  f.setDispatch(async () => {
    throw new Error("The execution outcome was lost.");
  });
  f.setNow(unknownAt);
  await f.evaluate();
  const unknownAfter = schedule(
    await f.schedules.execute(user, "get", { id: unknownSchedule.id }),
  );
  assert.equal(unknownAfter.latestRun?.status, "unknown");
  assert.equal(unknownAfter.latestRun?.retryAt, null);

  // 実キューの recoverInterrupted が合成する failed を確認するため、実行中 Turn を残して再起動回復を実行する。
  f.setNow(plusMs(0));
  const syntheticAt = plusMs(240_000);
  const syntheticSchedule = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "once", at: syntheticAt },
      input: { userMessage: "Crash mid-turn." },
    }),
  );
  const currentMain = await f.bundle.stores.session.getSession(f.main.id);
  const syntheticUserSeq = currentMain?.messages.length ?? 0;
  const runningTurn = await f.bundle.stores.turn.createSessionTurn({
    sessionId: f.main.id,
    createdAt: syntheticAt,
    phase: "running",
    provider: "codex",
    model: "deep",
    reasoningEffort: "high",
    approvalMode: "never",
    userMessageSeq: syntheticUserSeq,
    threadId: "",
    errorMessage: "",
  });
  const db = new DatabaseSync(f.dbPath);
  try {
    db.prepare(
      "INSERT INTO session_messages_v6(session_id, seq, role, body, created_at) VALUES(?, ?, 'user', ?, ?)",
    ).run(
      f.main.id,
      syntheticUserSeq,
      JSON.stringify({ role: "user", text: "Crash mid-turn." }),
      syntheticAt,
    );
  } finally {
    db.close();
  }
  const dueBatch = await f.bundle.stores.schedule.listDue(syntheticAt);
  const syntheticDue = dueBatch.due.find(
    ({ scheduleId }) => scheduleId === syntheticSchedule.id,
  )!;
  const firedSynthetic = await f.bundle.stores.schedule.fire(
    syntheticDue,
    {
      provider: "codex",
      workspacePath: f.directory,
      attachments: [],
      request: {
        clientRequestId: randomUUID(),
        submitSource: "composer",
        userMessage: "Crash mid-turn.",
        executionOptions: captureSessionExecutionOptions(f.main),
      },
      origin: {
        kind: "schedule",
        operation: "send",
        targetSessionId: f.mainTarget.sessionId,
        targetIncarnationId: f.mainTarget.incarnationId,
      },
    },
    syntheticAt,
  );
  assert.equal(firedSynthetic.outcome, "accepted");
  // 予約受付は実行中 Turn への追加入力へ流せず、常に新しい Turn として扱う。
  await assert.rejects(
    f.bundle.stores.queue.claimForInput(
      f.mainTarget,
      firedSynthetic.receipt.id,
      String(runningTurn.id),
    ),
    /must start a new Turn/,
  );
  await f.bundle.stores.queue.claimNext(f.mainTarget);
  await f.bundle.stores.queue.markStarted(
    f.mainTarget,
    firedSynthetic.receipt.id,
    {
      turnId: String(runningTurn.id),
      userMessageSeq: syntheticUserSeq,
    },
  );
  await f.bundle.stores.queue.recoverInterrupted();
  const afterRecovery = schedule(
    await f.schedules.execute(user, "get", { id: syntheticSchedule.id }),
  );
  assert.equal(afterRecovery.latestRun?.receiptState, "failed");
  assert.equal(afterRecovery.latestRun?.status, "interrupted");
  assert.equal(afterRecovery.latestRun?.retryAt, null);

  // 一時的な未受付失敗は Cron を止めず、回復後に同じ回を受け付ける。既知の無効設定は理由付きで止める。
  const cronBase = new Date(base + 3_600_000);
  cronBase.setUTCMinutes(50, 0, 0);
  const cronStart = cronBase.toISOString();
  const firstHour = new Date(cronBase.getTime() + 10 * 60_000).toISOString();
  const afterFirstHour = new Date(
    cronBase.getTime() + 11 * 60_000,
  ).toISOString();
  const secondHour = new Date(cronBase.getTime() + 70 * 60_000).toISOString();
  f.setNow(cronStart);
  const transientCron = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "cron", expression: "0 * * * *" },
      input: { userMessage: "Hourly check." },
    }),
  );
  f.setDispatch(async (_receipt, onStarted) => {
    await onStarted({
      turnId: String(400 + f.dispatched.length),
      userMessageSeq: f.dispatched.length + 10,
    });
    return { state: "completed" };
  });
  f.setProviderUnavailable(new Error("Catalog temporarily unavailable"));
  f.setNow(firstHour);
  await f.evaluate();
  const deferred = schedule(
    await f.schedules.execute(user, "get", { id: transientCron.id }),
  );
  assert.equal(deferred.state, "active");
  assert.equal(deferred.latestRun, null);

  f.setProviderUnavailable(null);
  f.setNow(afterFirstHour);
  await f.evaluate();
  const recovered = schedule(
    await f.schedules.execute(user, "get", { id: transientCron.id }),
  );
  assert.equal(recovered.state, "active");
  assert.equal(recovered.latestRun?.occurrenceAt, firstHour);
  assert.equal(recovered.latestRun?.attempt, 1);
  assert.equal(recovered.latestRun?.status, "completed");

  f.settings.codingProviderSettings.codex = {
    ...DEFAULT_PROVIDER_APP_SETTINGS,
    enabled: false,
  };
  f.setNow(secondHour);
  await f.evaluate();
  const invalidStopped = schedule(
    await f.schedules.execute(user, "get", { id: transientCron.id }),
  );
  assert.equal(invalidStopped.state, "paused");
  assert.match(invalidStopped.pauseReason ?? "", /disabled/i);
  assert.equal(invalidStopped.latestRun?.status, "rejected");
  assert.equal(invalidStopped.latestRun?.receiptId, null);
  const runsPage = sessionScheduleRunPageSchema.parse(
    await f.schedules.execute(user, "list_runs", { id: transientCron.id }),
  );
  assert.equal(runsPage.total, 2);
});

// @test-value v2
// kind = "contract"
// claim = "Agentは所属Mainの世代まで一致する自分の通常Sessionの予約だけを扱え、他個体と不存在は同じ確定拒否、未確定エラーは拒否と区別される"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/932" }
// fault = "現在の親で過去の予約を付け替える、他個体の予約の有無や既存ID競合を漏らす、特殊SessionやManaged Subagentを予約できる、結果不明を変更なしと誤認する"
// observable = "実Workerの応答・例外のcode/outcome・試行と受付"
// observation_boundary = "public-boundary"
// scope = "Storage Worker の予約操作・確定拒否判定・発火時の対象照合"
// lifecycle = "permanent"
// @end-test-value
/** 親の世代だけが変わった Auxiliary の予約、他個体／不存在の同一拒否、特殊 Session・Managed Subagent 拒否、確定拒否と結果不明の分離を検証する。 */
test("予約は所属Mainの世代まで照合し、拒否と結果不明・特殊Sessionを区別する", async (t) => {
  const f = await fixture(t, "2030-01-01T10:01:00.000Z");
  const auxiliary = await f.bundle.stores.auxiliary.upsertAuxiliarySession({
    ...f.main,
    id: "scheduled-aux",
    parentSessionId: f.main.id,
    title: "Aux",
    runState: "idle",
    createdAt: "aux-generation",
    composerDraft: "",
    displayAfterMessageIndex: null,
    creationContext: {
      generationId: "test",
      parentIncarnationId: f.mainTarget.incarnationId,
    },
  });
  const auxTarget = {
    kind: "auxiliary" as const,
    sessionId: auxiliary.id,
    incarnationId: auxiliary.createdAt,
    mainSessionId: f.main.id,
    mainIncarnationId: f.mainTarget.incarnationId,
  };
  const special = await f.bundle.stores.session.insertSession(
    buildNewSession({
      id: "authoring-session",
      sessionKind: "character-authoring",
      taskTitle: "Authoring",
      workspaceLabel: "Workspace",
      workspacePath: f.directory,
      branch: "main",
      characterId: "unknown",
      character: "Unknown",
      characterIconPath: "",
      characterThemeColors: { main: "#123456", sub: "#abcdef" },
      provider: "codex",
      model: "deep",
      reasoningEffort: "high",
      approvalMode: "never",
    }),
  );
  const { child: managedSubagent } =
    await f.bundle.stores.auxiliary.startManagedSubagent(
      f.mainTarget,
      {
        ...f.main,
        id: "managed-child",
        parentSessionId: f.main.id,
        title: "Subagent",
        runState: "idle",
        composerDraft: "",
        messages: [],
        displayAfterMessageIndex: null,
        characterId: undefined,
        characterRuntimeSnapshot: undefined,
        createdAt: "sub-generation",
        updatedAt: "sub-generation",
      },
      {
        request: {
          clientRequestId: randomUUID(),
          userMessage: "Subagent work",
          executionOptions: captureSessionExecutionOptions(f.main),
        },
        attachments: [],
        provider: f.main.provider,
        workspacePath: f.main.workspacePath,
      },
    );

  // 特殊 Session と Managed Subagent は予約対象にできない。
  assert.equal(
    (
      await rejection(
        f.schedules.execute(user, "create", {
          id: randomUUID(),
          target: {
            kind: "main",
            sessionId: special.id,
            incarnationId: getSessionIncarnationId(special),
          },
          trigger: { kind: "cron", expression: "0 * * * *" },
          input: { userMessage: "Should not schedule special session." },
        }),
      )
    ).code,
    SESSION_SCHEDULE_REJECTED_CODE,
  );
  assert.equal(
    (
      await rejection(
        f.schedules.execute(user, "create", {
          id: randomUUID(),
          target: {
            kind: "auxiliary",
            sessionId: managedSubagent.id,
            incarnationId: managedSubagent.createdAt,
            mainSessionId: f.main.id,
            mainIncarnationId: f.mainTarget.incarnationId,
          },
          trigger: { kind: "cron", expression: "0 * * * *" },
          input: { userMessage: "Should not schedule subagent." },
        }),
      )
    ).code,
    SESSION_SCHEDULE_REJECTED_CODE,
  );

  const db = new DatabaseSync(f.dbPath);
  try {
    db.prepare(
      "INSERT INTO session_turns_v6(id,auxiliary_session_id,phase,started_at,updated_at) VALUES(901,?,'completed','now','now')",
    ).run(auxiliary.id);
  } finally {
    db.close();
  }
  const auxAgent: SessionScheduleActor = { ...auxTarget, turnId: "901" };
  const auxSchedule = schedule(
    await f.schedules.execute(auxAgent, "create", {
      id: randomUUID(),
      target: auxTarget,
      trigger: { kind: "cron", expression: "0 * * * *" },
      input: { userMessage: "Aux follow-up." },
    }),
  );
  const mainSchedule = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "cron", expression: "0 * * * *" },
      input: { userMessage: "Main follow-up." },
    }),
  );

  // 他個体の予約と不存在の予約は同じコード・同じ文言。create の既存 ID 衝突も所有者を漏らさない。
  const hidden = await rejection(
    f.bundle.stores.schedule.get(auxAgent, { id: mainSchedule.id }),
  );
  const missing = await rejection(
    f.bundle.stores.schedule.get(auxAgent, { id: randomUUID() }),
  );
  assert.deepEqual(
    [hidden.code, hidden.message],
    [missing.code, missing.message],
  );
  assert.equal(hidden.code, SESSION_SCHEDULE_NOT_FOUND_CODE);

  const foreignIdCreate = await rejection(
    f.schedules.execute(auxAgent, "create", {
      id: mainSchedule.id,
      target: auxTarget,
      trigger: { kind: "cron", expression: "0 * * * *" },
      input: { userMessage: "Probe foreign id." },
    }),
  );
  const ownIdReuse = await rejection(
    f.schedules.execute(auxAgent, "create", {
      id: auxSchedule.id,
      target: auxTarget,
      trigger: { kind: "cron", expression: "0 * * * *" },
      input: { userMessage: "Different body." },
    }),
  );
  assert.deepEqual(
    [foreignIdCreate.code, foreignIdCreate.message],
    [ownIdReuse.code, ownIdReuse.message],
  );
  assert.equal(foreignIdCreate.code, SESSION_SCHEDULE_REJECTED_CODE);

  // 同じコードでも outcome !== "rejected" や StorageWorkerUnknownOutcomeError は確定拒否にしない。
  assert.equal(
    isSessionScheduleRejection(
      new StorageWorkerRemoteError(
        "Unknown",
        SESSION_SCHEDULE_REJECTED_CODE,
        "unknown",
      ),
    ),
    false,
  );
  assert.equal(
    isSessionScheduleRejection(
      new StorageWorkerRemoteError(
        "Not executed",
        SESSION_SCHEDULE_NOT_FOUND_CODE,
        "not-executed",
      ),
    ),
    false,
  );

  const run = (
    await f.bundle.stores.schedule.listDue("2030-01-01T11:00:00.000Z")
  ).due.find(({ scheduleId }) => scheduleId === mainSchedule.id)!;
  const unknown = await f.bundle.stores.schedule
    .fire(
      run,
      {
        provider: "codex",
        workspacePath: f.main.workspacePath,
        attachments: [],
        request: {
          clientRequestId: randomUUID(),
          submitSource: "composer",
          userMessage: "Different input",
          executionOptions: captureSessionExecutionOptions(f.main),
        },
        origin: {
          kind: "schedule",
          operation: "send",
          targetSessionId: f.mainTarget.sessionId,
          targetIncarnationId: f.mainTarget.incarnationId,
        },
      },
      "2030-01-01T11:00:00.000Z",
    )
    .then(
      () => assert.fail("A mismatched delivery must not be accepted."),
      (error: unknown) => error,
    );
  assert.equal(isSessionScheduleRejection(unknown), false);
  assert.ok(unknown instanceof StorageWorkerUnknownOutcomeError);
  assert.equal(
    (await f.bundle.stores.schedule.listRuns(user, { id: mainSchedule.id }))
      .total,
    0,
  );

  // 親 Main の世代だけ置換し、Aux の id・created_at は同じままにする。
  const replaceDb = new DatabaseSync(f.dbPath);
  try {
    replaceDb
      .prepare("UPDATE sessions_v6 SET incarnation_id = ? WHERE id = ?")
      .run("replaced-generation", f.main.id);
  } finally {
    replaceDb.close();
  }
  const replacedActor = await rejection(
    f.bundle.stores.schedule.list(auxAgent, {}),
  );
  assert.equal(replacedActor.code, SESSION_SCHEDULE_REJECTED_CODE);
  const currentAgent: SessionScheduleActor = {
    ...auxAgent,
    mainIncarnationId: "replaced-generation",
  };
  assert.deepEqual(
    (await f.bundle.stores.schedule.list(currentAgent, {})).items,
    [],
  );
  assert.equal(
    (
      await rejection(
        f.bundle.stores.schedule.get(currentAgent, { id: auxSchedule.id }),
      )
    ).code,
    SESSION_SCHEDULE_NOT_FOUND_CODE,
  );

  f.setNow("2030-01-01T11:00:00.000Z");
  await f.evaluate();
  const stopped = schedule(
    await f.schedules.execute(user, "get", { id: auxSchedule.id }),
  );
  assert.equal(stopped.state, "paused");
  assert.equal(stopped.latestRun?.status, "rejected");
  assert.equal(stopped.latestRun?.receiptId, null);
  assert.deepEqual(stopped.target, auxTarget);
  const mainStopped = schedule(
    await f.schedules.execute(user, "get", { id: mainSchedule.id }),
  );
  for (const old of [mainStopped, stopped]) {
    assert.equal(old.latestRun?.status, "rejected");
    assert.ok(old.pauseReason);
    assert.equal(old.unconfirmedRun, undefined);
    const runs = await f.bundle.stores.schedule.listRuns(user, { id: old.id });
    assert.equal(runs.items[0]?.reason, old.latestRun.reason);
    assert.equal(runs.items[0]?.unconfirmedError, undefined);
  }
  assert.equal(
    (await f.bundle.stores.schedule.list(user, { unconfirmedOnly: true }))
      .total,
    0,
  );
  assert.equal(
    f.dispatched.some(({ sessionId }) => sessionId === auxiliary.id),
    false,
  );
});

/** 手動実行の検証中に個体が失効しても拒否試行を残さず、旧予約の取消・履歴と受付済みキーの再照会は維持する。 */
test("手動実行の受付中に予約対象が失効したら新規の試行と論理削除を拒む", async (t) => {
  const f = await fixture(t, "2030-01-01T10:01:00.000Z");
  const created = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "cron", expression: "0 * * * *" },
      input: { userMessage: "Check schedule owner before accepting." },
    }),
  );
  const paused = schedule(
    await f.schedules.execute(user, "pause", { id: created.id }),
  );
  const acceptedKey = {
    id: paused.id,
    requestId: randomUUID(),
    expectedRevision: paused.revision,
  };
  const accepted = sessionScheduleRunSchema.parse(
    await f.schedules.execute(user, "retry", acceptedKey),
  );
  assert.ok(accepted.receiptId);
  f.setValidateProviderHook(() => {
    const db = new DatabaseSync(f.dbPath);
    try {
      db.prepare("UPDATE sessions_v6 SET incarnation_id = ? WHERE id = ?").run(
        "replaced-during-validation",
        f.main.id,
      );
    } finally {
      db.close();
    }
  });
  const newKey = { ...acceptedKey, requestId: randomUUID() };
  await assert.rejects(
    f.schedules.execute(user, "retry", newKey),
    isSessionScheduleRejection,
  );
  await assert.rejects(
    f.schedules.execute(user, "retry", newKey),
    isSessionScheduleRejection,
  );
  await assert.rejects(
    f.schedules.execute(user, "delete", {
      id: paused.id,
      expectedRevision: paused.revision,
    }),
    isSessionScheduleRejection,
  );
  const canceled = schedule(
    await f.schedules.execute(user, "cancel", { id: paused.id }),
  );
  assert.equal(canceled.state, "canceled");
  assert.equal(canceled.deleted, undefined);
  const replay = sessionScheduleRunSchema.parse(
    await f.schedules.execute(user, "retry", acceptedKey),
  );
  assert.equal(replay.receiptId, accepted.receiptId);
  const history = await f.bundle.stores.schedule.listRuns(user, {
    id: paused.id,
  });
  assert.deepEqual(
    history.items.map((run) => run.receiptId),
    [accepted.receiptId],
  );
});

// @test-value v2
// kind = "contract"
// claim = "一覧の対象・状態絞り込みと次回順がページング前に効き、変更通知の例外で保存が失敗せず、expectedRevision省略でも更新できる"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/932" }
// fault = "2ページ目以降で絞り込みや次回順が崩れる、expectedRevision必須で操作を拒否する、購読者の例外で保存が失敗する"
// observable = "実Workerの一覧ページ・更新結果・subscribe通知"
// observation_boundary = "public-boundary"
// scope = "SessionScheduleService の一覧契約・任意revision更新・変更購読"
// lifecycle = "permanent"
// @end-test-value
/** 一覧のページング前絞り込み・次回順、expectedRevision の任意指定と競合保護、変更購読と通知失敗隔離を検証する。 */
test("一覧の絞り込みと次回順がページをまたいで効き、変更購読の失敗で保存を壊さない", async (t) => {
  const f = await fixture(t, "2030-03-01T00:00:00.000Z");
  const second = await f.bundle.stores.session.insertSession(
    buildNewSession({
      id: "scheduled-second",
      taskTitle: "Second",
      workspaceLabel: "Workspace",
      workspacePath: f.directory,
      branch: "main",
      characterId: "unknown",
      character: "Unknown",
      characterIconPath: "",
      characterThemeColors: { main: "#123456", sub: "#abcdef" },
      provider: "codex",
      model: "deep",
      reasoningEffort: "high",
      approvalMode: "never",
    }),
  );
  const secondTarget = {
    kind: "main" as const,
    sessionId: second.id,
    incarnationId: getSessionIncarnationId(second),
  };

  // 例外を投げる購読者がいても、保存や他の購読者への通知は継続する。
  f.schedules.subscribe(() => {
    throw new Error("Renderer window closed");
  });

  const late = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "once", at: "2030-03-01T03:00:00.000Z" },
      input: { userMessage: "Third" },
    }),
  );
  const early = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: secondTarget,
      trigger: { kind: "once", at: "2030-03-01T01:00:00.000Z" },
      input: { userMessage: "First" },
    }),
  );
  const middle = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "once", at: "2030-03-01T02:00:00.000Z" },
      input: { userMessage: "Second" },
    }),
  );
  const pausedCron = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "cron", expression: "0 * * * *" },
      input: { userMessage: "Paused" },
    }),
  );
  await f.schedules.execute(user, "pause", { id: pausedCron.id });

  // expectedRevision を省略して更新でき、古い expectedRevision を明示すれば競合拒否になる。
  const updated = schedule(
    await f.schedules.execute(user, "update", {
      id: late.id,
      input: { userMessage: "Third updated" },
    }),
  );
  assert.equal(updated.revision, 2);
  assert.ok("userMessage" in updated.input);
  assert.equal(updated.input.userMessage, "Third updated");
  const conflict = await rejection(
    f.schedules.execute(user, "update", {
      id: late.id,
      expectedRevision: 1,
      input: { userMessage: "Stale update" },
    }),
  );
  assert.equal(conflict.code, SESSION_SCHEDULE_REJECTED_CODE);

  const page1 = sessionSchedulePageSchema.parse(
    await f.schedules.execute(user, "list", {
      state: "active",
      limit: 2,
      offset: 0,
    }),
  );
  const page2 = sessionSchedulePageSchema.parse(
    await f.schedules.execute(user, "list", {
      state: "active",
      limit: 2,
      offset: 2,
    }),
  );
  assert.equal(page1.total, 3);
  assert.equal(page1.nextOffset, 2);
  assert.equal(page2.total, 3);
  assert.equal(page2.nextOffset, null);
  assert.deepEqual(
    [...page1.items, ...page2.items].map(({ id }) => id),
    [early.id, middle.id, late.id],
  );

  const pausedOnly = sessionSchedulePageSchema.parse(
    await f.schedules.execute(user, "list", {
      target: f.mainTarget,
      state: "paused",
    }),
  );
  assert.deepEqual(
    pausedOnly.items.map(({ id }) => id),
    [pausedCron.id],
  );
  assert.ok(f.notificationErrors.length >= 4);
  assert.ok(
    f.events.some(
      (event) =>
        event.scheduleId === pausedCron.id && event.reason === "definition",
    ),
  );
});

// @test-value v2
// kind = "regression"
// claim = "毎分Cronの一時障害や周期をまたぐ事前検証でも最初の回を同じidentityで1回だけ受理し、正の再評価間隔を保ちつつ別予約と処理中到来を遅らせない"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/932" }
// fault = "未受付のまま次周期にすり替わる、遅い事前検証でstaleになる、delay=0の無限再評価に入る、別予約を遅らせる・取りこぼす"
// observable = "固定時計での待ち時間・受理されたoccurrenceAt・受付回数・次回予定"
// observation_boundary = "public-boundary"
// scope = "SessionScheduleService と Storage Worker の未受付保持・タイマー再評価"
// lifecycle = "permanent"
// @end-test-value
/** 毎分Cronの一時障害と周期をまたぐ遅い事前検証を通して、同じ07:00の1回受理・正の再評価間隔・別予約の非遅延を検証する。 */
test("未受付の回が残っても正の間隔で再評価し、別予約と処理中到来を遅らせず最初の回を一回だけ受け付ける", async (t) => {
  const f = await fixture(t, "2030-04-01T06:59:15.000Z");
  const claudeSession = await f.bundle.stores.session.insertSession(
    buildNewSession({
      id: "scheduled-claude",
      taskTitle: "Claude",
      workspaceLabel: "Workspace",
      workspacePath: f.directory,
      branch: "main",
      characterId: "unknown",
      character: "Unknown",
      characterIconPath: "",
      characterThemeColors: { main: "#123456", sub: "#abcdef" },
      provider: "claude",
      model: "deep",
      reasoningEffort: "high",
      approvalMode: "never",
    }),
  );
  const claudeTarget = {
    kind: "main" as const,
    sessionId: claudeSession.id,
    incarnationId: getSessionIncarnationId(claudeSession),
  };

  const deferredCron = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "cron", expression: "* * * * *" },
      input: { userMessage: "Codex minutely check." },
    }),
  );
  await f.schedules.execute(user, "create", {
    id: randomUUID(),
    target: claudeTarget,
    trigger: { kind: "once", at: "2030-04-01T07:05:00.000Z" },
    input: { userMessage: "Far Claude check." },
  });
  await f.evaluate();

  let codexFailed = true;
  let codexChecks = 0;
  let advanceOnNextCodexCheck: string | null = null;
  f.setValidateProviderHook((provider) => {
    if (provider !== "codex") return;
    codexChecks += 1;
    if (advanceOnNextCodexCheck) {
      f.setNow(advanceOnNextCodexCheck);
      advanceOnNextCodexCheck = null;
    }
    if (codexFailed) throw new Error("Codex catalog temporarily unavailable");
  });

  // 07:00 の一時障害は未受付の 07:00 を保持したまま 60,000ms 待ちになり、0ms 連打しない。
  f.setNow("2030-04-01T07:00:00.000Z");
  await f.evaluate();
  assert.equal(codexChecks, 1);
  assert.equal(f.getActiveTimer()?.delayMs, 60_000);
  assert.equal(
    schedule(await f.schedules.execute(user, "get", { id: deferredCron.id }))
      .latestRun,
    null,
  );

  // 60秒より前の別予約 (07:00:20) は遅らせずに発火し、完了後は再び 60,000ms 待ちに戻る。
  const soonerOther = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: claudeTarget,
      trigger: { kind: "once", at: "2030-04-01T07:00:20.000Z" },
      input: { userMessage: "Soon Claude check." },
    }),
  );
  await waitFor(() => f.getActiveTimer()?.delayMs === 20_000);
  f.setNow("2030-04-01T07:00:20.000Z");
  await f.fireActiveTimer();
  assert.equal(
    schedule(await f.schedules.execute(user, "get", { id: soonerOther.id }))
      .latestRun?.status,
    "completed",
  );
  assert.equal(f.getActiveTimer()?.delayMs, 60_000);

  // 再評価処理中に時計が進んで到来した別予約 (07:01:25) を delay=0 で取りこぼさず、回収後は 60,000ms に戻る。
  const midFlightOther = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: claudeTarget,
      trigger: { kind: "once", at: "2030-04-01T07:01:25.000Z" },
      input: { userMessage: "Mid-flight Claude check." },
    }),
  );
  await waitFor(() => f.getActiveTimer()?.delayMs === 60_000);

  f.setNow("2030-04-01T07:01:20.000Z");
  advanceOnNextCodexCheck = "2030-04-01T07:01:26.000Z";
  await f.fireActiveTimer();
  assert.equal(f.getActiveTimer()?.delayMs, 0);
  assert.equal(
    schedule(await f.schedules.execute(user, "get", { id: midFlightOther.id }))
      .latestRun,
    null,
  );

  await f.fireActiveTimer();
  assert.equal(
    schedule(await f.schedules.execute(user, "get", { id: midFlightOther.id }))
      .latestRun?.status,
    "completed",
  );
  assert.equal(f.getActiveTimer()?.delayMs, 60_000);

  // 復旧後の事前検証自体が 1 周期をまたいで 07:03:40 に終わっても、最初の 07:00 が 1 回だけ受理され次は 07:04 になる。
  codexFailed = false;
  f.setNow("2030-04-01T07:02:26.000Z");
  advanceOnNextCodexCheck = "2030-04-01T07:03:40.000Z";
  await f.fireActiveTimer();
  const recovered = schedule(
    await f.schedules.execute(user, "get", { id: deferredCron.id }),
  );
  assert.equal(recovered.latestRun?.occurrenceAt, "2030-04-01T07:00:00.000Z");
  assert.equal(recovered.latestRun?.attempt, 1);
  assert.equal(recovered.latestRun?.status, "completed");
  assert.equal(recovered.nextAt, "2030-04-01T07:04:00.000Z");
  assert.equal(
    (await f.bundle.stores.queue.listReceipts(f.mainTarget)).receipts.length,
    1,
  );
  assert.equal(f.getActiveTimer()?.delayMs, 20_000);
});

// @test-value v2
// kind = "regression"
// claim = "本文のみの更新や同値triggerを再掲した更新は未受付の単発・Cron回を失わず、更新前の旧revisionが確定直前に競合しても旧入力では送出しない"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/932" }
// fault = "本文のみ更新や同値trigger再掲で未受付回が消える・単発が過去拒否される、競合した旧入力が送出される"
// observable = "更新後のnextAt・revision・受付履歴と実送出本文"
// observation_boundary = "public-boundary"
// scope = "SessionScheduleStorage.update と SessionScheduleService.fire の競合制御"
// lifecycle = "permanent"
// @end-test-value
/** 未受付の単発・Cron予約に対する本文のみ更新および同値trigger再掲更新で予定回を保持し、事前検証中の再更新でも旧入力を送らないことを検証する。 */
test("本文のみまたは同値trigger再掲の更新は未受付回を保持し、競合した旧revisionの入力を送出しない", async (t) => {
  const f = await fixture(t, "2030-05-01T06:59:00.000Z");
  const onceAt = "2030-05-01T07:00:00.000Z";
  const created = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "once", at: onceAt },
      input: { userMessage: "Original once message." },
    }),
  );

  // 07:00 に一時障害で未受付となった後、07:01 に本文だけを更新しても active かつ次回/未受付回を失わない。
  f.setProviderUnavailable(new Error("Catalog temporarily unavailable"));
  f.setNow(onceAt);
  await f.evaluate();
  f.setNow("2030-05-01T07:01:00.000Z");
  const edited = schedule(
    await f.schedules.execute(user, "update", {
      id: created.id,
      input: { userMessage: "Intermediate once message." },
    }),
  );
  assert.equal(edited.state, "active");
  assert.equal(edited.revision, 2);
  assert.equal(edited.nextAt, onceAt);

  // 到来後に元と同値（UTC正規化一致）の単発 trigger を再掲して本文を更新しても過去指定として拒否せず未受付回を保つ。
  const sameOnceTriggerEdited = schedule(
    await f.schedules.execute(user, "update", {
      id: created.id,
      trigger: { kind: "once", at: "2030-05-01T07:00:00Z" },
      input: { userMessage: "Same-trigger once message." },
    }),
  );
  assert.equal(sameOnceTriggerEdited.state, "active");
  assert.equal(sameOnceTriggerEdited.revision, 3);
  assert.equal(sameOnceTriggerEdited.nextAt, onceAt);

  // 実際に別の過去時刻へ変える更新は従来どおり拒否する。
  await rejection(
    f.schedules.execute(user, "update", {
      id: created.id,
      trigger: { kind: "once", at: "2030-05-01T06:59:30.000Z" },
      input: { userMessage: "Different past trigger." },
    }),
  );

  // 事前検証の途中でさらに本文を更新すると、旧 revision の fire は stale となり、最新入力だけが 1 回送出される。
  f.setProviderUnavailable(null);
  let releaseFirstPreflight!: () => void;
  let enteredFirstPreflight!: () => void;
  const firstPreflightStarted = new Promise<void>(
    (resolve) => (enteredFirstPreflight = resolve),
  );
  const firstPreflightGate = new Promise<void>(
    (resolve) => (releaseFirstPreflight = resolve),
  );
  let preflightCalls = 0;
  f.setValidateProviderHook(async () => {
    preflightCalls += 1;
    if (preflightCalls === 1) {
      enteredFirstPreflight();
      await firstPreflightGate;
    }
  });
  const pendingEval = f.schedules.wake();
  await firstPreflightStarted;
  const finalEdited = schedule(
    await f.schedules.execute(user, "update", {
      id: created.id,
      input: { userMessage: "Final once message." },
    }),
  );
  assert.equal(finalEdited.revision, 4);
  assert.equal(finalEdited.nextAt, onceAt);
  releaseFirstPreflight();
  await pendingEval;
  await f.queue.waitForPending();

  assert.equal(f.dispatched.length, 1);
  assert.equal(
    f.dispatched[0]!.dispatched?.request.userMessage,
    "Final once message.",
  );
  assert.equal(
    f.dispatched[0]!.dispatched?.origin?.schedule?.occurrenceAt,
    onceAt,
  );
  const completed = schedule(
    await f.schedules.execute(user, "get", { id: created.id }),
  );
  assert.equal(completed.nextAt, null);
  assert.equal(completed.latestRun?.status, "completed");

  // 10分Cronでも 09:59 作成 → 10:01 に 10:00 分が未受付選択された後、同値Cronと新本文を update しても 10:00 分を保ち 1 回だけ送る。
  f.setValidateProviderHook(null);
  f.setNow("2030-05-01T09:59:00.000Z");
  const cron = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "cron", expression: "*/10 * * * *" },
      input: { userMessage: "Original cron message." },
    }),
  );
  f.setProviderUnavailable(new Error("Catalog temporarily unavailable"));
  f.setNow("2030-05-01T10:01:00.000Z");
  await f.evaluate();
  const sameCronUpdated = schedule(
    await f.schedules.execute(user, "update", {
      id: cron.id,
      trigger: { kind: "cron", expression: " */10 * * * * " },
      input: { userMessage: "Updated cron message." },
    }),
  );
  assert.equal(sameCronUpdated.revision, 2);
  assert.equal(sameCronUpdated.nextAt, "2030-05-01T10:00:00.000Z");

  f.setProviderUnavailable(null);
  f.setNow("2030-05-01T10:02:00.000Z");
  await f.evaluate();
  assert.equal(f.dispatched.length, 2);
  assert.equal(
    f.dispatched[1]!.dispatched?.request.userMessage,
    "Updated cron message.",
  );
  assert.equal(
    f.dispatched[1]!.dispatched?.origin?.schedule?.occurrenceAt,
    "2030-05-01T10:00:00.000Z",
  );
  const cronAfterFire = schedule(
    await f.schedules.execute(user, "get", { id: cron.id }),
  );
  assert.equal(cronAfterFire.nextAt, "2030-05-01T10:10:00.000Z");
  assert.equal(cronAfterFire.latestRun?.status, "completed");
});

// @test-value v2
// kind = "regression"
// claim = "10:00分がキューに残ったまま終了し11:05に起動復帰した場合、10:00分を二重投入せず完了後に停止期間の最新11:00分を1回だけ回収し、稼働中重なり・結果不明・pause/cancel後は動かさない"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/932" }
// fault = "起動時の未完了判定で停止期間の11:00分を捨ててしまう、キュー先回復で11:00分が消える、結果不明やpause/cancel後に11:00分が発火する、稼働中の11:10分を後追いする"
// observable = "実Workerの起動回復順・送出されたoccurrenceAt列・次回予定"
// observation_boundary = "public-boundary"
// scope = "SessionTurnQueueService.start と SessionScheduleService の起動・復帰回復"
// lifecycle = "permanent"
// @end-test-value
/** キュー残留で停止した10分Cronの11:05復帰を、通常キュー先回復・稼働中重なり・結果不明・pause/cancelと合わせて検証する。 */
test("停止期間にキューが残った10分Cronは復帰後の前回確定後に最新1回だけ回収し、稼働中重なり・結果不明・pause/cancelと区別する", async (t) => {
  const f = await fixture(t, "2030-06-01T09:55:00.000Z");
  /** 10:00分の受付だけをキューに残した停止直前の状態を作る。 */
  const seedQueuedTenOClock = async (
    target: typeof f.mainTarget,
    label: string,
  ) => {
    f.setNow("2030-06-01T09:55:00.000Z");
    const created = schedule(
      await f.schedules.execute(user, "create", {
        id: randomUUID(),
        target,
        trigger: { kind: "cron", expression: "*/10 * * * *" },
        input: { userMessage: label },
      }),
    );
    const dueBatch = await f.bundle.stores.schedule.listDue(
      "2030-06-01T10:00:00.000Z",
    );
    const due = dueBatch.due.find((item) => item.scheduleId === created.id)!;
    const fired = await f.bundle.stores.schedule.fire(
      due,
      {
        provider: "codex",
        workspacePath: f.directory,
        attachments: [],
        request: {
          clientRequestId: randomUUID(),
          submitSource: "composer",
          userMessage: label,
          executionOptions: captureSessionExecutionOptions(f.main),
        },
        origin: {
          kind: "schedule",
          operation: "send",
          targetSessionId: target.sessionId,
          targetIncarnationId: target.incarnationId,
        },
      },
      "2030-06-01T10:00:00.000Z",
    );
    assert.equal(fired.outcome, "accepted");
    return created;
  };

  // ケース1: 10:00分がキューに残ったまま停止し 11:05 に通常キューを先に起動。
  // 10:00分が 11:12 まで実行されて稼働中の 11:10分をまたいでも、完了後に停止期間の 11:00分だけ 1 回回収し 11:10分は後追いしない。
  const mainCron = await seedQueuedTenOClock(
    f.mainTarget,
    "Main queued restart check.",
  );
  let finishTenOClock!: () => void;
  let tenOClockStarted!: () => void;
  const tenOClockRunning = new Promise<void>(
    (resolve) => (tenOClockStarted = resolve),
  );
  f.setDispatch(async (receipt, onStarted) => {
    const occ = receipt.dispatched?.origin?.schedule?.occurrenceAt;
    if (occ === "2030-06-01T10:00:00.000Z") {
      return f.runRealTerminal(receipt, onStarted, {
        phase: "completed",
        completedAt: "2030-06-01T11:12:00.000Z",
        /** 10:00 分が実行中に 11:05 起動・11:10 稼働中重なりを通過するまで待機する。 */
        beforeTerminal: async () => {
          tenOClockStarted();
          await new Promise<void>((resolve) => (finishTenOClock = resolve));
        },
      });
    }
    return f.runRealTerminal(receipt, onStarted, {
      phase: "completed",
      completedAt: "2030-06-01T11:13:00.000Z",
    });
  });

  f.setNow("2030-06-01T11:05:00.000Z");
  await f.queue.start(async () => {
    await f.schedules.captureMissed();
  });
  await tenOClockRunning;
  await f.schedules.wake({ recover: true });
  // 10:00 分の実行中は二重投入も 11:00 分の先走りもしない。
  assert.equal(f.dispatched.length, 1);
  assert.equal(
    f.dispatched[0]!.dispatched?.origin?.schedule?.occurrenceAt,
    "2030-06-01T10:00:00.000Z",
  );

  // 稼働中の 11:10 分はスキップされ、未回収の 11:00 分は保持したまま次回予定が 11:20 へ進む。
  f.setNow("2030-06-01T11:10:00.000Z");
  await f.schedules.wake();
  assert.equal(f.dispatched.length, 1);

  f.setNow("2030-06-01T11:12:00.000Z");
  finishTenOClock();
  await f.queue.waitForPending();
  await f.evaluate();
  assert.equal(f.dispatched.length, 2);
  assert.deepEqual(
    f.dispatched.map((r) => r.dispatched?.origin?.schedule?.occurrenceAt),
    ["2030-06-01T10:00:00.000Z", "2030-06-01T11:00:00.000Z"],
  );
  const afterRecovery = schedule(
    await f.schedules.execute(user, "get", { id: mainCron.id }),
  );
  assert.equal(afterRecovery.nextAt, "2030-06-01T11:20:00.000Z");
  await f.schedules.execute(user, "cancel", { id: mainCron.id });

  // ケース2: 結果不明が続く間は 11:00 分を動かさない。また明示 pause 後は完了しても 11:00 分を回収しない。
  const unknownSession = await f.bundle.stores.session.insertSession(
    buildNewSession({
      id: "restart-unknown-session",
      taskTitle: "Unknown Restart",
      workspaceLabel: "Workspace",
      workspacePath: f.directory,
      branch: "main",
      characterId: "unknown",
      character: "Unknown",
      characterIconPath: "",
      characterThemeColors: { main: "#123456", sub: "#abcdef" },
      provider: "codex",
      model: "deep",
      reasoningEffort: "high",
      approvalMode: "never",
    }),
  );
  const unknownTarget = {
    kind: "main" as const,
    sessionId: unknownSession.id,
    incarnationId: getSessionIncarnationId(unknownSession),
  };
  const pausedSession = await f.bundle.stores.session.insertSession(
    buildNewSession({
      id: "restart-paused-session",
      taskTitle: "Paused Restart",
      workspaceLabel: "Workspace",
      workspacePath: f.directory,
      branch: "main",
      characterId: "unknown",
      character: "Unknown",
      characterIconPath: "",
      characterThemeColors: { main: "#123456", sub: "#abcdef" },
      provider: "codex",
      model: "deep",
      reasoningEffort: "high",
      approvalMode: "never",
    }),
  );
  const pausedTarget = {
    kind: "main" as const,
    sessionId: pausedSession.id,
    incarnationId: getSessionIncarnationId(pausedSession),
  };
  await seedQueuedTenOClock(unknownTarget, "Unknown outcome on restart.");
  const pausedCron = await seedQueuedTenOClock(
    pausedTarget,
    "Paused before completion.",
  );

  let finishPausedRun!: () => void;
  let pausedRunStarted!: () => void;
  const pausedRunning = new Promise<void>(
    (resolve) => (pausedRunStarted = resolve),
  );
  f.setDispatch(async (receipt, onStarted) => {
    if (receipt.sessionId === unknownTarget.sessionId) {
      throw new Error("Execution outcome could not be confirmed.");
    }
    return f.runRealTerminal(receipt, onStarted, {
      phase: "completed",
      completedAt: "2030-06-01T11:06:00.000Z",
      /** pause 完了まで 10:00 分の終了を待つ。 */
      beforeTerminal: async () => {
        pausedRunStarted();
        await new Promise<void>((resolve) => (finishPausedRun = resolve));
      },
    });
  });

  f.setNow("2030-06-01T11:05:00.000Z");
  await f.queue.start(async () => {
    await f.schedules.captureMissed();
  });
  await pausedRunning;
  await f.schedules.execute(user, "pause", { id: pausedCron.id });
  f.setNow("2030-06-01T11:06:00.000Z");
  finishPausedRun();
  await f.queue.waitForPending();
  await f.evaluate();

  assert.deepEqual(
    (await f.bundle.stores.queue.listReceipts(unknownTarget)).receipts.map(
      (r) => r.accepted?.origin?.schedule?.occurrenceAt,
    ),
    ["2030-06-01T10:00:00.000Z"],
  );
  assert.deepEqual(
    (await f.bundle.stores.queue.listReceipts(pausedTarget)).receipts.map(
      (r) => r.accepted?.origin?.schedule?.occurrenceAt,
    ),
    ["2030-06-01T10:00:00.000Z"],
  );
});

// @test-value v2
// kind = "contract"
// claim = "自動再試行は実送出時点の添付参照をvalidateRetryAttachments境界で引き継ぎ、Workspaceと添付の一時I/O障害は未受付延期、既知の不正入力だけ理由付き停止にする"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/932" }
// fault = "再試行で本文から新規添付を再探索する、失効済み添付権限を無視する、Workspaceや添付の一時I/O障害でCronを永久停止する"
// observable = "再試行の添付一覧・検証呼出回数・一時障害後の同一回受理・既知不正でのpauseReason"
// observation_boundary = "public-boundary"
// scope = "MainSessionTurnQueueFacade.prepareScheduledDelivery と composer-attachments / WorkspaceDirectoryValidationService"
// lifecycle = "permanent"
// @end-test-value
/** 自動再試行での添付参照引き継ぎ・再検証と、Workspace／添付における一時的I/O障害と既知の不正入力の区別を検証する。 */
test("自動再試行は送出済み添付をvalidateRetryAttachmentsで引き継ぎ、Workspaceと添付の一時I/O障害を確定拒否と区別する", async (t) => {
  const f = await fixture(t, "2030-07-01T09:55:00.000Z");
  const reportPath = join(f.directory, "report.txt");
  await writeFile(reportPath, "report content", "utf8");
  const transientIo = Object.assign(new Error("Temporary I/O failure"), {
    code: "EIO",
  });
  const missingErr = Object.assign(new Error("Missing path"), {
    code: "ENOENT",
  });

  // 1. Workspace の一時 I/O 障害 (unavailable) は Cron を止めずに延期し、復旧後に同じ 10:00 を 1 回受け付ける。
  const cron = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "cron", expression: "0 * * * *" },
      input: { userMessage: "Inspect @report.txt please." },
    }),
  );
  f.setWorkspaceValidator(
    new WorkspaceDirectoryValidationService({
      /** 絶対パスとして扱う。 */
      isAbsolute: () => true,
      /** 一時的な I/O 障害を返す。 */
      stat: async () => {
        throw transientIo;
      },
      /** アクセス検査は素通しする。 */
      access: async () => {},
    }),
  );
  f.setNow("2030-07-01T10:00:00.000Z");
  await f.evaluate();
  const afterWsIo = schedule(
    await f.schedules.execute(user, "get", { id: cron.id }),
  );
  assert.equal(afterWsIo.state, "active");
  assert.equal(afterWsIo.latestRun, null);

  // 2. 初回添付の一時 I/O 障害 (EIO) も Cron を止めずに同じ 10:00 を保持し、復旧後に 1 回だけ受理される。
  f.setWorkspaceValidator(new WorkspaceDirectoryValidationService());
  f.setAttachmentFsOps({
    /** 添付 stat の一時 I/O 障害を再現する。 */
    stat: async () => {
      throw transientIo;
    },
    realpath: physicalFs.realpath,
  });
  f.setNow("2030-07-01T10:01:00.000Z");
  await f.evaluate();
  const afterAttachIo = schedule(
    await f.schedules.execute(user, "get", { id: cron.id }),
  );
  assert.equal(afterAttachIo.state, "active");
  assert.equal(afterAttachIo.latestRun, null);

  // 3. 復旧して 10:00 の attempt 1 が @report.txt 付きで送出され本番終端で失敗する。
  f.setAttachmentFsOps(physicalFs);
  let attemptCount = 0;
  f.setDispatch(async (receipt, onStarted) => {
    attemptCount += 1;
    return f.runRealTerminal(receipt, onStarted, {
      phase: "failed",
      completedAt:
        attemptCount === 1
          ? "2030-07-01T10:02:00.000Z"
          : "2030-07-01T10:08:00.000Z",
      reason: "Transient provider error",
    });
  });
  f.setNow("2030-07-01T10:02:00.000Z");
  await f.evaluate();
  const afterAttempt1 = schedule(
    await f.schedules.execute(user, "get", { id: cron.id }),
  );
  assert.equal(
    afterAttempt1.latestRun?.occurrenceAt,
    "2030-07-01T10:00:00.000Z",
  );
  assert.equal(afterAttempt1.latestRun?.attempt, 1);
  assert.equal(afterAttempt1.latestRun?.status, "failed");
  assert.equal(f.dispatched[0]!.dispatched?.attachments.length, 1);
  assert.equal(
    f.dispatched[0]!.dispatched?.attachments[0]?.absolutePath,
    reportPath,
  );
  const countsAfterAttempt1 = f.getAttachmentCheckCounts();
  assert.equal(countsAfterAttempt1.retry, 0);

  // 4. 再試行 attempt 2 のタイミングで一時 I/O 障害 (EIO) が起きても Cron を止めず、
  // 復旧後に本文からの再探索ではなく validateRetryAttachments 経由で元の添付を引き継ぐ。
  f.setAttachmentFsOps({
    /** 再試行時の添付 stat 一時 I/O 障害を再現する。 */
    stat: async () => {
      throw transientIo;
    },
    realpath: physicalFs.realpath,
  });
  f.setNow("2030-07-01T10:07:00.000Z");
  await f.evaluate();
  const afterRetryIo = schedule(
    await f.schedules.execute(user, "get", { id: cron.id }),
  );
  assert.equal(afterRetryIo.state, "active");
  assert.equal(afterRetryIo.latestRun?.attempt, 1);
  assert.ok(afterRetryIo.latestRun?.retryAt);

  f.setAttachmentFsOps(physicalFs);
  f.setNow("2030-07-01T10:08:00.000Z");
  await f.evaluate();
  const afterAttempt2 = schedule(
    await f.schedules.execute(user, "get", { id: cron.id }),
  );
  assert.equal(afterAttempt2.latestRun?.attempt, 2);
  assert.equal(afterAttempt2.latestRun?.status, "failed");
  assert.equal(f.dispatched[1]!.dispatched?.attachments.length, 1);
  assert.equal(
    f.dispatched[1]!.dispatched?.attachments[0]?.absolutePath,
    reportPath,
  );
  const countsAfterAttempt2 = f.getAttachmentCheckCounts();
  assert.equal(countsAfterAttempt2.initial, countsAfterAttempt1.initial);
  assert.ok(countsAfterAttempt2.retry > countsAfterAttempt1.retry);

  // 5. attempt 3 の前に添付ファイルが削除 (ENOENT = 既知の不正) されたら、再試行は拒否され Cron が理由付きで止まる。
  await rm(reportPath);
  f.setNow("2030-07-01T10:23:00.000Z");
  await f.evaluate();
  const afterDeletedAttachment = schedule(
    await f.schedules.execute(user, "get", { id: cron.id }),
  );
  assert.equal(afterDeletedAttachment.state, "paused");
  assert.ok(afterDeletedAttachment.pauseReason);
  assert.equal(afterDeletedAttachment.latestRun?.attempt, 3);
  assert.equal(afterDeletedAttachment.latestRun?.status, "rejected");

  // 6. 初回添付が不在 (ENOENT) の Cron と、Workspace が不在 (ENOENT = missing) の Cron はどちらも確定拒否で理由付き停止になる。
  const missingAttachCron = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "cron", expression: "0 * * * *" },
      input: { userMessage: "Inspect @nonexistent.txt please." },
    }),
  );
  f.setNow("2030-07-01T11:00:00.000Z");
  await f.evaluate();
  const afterMissingAttach = schedule(
    await f.schedules.execute(user, "get", { id: missingAttachCron.id }),
  );
  assert.equal(afterMissingAttach.state, "paused");
  assert.ok(afterMissingAttach.pauseReason);
  assert.equal(afterMissingAttach.latestRun?.status, "rejected");

  const missingWsCron = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "cron", expression: "0 * * * *" },
      input: { userMessage: "Check workspace." },
    }),
  );
  f.setWorkspaceValidator(
    new WorkspaceDirectoryValidationService({
      /** 絶対パスとして扱う。 */
      isAbsolute: () => true,
      /** ディレクトリ不在を返す。 */
      stat: async () => {
        throw missingErr;
      },
      /** アクセス検査は素通しする。 */
      access: async () => {},
    }),
  );
  f.setNow("2030-07-01T12:00:00.000Z");
  await f.evaluate();
  const afterMissingWs = schedule(
    await f.schedules.execute(user, "get", { id: missingWsCron.id }),
  );
  assert.equal(afterMissingWs.state, "paused");
  assert.ok(afterMissingWs.pauseReason);
  assert.equal(afterMissingWs.latestRun?.status, "rejected");
});

// @test-value v2
// kind = "contract"
// claim = "開始前に拒否された旧受付・旧入力の再試行は、その回の履歴に残すだけで、入力を直した現行Cronは止めない。同じ入力のままなら理由付きで止める"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/932" }
// fault = "旧受付の開始前失敗や旧入力の再試行拒否を予約IDだけで判定し、修正済みの定義まで paused / nextAt null にする"
// observable = "実Workerの予約状態・nextAt・pauseReason・直近試行"
// observation_boundary = "public-boundary"
// scope = "recordSessionScheduleSettlement と SessionScheduleStorage.reject"
// lifecycle = "permanent"
// @end-test-value
/** 旧受付の開始前失敗と旧入力の再試行拒否が、入力を修正した現行 Cron を止めず、同じ入力の Cron だけを止めることを確かめる。 */
test("旧受付・旧入力の拒否は入力を直した現行Cronを止めず、同じ入力のCronだけを止める", async (t) => {
  const f = await fixture(t, "2030-08-01T09:55:00.000Z");

  // 1. 受付後・開始前に定義から旧 model 指定を外してから、旧受付が開始前失敗で確定しても Cron は止まらない。
  const edited = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "cron", expression: "0 * * * *" },
      input: {
        userMessage: "Hourly with model.",
        executionOptions: { model: "deep" },
      },
    }),
  );
  f.setDispatch(async () => {
    const current = schedule(
      await f.schedules.execute(user, "get", { id: edited.id }),
    );
    await f.schedules.execute(user, "update", {
      id: edited.id,
      expectedRevision: current.revision,
      input: { userMessage: "Hourly with model." },
    });
    return { state: "failed", reason: "Model is no longer available." };
  });
  f.setNow("2030-08-01T10:00:00.000Z");
  await f.evaluate();
  const afterEdited = schedule(
    await f.schedules.execute(user, "get", { id: edited.id }),
  );
  assert.equal(afterEdited.state, "active");
  assert.equal(afterEdited.pauseReason, null);
  assert.equal(afterEdited.nextAt, "2030-08-01T11:00:00.000Z");
  assert.ok("userMessage" in afterEdited.input);
  assert.equal(afterEdited.input.executionOptions, undefined);
  assert.equal(afterEdited.latestRun?.receiptState, "failed");
  assert.equal(afterEdited.latestRun?.turnId, null);

  // 2. 同じ入力のまま開始前失敗した Cron は、従来どおり理由付きで止まる。
  const unchanged = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "cron", expression: "0 * * * *" },
      input: {
        userMessage: "Hourly unchanged.",
        executionOptions: { model: "deep" },
      },
    }),
  );
  f.setDispatch(async (receipt, onStarted) => {
    if (receipt.captured.request.userMessage === "Hourly unchanged.") {
      return { state: "failed", reason: "Model is no longer available." };
    }
    await onStarted({
      turnId: String(700 + f.dispatched.length),
      userMessageSeq: f.dispatched.length + 20,
    });
    return { state: "completed" };
  });
  f.setNow("2030-08-01T11:00:00.000Z");
  await f.evaluate();
  const afterUnchanged = schedule(
    await f.schedules.execute(user, "get", { id: unchanged.id }),
  );
  assert.equal(afterUnchanged.state, "paused");
  assert.match(afterUnchanged.pauseReason ?? "", /no longer available/);
  assert.equal(afterUnchanged.nextAt, null);
  const editedStillActive = schedule(
    await f.schedules.execute(user, "get", { id: edited.id }),
  );
  assert.equal(editedStillActive.state, "active");

  // 3. 開始後に失敗した回の再試行は旧入力を固定する。本文を直した後で旧入力の添付が消えて再試行が拒否されても、現行 Cron は止まらない。
  await f.schedules.execute(user, "cancel", {
    id: edited.id,
    expectedRevision: editedStillActive.revision,
  });
  const reportPath = join(f.directory, "retry-report.txt");
  await writeFile(reportPath, "report", "utf8");
  f.setNow("2030-08-01T11:30:00.000Z");
  const retried = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "cron", expression: "0 * * * *" },
      input: { userMessage: "Inspect @retry-report.txt please." },
    }),
  );
  f.setDispatch(async (receipt, onStarted) =>
    f.runRealTerminal(receipt, onStarted, {
      phase: "failed",
      completedAt: "2030-08-01T12:00:00.000Z",
      reason: "Transient provider error",
    }),
  );
  f.setNow("2030-08-01T12:00:00.000Z");
  await f.evaluate();
  const afterFirstAttempt = schedule(
    await f.schedules.execute(user, "get", { id: retried.id }),
  );
  assert.equal(afterFirstAttempt.latestRun?.status, "failed");
  assert.ok(afterFirstAttempt.latestRun?.retryAt);
  await f.schedules.execute(user, "update", {
    id: retried.id,
    expectedRevision: afterFirstAttempt.revision,
    input: { userMessage: "Inspect the workspace please." },
  });
  await rm(reportPath);
  f.setNow("2030-08-01T12:05:00.000Z");
  await f.evaluate();
  const afterRetryRejected = schedule(
    await f.schedules.execute(user, "get", { id: retried.id }),
  );
  assert.equal(afterRetryRejected.state, "active");
  assert.equal(afterRetryRejected.pauseReason, null);
  assert.equal(afterRetryRejected.nextAt, "2030-08-01T13:00:00.000Z");
  assert.equal(afterRetryRejected.latestRun?.attempt, 2);
  assert.equal(afterRetryRejected.latestRun?.status, "rejected");
});

// @test-value v2
// kind = "contract"
// claim = "再試行待ち中の毎分Cronはスキップされる定期回ではなく実際の再試行予定時刻でページ境界をまたいで並ぶ"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/932" }
// fault = "16:00失敗→16:05再試行の毎分Cronが16:01の定期回で16:03単発より先に並ぶ"
// observable = "実Workerのlistページ順とnextAt/retryAt"
// observation_boundary = "public-boundary"
// scope = "SessionScheduleStorage.list のページング前ソート"
// lifecycle = "permanent"
// @end-test-value
/** 毎分 Cron の確定失敗後、スキップされる定期回(16:01)ではなく再試行予定(16:05)で 16:03 単発より後ろに並ぶことを検証する。 */
test("一覧の次回順は再試行待ち中のスキップ定期回ではなく実際の再試行予定時刻でページをまたいで並ぶ", async (t) => {
  const f = await fixture(t, "2030-08-01T15:59:00.000Z");
  const cronSchedule = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "cron", expression: "* * * * *" },
      input: { userMessage: "Every minute cron" },
    }),
  );
  const onceAt1603 = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "once", at: "2030-08-01T16:03:00.000Z" },
      input: { userMessage: "Once at 16:03" },
    }),
  );

  f.setDispatch(async (receipt, onStarted) =>
    f.runRealTerminal(receipt, onStarted, {
      phase: "failed",
      completedAt: "2030-08-01T16:00:00.000Z",
      reason: "Provider error",
    }),
  );
  f.setNow("2030-08-01T16:00:00.000Z");
  await f.evaluate();

  const page1 = (await f.schedules.execute(user, "list", {
    offset: 0,
    limit: 1,
  })) as { items: SessionSchedule[]; total: number; nextOffset: number | null };
  const page2 = (await f.schedules.execute(user, "list", {
    offset: 1,
    limit: 1,
  })) as { items: SessionSchedule[]; total: number; nextOffset: number | null };

  assert.equal(page1.total, 2);
  assert.equal(page1.nextOffset, 1);
  assert.equal(page1.items[0]?.id, onceAt1603.id);
  assert.equal(page2.items[0]?.id, cronSchedule.id);
  assert.equal(page2.items[0]?.nextAt, "2030-08-01T16:01:00.000Z");
  assert.equal(page2.items[0]?.latestRun?.retryAt, "2030-08-01T16:05:00.000Z");
});

// @test-value v2
// kind = "contract"
// claim = "予約の有効期間は開始前・期限以降の次回と実発火・settlement・再起動catchupを抑止し、編集・停止中編集後の再開・解除・単発範囲変更・旧preview定義互換を一貫して扱う"
// oracle = { type = "contract", ref = "ISSUE-627" }
// fault = "期限後に次回や実発火が残る、settlementがendsAt越えのnext_atを書く、期間外catchupが起きる、停止中編集や単発範囲変更や旧定義読込で壊れる"
// observable = "実Workerの予約定義・nextAt・発火履歴・既受付状態・拒否コード"
// observation_boundary = "public-boundary"
// scope = "予約有効期間の永続化・発火・settlement・再起動catchup・互換性"
// lifecycle = "permanent"
// @end-test-value
/** 有効期間の境界発火・期限後停止・settlement・停止中編集/再開・単発範囲変更・再起動catchup・旧preview定義互換を実Workerで検証する。 */
test("予約の有効期間はCronと単発の発火・settlement・再起動catchup・編集と解除・旧定義互換を一貫制御する", async (t) => {
  const f = await fixture(t, "2030-08-01T09:00:00.000Z");

  // 逆転した有効期間は作成で拒否される。
  await rejection(
    f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "cron", expression: "0 * * * *" },
      startsAt: "2030-08-01T12:00:00.000Z",
      endsAt: "2030-08-01T11:00:00.000Z",
      input: { userMessage: "Invalid window" },
    }),
  );

  // 開始=終了(10:00)の Cron は 10:00 ちょうどの1回だけ発火し、期限以降の次回も実発火もない。
  const pointCron = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "cron", expression: "0 * * * *" },
      startsAt: "2030-08-01T10:00:00.000Z",
      endsAt: "2030-08-01T10:00:00.000Z",
      input: { userMessage: "Point cron" },
    }),
  );
  assert.equal(pointCron.startsAt, "2030-08-01T10:00:00.000Z");
  assert.equal(pointCron.endsAt, "2030-08-01T10:00:00.000Z");
  assert.equal(pointCron.nextAt, "2030-08-01T10:00:00.000Z");

  // 開始前(09:30)の再起動catchupでは期間外の09:00を発火させない。
  f.setNow("2030-08-01T09:30:00.000Z");
  await f.schedules.captureMissed();
  await f.schedules.wake({ recover: true });
  await f.queue.waitForPending();
  assert.equal(f.dispatched.length, 0);

  // 10:00:00.015Z（タイマー実遅延相当）でも境界時刻 10:00 の元の発火は1回だけ成立する。
  f.setNow("2030-08-01T10:00:00.015Z");
  await f.evaluate();
  assert.equal(f.dispatched.length, 1);
  assert.equal(
    f.dispatched[0]?.captured.origin?.schedule?.occurrenceAt,
    "2030-08-01T10:00:00.000Z",
  );
  const afterPointFire = schedule(
    await f.schedules.execute(user, "get", { id: pointCron.id }),
  );
  assert.equal(afterPointFire.nextAt, null);

  // 期限以降(11:00, 12:30の再起動catchup含む)は発火しない。
  f.setNow("2030-08-01T12:30:00.000Z");
  await f.schedules.captureMissed();
  await f.schedules.wake({ recover: true });
  await f.queue.waitForPending();
  assert.equal(f.dispatched.length, 1);

  // 終了済み Cron の終了日時を解除(null)して開始日時だけ残すと次回が復活する。
  const reopened = schedule(
    await f.schedules.execute(user, "update", {
      id: pointCron.id,
      expectedRevision: afterPointFire.revision,
      endsAt: null,
    }),
  );
  assert.equal(reopened.startsAt, "2030-08-01T10:00:00.000Z");
  assert.equal(reopened.endsAt, null);
  assert.equal(reopened.nextAt, "2030-08-01T13:00:00.000Z");

  // 片側更新でもマージ後に startsAt > endsAt になる場合は拒否する。
  await rejection(
    f.schedules.execute(user, "update", {
      id: pointCron.id,
      expectedRevision: reopened.revision,
      endsAt: "2030-08-01T09:59:59.000Z",
    }),
  );

  // 稼働中に endsAt をまたいで settlement が確定したとき、schema-v9 settlement は endsAt 越えの next_at を作らない。
  const settlementCron = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "cron", expression: "*/30 * * * *" },
      startsAt: "2030-08-01T13:00:00.000Z",
      endsAt: "2030-08-01T13:30:00.000Z",
      input: { userMessage: "Settlement bounded cron" },
    }),
  );
  assert.equal(settlementCron.nextAt, "2030-08-01T13:00:00.000Z");
  await f.schedules.execute(user, "cancel", { id: pointCron.id });

  const releaseSettlement = Promise.withResolvers<void>();
  f.setDispatch(async (receipt, onStarted) =>
    f.runRealTerminal(receipt, onStarted, {
      phase: "completed",
      completedAt: "2030-08-01T13:40:00.000Z",
      /** 終端確定のタイミングをテスト側で制御する。 */
      beforeTerminal: async () => {
        await releaseSettlement.promise;
      },
    }),
  );
  f.setNow("2030-08-01T13:00:00.000Z");
  const evalPending = f.evaluate();
  await waitFor(() => f.dispatched.length === 2);
  // 13:00 の Turn が 13:40（endsAt=13:30 超過後）に完了すると、settlement は次回を null にする。
  f.setNow("2030-08-01T13:40:00.000Z");
  releaseSettlement.resolve();
  await evalPending;
  const afterSettlement = schedule(
    await f.schedules.execute(user, "get", { id: settlementCron.id }),
  );
  assert.equal(afterSettlement.nextAt, null);
  f.setNow("2030-08-01T14:30:00.000Z");
  await f.evaluate();
  assert.equal(f.dispatched.length, 2);

  // 停止中(paused)に有効期間を編集すると nextAt は null のまま保たれ、再開(resume)で新しい有効期間が効く。
  f.setDispatch(async (receipt, onStarted) =>
    f.runRealTerminal(receipt, onStarted, {
      phase: "completed",
      completedAt: "2030-08-01T14:30:00.000Z",
    }),
  );
  const pausedCron = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "cron", expression: "0 * * * *" },
      input: { userMessage: "Paused window edit" },
    }),
  );
  const paused = schedule(
    await f.schedules.execute(user, "pause", {
      id: pausedCron.id,
      expectedRevision: pausedCron.revision,
    }),
  );
  const editedWhilePaused = schedule(
    await f.schedules.execute(user, "update", {
      id: pausedCron.id,
      expectedRevision: paused.revision,
      startsAt: "2030-08-01T17:00:00.000Z",
      endsAt: "2030-08-01T18:00:00.000Z",
    }),
  );
  assert.equal(editedWhilePaused.state, "paused");
  assert.equal(editedWhilePaused.nextAt, null);
  const resumed = schedule(
    await f.schedules.execute(user, "resume", {
      id: pausedCron.id,
      expectedRevision: editedWhilePaused.revision,
    }),
  );
  assert.equal(resumed.state, "active");
  assert.equal(resumed.nextAt, "2030-08-01T17:00:00.000Z");
  await f.schedules.execute(user, "cancel", { id: pausedCron.id });

  // 単発予約: 範囲を狭めて期間外にすると nextAt=null で発火せず、範囲を戻すと未来の元の1点で発火する。
  const once = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "once", at: "2030-08-01T16:00:00.000Z" },
      startsAt: "2030-08-01T15:00:00.000Z",
      endsAt: "2030-08-01T17:00:00.000Z",
      input: { userMessage: "Bounded once" },
    }),
  );
  assert.equal(once.nextAt, "2030-08-01T16:00:00.000Z");
  const onceOutside = schedule(
    await f.schedules.execute(user, "update", {
      id: once.id,
      expectedRevision: once.revision,
      endsAt: "2030-08-01T15:30:00.000Z",
    }),
  );
  assert.equal(onceOutside.nextAt, null);
  const onceRestored = schedule(
    await f.schedules.execute(user, "update", {
      id: once.id,
      expectedRevision: onceOutside.revision,
      endsAt: null,
    }),
  );
  assert.equal(onceRestored.nextAt, "2030-08-01T16:00:00.000Z");

  // 受付済みの回は有効期間を変更しても取り消されない。
  const releaseOnce = Promise.withResolvers<void>();
  f.setDispatch(async (receipt, onStarted) =>
    f.runRealTerminal(receipt, onStarted, {
      phase: "completed",
      completedAt: "2030-08-01T16:01:00.000Z",
      /** 受付済み Turn の実行中に予約の有効期間を更新するため終端確定を待つ。 */
      beforeTerminal: async () => {
        await releaseOnce.promise;
      },
    }),
  );
  f.setNow("2030-08-01T16:00:00.000Z");
  const onceFirePending = f.evaluate();
  await waitFor(() => f.dispatched.length === 3);
  await f.schedules.execute(user, "update", {
    id: once.id,
    expectedRevision: onceRestored.revision,
    endsAt: "2030-08-01T15:30:00.000Z",
  });
  releaseOnce.resolve();
  await onceFirePending;
  const onceRuns = (await f.schedules.execute(user, "list_runs", {
    id: once.id,
  })) as { items: Array<{ status: string }> };
  assert.equal(onceRuns.items[0]?.status, "completed");

  // 互換性: 公開済 preview 相当の startsAt/endsAt キーを持たない既存定義を無期限として読み、冪等再送・更新・発火できる。
  const legacyId = randomUUID();
  const legacyDefinition = {
    target: f.mainTarget,
    trigger: { kind: "cron" as const, expression: "0 * * * *" },
    input: { userMessage: "Legacy preview schedule" },
    registrar: user,
    pauseReason: null,
  };
  const directDb = new DatabaseSync(f.dbPath);
  try {
    directDb
      .prepare(
        `INSERT INTO session_schedules_v9
        (id, session_id, auxiliary_session_id, incarnation_id, main_incarnation_id, state, revision, evaluated_through, next_at, definition_json, created_at, updated_at)
        VALUES (?, ?, NULL, ?, ?, 'active', 1, ?, ?, ?, ?, ?)`,
      )
      .run(
        legacyId,
        f.mainTarget.sessionId,
        f.mainTarget.incarnationId,
        f.mainTarget.incarnationId,
        "2030-08-01T16:00:00.000Z",
        "2030-08-01T17:00:00.000Z",
        JSON.stringify(legacyDefinition),
        "2030-08-01T16:00:00.000Z",
        "2030-08-01T16:00:00.000Z",
      );
  } finally {
    directDb.close();
  }
  const legacyRead = schedule(
    await f.schedules.execute(user, "get", { id: legacyId }),
  );
  assert.equal(legacyRead.startsAt, null);
  assert.equal(legacyRead.endsAt, null);
  assert.equal(legacyRead.nextAt, "2030-08-01T17:00:00.000Z");

  // 同一内容の再送 create は既存 preview 定義でも冪等に受け入れられる。
  const legacyIdempotent = schedule(
    await f.schedules.execute(user, "create", {
      id: legacyId,
      target: f.mainTarget,
      trigger: legacyDefinition.trigger,
      input: legacyDefinition.input,
    }),
  );
  assert.equal(legacyIdempotent.id, legacyId);
  assert.equal(legacyIdempotent.startsAt, null);
  assert.equal(legacyIdempotent.endsAt, null);

  // 既存 preview 定義へ終了日時を後付けできる。
  const legacyBounded = schedule(
    await f.schedules.execute(user, "update", {
      id: legacyId,
      expectedRevision: 1,
      endsAt: "2030-08-01T17:00:00.000Z",
    }),
  );
  assert.equal(legacyBounded.endsAt, "2030-08-01T17:00:00.000Z");
  assert.equal(legacyBounded.nextAt, "2030-08-01T17:00:00.000Z");
  await f.schedules.execute(user, "cancel", { id: legacyId });

  // 保留中・未受付の単発/Cron は、有効期間だけの編集で新期間に含まれる回を保持し、外れた回だけ除外する。
  f.setDispatch(async (receipt, onStarted) =>
    f.runRealTerminal(receipt, onStarted, {
      phase: "completed",
      completedAt: "2030-08-02T09:05:00.000Z",
    }),
  );
  f.setNow("2030-08-02T08:00:00.000Z");
  const pendingOnceKept = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "once", at: "2030-08-02T09:00:00.000Z" },
      endsAt: "2030-08-02T10:00:00.000Z",
      input: { userMessage: "Pending once kept on extend" },
    }),
  );
  const pendingCronDropped = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "cron", expression: "0 * * * *" },
      endsAt: "2030-08-02T10:00:00.000Z",
      input: { userMessage: "Pending cron dropped on shrink" },
    }),
  );
  f.setProviderUnavailable(new Error("Temporary provider outage"));
  f.setNow("2030-08-02T09:00:00.000Z");
  await f.evaluate();
  const dispatchedBeforePendingEdit = f.dispatched.length;
  // 09:01 に終了延長した単発は保留 09:00 を保持、終了短縮で外れた Cron は保留 09:00 を除外。
  f.setNow("2030-08-02T09:01:00.000Z");
  const extendedPendingOnce = schedule(
    await f.schedules.execute(user, "update", {
      id: pendingOnceKept.id,
      expectedRevision: pendingOnceKept.revision,
      endsAt: "2030-08-02T11:00:00.000Z",
    }),
  );
  const droppedPendingCron = schedule(
    await f.schedules.execute(user, "update", {
      id: pendingCronDropped.id,
      expectedRevision: pendingCronDropped.revision,
      endsAt: "2030-08-02T08:30:00.000Z",
    }),
  );
  // 保留 09:00 が残っている単発は get/list の nextAt にも 09:00 が反映され、nextAt null の予約より前に並ぶ。
  assert.equal(extendedPendingOnce.nextAt, "2030-08-02T09:00:00.000Z");
  assert.equal(droppedPendingCron.nextAt, null);
  const listWhilePending = sessionSchedulePageSchema.parse(
    await f.schedules.execute(user, "list", { state: "active", limit: 50 }),
  );
  const keptIndex = listWhilePending.items.findIndex(
    (item) => item.id === pendingOnceKept.id,
  );
  const droppedIndex = listWhilePending.items.findIndex(
    (item) => item.id === pendingCronDropped.id,
  );
  assert.ok(keptIndex >= 0 && droppedIndex >= 0 && keptIndex < droppedIndex);
  assert.equal(
    listWhilePending.items[keptIndex]?.nextAt,
    "2030-08-02T09:00:00.000Z",
  );
  // 過去の pending_occurrence_at でタイマーが 0ms 連打にならないこと。
  await f.evaluate();
  assert.equal(f.getActiveTimer()?.delayMs, 60_000);
  f.setProviderUnavailable(null);
  f.setNow("2030-08-02T09:02:00.000Z");
  await f.evaluate();
  assert.equal(f.dispatched.length, dispatchedBeforePendingEdit + 1);
  assert.equal(
    f.dispatched.at(-1)?.captured.origin?.schedule?.id,
    pendingOnceKept.id,
  );
  assert.equal(
    f.dispatched.at(-1)?.captured.origin?.schedule?.occurrenceAt,
    "2030-08-02T09:00:00.000Z",
  );
  // 再評価しても同じ回は二度発火しない。
  await f.evaluate();
  assert.equal(f.dispatched.length, dispatchedBeforePendingEdit + 1);

  // 未選択だが旧期間で既に期限到来済みの回は延長で保持され、旧期間外だった過去回は解除でも生み直さない。
  f.setNow("2030-08-02T10:00:00.000Z");
  const unselectedDueOnce = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "once", at: "2030-08-02T11:00:00.000Z" },
      endsAt: "2030-08-02T12:00:00.000Z",
      input: { userMessage: "Unselected due once" },
    }),
  );
  const futureStartCron = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "cron", expression: "0 * * * *" },
      startsAt: "2030-08-02T14:00:00.000Z",
      input: { userMessage: "Never create past cron on start clear" },
    }),
  );
  const dispatchedBeforeUnselectedEdit = f.dispatched.length;
  f.setNow("2030-08-02T11:05:00.000Z");
  await f.schedules.execute(user, "update", {
    id: unselectedDueOnce.id,
    expectedRevision: unselectedDueOnce.revision,
    endsAt: "2030-08-02T13:00:00.000Z",
  });
  const clearedFutureStart = schedule(
    await f.schedules.execute(user, "update", {
      id: futureStartCron.id,
      expectedRevision: futureStartCron.revision,
      startsAt: null,
    }),
  );
  assert.equal(clearedFutureStart.nextAt, "2030-08-02T12:00:00.000Z");
  await f.evaluate();
  // 未選択到来済みの 11:00 単発は 1 回だけ発火し、旧期間外だった 11:00 Cron は生まれない。
  assert.equal(f.dispatched.length, dispatchedBeforeUnselectedEdit + 1);
  assert.equal(
    f.dispatched.at(-1)?.captured.origin?.schedule?.id,
    unselectedDueOnce.id,
  );
  assert.equal(
    f.dispatched.at(-1)?.captured.origin?.schedule?.occurrenceAt,
    "2030-08-02T11:00:00.000Z",
  );
  await f.schedules.execute(user, "cancel", { id: futureStartCron.id });

  // 未選択の毎分 Cron が複数回遅れた状態で endsAt を短縮しても、旧期間と新期間の積集合にある回は取りこぼさない。
  f.setNow("2030-08-03T08:06:00.000Z");
  const delayedOverlapCron = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "cron", expression: "* * * * *" },
      startsAt: "2030-08-03T08:07:00.000Z",
      endsAt: "2030-08-03T08:10:00.000Z",
      input: { userMessage: "Intersection retention on shrink" },
    }),
  );
  const dispatchedBeforeShrink = f.dispatched.length;
  f.setNow("2030-08-03T08:08:00.000Z");
  const shrunkOverlap = schedule(
    await f.schedules.execute(user, "update", {
      id: delayedOverlapCron.id,
      expectedRevision: delayedOverlapCron.revision,
      endsAt: "2030-08-03T08:07:00.000Z",
    }),
  );
  assert.equal(shrunkOverlap.nextAt, "2030-08-03T08:07:00.000Z");
  await f.evaluate();
  assert.equal(f.dispatched.length, dispatchedBeforeShrink + 1);
  assert.equal(
    f.dispatched.at(-1)?.captured.origin?.schedule?.id,
    delayedOverlapCron.id,
  );
  assert.equal(
    f.dispatched.at(-1)?.captured.origin?.schedule?.occurrenceAt,
    "2030-08-03T08:07:00.000Z",
  );
  await f.schedules.execute(user, "cancel", { id: delayedOverlapCron.id });

  // 再試行待ちの回は有効期間変更で期間外になったら解除し、期間内に残る変更では維持する。
  // 実行中に期間外へ変わった回がその後失敗確定しても retryAt は設定しない。
  f.setNow("2030-08-03T08:55:00.000Z");
  const retryDropped = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "cron", expression: "0 * * * *" },
      startsAt: "2030-08-03T09:00:00.000Z",
      endsAt: "2030-08-03T12:00:00.000Z",
      input: { userMessage: "Drop retry outside new window" },
    }),
  );
  const retryKept = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "cron", expression: "0 * * * *" },
      startsAt: "2030-08-03T09:00:00.000Z",
      endsAt: "2030-08-03T12:00:00.000Z",
      input: { userMessage: "Keep retry inside extended window" },
    }),
  );
  f.setDispatch(async (receipt, onStarted) =>
    f.runRealTerminal(receipt, onStarted, {
      phase: "failed",
      completedAt: "2030-08-03T09:01:00.000Z",
      reason: "Transient provider error",
    }),
  );
  f.setNow("2030-08-03T09:00:00.000Z");
  await f.evaluate();
  const droppedAfterFail = schedule(
    await f.schedules.execute(user, "get", { id: retryDropped.id }),
  );
  const keptAfterFail = schedule(
    await f.schedules.execute(user, "get", { id: retryKept.id }),
  );
  assert.equal(droppedAfterFail.latestRun?.retryAt, "2030-08-03T09:06:00.000Z");
  assert.equal(keptAfterFail.latestRun?.retryAt, "2030-08-03T09:06:00.000Z");

  f.setNow("2030-08-03T09:02:00.000Z");
  const movedOut = schedule(
    await f.schedules.execute(user, "update", {
      id: retryDropped.id,
      expectedRevision: droppedAfterFail.revision,
      startsAt: "2030-08-03T10:00:00.000Z",
    }),
  );
  const extendedIn = schedule(
    await f.schedules.execute(user, "update", {
      id: retryKept.id,
      expectedRevision: keptAfterFail.revision,
      endsAt: "2030-08-03T13:00:00.000Z",
    }),
  );
  assert.equal(movedOut.latestRun?.retryAt, null);
  assert.equal(movedOut.nextAt, "2030-08-03T10:00:00.000Z");
  assert.equal(extendedIn.latestRun?.retryAt, "2030-08-03T09:06:00.000Z");

  const dispatchedBeforeRetry = f.dispatched.length;
  f.setNow("2030-08-03T09:06:00.000Z");
  await f.evaluate();
  // 期間内維持の retryKept だけ attempt 2 が発火し、期間外へ動いた retryDropped は再試行されない。
  assert.equal(f.dispatched.length, dispatchedBeforeRetry + 1);
  assert.equal(
    f.dispatched.at(-1)?.captured.origin?.schedule?.id,
    retryKept.id,
  );
  assert.equal(f.dispatched.at(-1)?.captured.origin?.schedule?.attempt, 2);
  await f.schedules.execute(user, "cancel", { id: retryDropped.id });
  await f.schedules.execute(user, "cancel", { id: retryKept.id });

  // 実行中の回が失敗確定する前に有効期間外へ変わった場合も settlement で retryAt を立てない。
  f.setNow("2030-08-03T10:55:00.000Z");
  const settleOutsideRetry = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "cron", expression: "0 * * * *" },
      startsAt: "2030-08-03T11:00:00.000Z",
      endsAt: "2030-08-03T13:00:00.000Z",
      input: { userMessage: "No retry after window move before settle" },
    }),
  );
  const releaseFailSettle = Promise.withResolvers<void>();
  const dispatchedBeforeSettleFail = f.dispatched.length;
  f.setDispatch(async (receipt, onStarted) =>
    f.runRealTerminal(receipt, onStarted, {
      phase: "failed",
      completedAt: "2030-08-03T11:01:00.000Z",
      reason: "Provider error after window change",
      /** 有効期間変更の完了まで失敗確定を待つ。 */
      beforeTerminal: async () => {
        await releaseFailSettle.promise;
      },
    }),
  );
  f.setNow("2030-08-03T11:00:00.000Z");
  const failSettleEval = f.evaluate();
  await waitFor(() => f.dispatched.length === dispatchedBeforeSettleFail + 1);
  await f.schedules.execute(user, "update", {
    id: settleOutsideRetry.id,
    expectedRevision: settleOutsideRetry.revision,
    startsAt: "2030-08-03T12:00:00.000Z",
  });
  releaseFailSettle.resolve();
  await failSettleEval;
  const settledOutside = schedule(
    await f.schedules.execute(user, "get", { id: settleOutsideRetry.id }),
  );
  assert.equal(settledOutside.latestRun?.status, "failed");
  assert.equal(settledOutside.latestRun?.retryAt, null);
  assert.equal(settledOutside.nextAt, "2030-08-03T12:00:00.000Z");
  await f.schedules.execute(user, "cancel", { id: settleOutsideRetry.id });

  // 4桁年の表現上限を超える次回(9999-12-01 開始の毎年1/1 Cron)は nextAt: null となり、契約検証も他予約のタイマーも壊さない。
  f.setNow("2030-08-04T08:05:00.000Z");
  const farFutureCron = sessionScheduleSchema.parse(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "cron", expression: "0 0 1 1 *" },
      startsAt: "9999-12-01T00:00:00.000Z",
      input: { userMessage: "Far future year boundary" },
    }),
  );
  assert.equal(farFutureCron.nextAt, null);
  sessionScheduleSchema.parse(
    await f.schedules.execute(user, "get", { id: farFutureCron.id }),
  );
  sessionSchedulePageSchema.parse(
    await f.schedules.execute(user, "list", { limit: 50 }),
  );
  const nearOnce = schedule(
    await f.schedules.execute(user, "create", {
      id: randomUUID(),
      target: f.mainTarget,
      trigger: { kind: "once", at: "2030-08-04T08:30:00.000Z" },
      input: { userMessage: "Near schedule unaffected by far future" },
    }),
  );
  assert.equal(nearOnce.nextAt, "2030-08-04T08:30:00.000Z");
  await f.evaluate();
  assert.equal(f.getActiveTimer()?.delayMs, 25 * 60_000);
});

/** 予約操作が確定拒否として失敗したことを確かめ、その例外を返す。 */
async function rejection(promise: Promise<unknown>) {
  const error = await promise.then(
    () => assert.fail("Expected a schedule rejection."),
    (reason: unknown) => reason,
  );
  assert.equal(isSessionScheduleRejection(error), true, String(error));
  return error as Error & { code: string };
}

/** 非同期の送出が条件を満たすまで待つ。 */
async function waitFor(condition: () => boolean) {
  for (let index = 0; index < 200 && !condition(); index += 1)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(condition());
}
