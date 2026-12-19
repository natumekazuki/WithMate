import assert from "node:assert/strict";
import test from "node:test";

import type { BrowserWindow, MenuItemConstructorOptions } from "electron";

import {
  matchesMonitorMarkdownLink,
  SessionMonitorContextMenuService,
  type SessionMonitorContextMenuServiceDeps,
} from "../../src-electron/session/session-monitor-context-menu-service.js";
import { AuxWindowService } from "../../src-electron/auxiliary/aux-window-service.js";
import type {
  SessionMonitorContextMenuRequest,
  SessionMonitorContextMenuResult,
} from "../../src-shared/window/withmate-window-types.js";

/** ポップアップ表示時の位置と終了通知を検査するためのオプションを表す。 */
type PopupOptions = {
  x?: number;
  y?: number;
  callback?: () => void;
};

/** Pin 以外の操作の確認では保存処理を実行しない。 */
async function ignorePin(): Promise<void> {}

// @test-value v2
// kind = "contract"
// claim = "MonitorはWindowがない対象でもCloseを選べる"
// oracle = { type = "contract", ref = "docs/design/session-run-lifecycle.md#session-window-close" }
// fault = "Windowがない対象ではCloseやコピーを選べない"
// observable = "menu enabled状態とcopy結果"
// observation_boundary = "public-boundary"
// scope = "monitor-closed-window-menu"
// lifecycle = "permanent"
// @end-test-value
/** Windowがない監視対象でも Close と ID のコピーが使えることを確認する。 */
test("Windowがない監視対象でCloseとSession IDコピーを選べる", async () => {
  const harness = createMenuHarness();
  const copied: string[] = [];
  const closed: string[] = [];
  const service = new SessionMonitorContextMenuService({
    /** 識別子のコピーにタイトル取得を使った場合は失敗させる。 */
    readSessionTitle: async () => {
      throw new Error("ID copy must not read the title");
    },
    /** 選択された監視対象のIDを記録する。 */
    closeMonitorSession: async (sessionId) => {
      closed.push(sessionId);
      return true;
    },
    /** 実際のクリップボードへ書かず、コピー対象を記録する。 */
    writeText: (value) => {
      copied.push(value);
    },
    setSessionPinned: ignorePin,
    buildMenu: harness.buildMenu,
  });
  const request = {
    kind: "agent",
    sessionId: "closed",
    point: { x: 0, y: 0 },
  } as const;
  const closing = service.showContextMenu({} as BrowserWindow, request, false);
  const closeItem = harness.getTemplate()[0]!;
  assert.notEqual(closeItem.enabled, false);
  invokeMenuItem(closeItem);
  assert.deepEqual(await closing, { status: "closed" });
  assert.deepEqual(closed, ["closed"]);
  const result = service.showContextMenu({} as BrowserWindow, request, false);
  invokeMenuItem(
    harness.getTemplate().find((item) => item.label === "Copy Session ID")!,
  );
  assert.deepEqual(await result, { status: "copied" });
  assert.deepEqual(copied, ["closed"]);
});

/** Electron のメニューを表示せず、項目の構成・表示位置・終了通知を観測できるようにする。 */
function createMenuHarness() {
  let template: MenuItemConstructorOptions[] = [];
  let popupOptions: PopupOptions | null = null;
  const menu = {
    /** ポップアップの引数を保持し、表示後の操作を手動で再現できるようにする。 */
    popup(options: PopupOptions) {
      popupOptions = options;
    },
  };
  return {
    menu,
    /** 最後に作られたメニューの項目を返す。 */
    getTemplate: () => template,
    /** 最後の表示位置と閉じる通知を検査できるようにする。 */
    getPopupOptions: () => popupOptions,
    /** 表示対象の項目を捕捉し、ポップアップの代替実装を返す。 */
    buildMenu(nextTemplate: MenuItemConstructorOptions[]) {
      template = nextTemplate;
      return menu;
    },
  };
}
/** メニュー項目に登録された選択処理だけを画面を開かずに起動する。 */
function invokeMenuItem(item: MenuItemConstructorOptions): void {
  item.click?.({} as never, {} as never, {} as never);
}

/** Pin の状態に応じた操作名を示し、同じ Session の保存状態を両方向に切り替える。 */
test("Session Monitor の Pin を切り替える", async () => {
  const harness = createMenuHarness();
  let pinned = false;
  const updates: Array<[string, boolean]> = [];
  const service = new SessionMonitorContextMenuService({
    /** この確認では Close を選択しない。 */
    closeMonitorSession: async () => true,
    /** この確認ではタイトルを使わない。 */
    readSessionTitle: async () => "title",
    /** この確認ではコピーを行わない。 */
    writeText: () => {},
    /** 保存対象と新しい Pin 状態を記録する。 */
    setSessionPinned: async (sessionId, isPinned) => {
      updates.push([sessionId, isPinned]);
      pinned = isPinned;
    },
    buildMenu: harness.buildMenu,
  });
  const request = {
    kind: "agent",
    sessionId: "target",
    point: { x: 1, y: 2 },
  } as const;

  for (const expected of [false, true]) {
    const result = service.showContextMenu(
      {} as BrowserWindow,
      request,
      pinned,
    );
    const item = harness
      .getTemplate()
      .find((entry) => entry.label === (expected ? "Unpin" : "Pin"))!;
    assert.ok(item);
    assert.equal(item.type ?? "normal", "normal");
    invokeMenuItem(item);
    harness.getPopupOptions()?.callback?.();
    assert.deepEqual(await result, { status: "pinned" });
    assert.equal(pinned, !expected);
  }
  assert.deepEqual(updates, [
    ["target", true],
    ["target", false],
  ]);
});

// @test-value v2
// kind = "contract"
// claim = "Session Monitor context menu はAgentへ閉じる項目を通常のWindow管理へ送り、未選択時はdismissedで終了する"
// oracle = { type = "contract", ref = "SessionMonitorContextMenuService close menu contract" }
// fault = "閉じる項目が別種別のWindowを閉じる、popup座標を失う、またはmenu取消時にrequestが未解決のまま残る"
// observable = "閉じる項目のlabel、popup座標、close delegateの呼出し、menu result"
// observation_boundary = "public-boundary"
// scope = "Session Monitor native context menu"
// lifecycle = "permanent"
// impact = "Monitorから対象外のSessionやMonitor自身を閉じず、通常のWindow close delegateへ到達させる"
// distinction = "rendererのrow event mappingやIPC request validationとは分離してnative menuのselection境界を検証する"
// @end-test-value
/** セッションの種類に合った閉じる処理を選び、選択なしでメニューを閉じた場合は取り消しを返す。 */
test("Session Monitor context menu は対象kindへ閉じる操作を送り、取消をdismissする", async () => {
  const cases: Array<{
    request: SessionMonitorContextMenuRequest;
    expectedTarget: string;
  }> = [
    {
      request: { kind: "agent", sessionId: "agent-1", point: { x: 24, y: 48 } },
      expectedTarget: "agent:agent-1",
    },
  ];

  for (const testCase of cases) {
    const harness = createMenuHarness();
    const closedTargets: string[] = [];
    const deps: SessionMonitorContextMenuServiceDeps = {
      /** ウィンドウを閉じるために不要なタイトルの読み取りを拒否する。 */
      readSessionTitle: async () => {
        throw new Error("Close must not read the title");
      },
      /** 通常セッションを閉じる処理に渡された識別子を記録する。 */
      closeMonitorSession(sessionId) {
        closedTargets.push(`agent:${sessionId}`);
        return Promise.resolve(true);
      },
      /** 閉じる操作ではクリップボードの実環境に書き込まない。 */
      writeText() {},
      setSessionPinned: ignorePin,
      buildMenu: harness.buildMenu,
    };
    const service = new SessionMonitorContextMenuService(deps);

    const resultPromise = service.showContextMenu(
      {} as BrowserWindow,
      testCase.request,
      false,
    );
    const [menuItem] = harness.getTemplate();
    assert.equal(menuItem?.label, "Close");
    assert.deepEqual(harness.getPopupOptions(), {
      window: {} as BrowserWindow,
      x: testCase.request.point.x,
      y: testCase.request.point.y,
      callback: harness.getPopupOptions()?.callback,
    });

    invokeMenuItem(menuItem!);
    assert.deepEqual(await resultPromise, {
      status: "closed",
    } satisfies SessionMonitorContextMenuResult);
    assert.deepEqual(closedTargets, [testCase.expectedTarget]);
  }

  const harness = createMenuHarness();
  const service = new SessionMonitorContextMenuService({
    /** 閉じる操作が選ばれた場合にだけ成功を返せるようにする。 */
    closeMonitorSession() {
      return Promise.resolve(true);
    },
    /** 選択なしに閉じたメニューからタイトルを取得した場合は失敗させる。 */
    readSessionTitle: async () => {
      throw new Error("Dismiss must not read the title");
    },
    /** 取り消しの検証では実際のクリップボードを使わない。 */
    writeText() {},
    setSessionPinned: ignorePin,
    buildMenu: harness.buildMenu,
  });
  const dismissedPromise = service.showContextMenu(
    {} as BrowserWindow,
    {
      kind: "agent",
      sessionId: "dismissed",
      point: { x: 1, y: 2 },
    },
    false,
  );
  harness.getPopupOptions()?.callback?.();
  assert.deepEqual(await dismissedPromise, {
    status: "dismissed",
  } satisfies SessionMonitorContextMenuResult);
});

// @test-value v2
// kind = "contract"
// claim = "Session MonitorのAgent close resultは実際のWindow close完了後だけclosedになり、確認取消はdismissedになる"
// oracle = { type = "contract", ref = "SessionMonitorContextMenuService close completion result" }
// fault = "close delegateのpreventDefaultや確認取消をclosedとして返し、Monitorに誤った成功表示を出す"
// observable = "close delegateのresultとmenu result"
// observation_boundary = "public-boundary"
// scope = "Session Monitor native context menu close completion"
// lifecycle = "permanent"
// impact = "確認取消を利用者に閉じたと誤認させず、Windowの実状態を反映する"
// distinction = "delegate dispatchの対象kind検証とは分離してclose完了結果を検証する"
// @end-test-value
/** 閉じる処理が取り消しを返したとき、メニューの結果も閉鎖成功としない。 */
test("Session Monitor context menu はclose delegateの取消をclosedとして返さない", async () => {
  const harness = createMenuHarness();
  const service = new SessionMonitorContextMenuService({
    /** ウィンドウを閉じる処理側での取り消しを再現する。 */
    closeMonitorSession: async () => false,
    /** 閉じる処理の成否に不要なタイトル取得を拒否する。 */
    readSessionTitle: async () => {
      throw new Error("Close must not read the title");
    },
    /** 閉鎖の取り消しとクリップボード処理を分離する。 */
    writeText() {},
    setSessionPinned: ignorePin,
    buildMenu: harness.buildMenu,
  });
  const resultPromise = service.showContextMenu(
    {} as BrowserWindow,
    {
      kind: "agent",
      sessionId: "cancelled-close",
      point: { x: 1, y: 2 },
    },
    false,
  );
  invokeMenuItem(harness.getTemplate()[0]!);
  assert.deepEqual(await resultPromise, {
    status: "dismissed",
  } satisfies SessionMonitorContextMenuResult);
});

// @test-value v2
// kind = "contract"
// claim = "Session Monitor context menuのSession IDをコピーはAgentのrequest.sessionIdだけをclipboard writerへ渡し、失敗を成功扱いしない"
// oracle = { type = "contract", ref = "SessionMonitorContextMenuService Session ID copy contract" }
// fault = "コピー項目が別の値をclipboardへ渡す、対象Windowを閉じる、またはclipboard writerの例外をcopiedとして返す"
// observable = "clipboard writerへ渡された値、close delegateの呼出し、copy result"
// observation_boundary = "public-boundary"
// scope = "Session Monitor Session ID copy menu action"
// lifecycle = "permanent"
// impact = "Monitorから共有しやすいSession IDを安全に取得でき、コピー失敗を利用者に成功と誤認させない"
// distinction = "閉じる項目のWindow dispatchやrendererのrow event mappingとは分離してclipboard actionのeffectを検証する"
// @end-test-value
/** 対象の種類によらず指定済みの識別子だけをクリップボードに渡すことを確認する。 */
test("Session Monitor context menuのSession IDをコピーは対象IDだけをclipboardへ渡す", async () => {
  const requests: SessionMonitorContextMenuRequest[] = [
    { kind: "agent", sessionId: "agent-copy", point: { x: 1, y: 2 } },
  ];

  for (const request of requests) {
    const harness = createMenuHarness();
    const copiedTexts: string[] = [];
    const closedTargets: string[] = [];
    const service = new SessionMonitorContextMenuService({
      /** コピー時に通常セッションの閉鎖も起きていないかを記録する。 */
      closeMonitorSession(sessionId) {
        closedTargets.push(`agent:${sessionId}`);
        return Promise.resolve(true);
      },
      /** 識別子のコピーに保存済みタイトルを使用していないことを検証する。 */
      readSessionTitle: async () => {
        throw new Error("ID copy must not read the title");
      },
      /** 識別子コピーがクリップボードに渡した値を保存する。 */
      writeText(value) {
        copiedTexts.push(value);
      },
      setSessionPinned: ignorePin,
      buildMenu: harness.buildMenu,
    });

    const resultPromise = service.showContextMenu(
      {} as BrowserWindow,
      request,
      false,
    );
    const copyItem = harness
      .getTemplate()
      .find((item) => item.label === "Copy Session ID");
    assert.ok(copyItem);
    invokeMenuItem(copyItem);
    assert.deepEqual(await resultPromise, {
      status: "copied",
    } satisfies SessionMonitorContextMenuResult);
    assert.deepEqual(copiedTexts, [request.sessionId]);
    assert.deepEqual(closedTargets, []);
  }

  for (const kind of ["agent"] as const) {
    const harness = createMenuHarness();
    let copyAttempts = 0;
    const closedTargets: string[] = [];
    const service = new SessionMonitorContextMenuService({
      /** クリップボードが失敗した際に、対象を閉じていないかを記録する。 */
      closeMonitorSession() {
        closedTargets.push("agent");
        return Promise.resolve(true);
      },
      /** 識別子のコピーが失敗してもタイトル取得へ退避させない。 */
      readSessionTitle: async () => {
        throw new Error("ID copy must not read the title");
      },
      /** クリップボード書き込みの試行を計数し、書き込み失敗を再現する。 */
      writeText() {
        copyAttempts += 1;
        throw new Error("clipboard unavailable");
      },
      setSessionPinned: ignorePin,
      buildMenu: harness.buildMenu,
    });
    const resultPromise = service.showContextMenu(
      {} as BrowserWindow,
      {
        kind,
        sessionId: `${kind}-copy-failed`,
        point: { x: 5, y: 6 },
      },
      false,
    );
    const copyItem = harness
      .getTemplate()
      .find((item) => item.label === "Copy Session ID");
    assert.ok(copyItem);
    invokeMenuItem(copyItem);
    assert.deepEqual(await resultPromise, {
      status: "failed",
      message: "Session ID could not be copied.",
    } satisfies SessionMonitorContextMenuResult);
    assert.equal(copyAttempts, 1);
    assert.deepEqual(closedTargets, []);
  }
});

// @test-value v2
// kind = "contract"
// claim = "タイトルコピーはメニュー選択時に対象Sessionの現在の全文を取得し、Windowを閉じずに一度だけコピーする"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#home-window" }
// fault = "表示用に省略された値や古いタイトル・別Sessionをコピーする、取得中のmenu終了を取消にする、または二重実行する"
// observable = "タイトル取得先、clipboard writerへ渡す全文、close呼出し回数、menu result"
// observation_boundary = "public-boundary"
// scope = "Session Monitor title copy selection"
// lifecycle = "permanent"
// impact = "長いタイトルや更新したタイトルを正確に共有できる"
// distinction = "IDコピーやrenderer event testでは観測しない、選択時の非同期タイトル取得とclipboard effectを検証する"
// @end-test-value
/** メニュー表示後の最新タイトルを選択時に読み、全文を一度だけコピーすることを確認する。 */
test("Session Monitorは選択時の更新済みタイトル全文を一度だけコピーする", async () => {
  const harness = createMenuHarness();
  let title = "Before Rename";
  const reads: string[] = [];
  const copied: string[] = [];
  let closeCalls = 0;
  const service = new SessionMonitorContextMenuService({
    /** タイトルのコピー時に閉じる処理が呼ばれていないかを計数する。 */
    closeMonitorSession: async () => {
      closeCalls += 1;
      return true;
    },
    /** 参照した識別子を保存した上で、選択時の最新タイトルを返す。 */
    readSessionTitle: async (sessionId) => {
      reads.push(sessionId);
      return title;
    },
    /** クリップボードへ渡ったタイトル全文を記録する。 */
    writeText: (value) => {
      copied.push(value);
    },
    setSessionPinned: ignorePin,
    buildMenu: harness.buildMenu,
  });
  const result = service.showContextMenu(
    {} as BrowserWindow,
    {
      kind: "agent",
      sessionId: "title-target",
      point: { x: 12, y: 34 },
    },
    false,
  );
  assert.deepEqual(reads, []);
  title = `更新済みタイトル ${"省略されても全文をコピー / ".repeat(30)}末尾`;
  const copyItem = harness
    .getTemplate()
    .find((item) => item.label === "Copy Session Title");
  assert.ok(copyItem);
  invokeMenuItem(copyItem);
  harness.getPopupOptions()?.callback?.();
  invokeMenuItem(copyItem);
  assert.deepEqual(await result, { status: "copied" });
  assert.deepEqual(reads, ["title-target"]);
  assert.deepEqual(copied, [title]);
  assert.equal(closeCalls, 0);
});

// @test-value v2
// kind = "contract"
// claim = "Monitor のリンクコピーは表示行の保存世代で照会し、差し替わった行ではクリップボードを変更しない"
// oracle = { type = "contract", ref = "src-electron/session/session-monitor-context-menu-service.ts" }
// fault = "ID だけでコピーし、別世代に差し替わった Session も共有する"
// observable = "メニュー選択時の照会先、クリップボード、操作結果"
// observation_boundary = "public-boundary"
// scope = "Monitor のネイティブメニューの選択からコピーまで"
// lifecycle = "permanent"
// @end-test-value
/** メニューを開いた行の世代で読み、なくなった個体を別のリンクに置き換えないことを確かめる。 */
test("Session Monitor copies a Markdown link for the saved row only", async () => {
  const harness = createMenuHarness();
  const link =
    "[Shared](withmate://open/session/main/shared?incarnation=original)";
  const copied: string[] = [];
  const displayed = {
    id: "shared",
    incarnationId: "original",
    sessionKind: "default",
    taskTitle: "Shared",
  } as const;
  let stored: {
    id: string;
    incarnationId: string;
    sessionKind: "default" | "character-authoring";
    taskTitle: string;
  } = displayed;
  const service = new SessionMonitorContextMenuService({
    /** コピーは開閉状態を変更しない。 */
    closeMonitorSession: async () => false,
    /** タイトルコピーとは異なる操作として扱う。 */
    readSessionTitle: async () => "Shared",
    /** 表示行と保存世代が一致するときだけ照会を成功させる。 */
    readSessionMarkdownLink: async (id, incarnationId) =>
      matchesMonitorMarkdownLink(stored, id, incarnationId) ? link : null,
    /** 失敗時に従来のクリップボードを上書きしていないか確認する。 */
    writeText: (value) => {
      copied.push(value);
    },
    setSessionPinned: ignorePin,
    buildMenu: harness.buildMenu,
  });
  /** 表示された行と選択時の保存状態を分け、表示中に対象が変わる場合を扱う。 */
  const openMenu = (session: typeof stored) =>
    service.showContextMenu(
      {} as BrowserWindow,
      {
        kind: "agent",
        sessionId: "shared",
        incarnationId: "original",
        point: { x: 12, y: 34 },
      },
      false,
      session,
    );
  /** 表示済みメニューのリンクコピーを選ぶ。 */
  const chooseCopy = () => {
    const item = harness
      .getTemplate()
      .find(({ label }) => label === "Copy Markdown Link");
    assert.ok(item);
    invokeMenuItem(item);
  };
  const normal = openMenu(displayed);
  assert.equal(harness.getTemplate()[0]?.label, "Main · Shared");
  assert.equal(harness.getTemplate()[0]?.enabled, false);
  chooseCopy();
  assert.deepEqual(await normal, { status: "copied" });
  const stale = openMenu(displayed);
  stored = { ...displayed, incarnationId: "replacement" };
  chooseCopy();
  assert.equal((await stale).status, "failed");
  const authoring = {
    ...displayed,
    sessionKind: "character-authoring",
  } as const;
  const changedKind = openMenu(displayed);
  stored = authoring;
  chooseCopy();
  assert.equal((await changedKind).status, "failed");
  const authoringMenu = openMenu(authoring);
  const labels = harness.getTemplate().map(({ label }) => label);
  assert.ok(labels.includes("Close"));
  assert.ok(labels.includes("Pin"));
  assert.ok(labels.includes("Copy Session Title"));
  assert.ok(!labels.includes("Copy Markdown Link"));
  harness.getPopupOptions()?.callback?.();
  assert.deepEqual(await authoringMenu, { status: "dismissed" });
  assert.deepEqual(copied, [link]);
});

// @test-value v2
// kind = "contract"
// claim = "タイトルの取得不能・対象消失・clipboard書込失敗はcopiedではなくタイトルコピーの失敗になる"
// oracle = { type = "contract", ref = "docs/design/desktop-ui.md#home-window" }
// fault = "取得失敗時にIDや空文字を代用してclipboardを上書きする、または失敗をcopiedとして返す"
// observable = "menu resultとclipboard writerへ渡された値"
// observation_boundary = "public-boundary"
// scope = "Session Monitor title copy failure"
// lifecycle = "permanent"
// @end-test-value
/** タイトルが存在しない場合、保存先の読み取りエラー、クリップボードの書き込みエラーを成功にしない。 */
test("Session Monitorはタイトル取得とコピーの失敗を成功扱いしない", async () => {
  for (const failure of ["missing", "read", "write"] as const) {
    const harness = createMenuHarness();
    const written: string[] = [];
    const service = new SessionMonitorContextMenuService({
      /** タイトルコピー中にウィンドウを閉じようとした場合は失敗させる。 */
      closeMonitorSession: async () => {
        throw new Error("Copy must not close");
      },
      /** タイトルが取得できない場合と保存ストレージが失敗する場合を切り替える。 */
      readSessionTitle: async () => {
        if (failure === "read") throw new Error("storage unavailable");
        return failure === "missing" ? null : "Current Title";
      },
      /** 書き込もうとしたタイトルを捕捉してからクリップボードの失敗を発生させる。 */
      writeText: (value) => {
        written.push(value);
        throw new Error("clipboard unavailable");
      },
      setSessionPinned: ignorePin,
      buildMenu: harness.buildMenu,
    });
    const result = service.showContextMenu(
      {} as BrowserWindow,
      {
        kind: "agent",
        sessionId: "failed-title",
        point: { x: 0, y: 0 },
      },
      false,
    );
    invokeMenuItem(
      harness
        .getTemplate()
        .find((item) => item.label === "Copy Session Title")!,
    );
    assert.deepEqual(await result, {
      status: "failed",
      message: "Session title could not be copied.",
    });
    assert.deepEqual(written, failure === "write" ? ["Current Title"] : []);
  }
});

/** 外からの破棄と通常の閉鎖を区別できる Auxiliary ウィンドウの代替を作る。 */
function createAuxWindowStub() {
  let destroyed = false;
  const closedListeners: Array<() => void> = [];
  return {
    /** テスト中は開発用 URL を実際に読み込まない。 */
    async loadURL() {},
    /** テスト中は配布用の画面ファイルを読み込まない。 */
    async loadFile() {},
    /** ウィンドウの閉鎖・破棄に応じた状態を返す。 */
    isDestroyed: () => destroyed,
    /** 常に最小化していないウィンドウとして動作させる。 */
    isMinimized: () => false,
    /** 最小化からの復帰に伴うウィンドウ操作を発生させない。 */
    restore() {},
    /** ネイティブウィンドウのフォーカス移動を行わない。 */
    focus() {},
    /** 検証中に実ウィンドウを表示しない。 */
    show() {},
    /** 生存中のウィンドウを破棄済みへ遷移させ、閉鎖時のリスナーを起動する。 */
    close() {
      if (destroyed) {
        return;
      }
      destroyed = true;
      for (const listener of closedListeners) {
        listener();
      }
    },
    /** 常に手前に表示する設定を実際の画面には反映しない。 */
    setAlwaysOnTop() {},
    /** この代替では一回限りのネイティブ通知を扱わない。 */
    once() {},
    /** 閉鎖通知をテストから起動できるようにリスナーを保持する。 */
    on(event: "closed", listener: () => void) {
      if (event === "closed") {
        closedListeners.push(listener);
      }
    },
    /** サービスを経由せずウィンドウだけが破棄された状態を作る。 */
    destroyExternally() {
      destroyed = true;
    },
  };
}
