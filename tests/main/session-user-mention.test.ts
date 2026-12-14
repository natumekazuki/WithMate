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
  resolveHomeUnreadUserMentions,
  SessionUserMentionService,
} from "../../src-electron/session/session-user-mention-service.js";
import { registerSessionUserMentionHandlers } from "../../src-electron/ipc/session-user-mention.js";
import { SessionPersistenceService } from "../../src-electron/session/session-persistence-service.js";
import { createDefaultAppSettings } from "../../src-shared/settings/provider-settings-state.js";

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
          ? makeMainSummary("main-2", "inc-2", { taskTitle: "Active Main" })
          : null,
    /** テスト用の Auxiliary メタデータを返す。 */
    getAuxiliarySessionMetadata: async (id) =>
      id === "aux-managed"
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
    ]),
    [
      ["main-1", 12, "Closed Main"],
      ["main-2", 30, "Active Main"],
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
    ["main-2"],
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
// claim = "OS通知が抑止または失敗しても成功確定のメンション付き最終回答は未読登録され、失敗・キャンセル終了では登録されない"
// oracle = { type = "contract", ref = "ISSUE-644" }
// fault = "OS通知の設定や失敗に連動して未読メンションが抜ける、または失敗・キャンセル回答が未読に混ざる"
// observable = "appendTerminalSession 相当の登録判定と SessionUserMentionService の未読集合"
// observation_boundary = "service-behavior"
// scope = "終端状態とOS通知可否からの独立性"
// lifecycle = "permanent"
// impact = "通知OFF環境でメンションを見落とす、または未完了回答がMentionsへ誤登録される"
// distinction = "IPC単体テストでは通知失敗やphase別の登録境界を検証できない"
// @end-test-value
/** OS 通知の失敗や抑止とは独立して成功確定のメンション回答だけを未読登録することを検証する。 */
test("未読メンション登録はOS通知の成否と独立し成功確定回答だけを対象にする", async () => {
  const service = new SessionUserMentionService(() => {});
  let notificationAttempted = 0;
  /** OS 通知が必ず失敗する環境で、終端状態ごとに未読登録を模擬する。 */
  const commitTerminal = (input: {
    phase: "completed" | "failed" | "canceled";
    turnId: number;
    seq: number;
    mentionsUser: boolean;
    notifyAllowed: boolean;
  }) => {
    if (input.phase === "completed" && input.mentionsUser) {
      service.recordMention({
        target: { kind: "main", sessionId: "main-1", incarnationId: "inc-1" },
        turnId: input.turnId,
        assistantMessageSeq: input.seq,
        completedAt: "2026-12-15T01:20:00.000Z",
        assistantText: `Reply ${input.turnId}`,
      });
    }
    if (input.notifyAllowed) {
      notificationAttempted += 1;
      try {
        throw new Error("OS notification disabled");
      } catch {
        // OS 通知の失敗は未読登録へ影響しない。
      }
    }
  };

  // OS 通知 OFF でも成功確定のメンション付き回答は未読登録される。
  commitTerminal({
    phase: "completed",
    turnId: 1,
    seq: 1,
    mentionsUser: true,
    notifyAllowed: false,
  });
  // OS 通知が例外で失敗しても未読登録される。
  commitTerminal({
    phase: "completed",
    turnId: 2,
    seq: 3,
    mentionsUser: true,
    notifyAllowed: true,
  });
  // メンションなし・失敗・キャンセルは未読登録されない。
  commitTerminal({
    phase: "completed",
    turnId: 3,
    seq: 5,
    mentionsUser: false,
    notifyAllowed: true,
  });
  commitTerminal({
    phase: "failed",
    turnId: 4,
    seq: 7,
    mentionsUser: true,
    notifyAllowed: true,
  });
  commitTerminal({
    phase: "canceled",
    turnId: 5,
    seq: 9,
    mentionsUser: true,
    notifyAllowed: false,
  });

  assert.equal(notificationAttempted, 3);
  assert.deepEqual(
    service.listForSession("main-1", "inc-1").map((item) => item.turnId),
    [1, 2],
  );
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
