import assert from "node:assert/strict";
import test from "node:test";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";

import type { AuxiliarySession } from "../../src-shared/auxiliary/auxiliary-session-state.js";
import {
  buildNewSession,
  projectSessionSummary,
  type Session,
  type SessionSummary,
} from "../../src-shared/session/session-state.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import {
  SESSION_USER_MENTIONS_ACK_NAVIGATION_CHANNEL,
  SESSION_USER_MENTIONS_LIST_CHANNEL,
  SESSION_USER_MENTIONS_LIST_FOR_SESSION_CHANNEL,
  SESSION_USER_MENTIONS_MARK_READ_CHANNEL,
  SESSION_USER_MENTIONS_NAVIGATE_EVENT,
  SESSION_USER_MENTIONS_OPEN_CHANNEL,
  SESSION_USER_MENTIONS_PENDING_NAVIGATION_CHANNEL,
  type OpenUserMentionRequest,
  type UserMentionsChangedEvent,
} from "../../src-shared/session/session-user-mention.js";
import {
  recordCompletedMainUserMention,
  resolveHomeUnreadUserMentions,
  SessionUserMentionService,
  verifyOpenUserMentionTarget,
} from "../../src-electron/session/session-user-mention-service.js";
import { registerSessionUserMentionHandlers } from "../../src-electron/ipc/session-user-mention.js";
import { SessionPersistenceService } from "../../src-electron/session/session-persistence-service.js";
import { SessionRuntimeService } from "../../src-electron/session/session-runtime-service.js";
import { AuxiliarySessionService } from "../../src-electron/auxiliary/auxiliary-session-service.js";
import { createDefaultAppSettings } from "../../src-shared/settings/provider-settings-state.js";
import type { LiveSessionRunState } from "../../src-shared/session/runtime-state.js";
import type { ProviderCodingAdapter } from "../../src-electron/providers/provider-runtime.js";
import type { ModelCatalogProvider } from "../../src-shared/settings/model-catalog.js";

/** テスト用の Main Session 要約を作る。 */
function makeMainSummary(
  id: string,
  incarnationId: string,
  overrides: Partial<SessionSummary> = {},
): SessionSummary {
  const base = projectSessionSummary(
    buildNewSession({
      id,
      taskTitle: `Task ${id}`,
      workspacePath: `C:\\sessions\\${id}`,
      workspaceLabel: "Session Folder",
      branch: "main",
      provider: "codex",
      catalogRevision: 1,
      model: "gpt-5",
      approvalMode: "on-request",
      characterId: "char-1",
      character: "Ririko",
      characterIconPath: "",
      characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
    }),
  );
  return {
    ...base,
    incarnationId,
    updatedAt: "2026-12-15T01:00:00.000Z",
    ...overrides,
  };
}

/** テスト用の Auxiliary メタデータを作る。 */
function makeAuxiliary(
  id: string,
  parentSessionId: string,
  createdAt: string,
  overrides: Partial<AuxiliarySession> = {},
): AuxiliarySession {
  return {
    id,
    parentSessionId,
    runState: "idle",
    title: `Aux ${id}`,
    provider: "codex",
    catalogRevision: 1,
    model: "gpt-5",
    reasoningEffort: "medium",
    approvalMode: "on-request",
    codexSandboxMode: "workspace-write",
    codexSpeed: "standard",
    codexReviewer: "user",
    customAgentName: "",
    threadId: "",
    composerDraft: "",
    messages: [],
    displayAfterMessageIndex: null,
    createdAt,
    updatedAt: "2026-12-15T01:05:00.000Z",
    ...overrides,
  };
}

/** テスト用の擬似 BrowserWindow と送信イベントを作る。 */
function makeWindow(id: number, focused = true) {
  const sent: Array<[string, unknown]> = [];
  const destroyedListeners: Array<() => void> = [];
  let destroyed = false;
  const mainFrame = { frameId: id * 10 };
  const webContents = {
    id,
    mainFrame,
    /** 破棄状態を返す。 */
    isDestroyed: () => destroyed,
    /** 送出されたイベントを記録する。 */
    send: (channel: string, payload: unknown) => {
      sent.push([channel, payload]);
    },
    /** 破棄時のクリーンアップを登録する。 */
    once: (event: string, listener: () => void) => {
      if (event === "destroyed") destroyedListeners.push(listener);
    },
  };
  const win = {
    webContents,
    /** 破棄状態を返す。 */
    isDestroyed: () => destroyed,
    /** フォーカス状態を返す。 */
    isFocused: () => focused,
  } as unknown as BrowserWindow;
  return {
    window: win,
    sent,
    /** フォーカス状態を切り替える。 */
    setFocused: (next: boolean) => {
      focused = next;
    },
    /** ウィンドウ破棄を再現する。 */
    destroy: () => {
      destroyed = true;
      for (const listener of destroyedListeners.splice(0)) listener();
    },
    /** 指定フレームからの IPC イベントを作る。 */
    event: (subframe = false) =>
      ({
        sender: webContents,
        senderFrame: subframe ? { frameId: -1 } : mainFrame,
      }) as unknown as IpcMainInvokeEvent,
  };
}

// @test-value v2
// kind = "invariant"
// claim = "未読メンションは成功確定回答ごとにメモリだけで蓄積され、後続Turnや他世代に影響せず、削除・再作成では該当世代だけを整理する"
// oracle = { type = "contract", ref = "ISSUE-644" }
// fault = "後続Turnで既存未読が消える、他世代の未読を誤消去する、または削除済み・管理Subagentの未読が一覧に残る"
// observable = "SessionUserMentionService の保持一覧、既読結果、変更通知、および resolveHomeUnreadUserMentions の返却と自動パージ"
// observation_boundary = "service-behavior"
// scope = "Mainプロセスのインメモリ未読メンション管理と世代分離"
// lifecycle = "permanent"
// impact = "複数メンションの取りこぼしや再作成後の孤児通知・誤既読が発生する"
// distinction = "UI単体テストではMainの世代照合・削除パージ・管理Subagent除外を検証できない"
// @end-test-value
/** 複数未読の蓄積・個別既読・削除と再作成の世代分離・管理 Subagent 除外を検証する。 */
test("未読メンションの複数保持・個別既読・世代別整理と管理Subagent除外", async () => {
  const changes: UserMentionsChangedEvent[] = [];
  const service = new SessionUserMentionService((event) => changes.push(event));

  const mainV1: SessionTarget = {
    kind: "main",
    sessionId: "main-1",
    incarnationId: "inc-1",
  };
  const auxV1: SessionTarget = {
    kind: "auxiliary",
    sessionId: "aux-1",
    incarnationId: "aux-inc-1",
    mainSessionId: "main-1",
    mainIncarnationId: "inc-1",
  };
  const mainOther: SessionTarget = {
    kind: "main",
    sessionId: "main-2",
    incarnationId: "inc-2",
  };

  assert.equal(
    service.recordMention({
      target: mainV1,
      turnId: 10,
      assistantMessageSeq: 3,
      completedAt: "2026-12-15T01:00:00.000Z",
      assistantText: "First mention\nwith newline",
    }),
    true,
  );
  // 同じ Turn の二重登録は無視される。
  assert.equal(
    service.recordMention({
      target: mainV1,
      turnId: 10,
      assistantMessageSeq: 3,
      completedAt: "2026-12-15T01:00:00.000Z",
      assistantText: "Duplicate",
    }),
    false,
  );
  // 後続 Turn が来ても前の未読は消えない。
  assert.equal(
    service.recordMention({
      target: mainV1,
      turnId: 11,
      assistantMessageSeq: 5,
      completedAt: "2026-12-15T01:02:00.000Z",
      assistantText: "Second mention",
    }),
    true,
  );
  assert.equal(
    service.recordMention({
      target: auxV1,
      turnId: 20,
      assistantMessageSeq: 1,
      completedAt: "2026-12-15T01:03:00.000Z",
      assistantText: "Aux mention",
    }),
    true,
  );
  assert.equal(
    service.recordMention({
      target: mainOther,
      turnId: 30,
      assistantMessageSeq: 2,
      completedAt: "2026-12-15T01:04:00.000Z",
      assistantText: "Other session mention",
    }),
    true,
  );

  assert.equal(service.listForSession("main-1", "inc-1").length, 2);
  assert.equal(service.listForSession("main-1", "inc-new").length, 0);

  // 別世代指定の既読は通らない。
  assert.equal(service.markRead("main-1", "inc-new", 10), false);
  // 1件だけ個別に既読化できる。
  assert.equal(service.markRead("main-1", "inc-1", 10), true);
  assert.deepEqual(
    service.listForSession("main-1", "inc-1").map((item) => item.turnId),
    [11],
  );

  // 同じ ID で再作成された新世代が来ても、旧世代の整理だけで他 Session は残る。
  const mainV2: SessionTarget = {
    kind: "main",
    sessionId: "main-1",
    incarnationId: "inc-2-recreated",
  };
  assert.equal(
    service.recordMention({
      target: mainV2,
      turnId: 12,
      assistantMessageSeq: 1,
      completedAt: "2026-12-15T01:05:00.000Z",
      assistantText: "Recreated generation mention",
    }),
    true,
  );
  assert.equal(
    service.purgeStaleIncarnation({
      kind: "main",
      sessionId: "main-1",
      incarnationId: "inc-2-recreated",
    }),
    true,
  );
  // 旧 Main (inc-1) とその配下 Aux (mainIncarnationId=inc-1) だけが整理され、新世代と main-2 は残る。
  assert.deepEqual(
    service.listAll().map((item) => [item.target.sessionId, item.turnId]),
    [
      ["main-1", 12],
      ["main-2", 30],
    ],
  );

  const normalAux: SessionTarget = {
    kind: "auxiliary",
    sessionId: "aux-normal",
    incarnationId: "normal-inc",
    mainSessionId: "main-2",
    mainIncarnationId: "inc-2",
  };
  service.recordMention({
    target: normalAux,
    turnId: 35,
    assistantMessageSeq: 1,
    completedAt: "2026-12-15T01:05:30.000Z",
    assistantText: "Normal aux mention",
  });
  const unnamedAuxOne: SessionTarget = {
    kind: "auxiliary",
    sessionId: "aux-unnamed-1",
    incarnationId: "unnamed-inc-1",
    mainSessionId: "main-2",
    mainIncarnationId: "inc-2",
  };
  service.recordMention({
    target: unnamedAuxOne,
    turnId: 36,
    assistantMessageSeq: 1,
    completedAt: "2026-12-15T01:05:40.000Z",
    assistantText: "First unnamed aux reply",
  });
  const unnamedAuxTwo: SessionTarget = {
    kind: "auxiliary",
    sessionId: "aux-unnamed-2",
    incarnationId: "unnamed-inc-2",
    mainSessionId: "main-2",
    mainIncarnationId: "inc-2",
  };
  service.recordMention({
    target: unnamedAuxTwo,
    turnId: 37,
    assistantMessageSeq: 1,
    completedAt: "2026-12-15T01:05:50.000Z",
    assistantText: "Second unnamed aux reply",
  });

  // 管理 Subagent や削除済み対象はメタデータ解決時に除外され自動パージされる。
  const managedAux: SessionTarget = {
    kind: "auxiliary",
    sessionId: "aux-managed",
    incarnationId: "managed-inc",
    mainSessionId: "main-2",
    mainIncarnationId: "inc-2",
  };
  service.recordMention({
    target: managedAux,
    turnId: 40,
    assistantMessageSeq: 1,
    completedAt: "2026-12-15T01:06:00.000Z",
    assistantText: "Should not appear",
  });

  const resolved = await resolveHomeUnreadUserMentions(service, {
    /** テスト用の Main 要約を返す。 */
    getSessionSummary: async (id) =>
      id === "main-1"
        ? makeMainSummary("main-1", "inc-2-recreated", {
            taskTitle: "Closed Main",
          })
        : id === "main-2"
          ? makeMainSummary("main-2", "inc-2", {
              taskTitle: "Active Main",
              character: "Kiriha",
              characterIconPath: "assets/kiriha.png",
            })
          : null,
    /** テスト用の Auxiliary メタデータを返す。 */
    getAuxiliarySessionMetadata: async (id) =>
      id === "aux-normal"
        ? makeAuxiliary("aux-normal", "main-2", "normal-inc", {
            title: "Design Notes",
            preview: "Preview ignored when explicit title exists",
            characterIconPath: "assets/aux.png",
          })
        : id === "aux-unnamed-1"
          ? makeAuxiliary("aux-unnamed-1", "main-2", "unnamed-inc-1", {
              title: "",
              preview: "Build log inspection for CI timeout",
            })
          : id === "aux-unnamed-2"
            ? makeAuxiliary("aux-unnamed-2", "main-2", "unnamed-inc-2", {
                title: "   ",
                preview: "Schema migration verification steps",
              })
            : id === "aux-managed"
              ? makeAuxiliary("aux-managed", "main-2", "managed-inc")
              : null,
    /** 管理 Subagent の呼出元を模擬して返す。 */
    getManagedSubagentCaller: async (id) =>
      id === "aux-managed" ? { kind: "main", sessionId: "main-2" } : null,
  });
  assert.deepEqual(
    resolved.map((item) => [
      item.target.sessionId,
      item.turnId,
      item.chatTitle,
      item.parentSessionTitle ?? null,
      item.parentCharacterName ?? null,
      item.parentCharacterIconPath ?? null,
    ]),
    [
      [
        "aux-unnamed-2",
        37,
        "Schema migration verification steps",
        "Active Main",
        "Kiriha",
        "assets/kiriha.png",
      ],
      [
        "aux-unnamed-1",
        36,
        "Build log inspection for CI timeout",
        "Active Main",
        "Kiriha",
        "assets/kiriha.png",
      ],
      [
        "aux-normal",
        35,
        "Design Notes",
        "Active Main",
        "Kiriha",
        "assets/kiriha.png",
      ],
      ["main-1", 12, "Closed Main", null, null, null],
      ["main-2", 30, "Active Main", null, null, null],
    ],
  );
  assert.equal(service.listForSession("aux-managed").length, 0);

  // 削除は該当世代だけ整理する。
  assert.equal(
    service.purgeTargets([
      { kind: "main", sessionId: "main-1", incarnationId: "inc-wrong" },
    ]),
    false,
  );
  assert.equal(
    service.purgeTargets([
      { kind: "main", sessionId: "main-1", incarnationId: "inc-2-recreated" },
    ]),
    true,
  );
  assert.deepEqual(
    service.listAll().map((item) => item.target.sessionId),
    ["aux-unnamed-2", "aux-unnamed-1", "aux-normal", "main-2"],
  );
  assert.ok(changes.length >= 6);
});

// @test-value v2
// kind = "contract"
// claim = "未読メンションIPCは送信元ウィンドウを認可し、非フォーカスウィンドウの既読化を拒否し、閉鎖中ウィンドウ向けの遷移をpending/ackで受け渡す"
// oracle = { type = "contract", ref = "ISSUE-644" }
// fault = "裏ウィンドウや他ウィンドウから既読が消える、または閉じたウィンドウを開いた直後に遷移要求を取りこぼす"
// observable = "IPCハンドラーの拒否・返却値、送出イベント、およびpending/ackの保持状態"
// observation_boundary = "ipc-boundary"
// scope = "未読メンションのIPC認可・フォーカス検証・遷移配送"
// lifecycle = "permanent"
// impact = "見ずに既読になる不具合や、閉じたチャットへのジャンプ失敗を招く"
// distinction = "Service単体ではIPC送信元境界・ウィンドウフォーカス・pending/ack配送を検証できない"
// @end-test-value
/** IPC の送信元認可、非フォーカス拒否、および閉じた Window 向け pending/ack 遷移配送を検証する。 */
test("未読メンションIPCの認可・フォーカス条件・pending/ack遷移配送", async () => {
  const handlers = new Map<
    string,
    (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
  >();
  const ipc = {
    /** テスト用の擬似 IPC ハンドラーを登録する。 */
    handle: (
      channel: string,
      handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
    ) => {
      handlers.set(channel, handler);
    },
  };

  const home = makeWindow(1, true);
  const monitor = makeWindow(2, false);
  const sessionWin = makeWindow(3, false);
  const otherWin = makeWindow(4, true);

  const service = new SessionUserMentionService(() => {});
  const target: SessionTarget = {
    kind: "main",
    sessionId: "main-1",
    incarnationId: "inc-1",
  };
  service.recordMention({
    target,
    turnId: 7,
    assistantMessageSeq: 4,
    completedAt: "2026-12-15T01:10:00.000Z",
    assistantText: "Please check this",
  });

  registerSessionUserMentionHandlers(ipc, {
    /** Home と独立 Monitor のウィンドウ配列を返す。 */
    homeWindows: () => [home.window, monitor.window],
    /** 主 Home ウィンドウを返す。 */
    homeWindow: () => home.window,
    /** 送信元 webContents からウィンドウを解決する。 */
    resolveEventWindow: (event) => {
      for (const candidate of [home, monitor, sessionWin, otherWin]) {
        if (candidate.window.webContents === event.sender)
          return candidate.window;
      }
      return null;
    },
    /** 対象 Main のウィンドウを返す。 */
    resolveSessionWindow: (sessionId) =>
      sessionId === "main-1" ? sessionWin.window : null,
    /** Auxiliary の所有 Main ID を返す。 */
    getConversationOwnerSessionId: async (sessionId) =>
      sessionId === "aux-1" ? "main-1" : sessionId,
    /** 登録済み Session ウィンドウかを判定する。 */
    isSessionWindow: (win) => win === sessionWin.window,
    /** 現在の未読メンション一覧を表示メタデータ付きで返す。 */
    listUnreadUserMentions: async () =>
      service.listAll().map((item) => ({
        ...item,
        chatTitle: "Main One",
        characterName: "Ririko",
        characterIconPath: "",
      })),
    /** 指定会話の未読メンション一覧を返す。 */
    getSessionUnreadUserMentions: async (sessionId) =>
      service.listForSession(sessionId),
    /** 指定会話・世代・Turn を既読にする。 */
    markSessionUserMentionRead: (sessionId, incarnationId, turnId) =>
      service.markRead(sessionId, incarnationId, turnId),
    /** 対象の Session ウィンドウを返す。 */
    openUserMention: async () => sessionWin.window,
  });

  // Home / 独立 Monitor は一覧取得できるが、Session Window や subframe は拒否される。
  const listHandler = handlers.get(SESSION_USER_MENTIONS_LIST_CHANNEL)!;
  assert.equal(((await listHandler(home.event())) as unknown[]).length, 1);
  assert.equal(((await listHandler(monitor.event())) as unknown[]).length, 1);
  await assert.rejects(() => Promise.resolve(listHandler(sessionWin.event())));
  await assert.rejects(() => Promise.resolve(listHandler(home.event(true))));

  // Mentions からの遷移は pending を保持しイベントを送出する（開いただけでは既読にならない）。
  const openRequest: OpenUserMentionRequest = {
    target,
    turnId: 7,
    assistantMessageSeq: 4,
  };
  const openHandler = handlers.get(SESSION_USER_MENTIONS_OPEN_CHANNEL)!;
  await assert.rejects(() =>
    Promise.resolve(openHandler(monitor.event(), openRequest)),
  );
  await openHandler(home.event(), openRequest);
  assert.deepEqual(sessionWin.sent, [
    [SESSION_USER_MENTIONS_NAVIGATE_EVENT, openRequest],
  ]);
  assert.equal(service.listForSession("main-1").length, 1);

  const pendingHandler = handlers.get(
    SESSION_USER_MENTIONS_PENDING_NAVIGATION_CHANNEL,
  )!;
  const ackHandler = handlers.get(
    SESSION_USER_MENTIONS_ACK_NAVIGATION_CHANNEL,
  )!;
  assert.deepEqual(await pendingHandler(sessionWin.event()), openRequest);
  await ackHandler(sessionWin.event(), openRequest);
  assert.equal(await pendingHandler(sessionWin.event()), null);

  // 所有 Session Window 以外からの取得・既読は拒否される。
  const sessionListHandler = handlers.get(
    SESSION_USER_MENTIONS_LIST_FOR_SESSION_CHANNEL,
  )!;
  await assert.rejects(() =>
    Promise.resolve(sessionListHandler(otherWin.event(), "main-1")),
  );
  assert.equal(
    ((await sessionListHandler(sessionWin.event(), "main-1")) as unknown[])
      .length,
    1,
  );

  // 裏・非フォーカスウィンドウからの既読化は false で拒否され、未読が残る。
  const markReadHandler = handlers.get(
    SESSION_USER_MENTIONS_MARK_READ_CHANNEL,
  )!;
  assert.equal(
    await markReadHandler(sessionWin.event(), "main-1", "inc-1", 7),
    false,
  );
  assert.equal(service.listForSession("main-1").length, 1);

  // 前面フォーカス中なら既読になる。
  sessionWin.setFocused(true);
  assert.equal(
    await markReadHandler(sessionWin.event(), "main-1", "inc-1", 7),
    true,
  );
  assert.equal(service.listForSession("main-1").length, 0);
});

// @test-value v2
// kind = "contract"
// claim = "実SessionRuntimeServiceとAuxiliarySessionServiceの終端配線がMain・通常Auxの成功確定メンションだけをOS通知成否と独立して未読登録し、失敗・キャンセル・管理Subagentを除外する"
// oracle = { type = "contract", ref = "ISSUE-644" }
// fault = "終端配線が壊れて未読登録されない、管理Subagentが登録される、OS通知の抑止/失敗や終端後照会で完了処理が止まる"
// observable = "SessionRuntimeService.runSessionTurn と AuxiliarySessionService.appendTerminalSession を通した未読集合・完了結果・通知呼出"
// observation_boundary = "service-behavior"
// scope = "実終端配線におけるMain・通常Aux・管理Subagentの未読登録境界とOS通知独立性"
// lifecycle = "permanent"
// impact = "実実行の終端でメンション未読が欠落するか、管理Subagent誤登録や完了阻害を起こす"
// distinction = "模倣ではなく本番のSessionRuntimeServiceとAuxiliarySessionServiceの終端経路を通し、配線破損を直接検出する"
// @end-test-value
/** 実 SessionRuntimeService / AuxiliarySessionService の終端経路を通して未読登録・除外・通知独立を検証する。 */
test("実終端配線はMainと通常Auxの成功確定メンションだけを未読登録し管理Subagentと非成功を除外する", async () => {
  const mentionService = new SessionUserMentionService(() => {});
  const providerCatalog: ModelCatalogProvider = {
    id: "codex",
    label: "Codex",
    defaultModelId: "gpt-5",
    defaultReasoningEffort: "medium",
    models: [
      {
        id: "gpt-5",
        label: "GPT-5",
        reasoningEfforts: ["medium"],
      },
    ],
  };
  const executionOptions = {
    catalogRevision: 1,
    model: "gpt-5",
    reasoningEffort: "medium" as const,
    approvalMode: "on-request" as const,
    codexSandboxMode: "workspace-write" as const,
    codexSpeed: "standard" as const,
    codexReviewer: "user" as const,
    customAgentName: "",
  };

  // 1. Main の実 SessionRuntimeService 終端配線: 成功確定＋メンション ON のみ登録、OS 通知例外でも独立。
  let mainSession: Session = {
    ...buildNewSession({
      id: "main-rt",
      taskTitle: "Main Runtime",
      workspacePath: "C:\\sessions\\main-rt",
      workspaceLabel: "Session Folder",
      branch: "main",
      provider: "codex",
      catalogRevision: 1,
      model: "gpt-5",
      approvalMode: "on-request",
      characterId: "char-1",
      character: "Ririko",
      characterIconPath: "",
      characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
    }),
    incarnationId: "inc-main-rt",
  };
  let mainLive: LiveSessionRunState | null = null;
  let mainTurnSeq = 0;
  let mainScenario:
    "mention-notify-throws" | "mention-blank" | "mention-off" | "failed" =
    "mention-notify-throws";
  let mainNotificationAttempts = 0;
  const mainAdapter: ProviderCodingAdapter = {
    /** テスト用の固定プロンプトを返す。 */
    composePrompt: () => ({
      systemBodyText: "system",
      inputBodyText: "input",
      logicalPrompt: {
        systemText: "system",
        inputText: "input",
        composedText: "system\ninput",
      },
      imagePaths: [],
      additionalDirectories: [],
    }),
    /** クォータ取得を省略する。 */
    getProviderQuotaTelemetry: async () => null,
    /** スレッド無効化を省略する。 */
    invalidateSessionThread: async () => {},
    /** 全スレッド無効化を省略する。 */
    invalidateAllSessionThreads: async () => {},
    /** シナリオに応じてメンションON/OFF・空白本文・失敗を実行する。 */
    runSessionTurn: async () => {
      const turnId = mainLive?.sessionTurnId ?? "";
      if (mainScenario === "mention-off") {
        assert.equal(
          mainRuntime.setUserMention(
            { sessionId: "main-rt", incarnationId: "inc-main-rt" },
            turnId,
            false,
          ),
          true,
        );
      } else {
        assert.equal(
          mainRuntime.setUserMention(
            { sessionId: "main-rt", incarnationId: "inc-main-rt" },
            turnId,
            true,
          ),
          true,
        );
      }
      if (mainScenario === "failed") {
        throw new Error("Simulated provider failure");
      }
      if (mainScenario === "mention-blank") {
        return {
          assistantText: "   \n\t  ",
          lastNonEmptyAssistantMessageText: "",
          threadId: "thread-main",
          usage: null,
        };
      }
      return {
        assistantText: `Main reply ${mainScenario}`,
        lastNonEmptyAssistantMessageText: `Main reply ${mainScenario}`,
        threadId: "thread-main",
        usage: null,
      };
    },
  };
  const mainRuntime = new SessionRuntimeService({
    /** 現在の Main Session を返す。 */
    getSession: () => mainSession,
    /** 実行開始時の保存をメモリへ反映する。 */
    persistRunningTurnStart: (next) => {
      mainSession = next;
      return next;
    },
    /** 追加入力の保存をメモリへ反映する。 */
    appendRunningInput: (next) => {
      mainSession = next;
      return next;
    },
    /** メタデータチェックポイントをメモリへ反映する。 */
    checkpointRuntimeMetadata: (next) => {
      mainSession = next;
      return next;
    },
    /** 本番と同じ Main 終端保存から recordCompletedMainUserMention を呼ぶ。 */
    appendTerminalSession: (session, commit) => {
      mainSession = session;
      const finalMessage = session.messages.at(-1);
      recordCompletedMainUserMention(
        mentionService,
        session,
        commit,
        finalMessage,
      );
      return session;
    },
    /** 添付なしプレビューを返す。 */
    resolveComposerPreview: async () => ({ attachments: [], errors: [] }),
    /** 既定設定を返す。 */
    getAppSettings: () => createDefaultAppSettings(),
    /** 固定カタログを返す。 */
    resolveProviderCatalog: () => ({
      snapshot: { providers: [providerCatalog] },
      provider: providerCatalog,
    }),
    /** Main アダプターを返す。 */
    getProviderCodingAdapter: () => mainAdapter,
    /** Turn ID を採番する。 */
    createSessionTurn: (input) => ({ ...input, id: ++mainTurnSeq }),
    /** Turn 更新を無視する。 */
    updateSessionTurn: () => {},
    /** ライブ状態を保持する。 */
    setLiveSessionRun: (_id, state) => {
      mainLive = state;
    },
    /** 現在のライブ状態を返す。 */
    getLiveSessionRun: () => mainLive,
    /** 承認を許可する。 */
    waitForApprovalDecision: () => "approve",
    /** 質問をキャンセルする。 */
    waitForElicitationResponse: () => ({ action: "cancel" }),
    /** クォータ更新を無視する。 */
    setProviderQuotaTelemetry: () => {},
    /** コンテキスト更新を無視する。 */
    setSessionContextTelemetry: () => {},
    /** スレッド無効化を無視する。 */
    invalidateProviderSessionThread: () => {},
    /** クォータ再取得を無視する。 */
    scheduleProviderQuotaTelemetryRefresh: () => {},
    /** 配信を無視する。 */
    broadcastLiveSessionRun: () => {},
    /** 承認取消を無視する。 */
    resolvePendingApprovalRequest: () => {},
    /** 質問取消を無視する。 */
    resolvePendingElicitationRequest: () => {},
    /** OS 通知が例外で失敗しても未読登録や完了が止まらないことを確かめる。 */
    notifySessionTurnTerminal: () => {
      mainNotificationAttempts += 1;
      throw new Error("OS notification failed");
    },
    /** 固定タイムスタンプを返す。 */
    currentTimestampLabel: () => "2026-12-15T01:20:00.000Z",
  });

  await mainRuntime.runSessionTurn("main-rt", {
    executionOptions,
    userMessage: "First",
  });
  mainScenario = "mention-blank";
  await mainRuntime.runSessionTurn("main-rt", {
    executionOptions,
    userMessage: "Blank reply",
  });
  mainScenario = "mention-off";
  await mainRuntime.runSessionTurn("main-rt", {
    executionOptions,
    userMessage: "Second",
  });
  mainScenario = "failed";
  await mainRuntime.runSessionTurn("main-rt", {
    executionOptions,
    userMessage: "Third",
  });

  // 先行 v4 の確定仕様どおり、成功時はメンション ON かつ非空白本文の Turn 1 と失敗 Turn 4 のみ通知される。
  assert.equal(mainNotificationAttempts, 2);
  assert.deepEqual(
    mentionService
      .listForSession("main-rt", "inc-main-rt")
      .map((item) => item.turnId),
    [1],
  );

  // 2. Auxiliary の実 SessionRuntimeService + 実 AuxiliarySessionService.appendTerminalSession 配線。
  const auxRecords = new Map<string, AuxiliarySession>([
    [
      "aux-normal",
      {
        ...makeAuxiliary("aux-normal", "main-rt", "aux-inc-normal"),
        messageCount: 0,
      },
    ],
    [
      "aux-managed",
      {
        ...makeAuxiliary("aux-managed", "main-rt", "aux-inc-managed"),
        messageCount: 0,
      },
    ],
    [
      "aux-blank",
      {
        ...makeAuxiliary("aux-blank", "main-rt", "aux-inc-blank"),
        messageCount: 0,
      },
    ],
    [
      "aux-missing-parent",
      {
        ...makeAuxiliary(
          "aux-missing-parent",
          "main-rt",
          "aux-inc-missing-parent",
        ),
        messageCount: 0,
      },
    ],
  ]);
  let failParentRead = false;
  const committedParentNotifications: string[] = [];
  const auxStorageStub = {
    /** 保存済み Auxiliary メタデータを返す。 */
    getAuxiliarySessionMetadata: async (id: string) =>
      auxRecords.get(id) ?? null,
    /** 保存済み Auxiliary 全体を返す。 */
    getAuxiliarySession: async (id: string) => auxRecords.get(id) ?? null,
    /** 終端追記をメモリへ反映する。 */
    appendAuxiliaryTerminal: async (input: {
      auxiliarySessionId: string;
      assistantMessage: Session["messages"][number];
      runState: AuxiliarySession["runState"];
      threadId: string;
      preview: string;
      updatedAt: string;
    }) => {
      const current = auxRecords.get(input.auxiliarySessionId);
      if (!current) return null;
      const updated: AuxiliarySession = {
        ...current,
        runState: input.runState,
        threadId: input.threadId,
        preview: input.preview,
        updatedAt: input.updatedAt,
        messages: [...current.messages, input.assistantMessage],
        messageCount: (current.messageCount ?? current.messages.length) + 1,
      };
      auxRecords.set(updated.id, updated);
      return updated;
    },
    /** 開始メッセージの保存をメモリへ反映する。 */
    appendAuxiliaryRunningTurnStart: async (input: {
      auxiliarySessionId: string;
      userMessage: Session["messages"][number];
      updatedAt: string;
    }) => {
      const current = auxRecords.get(input.auxiliarySessionId);
      if (!current) return null;
      const updated: AuxiliarySession = {
        ...current,
        runState: "running",
        updatedAt: input.updatedAt,
        messages: [...current.messages, input.userMessage],
        messageCount: (current.messageCount ?? current.messages.length) + 1,
      };
      auxRecords.set(updated.id, updated);
      return updated;
    },
  };
  const auxService = new AuxiliarySessionService({
    /** 排他ラッパーをそのまま実行する。 */
    runProviderRuntimeOperationExclusive: async (fn) => fn(),
    /** 起動選択ダミー。 */
    resolveSessionLaunchSelection: async () => ({
      provider: "codex",
      catalogRevision: 1,
      model: "gpt-5",
      reasoningEffort: "medium",
      approvalMode: "on-request",
      codexSandboxMode: "workspace-write",
      codexSpeed: "standard",
      codexReviewer: "user",
      customAgentName: "",
    }),
    /** 親 Main Session を返す。親消失シナリオでは null を返す。 */
    getParentSession: async (parentId) =>
      !failParentRead && parentId === mainSession.id ? mainSession : null,
    /** 確定保存後の親向け更新通知を記録する。 */
    onRuntimeMessagesCommitted: (parentId) => {
      committedParentNotifications.push(parentId);
    },
    /** メモリストレージを返す。 */
    getStorage: () => auxStorageStub as never,
    /** キャラクター一覧ダミー。 */
    listActiveCharacters: async () => [],
    /** スナップショットダミー。 */
    createCharacterRuntimeSnapshot: async () => null,
    /** 終端の確定メンションを本番と同様に SessionUserMentionService へ渡す。 */
    onCompletedUserMention: (mention) => {
      mentionService.recordMention(mention);
    },
  });

  const auxLives = new Map<string, LiveSessionRunState | null>();
  let auxTurnSeq = 10;
  let auxNotifications = 0;
  const auxAdapter: ProviderCodingAdapter = {
    /** テスト用の固定プロンプトを返す。 */
    composePrompt: mainAdapter.composePrompt,
    /** クォータ取得を省略する。 */
    getProviderQuotaTelemetry: async () => null,
    /** スレッド無効化を省略する。 */
    invalidateSessionThread: async () => {},
    /** 全スレッド無効化を省略する。 */
    invalidateAllSessionThreads: async () => {},
    /** 対象 Auxiliary の現在 Turn でユーザーメンションを有効にして完了する。 */
    runSessionTurn: async (input) => {
      const id = input.session.id;
      const turnId = auxLives.get(id)?.sessionTurnId ?? "";
      assert.equal(
        auxRuntime.setUserMention(
          { sessionId: id, incarnationId: input.session.incarnationId! },
          turnId,
          true,
        ),
        true,
      );
      return {
        assistantText: id === "aux-blank" ? " \n\t " : `Aux reply for ${id}`,
        lastNonEmptyAssistantMessageText:
          id === "aux-blank" ? "" : `Aux reply for ${id}`,
        threadId: `thread-${id}`,
        usage: null,
      };
    },
  };
  const auxRuntime = new SessionRuntimeService({
    /** Auxiliary の実行用 Session を返す。 */
    getSession: (id) => auxService.getAuxiliaryRuntimeSession(id),
    /** 開始時は AuxiliarySessionService の実保存経路を使う。 */
    persistRunningTurnStart: (session, expectedCount) =>
      auxService.persistRunningTurnStart(session, expectedCount),
    /** 追加入力はテスト対象外のためそのまま返す。 */
    appendRunningInput: (session) => session,
    /** メタデータチェックポイントはそのまま返す。 */
    checkpointRuntimeMetadata: (session) => session,
    /** 終端は AuxiliarySessionService.appendTerminalSession の実経路を通す。 */
    appendTerminalSession: (session, commit, options) =>
      auxService.appendTerminalSession(session, commit, options),
    /** 全対象が Auxiliary であることを返す。 */
    isAuxiliarySession: async () => true,
    /** 管理 Subagent のみ呼出元を返し、通常 Aux には null を返す。 */
    getManagedSubagentCaller: async (id) =>
      id === "aux-managed"
        ? {
            kind: "main",
            sessionId: "main-rt",
            incarnationId: "inc-main-rt",
          }
        : null,
    /** 添付なしプレビューを返す。 */
    resolveComposerPreview: async () => ({ attachments: [], errors: [] }),
    /** 既定設定を返す。 */
    getAppSettings: () => createDefaultAppSettings(),
    /** 固定カタログを返す。 */
    resolveProviderCatalog: () => ({
      snapshot: { providers: [providerCatalog] },
      provider: providerCatalog,
    }),
    /** Auxiliary アダプターを返す。 */
    getProviderCodingAdapter: () => auxAdapter,
    /** Turn ID を採番する。 */
    createSessionTurn: (input) => ({ ...input, id: ++auxTurnSeq }),
    /** Turn 更新を無視する。 */
    updateSessionTurn: () => {},
    /** ライブ状態を保持する。 */
    setLiveSessionRun: (id, state) => {
      auxLives.set(id, state);
    },
    /** ライブ状態を返す。 */
    getLiveSessionRun: (id) => auxLives.get(id) ?? null,
    /** 承認を許可する。 */
    waitForApprovalDecision: () => "approve",
    /** 質問をキャンセルする。 */
    waitForElicitationResponse: () => ({ action: "cancel" }),
    /** クォータ更新を無視する。 */
    setProviderQuotaTelemetry: () => {},
    /** コンテキスト更新を無視する。 */
    setSessionContextTelemetry: () => {},
    /** スレッド無効化を無視する。 */
    invalidateProviderSessionThread: () => {},
    /** クォータ再取得を無視する。 */
    scheduleProviderQuotaTelemetryRefresh: () => {},
    /** 配信を無視する。 */
    broadcastLiveSessionRun: () => {},
    /** 承認取消を無視する。 */
    resolvePendingApprovalRequest: () => {},
    /** 質問取消を無視する。 */
    resolvePendingElicitationRequest: () => {},
    /** OS 通知が通常どおり実行されることを数える。 */
    notifySessionTurnTerminal: () => {
      auxNotifications += 1;
    },
    /** 固定タイムスタンプを返す。 */
    currentTimestampLabel: () => "2026-12-15T01:21:00.000Z",
  });

  await auxRuntime.runSessionTurn("aux-normal", {
    executionOptions,
    userMessage: "Run normal aux",
  });
  await auxRuntime.runSessionTurn("aux-blank", {
    executionOptions,
    userMessage: "Run blank aux",
  });
  await auxRuntime.runSessionTurn("aux-managed", {
    executionOptions,
    userMessage: "Run managed subagent",
  });

  // 先行 v4 の確定仕様どおり、空白本文の aux-blank は通知されず、aux-normal と aux-managed の 2 件が通知対象になる。
  assert.equal(auxNotifications, 2);
  const storedAll = mentionService.listAll();
  const normalAuxMention = storedAll.find(
    (entry) => entry.target.sessionId === "aux-normal",
  );
  assert.ok(normalAuxMention);
  assert.deepEqual(normalAuxMention.target, {
    kind: "auxiliary",
    sessionId: "aux-normal",
    incarnationId: "aux-inc-normal",
    mainSessionId: "main-rt",
    mainIncarnationId: "inc-main-rt",
  });
  assert.equal(
    storedAll.some((entry) => entry.target.sessionId === "aux-blank"),
    false,
  );
  assert.equal(
    storedAll.some((entry) => entry.target.sessionId === "aux-managed"),
    false,
  );

  // 3. 保存成功後に親取得が失敗しても、確定保存の更新通知は落ちず未読メンションも推測登録されない。
  committedParentNotifications.length = 0;
  const runtimeMissingParent =
    await auxService.getAuxiliaryRuntimeSession("aux-missing-parent");
  assert.ok(runtimeMissingParent);
  failParentRead = true;
  await assert.rejects(
    auxService.appendTerminalSession(
      {
        ...runtimeMissingParent,
        messages: [
          {
            role: "assistant",
            text: "Saved before parent vanished",
            mentionsUser: true,
          },
        ],
      },
      {
        turnId: 99,
        sessionId: "aux-missing-parent",
        phase: "completed",
        assistantMessageSeq: 0,
        threadId: "",
        errorMessage: "",
        completedAt: "2026-12-15T01:22:00.000Z",
      },
      { isManagedSubagent: false },
    ),
    /parent session could not be found/i,
  );
  assert.deepEqual(committedParentNotifications, ["main-rt"]);
  assert.equal(mentionService.listForSession("aux-missing-parent").length, 0);
});

// @test-value v2
// kind = "contract"
// claim = "メンション遷移前の履歴検証は履歴未取得・世代不一致・不正親世代で遷移を拒否しつつ正当な未読を保護し、同一世代で保存応答の欠落が確定した時だけ該当1件を孤児整理する"
// oracle = { type = "contract", ref = "ISSUE-644" }
// fault = "履歴未取得時に遷移してしまう、不正な親世代要求で正当な未読を一括削除する、または孤児応答の整理で兄弟の未読まで消す"
// observable = "verifyOpenUserMentionTarget の成否・返却する親Session ID・SessionUserMentionService の残存一覧"
// observation_boundary = "service-behavior"
// scope = "openUserMention の履歴照合・不正要求保護・単一孤児整理"
// lifecycle = "permanent"
// impact = "一過性の読取失敗や不正要求で未読メンションが失われ、または存在しない履歴へ遷移する"
// distinction = "IPC単体テストでは履歴ページ欠落・親世代不一致保護・同一世代の単一孤児整理の分岐を網羅できない"
// @end-test-value
/** openUserMention の履歴検証・不正要求保護・同一世代の単一孤児整理を検証する。 */
test("verifyOpenUserMentionTargetは不正要求や履歴未取得で未読を保護し同一世代の欠落応答1件だけ孤児整理する", async () => {
  const service = new SessionUserMentionService(() => {});
  const auxTarget: SessionTarget = {
    kind: "auxiliary",
    sessionId: "aux-1",
    incarnationId: "aux-inc-1",
    mainSessionId: "main-1",
    mainIncarnationId: "inc-1",
  };
  service.recordMention({
    target: auxTarget,
    turnId: 20,
    assistantMessageSeq: 1,
    completedAt: "2026-12-15T01:00:00.000Z",
    assistantText: "Existing reply",
  });
  service.recordMention({
    target: auxTarget,
    turnId: 21,
    assistantMessageSeq: 3,
    completedAt: "2026-12-15T01:05:00.000Z",
    assistantText: "Missing reply",
  });

  const parentSummary = makeMainSummary("main-1", "inc-1");
  const auxMeta = makeAuxiliary("aux-1", "main-1", "aux-inc-1");

  // 1. 不正な親世代 (mainIncarnationId 不一致) では遷移せず、正しい未読 2 件を保護する。
  await assert.rejects(
    verifyOpenUserMentionTarget(
      service,
      {
        target: { ...auxTarget, mainIncarnationId: "wrong-parent-inc" },
        turnId: 20,
        assistantMessageSeq: 1,
      },
      {
        /** 親 Main を返す。 */
        getSessionSummary: async () => parentSummary,
        /** Auxiliary を返す。 */
        getAuxiliarySessionMetadata: async () => auxMeta,
        /** 管理 Subagent ではない。 */
        getManagedSubagentCaller: async () => null,
        /** Main 履歴は未使用。 */
        getMainConversationPage: async () => null,
        /** Aux 履歴は呼ばれない。 */
        getAuxiliaryConversationPage: async () => null,
      },
    ),
    /replaced or deleted/i,
  );
  assert.equal(service.listForSession("aux-1").length, 2);

  // 2. 履歴が取得できない (null) 場合は遷移させず、未読も消さない。
  await assert.rejects(
    verifyOpenUserMentionTarget(
      service,
      { target: auxTarget, turnId: 20, assistantMessageSeq: 1 },
      {
        /** 親 Main を返す。 */
        getSessionSummary: async () => parentSummary,
        /** Auxiliary を返す。 */
        getAuxiliarySessionMetadata: async () => auxMeta,
        /** 管理 Subagent ではない。 */
        getManagedSubagentCaller: async () => null,
        /** Main 履歴は未使用。 */
        getMainConversationPage: async () => null,
        /** 履歴未取得を再現する。 */
        getAuxiliaryConversationPage: async () => null,
      },
    ),
    /could not be verified/i,
  );
  assert.equal(service.listForSession("aux-1").length, 2);

  // 3. 同一世代の履歴照合で対象応答 (seq=3) の欠落が確定したら、その 1 件だけ孤児整理し seq=1 は残す。
  await assert.rejects(
    verifyOpenUserMentionTarget(
      service,
      { target: auxTarget, turnId: 21, assistantMessageSeq: 3 },
      {
        /** 親 Main を返す。 */
        getSessionSummary: async () => parentSummary,
        /** Auxiliary を返す。 */
        getAuxiliarySessionMetadata: async () => auxMeta,
        /** 管理 Subagent ではない。 */
        getManagedSubagentCaller: async () => null,
        /** Main 履歴は未使用。 */
        getMainConversationPage: async () => null,
        /** 同一世代だが seq=1 のみ存在し seq=3 が欠落している履歴ページを返す。 */
        getAuxiliaryConversationPage: async () => ({
          sessionId: "aux-1",
          incarnationId: "aux-inc-1",
          startIndex: 0,
          totalCount: 2,
          hasOlder: false,
          hasNewer: false,
          messages: [
            { role: "assistant", text: "Existing reply", historyIndex: 1 },
          ],
        }),
      },
    ),
    /could not be found/i,
  );
  assert.deepEqual(
    service.listForSession("aux-1").map((item) => item.turnId),
    [20],
  );

  // 4. 保存行が実在するものの本文が空・空白だけの場合は遷移拒否し、既読にも孤児整理にもしない。
  await assert.rejects(
    verifyOpenUserMentionTarget(
      service,
      { target: auxTarget, turnId: 20, assistantMessageSeq: 1 },
      {
        /** 親 Main を返す。 */
        getSessionSummary: async () => parentSummary,
        /** Auxiliary を返す。 */
        getAuxiliarySessionMetadata: async () => auxMeta,
        /** 管理 Subagent ではない。 */
        getManagedSubagentCaller: async () => null,
        /** Main 履歴は未使用。 */
        getMainConversationPage: async () => null,
        /** 保存行は存在するが本文が空白だけの履歴ページを返す。 */
        getAuxiliaryConversationPage: async () => ({
          sessionId: "aux-1",
          incarnationId: "aux-inc-1",
          startIndex: 0,
          totalCount: 2,
          hasOlder: false,
          hasNewer: false,
          messages: [{ role: "assistant", text: "   ", historyIndex: 1 }],
        }),
      },
    ),
    /no readable body/i,
  );
  assert.deepEqual(
    service.listForSession("aux-1").map((item) => item.turnId),
    [20],
  );

  // 5. 保存応答本文を確認できれば親 Session ID のみを返す。
  const verified = await verifyOpenUserMentionTarget(
    service,
    { target: auxTarget, turnId: 20, assistantMessageSeq: 1 },
    {
      /** 親 Main を返す。 */
      getSessionSummary: async () => parentSummary,
      /** Auxiliary を返す。 */
      getAuxiliarySessionMetadata: async () => auxMeta,
      /** 管理 Subagent ではない。 */
      getManagedSubagentCaller: async () => null,
      /** Main 履歴は未使用。 */
      getMainConversationPage: async () => null,
      /** 対象応答を含む履歴ページを返す。 */
      getAuxiliaryConversationPage: async () => ({
        sessionId: "aux-1",
        incarnationId: "aux-inc-1",
        startIndex: 0,
        totalCount: 2,
        hasOlder: false,
        hasNewer: false,
        messages: [
          { role: "assistant", text: "Existing reply", historyIndex: 1 },
        ],
      }),
    },
  );
  assert.deepEqual(verified, { parentSessionId: "main-1" });
});

// @test-value v2
// kind = "contract"
// claim = "SessionPersistenceServiceの削除と一括置換は世代情報つきで未読メンションの該当分だけを整理する"
// oracle = { type = "contract", ref = "ISSUE-644" }
// fault = "Session削除やDBリセット・再作成後も削除済み世代の未読メンションが残り、無関係なSessionまで消える"
// observable = "deleteSession と replaceAllSessions 実行後の SessionUserMentionService 残存一覧"
// observation_boundary = "service-behavior"
// scope = "永続化削除・再作成イベントとインメモリ未読メンションの結線"
// lifecycle = "permanent"
// impact = "削除済みSessionのメンションがHomeに残り続ける、または再作成後に旧世代と衝突する"
// distinction = "SessionUserMentionService単体ではSessionPersistenceServiceからの削除・置換コールバック発火を検証できない"
// @end-test-value
/** SessionPersistenceService の削除と置換で未読メンションが世代単位に整理されることを検証する。 */
test("SessionPersistenceServiceの削除と置換で対象世代の未読メンションだけ整理される", async () => {
  const mentionService = new SessionUserMentionService(() => {});
  const s1 = {
    ...buildNewSession({
      id: "main-1",
      taskTitle: "Main 1",
      workspacePath: "C:\\sessions\\main-1",
      workspaceLabel: "Session Folder",
      branch: "main",
      provider: "codex",
      catalogRevision: 1,
      model: "gpt-5",
      approvalMode: "on-request",
      characterId: "char-1",
      character: "Ririko",
      characterIconPath: "",
      characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
    }),
    incarnationId: "inc-1",
  };
  const s2 = {
    ...buildNewSession({
      id: "main-2",
      taskTitle: "Main 2",
      workspacePath: "C:\\sessions\\main-2",
      workspaceLabel: "Session Folder",
      branch: "main",
      provider: "codex",
      catalogRevision: 1,
      model: "gpt-5",
      approvalMode: "on-request",
      characterId: "char-1",
      character: "Ririko",
      characterIconPath: "",
      characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
    }),
    incarnationId: "inc-2",
  };
  let stored: Session[] = [s1, s2];
  let cached: Session[] = [s1, s2];

  mentionService.recordMention({
    target: { kind: "main", sessionId: "main-1", incarnationId: "inc-1" },
    turnId: 1,
    assistantMessageSeq: 1,
    completedAt: "2026-12-15T01:00:00.000Z",
    assistantText: "Main 1 mention",
  });
  mentionService.recordMention({
    target: {
      kind: "auxiliary",
      sessionId: "aux-1",
      incarnationId: "aux-inc-1",
      mainSessionId: "main-1",
      mainIncarnationId: "inc-1",
    },
    turnId: 2,
    assistantMessageSeq: 1,
    completedAt: "2026-12-15T01:01:00.000Z",
    assistantText: "Aux 1 mention",
  });
  mentionService.recordMention({
    target: { kind: "main", sessionId: "main-2", incarnationId: "inc-2" },
    turnId: 3,
    assistantMessageSeq: 1,
    completedAt: "2026-12-15T01:02:00.000Z",
    assistantText: "Main 2 mention",
  });

  const persistence = new SessionPersistenceService({
    /** キャッシュ一覧を返す。 */
    getSessions: () => cached,
    /** キャッシュ一覧を置き換える。 */
    setSessions: (next) => {
      cached = [...next];
    },
    /** 単一キャッシュを返す。 */
    getSession: (id) => cached.find((item) => item.id === id) ?? null,
    /** 保存済み一覧を返す。 */
    listStoredSessions: () => [...stored],
    /** 保存済み一覧を置換する。 */
    replaceStoredSessions: (next) => {
      stored = [...next];
    },
    /** 単一保存レコードを更新する。 */
    upsertStoredSession: (next) => {
      stored = [...stored.filter((item) => item.id !== next.id), next];
      return next;
    },
    /** 保存済みセッション群を削除する。 */
    deleteStoredSessions: (ids) => {
      const set = new Set(ids);
      stored = stored.filter((item) => !set.has(item.id));
    },
    /** 実行中か判定する。 */
    isSessionRunInFlight: () => false,
    /** 親に紐づく Auxiliary 識別一覧を返す。 */
    listAuxiliarySessionRuntimeIdentities: (parentIds) =>
      parentIds.includes("main-1")
        ? [{ id: "aux-1", parentSessionId: "main-1", provider: "codex" }]
        : [],
    /** 既定アプリ設定を返す。 */
    getAppSettings: () => createDefaultAppSettings(),
    /** 空のモデルカタログを返す。 */
    getModelCatalogSnapshot: () => ({
      revision: 1,
      providers: [],
      discovery: {},
    }),
    /** コンテキスト計測クリアのダミー。 */
    clearSessionContextTelemetry: () => {},
    /** スレッド無効化のダミー。 */
    invalidateProviderSessionThread: () => {},
    /** ウィンドウクローズのダミー。 */
    closeSessionWindow: () => {},
    /** ブロードキャストのダミー。 */
    broadcastSessions: () => {},
    /** 削除確定時に未読メンションを整理する。 */
    onSessionsDeleted: (targets) => {
      mentionService.purgeTargets(targets);
    },
    /** 現行世代保存時に旧世代の未読メンションを整理する。 */
    onSessionIncarnationStored: (sessionId, incarnationId) => {
      mentionService.purgeStaleIncarnation({
        kind: "main",
        sessionId,
        incarnationId,
      });
    },
    /** 一括置換後に残存世代以外の未読メンションを整理する。 */
    onSessionsReplaced: (active) => {
      mentionService.retainMainIncarnations(active);
    },
  });

  await persistence.deleteSession("main-1");
  assert.deepEqual(
    mentionService
      .listAll()
      .map((item) => [item.target.sessionId, item.turnId]),
    [["main-2", 3]],
  );

  // 同一 ID の別世代で再作成・置換されると旧世代の未読は整理される。
  await persistence.replaceAllSessions([
    { ...s2, incarnationId: "inc-2-recreated" },
  ]);
  assert.equal(mentionService.listAll().length, 0);
});
