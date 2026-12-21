import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import type {
  BrowserWindow,
  IpcMainInvokeEvent,
  MenuItem,
  MenuItemConstructorOptions,
  PopupOptions,
} from "electron";
import type { IpcHandleRegistrar } from "../../src-electron/ipc/contracts.js";
import {
  resolveCrewFilesDirectory,
  resolveSessionFilesDirectory,
} from "../../src-electron/files/session-files.js";
import { resolveSessionWorkLocation } from "../../src-electron/session/session-work-location.js";
import {
  buildNewSession,
  projectSessionSummary,
} from "../../src-shared/session/session-state.js";
import {
  registerScheduleShareMenuHandler,
  registerSessionShareMenuHandler,
} from "../../src-electron/session/session-share-menu.js";
import {
  WITHMATE_SHOW_SCHEDULE_SHARE_MENU_CHANNEL,
  WITHMATE_SHOW_SESSION_SHARE_MENU_CHANNEL,
  type ScheduleShareMenuRequest,
  type SessionShareMenuRequest,
} from "../../src-shared/window/session-share-menu.js";

// @test-value v2
// kind = "contract"
// claim = "会話名メニューは見出し付きで、同じ対象と保存名の Markdown だけをコピーする"
// oracle = { type = "contract", ref = "src-electron/session/session-share-menu.ts" }
// fault = "選択状態から対象を推測するか、変更・取消後にもコピーする"
// observable = "ネイティブ項目、座標、IPC結果、clipboard"
// observation_boundary = "public-boundary"
// scope = "会話名・一覧の共有 IPC からネイティブメニュー選択まで"
// lifecycle = "permanent"
// @end-test-value
/** ネイティブメニューに示した対象・座標・タイトルを、選択とクリップボードまで維持する。 */
test("Session share menu copies the named target only while it still matches", async () => {
  const frame = { url: "file:///fixture/session.html" };
  const sender = { session: {}, mainFrame: frame };
  const event = { senderFrame: frame, sender } as unknown as IpcMainInvokeEvent;
  const window = {} as BrowserWindow;
  const handlers = new Map<
    string,
    Parameters<IpcHandleRegistrar["handle"]>[1]
  >();
  const copied: string[] = [];
  const request = {
    target: {
      kind: "session",
      sessionKind: "managed",
      sessionId: "exact-child",
      incarnationId: "2026/12/20 03:34",
    },
    point: { x: 140, y: 56 },
  } satisfies SessionShareMenuRequest;
  let title: string | null = "[Review]";
  let rendered: MenuItemConstructorOptions[] = [];
  let shown: PopupOptions | undefined;
  registerSessionShareMenuHandler(
    { handle: handlers.set.bind(handlers) },
    {
      /** 元のアプリ文書からの要求として処理する。 */
      authorizeWindow: () => window,
      /** 表示と実行の両方で、正確な子と保存世代を使うことを確かめる。 */
      readTitle: async (source, target) => {
        assert.equal(source, window);
        assert.deepEqual(target, request.target);
        return title;
      },
      /** 項目を開く代わりに保存し、選択の順序を試験から再現できるようにする。 */
      buildMenu: (template) => ({
        /** Electron に渡す項目と位置を、UI やシステムを操作せず観測する。 */
        popup(options) {
          rendered = template;
          shown = options;
        },
      }),
      /** 実際のシステムクリップボードの代わりに出力を記録する。 */
      writeText: (text) => void copied.push(text),
    },
  );
  const invoke = handlers.get(WITHMATE_SHOW_SESSION_SHARE_MENU_CHANNEL)!;
  /** ネイティブ UI へ渡したクリックと直後の dismiss 通知を同じ順序で返す。 */
  const chooseCopy = () => {
    const item = rendered.find(({ label }) => label === "Copy Markdown Link");
    assert.ok(item?.click);
    item.click({} as MenuItem, window, {});
    shown?.callback?.();
  };
  const normal = invoke(event, request);
  await setImmediate();
  assert.deepEqual(rendered[0], {
    label: "Managed Subagent · [Review]",
    enabled: false,
  });
  assert.equal(shown?.x, 140);
  assert.equal(shown?.y, 56);
  chooseCopy();
  assert.deepEqual(await normal, { status: "copied" });
  assert.deepEqual(copied, [
    "[\\[Review\\]](withmate://open/session/exact-child)",
  ]);

  const dismissed = invoke(event, request);
  await setImmediate();
  shown?.callback?.();
  assert.deepEqual(await dismissed, { status: "dismissed" });
  const replaced = invoke(event, request);
  await setImmediate();
  title = null;
  chooseCopy();
  assert.equal((await replaced).status, "failed");
  assert.equal(copied.length, 1);
});

/** 同じ保存個体の作業場所だけを返し、対象外の会話や選択前に置換された個体を使わない。 */
test("Home Session menu offers only eligible saved work locations", async () => {
  const userDataPath = path.resolve("fixture-user-data");
  const workspacePath = path.resolve("fixture-workspace");
  const extra = path.resolve("fixture-extra");
  const id = "source";
  const incarnationId = "saved";
  const sessionFolder = resolveSessionFilesDirectory(userDataPath, id);
  const crewFolder = resolveCrewFilesDirectory(userDataPath, id);
  const original = projectSessionSummary({
    ...buildNewSession({
      id,
      taskTitle: "Source Title",
      description: "Not part of the work location",
      sessionRole: "overall-coordinator",
      workspaceLabel: "Source Label",
      workspacePath,
      branch: "source-branch",
      characterId: "fixture-character",
      character: "Source Character",
      characterIconPath: "",
      characterThemeColors: { main: "#222222", sub: "#eeeeee" },
      approvalMode: "never",
      allowedAdditionalDirectories: [
        extra,
        sessionFolder,
        path.join(crewFolder, "nested"),
      ],
    }),
    incarnationId,
  });
  let session = original;
  let items: MenuItemConstructorOptions[] = [];
  let shown: PopupOptions | undefined;
  const frame = { url: "file:///fixture/home.html" };
  const event = {
    senderFrame: frame,
    sender: { session: {}, mainFrame: frame },
  } as unknown as IpcMainInvokeEvent;
  const window = {} as BrowserWindow;
  const handlers = new Map<
    string,
    Parameters<IpcHandleRegistrar["handle"]>[1]
  >();
  registerSessionShareMenuHandler(
    { handle: handlers.set.bind(handlers) },
    {
      /** Home のネイティブ操作として処理する。 */
      authorizeWindow: () => window,
      /** 共有対象を表示するための保存タイトル。 */
      readTitle: async () => session.taskTitle,
      /** 本番の作業場所選定を通し、選択時点の保存個体を照合する。 */
      readWorkLocation: async (_window, target) =>
        resolveSessionWorkLocation(session, target.incarnationId, userDataPath),
      /** ネイティブ項目を選択してから、閉じる通知を送るために保持する。 */
      buildMenu: (template) => ({
        /** OS を操作せず、選択肢と閉じる通知を観測する。 */
        popup(options) {
          items = template;
          shown = options;
        },
      }),
      /** 作業場所を選ぶ操作はクリップボードを書き換えない。 */
      writeText: () => assert.fail("Unexpected clipboard write"),
    },
  );

  const invoke = handlers.get(WITHMATE_SHOW_SESSION_SHARE_MENU_CHANNEL)!;
  const request: SessionShareMenuRequest = {
    target: {
      kind: "session",
      sessionKind: "main",
      sessionId: id,
      incarnationId,
    },
    point: { x: 10, y: 20 },
  };
  /** 開いたメニューで作業場所の項目を選択する。 */
  const chooseWorkLocation = () => {
    const item = items.find(
      ({ label }) => label === "New Session With Work Location",
    );
    assert.ok(item?.click);
    item.click({} as MenuItem, window, {});
    shown?.callback?.();
  };
  const directory = invoke(event, request);
  await setImmediate();
  chooseWorkLocation();
  assert.deepEqual(await directory, {
    status: "use-work-location",
    location: {
      workspace: { kind: "directory", path: workspacePath },
      additionalDirectories: [extra],
    },
  });

  session = {
    ...original,
    sessionRole: "standalone",
    workspacePath: sessionFolder,
  };
  const managedFolder = invoke(event, request);
  await setImmediate();
  chooseWorkLocation();
  assert.deepEqual(await managedFolder, {
    status: "use-work-location",
    location: {
      workspace: { kind: "session-folder" },
      additionalDirectories: [extra],
    },
  });

  const stale = invoke(event, request);
  await setImmediate();
  session = { ...original, incarnationId: "replaced" };
  chooseWorkLocation();
  assert.equal((await stale).status, "failed");

  for (const excluded of [
    {
      ...original,
      sessionRole: "executor" as const,
      parentSessionId: "parent",
    },
    { ...original, sessionRole: "task-coordinator" as const },
    { ...original, sessionKind: "character-authoring" as const },
    { ...original, accessMode: "legacy_readonly" as const },
  ]) {
    session = excluded;
    const result = invoke(event, request);
    await setImmediate();
    assert.equal(
      items.some(({ label }) => label === "New Session With Work Location"),
      false,
    );
    shown?.callback?.();
    assert.deepEqual(await result, { status: "dismissed" });
  }
  session = original;
  for (const sessionKind of ["auxiliary", "managed"] as const) {
    const result = invoke(event, {
      ...request,
      target: { ...request.target, sessionKind },
    });
    await setImmediate();
    assert.equal(
      items.some(({ label }) => label === "New Session With Work Location"),
      false,
    );
    shown?.callback?.();
    assert.deepEqual(await result, { status: "dismissed" });
  }
});

/** 保存済み予約では UUID の版・variant によって共有可否を変えない。 */
test("Schedule row share menu copies a stored ID without an RFC UUID variant", async () => {
  const id = "11111111-1111-1111-1111-111111111111";
  const frame = { url: "file:///fixture/boot.html" };
  const event = {
    senderFrame: frame,
    sender: { session: {}, mainFrame: frame },
  } as unknown as IpcMainInvokeEvent;
  const window = {} as BrowserWindow;
  const handlers = new Map<
    string,
    Parameters<IpcHandleRegistrar["handle"]>[1]
  >();
  const copied: string[] = [];
  const request = {
    target: {
      kind: "schedule",
      id,
      target: { kind: "main", sessionId: "main", incarnationId: "saved" },
    },
    point: { x: 140, y: 56 },
  } satisfies ScheduleShareMenuRequest;
  registerScheduleShareMenuHandler(
    { handle: handlers.set.bind(handlers) },
    {
      /** 予約行を表示する Home 文書として扱う。 */
      authorizeWindow: () => window,
      /** 保存個体がそのまま照会されることを確かめる。 */
      readTitle: async (_source, target) => {
        assert.deepEqual(target, request.target);
        return "[Stored schedule]";
      },
      /** ネイティブ項目の選択と閉鎖を、OS を操作せず返す。 */
      buildMenu: (template) => ({
        /** コピー項目が出た場合だけ選ぶ。 */
        popup(options) {
          template
            .find(({ label }) => label === "Copy Markdown Link")
            ?.click?.({} as MenuItem, window, {});
          options?.callback?.();
        },
      }),
      /** システムの代わりにコピーした Markdown 全文を記録する。 */
      writeText: (text) => void copied.push(text),
    },
  );
  const invoke = handlers.get(WITHMATE_SHOW_SCHEDULE_SHARE_MENU_CHANNEL)!;
  assert.deepEqual(await invoke(event, request), { status: "copied" });
  assert.deepEqual(copied, [
    `[\\[Stored schedule\\]](withmate://open/schedule/${id}/main/main?incarnation=saved)`,
  ]);
});
