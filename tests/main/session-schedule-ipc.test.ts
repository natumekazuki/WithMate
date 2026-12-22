import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SESSION_COMMAND_ACCEPTANCES_READ } from "../../src-shared/session/session-command-chat.js";
import test from "node:test";
import type { BrowserWindow } from "electron";
import type { IpcHandleRegistrar } from "../../src-electron/ipc/contracts.js";
import { readHomeCommandRunItem } from "../../src-electron/session/home-command-detail-read.js";
import { createV6StorageWorkerBundle } from "../../src-electron/storage/storage-worker-bundle.js";
import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import { captureSessionTurnQueueDisplay } from "../../src-shared/session/session-turn-queue.js";
import {
  SESSION_SCHEDULE_NOT_FOUND_CODE,
  SESSION_SCHEDULE_REJECTED_CODE,
  SessionScheduleNotFoundError,
  SessionScheduleRejectedError,
} from "../../src-electron/session/session-schedule-errors.js";
import {
  notifyHomeSchedulesChanged,
  registerSessionScheduleHandlers,
} from "../../src-electron/ipc/session-schedule.js";
import {
  listSessionScheduleTargetOptions,
  resolveSessionScheduleTargetDisplays,
} from "../../src-electron/session/session-schedule-ui-targets.js";
import {
  SESSION_SCHEDULE_ACK_HOME_NAVIGATION_CHANNEL,
  SESSION_SCHEDULE_ACK_RUN_NAVIGATION_CHANNEL,
  SESSION_SCHEDULE_CHANGED_EVENT,
  SESSION_SCHEDULE_COMMAND_CHANNEL,
  SESSION_SCHEDULE_EXECUTE_CHANNEL,
  SESSION_SCHEDULE_NAVIGATE_HOME_EVENT,
  SESSION_SCHEDULE_NAVIGATE_RUN_CONVERSATION_EVENT,
  SESSION_SCHEDULE_OPEN_HOME_CHANNEL,
  SESSION_SCHEDULE_OPEN_RUN_CONVERSATION_CHANNEL,
  SESSION_SCHEDULE_PENDING_HOME_NAVIGATION_CHANNEL,
  SESSION_SCHEDULE_PENDING_RUN_NAVIGATION_CHANNEL,
} from "../../src-shared/session/session-schedule-window-contract.js";
import type {
  SessionSchedule,
  SessionScheduleActor,
} from "../../src-shared/session/session-schedule.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import { DEFAULT_CHARACTER_THEME_COLORS } from "../../src-shared/character/character-state.js";
import {
  buildNewSession,
  getSessionIncarnationId,
  projectSessionSummary,
} from "../../src-shared/session/session-state.js";

/** 検証用の擬似 BrowserWindow を組み立てる。送信イベントと破壊状態を追跡できる。 */
function createFakeWindow(id: number) {
  const mainFrame = {};
  const sent: Array<{ channel: string; args: unknown[] }> = [];
  const listeners = new Map<string, Array<() => void>>();
  let destroyed = false;
  const webContents = {
    id,
    mainFrame,
    /** WebContents が破棄済みかを返す。 */
    isDestroyed: () => destroyed,
    /** renderer へ送られた通知を記録する。 */
    send: (channel: string, ...args: unknown[]) => {
      sent.push({ channel, args });
    },
    /** 破棄イベントの購読を登録する。 */
    once: (event: string, listener: () => void) => {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
    },
  };
  const window = {
    webContents,
    /** ウィンドウが破棄済みかを返す。 */
    isDestroyed: () => destroyed,
  } as unknown as BrowserWindow;
  return {
    window,
    mainFrame,
    webContents,
    sent,
    /** 指定イベントへ登録されたリスナー件数を返す。 */
    listenerCount: (event: string) => (listeners.get(event) ?? []).length,
    /** 検証用にウィンドウを破棄状態へ移す。 */
    destroy: () => {
      destroyed = true;
      for (const listener of listeners.get("destroyed") ?? []) listener();
    },
  };
}

/** テスト用の予約スナップショットを作成する。 */
function createSampleSchedule(target: SessionTarget): SessionSchedule {
  return {
    id: randomUUID(),
    target,
    trigger: { kind: "cron", expression: "*/30 * * * *" },
    startsAt: null,
    endsAt: null,
    input: { userMessage: "Check status" },
    registrar: { kind: "user" },
    state: "active",
    pauseReason: null,
    revision: 1,
    nextAt: "2026-12-09T13:00:00.000Z",
    createdAt: "2026-12-09T12:00:00.000Z",
    updatedAt: "2026-12-09T12:00:00.000Z",
    latestRun: null,
  };
}

/** Home メインフレームだけが予約操作を実行でき、actor は trusted IPC が常に user として付与することを確かめる。 */
test("Session Schedule IPC enforces Home main-frame boundary and attaches user actor", async () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipc = {
    /** 登録された IPC ハンドラーをチャネルごとに保持する。 */
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    },
  } as IpcHandleRegistrar;

  const home = createFakeWindow(1);
  const sessionWin = createFakeWindow(2);
  const subFrame = {};
  const mainTarget: SessionTarget = {
    kind: "main",
    sessionId: "main-1",
    incarnationId: "inc-1",
  };
  const executed: Array<{
    actor: SessionScheduleActor;
    operation: string;
    request: unknown;
  }> = [];

  let nextExecuteError: unknown = null;
  registerSessionScheduleHandlers(ipc, {
    /** この検証ではコマンド受付の参照は使わない。 */
    readCommandAcceptances: async () => [],
    /** 現在の Home ウィンドウを返す。 */
    homeWindow: () => home.window,
    /** イベント送信元に対応するウィンドウを解決する。 */
    resolveEventWindow: (event) => {
      if (event.sender === home.webContents) return home.window;
      if (event.sender === sessionWin.webContents) return sessionWin.window;
      return null;
    },
    /** 指定 Main 個体の所有ウィンドウだけを返す。 */
    resolveOwningSessionWindow: (sessionId, incarnationId) =>
      sessionId === "main-1" && incarnationId === "inc-1"
        ? sessionWin.window
        : null,
    /** 登録済みの Session ウィンドウかを判定する。 */
    isSessionWindow: (win) => win === sessionWin.window,
    /** Home ウィンドウを前面化して返す。 */
    openHomeWindow: async () => home.window,
    /** 対象の Session ウィンドウを開いて返す。 */
    openRunConversation: async () => sessionWin.window,
    /** 委譲された actor と要求を記録して共有契約に沿うページを返す。 */
    execute: async (actor, operation, request) => {
      executed.push({ actor, operation, request });
      if (nextExecuteError) {
        const error = nextExecuteError;
        nextExecuteError = null;
        throw error;
      }
      return {
        items: [createSampleSchedule(mainTarget)],
        total: 1,
        nextOffset: null,
      } as never;
    },
    /** 対象候補は空配列で返す。 */
    listTargets: async () => [],
    /** 対象解決は空配列で返す。 */
    resolveTargets: async () => [],
  });

  const executeHandler = handlers.get(SESSION_SCHEDULE_EXECUTE_CHANNEL)!;
  await assert.rejects(
    async () =>
      executeHandler(
        { sender: sessionWin.webContents, senderFrame: sessionWin.mainFrame },
        "list",
        {},
      ),
    /Home main frame/,
  );
  await assert.rejects(
    async () =>
      executeHandler(
        { sender: home.webContents, senderFrame: subFrame },
        "list",
        {},
      ),
    /Home main frame/,
  );

  const page = (await executeHandler(
    { sender: home.webContents, senderFrame: home.mainFrame },
    "list",
    { target: mainTarget },
  )) as { ok: boolean; data: { total: number } };
  assert.equal(page.ok, true);
  assert.equal(page.data.total, 1);
  assert.deepEqual(executed[0]?.actor, { kind: "user" });
  assert.equal(executed[0]?.operation, "list");

  // 確定拒否は effect: "none"、Worker の outcome 不明や一般例外は effect: "unknown" として搬送する
  nextExecuteError = new SessionScheduleRejectedError("Revision mismatch.");
  const rejected = (await executeHandler(
    { sender: home.webContents, senderFrame: home.mainFrame },
    "list",
    {},
  )) as { ok: false; effect: string; code?: string };
  assert.equal(rejected.ok, false);
  assert.equal(rejected.effect, "none");
  assert.equal(rejected.code, SESSION_SCHEDULE_REJECTED_CODE);

  nextExecuteError = new SessionScheduleNotFoundError();
  const notFound = (await executeHandler(
    { sender: home.webContents, senderFrame: home.mainFrame },
    "list",
    {},
  )) as { ok: false; effect: string; code?: string };
  assert.equal(notFound.ok, false);
  assert.equal(notFound.effect, "none");
  assert.equal(notFound.code, SESSION_SCHEDULE_NOT_FOUND_CODE);

  const workerUnknown = Object.assign(new Error("Lost reply after commit."), {
    code: SESSION_SCHEDULE_REJECTED_CODE,
    outcome: "unknown",
  });
  nextExecuteError = workerUnknown;
  const unknownOutcome = (await executeHandler(
    { sender: home.webContents, senderFrame: home.mainFrame },
    "list",
    {},
  )) as { ok: false; effect: string };
  assert.equal(unknownOutcome.ok, false);
  assert.equal(unknownOutcome.effect, "unknown");

  const changeEvent = { scheduleId: "sched-1", reason: "queue" as const };
  notifyHomeSchedulesChanged(home.window, changeEvent);
  assert.equal(home.sent.at(-1)?.channel, SESSION_SCHEDULE_CHANGED_EVENT);
  assert.deepEqual(home.sent.at(-1)?.args, [changeEvent]);
});

/** Session 側から Home Schedules を開く要求は所有ウィンドウ・世代を検証し、Home と Session の両方向遷移を配送することを確かめる。 */
test("Session Schedule navigation IPC verifies owning Session incarnation and delivers pending navigation", async () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipc = {
    /** 登録された IPC ハンドラーを保持する。 */
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    },
  } as IpcHandleRegistrar;

  const home = createFakeWindow(10);
  const sessionWin = createFakeWindow(20);
  const auxTarget: SessionTarget = {
    kind: "auxiliary",
    sessionId: "aux-1",
    incarnationId: "aux-inc-1",
    mainSessionId: "main-1",
    mainIncarnationId: "main-inc-1",
  };
  const wrongIncarnationTarget: SessionTarget = {
    ...auxTarget,
    mainIncarnationId: "main-inc-stale",
  };
  const executionId = randomUUID();

  registerSessionScheduleHandlers(ipc, {
    /** 受付位置の一覧を所有ウィンドウへ返す。 */
    readCommandAcceptances: async () => [
      {
        turnId: "42",
        userMessageSeq: 1,
        assistantMessageSeq: null,
        executionId,
        commandLabel: "npm.cmd …",
      },
    ],
    /** 現在の Home ウィンドウを返す。 */
    homeWindow: () => home.window,
    /** イベント送信元に対応するウィンドウを解決する。 */
    resolveEventWindow: (event) => {
      if (event.sender === home.webContents) return home.window;
      if (event.sender === sessionWin.webContents) return sessionWin.window;
      return null;
    },
    /** 正確な世代の Main Session ウィンドウだけを返す。 */
    resolveOwningSessionWindow: (sessionId, incarnationId) =>
      sessionId === "main-1" && incarnationId === "main-inc-1"
        ? sessionWin.window
        : null,
    /** 登録済みの Session ウィンドウかを判定する。 */
    isSessionWindow: (win) => win === sessionWin.window,
    /** Home ウィンドウを前面化して返す。 */
    openHomeWindow: async () => home.window,
    /** 対象の Session ウィンドウを開いて返す。 */
    openRunConversation: async () => sessionWin.window,
    /** 未使用の実行ポート。 */
    execute: async () => {
      throw new Error("unused");
    },
    /** 未使用の候補一覧ポート。 */
    listTargets: async () => [],
    /** 未使用の解決ポート。 */
    resolveTargets: async () => [],
  });

  const openHome = handlers.get(SESSION_SCHEDULE_OPEN_HOME_CHANNEL)!;
  const pendingHome = handlers.get(
    SESSION_SCHEDULE_PENDING_HOME_NAVIGATION_CHANNEL,
  )!;
  const ackHome = handlers.get(SESSION_SCHEDULE_ACK_HOME_NAVIGATION_CHANNEL)!;
  const openRun = handlers.get(SESSION_SCHEDULE_OPEN_RUN_CONVERSATION_CHANNEL)!;
  const pendingRun = handlers.get(
    SESSION_SCHEDULE_PENDING_RUN_NAVIGATION_CHANNEL,
  )!;
  const ackRun = handlers.get(SESSION_SCHEDULE_ACK_RUN_NAVIGATION_CHANNEL)!;
  const readAcceptances = handlers.get(SESSION_COMMAND_ACCEPTANCES_READ)!;
  const visible = { target: auxTarget, messageSeqs: [1] };
  await assert.rejects(
    async () =>
      readAcceptances(
        { sender: sessionWin.webContents, senderFrame: {} },
        visible,
      ),
    /main frame/,
  );
  await assert.rejects(
    async () =>
      readAcceptances(
        { sender: sessionWin.webContents, senderFrame: sessionWin.mainFrame },
        { ...visible, target: wrongIncarnationTarget },
      ),
    /owning Session Window/,
  );
  assert.deepEqual(
    await readAcceptances(
      { sender: sessionWin.webContents, senderFrame: sessionWin.mainFrame },
      visible,
    ),
    [
      {
        turnId: "42",
        userMessageSeq: 1,
        assistantMessageSeq: null,
        executionId,
        commandLabel: "npm.cmd …",
      },
    ],
  );

  await assert.rejects(
    async () =>
      openHome(
        { sender: sessionWin.webContents, senderFrame: sessionWin.mainFrame },
        { target: wrongIncarnationTarget, executionId },
      ),
    /owning Session Window/,
  );

  await assert.rejects(async () =>
    openHome(
      { sender: sessionWin.webContents, senderFrame: sessionWin.mainFrame },
      { executionId },
    ),
  );
  assert.deepEqual(home.sent, []);
  const selection = { target: auxTarget, executionId };
  await openHome(
    { sender: sessionWin.webContents, senderFrame: sessionWin.mainFrame },
    selection,
  );
  assert.deepEqual(home.sent.at(-1), {
    channel: SESSION_SCHEDULE_NAVIGATE_HOME_EVENT,
    args: [selection],
  });
  // pending 取得だけでは保留遷移を消さず、再購読でも同じ要求を取得でき、ACK で初めてクリアされる。
  assert.deepEqual(
    await pendingHome({
      sender: home.webContents,
      senderFrame: home.mainFrame,
    }),
    selection,
  );
  assert.deepEqual(
    await pendingHome({
      sender: home.webContents,
      senderFrame: home.mainFrame,
    }),
    selection,
  );
  await ackHome(
    { sender: home.webContents, senderFrame: home.mainFrame },
    { target: auxTarget },
  );
  assert.deepEqual(
    await pendingHome({
      sender: home.webContents,
      senderFrame: home.mainFrame,
    }),
    selection,
  );
  await ackHome(
    { sender: home.webContents, senderFrame: home.mainFrame },
    selection,
  );
  assert.equal(
    await pendingHome({
      sender: home.webContents,
      senderFrame: home.mainFrame,
    }),
    null,
  );

  await openRun(
    { sender: home.webContents, senderFrame: home.mainFrame },
    { target: auxTarget, turnId: "42" },
  );
  assert.deepEqual(sessionWin.sent.at(-1), {
    channel: SESSION_SCHEDULE_NAVIGATE_RUN_CONVERSATION_EVENT,
    args: [{ target: auxTarget, turnId: "42" }],
  });
  assert.deepEqual(
    await pendingRun({
      sender: sessionWin.webContents,
      senderFrame: sessionWin.mainFrame,
    }),
    { target: auxTarget, turnId: "42" },
  );
  assert.deepEqual(
    await pendingRun({
      sender: sessionWin.webContents,
      senderFrame: sessionWin.mainFrame,
    }),
    { target: auxTarget, turnId: "42" },
  );
  await ackRun(
    { sender: sessionWin.webContents, senderFrame: sessionWin.mainFrame },
    { target: auxTarget, turnId: "42" },
  );
  assert.equal(
    await pendingRun({
      sender: sessionWin.webContents,
      senderFrame: sessionWin.mainFrame,
    }),
    null,
  );

  // 同一 webContents への反復ナビゲーションで destroyed リスナーが重複蓄積しない。
  for (let i = 0; i < 12; i += 1) {
    await openHome(
      { sender: sessionWin.webContents, senderFrame: sessionWin.mainFrame },
      { target: auxTarget },
    );
    await openRun(
      { sender: home.webContents, senderFrame: home.mainFrame },
      { target: auxTarget, turnId: String(100 + i) },
    );
  }
  assert.equal(home.listenerCount("destroyed"), 1);
  assert.equal(sessionWin.listenerCount("destroyed"), 1);
});

/** 閉じた通常 Main/Aux を候補に含めつつ Character 作成用や読取専用を除外し、削除済み・旧世代を区別して解決できることを確かめる。 */
test("Target option listing includes closed normal sessions and target resolution distinguishes stale incarnations", async () => {
  const closedMain = buildNewSession({
    id: "main-closed",
    taskTitle: "Closed Main Session",
    workspacePath: "/work",
    workspaceLabel: "work",
    branch: "main",
    provider: "codex",
    characterId: "char-aoi",
    character: "Aoi",
    characterIconPath: "",
    characterThemeColors: DEFAULT_CHARACTER_THEME_COLORS,
    approvalMode: "on-request",
  });
  const authoringMain = buildNewSession({
    id: "main-authoring",
    taskTitle: "Character Authoring",
    workspacePath: "/work",
    workspaceLabel: "work",
    branch: "main",
    provider: "codex",
    sessionKind: "character-authoring",
    characterId: "char-rin",
    character: "Rin",
    characterIconPath: "",
    characterThemeColors: DEFAULT_CHARACTER_THEME_COLORS,
    approvalMode: "on-request",
  });
  const closedMainSummary = projectSessionSummary(closedMain);
  const authoringSummary = projectSessionSummary(authoringMain);

  const deps = {
    /** 閉じた通常 Session と Character 作成 Session の要約を一覧で返す。 */
    listSessionSummaries: async () => [closedMainSummary, authoringSummary],
    /** 指定 ID の保存済み要約を返す。 */
    getSessionSummary: async (sessionId: string) => {
      if (sessionId === "main-closed") {
        return closedMainSummary;
      }
      if (sessionId === "main-authoring") {
        return authoringSummary;
      }
      return null;
    },
    /** 閉じた Main 配下の通常 Auxiliary を返す。 */
    listAuxiliarySessionSummaries: async (parentIds: readonly string[]) =>
      parentIds.includes("main-closed")
        ? [
            {
              id: "aux-closed",
              parentSessionId: "main-closed",
              runState: "idle" as const,
              title: "Closed Aux",
              provider: "codex",
              catalogRevision: 1,
              model: "gpt-5",
              reasoningEffort: "medium" as const,
              approvalMode: "on-request" as const,
              codexSandboxMode: "workspace-write" as const,
              codexSpeed: "standard" as const,
              codexReviewer: "user" as const,
              customAgentName: "",
              threadId: "",
              displayAfterMessageIndex: null,
              createdAt: "2026-12-09T10:00:00.000Z",
              updatedAt: "2026-12-09T11:00:00.000Z",
              character: "Rin",
            },
          ]
        : [],
    /** 対象 Auxiliary のメタデータを返す。 */
    getAuxiliarySessionMetadata: async (id: string) =>
      id === "aux-closed"
        ? {
            id: "aux-closed",
            parentSessionId: "main-closed",
            runState: "idle" as const,
            title: "Closed Aux",
            provider: "codex",
            catalogRevision: 1,
            model: "gpt-5",
            reasoningEffort: "medium" as const,
            approvalMode: "on-request" as const,
            codexSandboxMode: "workspace-write" as const,
            codexSpeed: "standard" as const,
            codexReviewer: "user" as const,
            customAgentName: "",
            threadId: "",
            composerDraft: "",
            messages: [],
            displayAfterMessageIndex: null,
            createdAt: "2026-12-09T10:00:00.000Z",
            updatedAt: "2026-12-09T11:00:00.000Z",
          }
        : null,
    /** 開いているウィンドウは 0 件とする。 */
    listOpenSessionWindowIds: () => [],
  };

  const options = await listSessionScheduleTargetOptions(deps);
  assert.equal(options.length, 2);
  assert.ok(
    options.some(
      (opt) =>
        opt.target.kind === "main" &&
        opt.target.sessionId === "main-closed" &&
        opt.isOpen === false,
    ),
  );
  assert.ok(
    options.some(
      (opt) =>
        opt.target.kind === "auxiliary" &&
        opt.target.sessionId === "aux-closed" &&
        opt.parentTitle === "Closed Main Session" &&
        opt.isOpen === false,
    ),
  );

  const closedIncarnationId = getSessionIncarnationId(closedMainSummary);
  const displays = await resolveSessionScheduleTargetDisplays(deps, [
    {
      kind: "main",
      sessionId: "main-closed",
      incarnationId: closedIncarnationId,
    },
    { kind: "main", sessionId: "main-closed", incarnationId: "inc-old" },
    { kind: "main", sessionId: "missing", incarnationId: "inc-missing" },
  ]);
  assert.equal(displays[0]?.exists, true);
  assert.equal(displays[0]?.currentIncarnation, true);
  assert.equal(displays[1]?.exists, true);
  assert.equal(displays[1]?.currentIncarnation, false);
  assert.equal(displays[2]?.exists, false);
  assert.equal(displays[2]?.currentIncarnation, false);

  // 同じ親を持つ Auxiliary を同時に解決しても、親の要約は 1 回だけ読む。
  let parentReads = 0;
  const auxDisplays = await resolveSessionScheduleTargetDisplays(
    {
      ...deps,
      /** 親要約の読取回数を数える。 */
      getSessionSummary: async (sessionId: string) => {
        parentReads += 1;
        return deps.getSessionSummary(sessionId);
      },
    },
    Array.from({ length: 50 }, () => ({
      kind: "auxiliary" as const,
      sessionId: "aux-closed",
      incarnationId: "2026-12-09T10:00:00.000Z",
      mainSessionId: "main-closed",
      mainIncarnationId: closedIncarnationId,
    })),
  );
  assert.equal(parentReads, 1);
  assert.equal(auxDisplays.length, 50);
  assert.ok(auxDisplays.every((display) => display.currentIncarnation));
});

/** Home 限定のコマンド単件読取 (get) は Home メインフレームのみ許可し、読取失敗を effect: "none" で返すことを確かめる。 */
test("Session Schedule Command IPC enforces Home boundary for single-run get and marks read errors as effect none", async () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipc = {
    /** 登録された IPC ハンドラーを保持する。 */
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    },
  } as IpcHandleRegistrar;

  const home = createFakeWindow(30);
  const sessionWin = createFakeWindow(31);
  const subFrame = {};
  const target: SessionTarget = {
    kind: "auxiliary",
    sessionId: "aux-cmd-1",
    incarnationId: "aux-inc-1",
    mainSessionId: "main-cmd-1",
    mainIncarnationId: "main-inc-1",
  };
  const executionId = randomUUID();
  const sampleResult = {
    command: "npm test",
    cwd: "C:/workspace",
    resume: "both" as const,
    executionId,
    resultPath: "C:/workspace/result.json",
    stdoutPath: "C:/workspace/stdout.log",
    stderrPath: "C:/workspace/stderr.log",
    target,
    source: null,
    state: "waiting" as const,
    exitCode: null,
    acceptedAt: "2026-12-14T10:00:00.000Z",
    startedAt: null,
    finishedAt: null,
    error: null,
  };
  let nextError: unknown = null;

  registerSessionScheduleHandlers(ipc, {
    /** 未使用の会話受付取得。 */
    readCommandAcceptances: async () => [],
    /** 現在の Home ウィンドウを返す。 */
    homeWindow: () => home.window,
    /** 送信元ウィンドウを返す。 */
    resolveEventWindow: (event) => {
      if (event.sender === home.webContents) return home.window;
      if (event.sender === sessionWin.webContents) return sessionWin.window;
      return null;
    },
    /** 未使用の所有ウィンドウ解決。 */
    resolveOwningSessionWindow: () => null,
    /** Session ウィンドウ判定。 */
    isSessionWindow: (win) => win === sessionWin.window,
    /** 未使用の Home 起動。 */
    openHomeWindow: async () => home.window,
    /** 未使用の会話起動。 */
    openRunConversation: async () => sessionWin.window,
    /** 未使用の予約操作。 */
    execute: async () => {
      throw new Error("unused");
    },
    /** コマンド単件取得と障害注入に応答する。 */
    command: async (request) => {
      if (nextError) {
        const error = nextError;
        nextError = null;
        throw error;
      }
      if (request.operation === "get") {
        assert.deepEqual(request.target, target);
        assert.equal(request.executionId, executionId);
        return { result: sampleResult, waitingPosition: 2 };
      }
      return undefined;
    },
    /** 未使用の対象候補一覧。 */
    listTargets: async () => [],
    /** 未使用の対象解決。 */
    resolveTargets: async () => [],
  });

  const commandHandler = handlers.get(SESSION_SCHEDULE_COMMAND_CHANNEL)!;
  await assert.rejects(
    async () =>
      commandHandler(
        { sender: sessionWin.webContents, senderFrame: sessionWin.mainFrame },
        { operation: "get", target, executionId },
      ),
    /Home main frame/,
  );
  await assert.rejects(
    async () =>
      commandHandler(
        { sender: home.webContents, senderFrame: subFrame },
        { operation: "get", target, executionId },
      ),
    /Home main frame/,
  );

  const ok = (await commandHandler(
    { sender: home.webContents, senderFrame: home.mainFrame },
    { operation: "get", target, executionId },
  )) as {
    ok: boolean;
    data: { result: typeof sampleResult; waitingPosition: number | null };
  };
  assert.equal(ok.ok, true);
  assert.equal(ok.data.result.executionId, executionId);
  assert.equal(ok.data.waitingPosition, 2);

  // get の失敗は状態を変更しない読取のため effect: "none"、stop の一般例外は effect: "unknown" になる。
  nextError = new Error("Storage worker busy.");
  const getFailed = (await commandHandler(
    { sender: home.webContents, senderFrame: home.mainFrame },
    { operation: "get", target, executionId },
  )) as { ok: false; effect: string; message: string };
  assert.equal(getFailed.ok, false);
  assert.equal(getFailed.effect, "none");

  nextError = new Error("Lost reply during stop.");
  const stopFailed = (await commandHandler(
    { sender: home.webContents, senderFrame: home.mainFrame },
    { operation: "stop", target, executionId },
  )) as { ok: false; effect: string; message: string };
  assert.equal(stopFailed.ok, false);
  assert.equal(stopFailed.effect, "unknown");
});

/** 実 SessionCommandStorage を通し、51 件目の待機順位取得・先行取消によるページ跨ぎ移動・状態遷移時の再読取を確かめる。 */
test("readHomeCommandRunItem resolves waitingPosition past page 1 and recovers from concurrent queue shifts", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "withmate-cmd-detail-read-"));
  const bundle = createV6StorageWorkerBundle({
    dbPath: join(directory, "withmate.sqlite"),
    userDataPath: directory,
  });
  /** 隔離 DB と一時領域を閉じて片付ける。 */
  t.after(async () => {
    await bundle.client.close();
    await rm(directory, { recursive: true, force: true });
  });
  await bundle.initialize();

  const main = await bundle.stores.session.upsertSession(
    buildNewSession({
      id: "main-paging",
      taskTitle: "Paging Main",
      workspacePath: directory,
      workspaceLabel: "Workspace",
      branch: "",
      characterId: "char-1",
      character: "Aoi",
      characterIconPath: "",
      characterThemeColors: DEFAULT_CHARACTER_THEME_COLORS,
      approvalMode: "on-request",
    }),
  );
  const target: SessionTarget = {
    kind: "main",
    sessionId: main.id,
    incarnationId: getSessionIncarnationId(main),
  };
  const recipient = {
    provider: main.provider,
    workspacePath: directory,
    executionOptions: captureSessionExecutionOptions(main),
    targetSnapshot: captureSessionTurnQueueDisplay(main),
  };

  // 51 件の待機コマンドを投入し、51 件目が 2 ページ目にある状態を作る。
  const executionIds: string[] = [];
  for (let i = 0; i < 51; i += 1) {
    const executionId = randomUUID();
    executionIds.push(executionId);
    await bundle.stores.command.accept({
      executionId,
      target,
      source: null,
      input: {
        command: `echo item-${i + 1}`,
        cwd: directory,
        resume: "both",
        checkInMinutes: 15,
      },
      recipient,
    });
  }
  const firstId = executionIds[0]!;
  const fiftyFirstId = executionIds[50]!;

  // 1. 静止状態では 51 件目の waitingPosition = 51 を取得できる。
  const steady = await readHomeCommandRunItem(
    bundle.stores.command,
    target,
    fiftyFirstId,
  );
  assert.equal(steady.result.executionId, fiftyFirstId);
  assert.equal(steady.result.state, "waiting");
  assert.equal(steady.waitingPosition, 51);

  // 2. offset=0 の読取直後に先頭 1 件が取消されて 51 件目が 50 件目へズレても、再読取で取りこぼさない。
  let shiftedOnce = false;
  const shifted = await readHomeCommandRunItem(
    {
      /** 単件読取を実ストアへ委譲する。 */
      get: (actor, id) => bundle.stores.command.get(actor, id),
      /** 1 ページ目読取の直後に先頭 1 件を取消してページ跨ぎズレを再現する。 */
      list: async (reqTarget, search, offset) => {
        const page = await bundle.stores.command.list(
          reqTarget,
          search,
          offset,
        );
        if (!shiftedOnce && offset === 0) {
          shiftedOnce = true;
          await bundle.stores.command.control(
            { target, turnId: null },
            firstId,
            "cancel",
          );
        }
        return page;
      },
    },
    target,
    fiftyFirstId,
  );
  assert.equal(shifted.result.executionId, fiftyFirstId);
  assert.equal(shifted.result.state, "waiting");
  assert.equal(shifted.waitingPosition, 50);

  // 3. get で waiting だった実行が list 探索中に running へ移った場合、古い waiting ではなく最新の running を返す。
  const nextHeadId = executionIds[1]!;
  let claimedDuringList = false;
  const transitioned = await readHomeCommandRunItem(
    {
      /** 単件読取を実ストアへ委譲する。 */
      get: (actor, id) => bundle.stores.command.get(actor, id),
      /** 探索中に claim で実行中へ遷移した直後の取りこぼしを再現する。 */
      list: async (reqTarget, search, offset) => {
        if (!claimedDuringList && offset === 0) {
          claimedDuringList = true;
          await bundle.stores.command.claim();
          // 既に実行中へ移った対象が 1 ページ目の結果に現れない瞬間のズレを模擬する。
          const page = await bundle.stores.command.list(
            reqTarget,
            search,
            offset,
          );
          return {
            items: page.items.filter(
              (item) => item.result.executionId !== nextHeadId,
            ),
            nextOffset: null,
          };
        }
        return bundle.stores.command.list(reqTarget, search, offset);
      },
    },
    target,
    nextHeadId,
  );
  assert.equal(transitioned.result.executionId, nextHeadId);
  assert.equal(transitioned.result.state, "running");
  assert.equal(transitioned.waitingPosition, null);
});
