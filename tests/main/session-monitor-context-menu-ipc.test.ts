import assert from "node:assert/strict";
import test from "node:test";

import type { IpcMain } from "electron";

import { registerMainIpcHandlers } from "../../src-electron/ipc/register-main-ipc.js";
import {
  WITHMATE_OPEN_SESSION_CHANNEL,
  WITHMATE_CLEAR_STOPPED_SESSIONS_CHANNEL,
  WITHMATE_SHOW_SESSION_MONITOR_CONTEXT_MENU_CHANNEL,
} from "../../src-shared/ipc/withmate-ipc-channels.js";

/** チャンネル単位で記録し、イベントと要求を渡して実行するIPCハンドラーの型。 */
type Handler = (...args: unknown[]) => unknown;

/** Electronを起動せずにMainの登録処理を呼び、公開チャンネルからハンドラーを取り出せるようにする。 */
function createIpcMainStub() {
  const handlers = new Map<string, Handler>();
  const ipcMain = {
    /** チャンネルと要求応答ハンドラーの組を記録する。 */
    handle(channel: string, handler: Handler) {
      handlers.set(channel, handler);
    },
    /** 検証対象外の一方向イベント登録は何も保存しない。 */
    on() {},
  };
  return { ipcMain: ipcMain as unknown as IpcMain, handlers };
}

/** Homeの存在だけでは許可されないことを確かめるため、別のsenderも用意する。 */
function createDeps(
  requests: unknown[],
  senderKind: "home" | "unauthorized" = "home",
) {
  const opened: unknown[][] = [];
  const homeWindow = {};
  const externalWindow = {};
  const homeSender = {};
  const externalSender = {};
  const sender = senderKind === "home" ? homeSender : externalSender;
  const event = { sender };
  const featureDeps = new Proxy(
    {
      /** イベントのsenderと同一のスタブWindowを返し、既知のsender以外は未解決とする。 */
      resolveEventWindow: (currentEvent: { sender: unknown }) => {
        if (currentEvent.sender === homeSender) {
          return homeWindow;
        }
        if (currentEvent.sender === externalSender) {
          return externalWindow;
        }
        return null;
      },
      /** 許可外のsenderから送るケースでもHome Window自体は存在させる。 */
      resolveHomeWindow: () => homeWindow,
      /** どのスタブも設定Windowとして分類しない。 */
      isSettingsWindow: () => false,
      /** どのスタブもMemoryレビューWindowとして分類しない。 */
      isMemoryV6ReviewWindow: () => false,
      /** 要求に使ったWindowを通常のファイルプレビューには分類しない。 */
      isFilePreviewWindow: () => false,
      /** プレビューWindowに対応するリソースはないものとする。 */
      getFilePreviewWindowResource: () => null,
      /** プレビュートークン専用Windowには該当しない。 */
      isFilePreviewTokenWindow: () => false,
      /** デリゲートに到達した要求をそのまま記録し、メニューを選ばずに閉じた結果を返す。 */
      showSessionMonitorContextMenu: async (
        _event: unknown,
        request: unknown,
      ) => {
        requests.push(request);
        return { status: "dismissed" as const };
      },
      /** 管理子の遷移が認可されたときだけ、親と子の選択が実際の開操作へ渡る。 */
      openSessionWindow: async (...args: unknown[]) => {
        opened.push(args);
      },
    },
    {
      /** 明示した依存先を優先し、他のIPC機能に必要な未指定の依存は空実装で補う。 */
      get(target, prop: string) {
        if (prop in target) {
          return target[prop as keyof typeof target];
        }
        return async () => null;
      },
    },
  );
  const deps = {
    common: featureDeps,
    window: featureDeps,
    catalog: featureDeps,
    settings: featureDeps,
    promptTemplates: featureDeps,
    sessionQuery: featureDeps,
    auxiliary: featureDeps,
    sessionRuntime: featureDeps,
    mate: featureDeps,
    character: featureDeps,
  } as never;
  return { deps, event, opened };
}

/** 窓をまとめて閉じる操作を Home と世代付き Main に限定する。 */
test("Monitor Clear は別窓や世代のない要求と Auxiliary を拒否する", async () => {
  const { ipcMain, handlers } = createIpcMainStub();
  const home = createDeps([]);
  registerMainIpcHandlers(ipcMain, home.deps);
  const clear = handlers.get(WITHMATE_CLEAR_STOPPED_SESSIONS_CHANNEL)!;
  const main = { kind: "main", sessionId: "a", incarnationId: "one" };
  await assert.rejects(
    async () => clear(createDeps([], "unauthorized").event, [main]),
    /only available from the Home window/,
  );
  await assert.rejects(async () =>
    clear(home.event, [main, { kind: "main", sessionId: "b" }]),
  );
  await assert.rejects(async () =>
    clear(home.event, [{ ...main, kind: "auxiliary" }]),
  );
});

// @test-value v2
// kind = "contract"
// claim = "Monitorのcontext menu IPCはHomeの実Window identityからのAgent strict requestを変換せずdelegateへ渡し、それ以外のsenderや不正requestを拒否する"
// oracle = { type = "contract", ref = "Session Monitor context menu IPC request boundary" }
// fault = "Home Windowが存在するだけで許可される、許可外senderや不正なkind、Session ID、座標、nested/top-level余分なfieldがnative menu delegateへ到達する、または公開channelにhandlerが登録されない"
// observable = "登録handlerの存在、sender-bearing eventから解決されたWindowの認可、delegateへ渡されたrequest、invalid requestのTypeError"
// observation_boundary = "public-boundary"
// scope = "Main IPC Session Monitor context menu handler"
// lifecycle = "permanent"
// impact = "Monitorから対象外Windowを閉じる入力をMainのmenu処理へ通さない"
// distinction = "native menu itemのkind dispatchやpreload channel変換とは分離してMainのrequest validationを検証する"
// @end-test-value
/** HomeのMonitorからの要求を変換せずメニュー処理へ渡し、別Windowと不正な要求を拒否する。 */
test("Session Monitor context menu IPCはstrict requestをdelegateへ渡す", async () => {
  const { ipcMain, handlers } = createIpcMainStub();
  const requests: unknown[] = [];
  const home = createDeps(requests);
  registerMainIpcHandlers(ipcMain, home.deps);

  const handler = handlers.get(
    WITHMATE_SHOW_SESSION_MONITOR_CONTEXT_MENU_CHANNEL,
  );
  assert.ok(handler);
  const agentRequest = {
    kind: "agent",
    sessionId: "agent-1",
    point: { x: 24, y: 48 },
  };

  assert.deepEqual(await handler(home.event, agentRequest), {
    status: "dismissed",
  });
  assert.deepEqual(requests, [agentRequest]);

  for (const invalidRequest of [
    null,
    { ...agentRequest, kind: "settings" },
    { ...agentRequest, sessionId: "" },
    { ...agentRequest, point: { x: -1, y: 48 } },
    { ...agentRequest, point: { x: 24, y: 1.5 } },
    { ...agentRequest, point: { ...agentRequest.point, extra: true } },
    { ...agentRequest, extra: true },
  ]) {
    await assert.rejects(
      () => handler(home.event, invalidRequest) as Promise<unknown>,
      /Session Monitor context menu request is invalid/,
    );
  }
  assert.deepEqual(requests, [agentRequest]);

  const unauthorizedIpc = createIpcMainStub();
  const unauthorizedRequests: unknown[] = [];
  const unauthorized = createDeps(unauthorizedRequests, "unauthorized");
  registerMainIpcHandlers(unauthorizedIpc.ipcMain, unauthorized.deps);
  const unauthorizedHandler = unauthorizedIpc.handlers.get(
    WITHMATE_SHOW_SESSION_MONITOR_CONTEXT_MENU_CHANNEL,
  );
  assert.ok(unauthorizedHandler);
  await assert.rejects(
    () =>
      unauthorizedHandler(unauthorized.event, agentRequest) as Promise<unknown>,
    /Monitor operations are only available from the Home window/,
  );
  assert.deepEqual(unauthorizedRequests, []);
});

// @test-value v2
// kind = "contract"
// claim = "HomeのMonitorから管理子を開くと正しい親と子の世代を渡し、同じ指定を他のWindowから送っても開かない"
// oracle = { type = "contract", ref = "Issue #658 B: Home Monitorの操作と送信元照合を維持" }
// fault = "Monitor整理時に認可を外して他のWindowから管理子を開けるか、Homeから親子を区別した遷移ができなくなる"
// observable = "公開channelから受け取った親ID・子ID・世代と、非Homeからのrejection"
// observation_boundary = "public-boundary"
// scope = "Main IPC Homeからの管理子の表示先選択"
// lifecycle = "permanent"
// @end-test-value
/** 通常の Session オープンと分岐する管理子の表示先選択も、Home の所有元照合を通る。 */
test("管理子の表示先選択はHomeからだけ開ける", async () => {
  const selection = {
    caller: { kind: "main", sessionId: "parent", incarnationId: "parent-1" },
    childIncarnationId: "child-1",
  };
  for (const sender of ["home", "unauthorized"] as const) {
    const { ipcMain, handlers } = createIpcMainStub();
    const { deps, event, opened } = createDeps([], sender);
    registerMainIpcHandlers(ipcMain, deps);
    const open = handlers.get(WITHMATE_OPEN_SESSION_CHANNEL);
    assert.ok(open);
    if (sender === "home") {
      await open(event, "parent", "child", selection);
      assert.deepEqual(opened, [["parent", "child", selection]]);
    } else {
      await assert.rejects(
        () => open(event, "parent", "child", selection) as Promise<void>,
        /only available from the Home window/,
      );
      assert.deepEqual(opened, []);
    }
  }
});
