import assert from "node:assert/strict";
import test from "node:test";
import type {
  BrowserWindow,
  MenuItemConstructorOptions,
  PopupOptions,
} from "electron";
import { SessionFilePreviewContextMenuService } from "../../src-electron/files/session-file-preview-context-menu-service.js";
import { registerWindowHandlers } from "../../src-electron/ipc/window.js";
import type { MainIpcWindowDeps } from "../../src-electron/ipc/contracts.js";
import { WITHMATE_SHOW_SESSION_FILE_PREVIEW_CONTEXT_MENU_CHANNEL } from "../../src-shared/ipc/withmate-ipc-channels.js";

/** Scope ごとの閉じる項目と表示位置を照合し、先に発生した選択・取消が後続イベントで変わらず、表示自体の失敗は reject になることを確かめる。 */
test("Preview native menuは選択と取消を返し表示失敗をrejectする", async () => {
  const window = {} as BrowserWindow;
  for (const scope of ["preview", "session"] as const) {
    let template: MenuItemConstructorOptions[] = [];
    let popup: PopupOptions | undefined;
    const service = new SessionFilePreviewContextMenuService({
      /** 項目の生成と実際の表示を分け、テスト側で native イベントを起こせるようにする。 */
      buildMenu(items) {
        template = items;
        return {
          /** 対象 Window・座標・閉じたときのコールバックを捕捉する。 */
          popup(options) {
            popup = options;
          },
        };
      },
    });
    const selection = service.showContextMenu(window, {
      scope,
      point: { x: 12, y: 34 },
    });
    assert.deepEqual(
      template.map((item) => item.label),
      [scope === "preview" ? "Close" : "Close All"],
    );
    assert.equal(popup?.window, window);
    assert.deepEqual([popup?.x, popup?.y], [12, 34]);
    template[0]!.click?.({} as never, window, {} as never);
    popup?.callback?.();
    assert.equal(await selection, "close");
    const cancellation = service.showContextMenu(window, {
      scope,
      point: { x: 0, y: 0 },
    });
    popup?.callback?.();
    template[0]!.click?.({} as never, window, {} as never);
    assert.equal(await cancellation, "dismissed");
  }
  const failed = new SessionFilePreviewContextMenuService({
    /** メニュー生成段階の native 例外を再現する。 */
    buildMenu() {
      throw new Error("native failed");
    },
  });
  await assert.rejects(
    failed.showContextMenu(window, { scope: "preview", point: { x: 0, y: 0 } }),
    /native failed/,
  );
  await assert.rejects(
    failed.showContextMenu(null, { scope: "preview", point: { x: 0, y: 0 } }),
    /unavailable/,
  );
});

/** 実 Home と一致する送信元の健全な要求だけを delegate に渡し、他 Window と範囲外の座標や余分なキーをその前に拒否する。 */
test("Preview menu IPCはHomeのみを認可しstrict requestを検証する", async () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const home = {};
  const calls: unknown[] = [];
  const deps = {
    /** 送信元のオブジェクトを、そのまま解決済み Window の代わりに使う。 */
    resolveEventWindow: (event: { sender: unknown }) => event.sender,
    /** 認可で同一性を照合する Home を返す。 */
    resolveHomeWindow: () => home,
    /** 検査を通った引数を記録し、IPC が閉じる選択をそのまま返すか確認させる。 */
    showSessionFilePreviewContextMenu: async (
      event: unknown,
      request: unknown,
    ) => {
      calls.push([event, request]);
      return "close";
    },
  } as unknown as MainIpcWindowDeps;
  registerWindowHandlers(
    {
      /** Electron の代わりに登録先を保存し、対象チャネルだけを直接呼び出せるようにする。 */
      handle(channel, handler) {
        handlers.set(channel, handler as (...args: unknown[]) => unknown);
      },
    },
    deps,
  );
  const handler = handlers.get(
    WITHMATE_SHOW_SESSION_FILE_PREVIEW_CONTEXT_MENU_CHANNEL,
  )!;
  const event = { sender: home };
  for (const scope of ["preview", "session"]) {
    const request = { scope, point: { x: 12, y: 34 } };
    assert.equal(await handler(event, request), "close");
    assert.deepEqual(calls.at(-1), [event, request]);
  }
  assert.throws(
    () => handler({ sender: {} }, { scope: "preview", point: { x: 0, y: 0 } }),
    /Home window/,
  );
  const valid = { scope: "preview", point: { x: 0, y: 0 } };
  for (const invalid of [
    null,
    [],
    {},
    { ...valid, scope: "other" },
    { ...valid, extra: true },
    { ...valid, point: null },
    { ...valid, point: [] },
    { ...valid, point: { x: 0, y: 0, extra: true } },
    ...[-1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, "1"].flatMap(
      (coordinate) => [
        { ...valid, point: { x: coordinate, y: 0 } },
        { ...valid, point: { x: 0, y: coordinate } },
      ],
    ),
  ])
    assert.throws(
      () => handler(event, invalid),
      /context menu request is invalid/,
    );
  assert.equal(calls.length, 2);
});
